import {
    type AccessContext,
    type SecretInfo,
    SecretNotFoundError,
    type SecretProvider,
    SecretsLockedError,
} from "@getfamiliar/shared";
import { CURRENT_SECRET_FORMAT, openEntry, sealEntry } from "./SecretCrypto.js";
import type { SecretStoreDb, StoredSecret } from "./SecretStoreDb.js";
import type { SecretVault } from "./SecretVault.js";

/** Id of the built-in provider (default of `secrets.provider`). */
export const BUILTIN_SECRET_PROVIDER_ID = "builtin";

/** @returns The metadata of a stored row. */
function toInfo(secret: StoredSecret): SecretInfo {
    return {
        name: secret.name,
        approval: secret.approval,
        ...(secret.label === null ? {} : { label: secret.label }),
    };
}

/**
 * The built-in {@link SecretProvider}: encrypted rows in the bus-state
 * postgres (`secrets`), sealed under the vault's data key. Listing works
 * while locked (names and metadata aren't encrypted); reading and
 * writing values need the vault unlocked.
 */
export class BuiltinSecretProvider implements SecretProvider {
    readonly id = BUILTIN_SECRET_PROVIDER_ID;
    private readonly db: SecretStoreDb;
    private readonly vault: SecretVault;

    /**
     * @param db Persistence.
     * @param vault Supplies the data key.
     */
    constructor(db: SecretStoreDb, vault: SecretVault) {
        this.db = db;
        this.vault = vault;
    }

    async list(prefix?: string): Promise<SecretInfo[]> {
        const rows = await this.db.listSecrets(prefix);
        return rows.map(toInfo);
    }

    async get(name: string, _ctx: AccessContext): Promise<string> {
        const row = await this.db.getSecret(name);
        if (row === undefined) {
            throw new SecretNotFoundError(name);
        }
        if (!this.vault.isUnlocked) {
            throw new SecretsLockedError(name);
        }
        return openEntry(
            this.vault.dataKey(),
            { name: row.name, format: row.format, approval: row.approval },
            row,
        );
    }

    async set(info: SecretInfo, value: string, _ctx: AccessContext): Promise<void> {
        if (!this.vault.isUnlocked) {
            throw new SecretsLockedError(info.name);
        }
        const binding = { name: info.name, format: CURRENT_SECRET_FORMAT, approval: info.approval };
        const sealed = await sealEntry(this.vault.dataKey(), binding, value);
        await this.db.putSecret({ ...binding, label: info.label ?? null, ...sealed });
    }

    async delete(name: string, _ctx: AccessContext): Promise<void> {
        await this.db.deleteSecret(name);
    }
}
