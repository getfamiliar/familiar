import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import {
    type ConfigService,
    type Logger,
    type PluginSecrets,
    type PostgresConnection,
    SecretNotFoundError,
    type SecretProvider,
} from "@getfamiliar/shared";
import type { Bootstrap } from "../Bootstrap.js";
import { BUILTIN_SECRET_PROVIDER_ID, BuiltinSecretProvider } from "./BuiltinSecretProvider.js";
import { autoApprover, SecretBroker, type SecretScope } from "./SecretBroker.js";
import { SecretProviderRegistry } from "./SecretProviderRegistry.js";
import { PostgresSecretStoreDb, type SecretStoreDb } from "./SecretStoreDb.js";
import { DEFAULT_UNLOCK_MODE, SecretVault, UNLOCK_MODES, type UnlockMode } from "./SecretVault.js";
import type { DekCache } from "./unlock/DekMethods.js";
import { FileDekCache, isOnTmpfs } from "./unlock/FileDekCache.js";
import { KernelKeyringCache } from "./unlock/KernelKeyringCache.js";
import { ProcessMemoryCache } from "./unlock/ProcessMemoryCache.js";
import { SystemdCredsSealer } from "./unlock/SystemdCredsSealer.js";

/** Config key of the unlock mode. */
export const UNLOCK_MODE_CONFIG_KEY = "secrets.unlock";

/** Config key of the active provider. */
export const PROVIDER_CONFIG_KEY = "secrets.provider";

/**
 * Read `secrets.unlock`.
 *
 * @throws Error on an unknown mode.
 */
export function readUnlockMode(config: ConfigService): UnlockMode {
    const value = config.getString(UNLOCK_MODE_CONFIG_KEY, DEFAULT_UNLOCK_MODE);
    if (!UNLOCK_MODES.includes(value as UnlockMode)) {
        throw new Error(
            `${UNLOCK_MODE_CONFIG_KEY} must be one of ${UNLOCK_MODES.join(", ")} (got "${value}").`,
        );
    }
    return value as UnlockMode;
}

/** @returns `secrets.provider` (default `builtin`). */
export function readProviderId(config: ConfigService): string {
    return config.getString(PROVIDER_CONFIG_KEY, BUILTIN_SECRET_PROVIDER_ID);
}

/**
 * Short id of this familiar installation, so several installations of
 * the same user don't share keyring entries or runtime files.
 */
export function installationId(homeDir: string): string {
    const resolved = existsSync(homeDir) ? realpathSync(homeDir) : homeDir;
    return createHash("sha256").update(resolved).digest("hex").slice(0, 12);
}

/**
 * The reboot caches, strongest first: kernel keyring, tmpfs file under
 * `$XDG_RUNTIME_DIR`, process memory.
 */
function rebootCaches(boot: Bootstrap, log: Logger): DekCache[] {
    const instance = installationId(boot.homeDir);
    const runtimeDir = process.env.XDG_RUNTIME_DIR;
    const caches: DekCache[] = [new KernelKeyringCache(instance)];
    if (runtimeDir !== undefined && runtimeDir !== "") {
        caches.push(
            new FileDekCache({
                id: "runtime-file",
                path: `${runtimeDir}/familiar-${instance}/dek`,
                isUsable: () => existsSync(runtimeDir) && isOnTmpfs(runtimeDir),
                onLooseMode: (message) => log.warn(`secret store: ${message}`),
            }),
        );
    }
    caches.push(new ProcessMemoryCache());
    return caches;
}

/** Everything the secret store consists of. */
export interface SecretStore {
    readonly db: SecretStoreDb;
    readonly vault: SecretVault;
    readonly providers: SecretProviderRegistry;
    readonly broker: SecretBroker;
}

/**
 * Assemble the secret store: postgres persistence, vault with the
 * machine's unlock methods, built-in provider and broker. Nothing is
 * opened yet — call `vault.open()`.
 *
 * @param options.boot Paths.
 * @param options.config Read for `secrets.unlock` and (per call) `secrets.provider`.
 * @param options.connect Shared postgres connection.
 * @param options.log Logger.
 * @param options.onChanged Called after every successful `set` / `delete`.
 * @throws Error on an invalid `secrets.unlock`.
 */
export function createSecretStore(options: {
    readonly boot: Bootstrap;
    readonly config: ConfigService;
    readonly connect: () => Promise<PostgresConnection>;
    readonly log: Logger;
    readonly onChanged?: (name: string) => void;
}): SecretStore {
    const { boot, config, log } = options;
    const db = new PostgresSecretStoreDb(options.connect);
    const vault = new SecretVault({
        db,
        mode: readUnlockMode(config),
        hostSealers: [new SystemdCredsSealer("tpm2"), new SystemdCredsSealer("host")],
        keyFile: new FileDekCache({
            id: "keyfile",
            path: boot.secretsKeyFile,
            onLooseMode: (message) => log.warn(`secret store: ${message}`),
        }),
        rebootCaches: rebootCaches(boot, log),
        log,
    });
    const providers = new SecretProviderRegistry();
    providers.registerHostProvider(new BuiltinSecretProvider(db, vault));
    const broker = new SecretBroker({
        activeProvider: () => resolveActiveProvider(providers, readProviderId(config)),
        appendAccessLog: (entry) => db.appendAccessLog(entry),
        approver: autoApprover,
        ...(options.onChanged === undefined ? {} : { onChanged: options.onChanged }),
    });
    return { db, vault, providers, broker };
}

/**
 * @returns The provider `secrets.provider` names.
 * @throws Error when it isn't registered.
 */
function resolveActiveProvider(providers: SecretProviderRegistry, id: string): SecretProvider {
    const provider = providers.byId(id);
    if (provider === undefined) {
        throw new Error(
            `${PROVIDER_CONFIG_KEY} is "${id}", but no such secret provider is registered (available: ${providers.ids().join(", ")}).`,
        );
    }
    return provider;
}

/**
 * Host components access the store under `host:<component>` with an
 * unrestricted scope.
 *
 * @param store The secret store.
 * @param component E.g. `inference`.
 */
export function hostSecrets(store: SecretStore, component: string): PluginSecrets {
    const scope: SecretScope = "any";
    return store.broker.forActor(`host:${component}`, scope);
}

/**
 * Read a secret that may legitimately be absent.
 *
 * @param secrets A secrets facade.
 * @param name Secret name.
 * @returns The plaintext, or `undefined` when the secret doesn't exist.
 * @throws SecretsLockedError, SecretAccessDeniedError
 */
export async function readOptionalSecret(
    secrets: PluginSecrets,
    name: string,
): Promise<string | undefined> {
    try {
        return (await secrets.get(name)).reveal();
    } catch (error) {
        if (error instanceof SecretNotFoundError) {
            return undefined;
        }
        throw error;
    }
}
