import { randomUUID } from "node:crypto";
import type { Logger } from "@getfamiliar/shared";
import {
    derivePassphraseKey,
    deriveRecoveryKey,
    generateDataKey,
    generateRecoveryKey,
    isRecoveryKey,
    newPassphraseKdfParams,
    openEntry,
    type PassphraseKdfCost,
    parsePassphraseKdfParams,
    SecretDecryptionError,
    sealEntry,
    unwrapDataKey,
    wipe,
    wrapDataKey,
} from "./SecretCrypto.js";
import type { KeyWrite, SecretStoreDb, StoredKey } from "./SecretStoreDb.js";
import type { DekCache, DekCacheId, HostSealer, HostSealerId } from "./unlock/DekMethods.js";

/** `secrets.unlock` in `config.yml`. */
export type UnlockMode = "auto" | "reboot" | "none";

/** Valid {@link UnlockMode}s. */
export const UNLOCK_MODES: readonly UnlockMode[] = ["auto", "reboot", "none"];

/** Default of `secrets.unlock`. */
export const DEFAULT_UNLOCK_MODE: UnlockMode = "auto";

/** First delay after a failed unlock attempt; doubles per failure. */
const FIRST_FAILURE_DELAY_MS = 1000;

/** Upper bound of the delay between failed unlock attempts. */
const MAX_FAILURE_DELAY_MS = 5 * 60 * 1000;

/** Dependencies of a {@link SecretVault}. */
export interface SecretVaultDeps {
    readonly db: SecretStoreDb;
    /** Configured `secrets.unlock`. */
    readonly mode: UnlockMode;
    /** Host sealers of mode `auto`, strongest first (TPM, then host key). */
    readonly hostSealers: readonly HostSealer[];
    /** The key file `config/secrets.key` (`auto` fallback, `none`). */
    readonly keyFile: DekCache;
    /** Caches of mode `reboot`, strongest first (keyring, tmpfs file, RAM). */
    readonly rebootCaches: readonly DekCache[];
    readonly log: Logger;
    /** Argon2id cost of new passphrase wraps; tests pass a cheap one. */
    readonly passphraseKdfCost?: PassphraseKdfCost;
    /** Clock for the failed-attempt limiter (tests). */
    readonly now?: () => number;
}

/** Snapshot for `familiar secrets status`. */
export interface VaultStatus {
    readonly mode: UnlockMode;
    /** Chosen method (`systemd-creds-tpm2`, `keyfile`, `keyring`, …); `null` before initialization. */
    readonly method: string | null;
    readonly isUnlocked: boolean;
    /** Why the store is locked; `null` when unlocked. */
    readonly lockedReason: string | null;
    /** Whether the first `unlock` will set the passphrase (mode `reboot`, empty store). */
    readonly isAwaitingPassphrase: boolean;
    readonly recoveryKeyCount: number;
    readonly secretCount: number;
}

/** A recovery key, as listed (never the words). */
export interface RecoveryKeyInfo {
    readonly id: string;
    readonly label: string | null;
    readonly createdAt: Date;
}

/** A freshly created recovery key; the words are shown once and never stored. */
export interface NewRecoveryKey {
    readonly id: string;
    readonly label: string | null;
    readonly words: string;
}

/** Thrown when an unlock is attempted again before the failure delay passed. */
export class UnlockThrottledError extends Error {
    readonly retryAfterMs: number;

    /** @param retryAfterMs Milliseconds until the next attempt is accepted. */
    constructor(retryAfterMs: number) {
        super(
            `Too many failed unlock attempts — try again in ${Math.ceil(retryAfterMs / 1000)} s.`,
        );
        this.name = "UnlockThrottledError";
        this.retryAfterMs = retryAfterMs;
    }
}

/** Thrown when an unlock input (passphrase or recovery key) is wrong. */
export class UnlockFailedError extends Error {
    /** @param message What was wrong. */
    constructor(message: string) {
        super(message);
        this.name = "UnlockFailedError";
    }
}

/** Thrown when an operation needs the data key but the store is locked. */
export class VaultLockedError extends Error {
    /** @param reason Why the store is locked. */
    constructor(reason: string) {
        super(`The secret store is locked: ${reason}`);
        this.name = "VaultLockedError";
    }
}

/** Internal state of the vault. */
type VaultState =
    | { readonly kind: "unopened" }
    | { readonly kind: "locked"; readonly reason: string; readonly isAwaitingPassphrase: boolean }
    | { readonly kind: "unlocked"; readonly dataKey: Uint8Array; readonly method: string };

/** Result of {@link SecretVault.rekey}. */
export interface RekeyResult {
    readonly recoveryKeys: readonly NewRecoveryKey[];
}

/**
 * Owner of the data key (DEK). Implements the unlock modes, the wraps in
 * `secret_keys`, recovery, rewrap and rekey. The daemon and the CLI both
 * use it; the daemon keeps one instance for its lifetime and hands the
 * data key to the built-in provider via {@link dataKey}.
 *
 * Invariants:
 * - The data key is only created when the store is completely empty
 *   (no secrets, no wraps, no key file). An existing wrap that fails to
 *   unwrap never leads to a new key — the store stays locked and the log
 *   points at `familiar secrets recover`.
 * - The chosen method is recorded (host row's `kdf_params.method`,
 *   passphrase row's `kdf_params.cache`, or the key file's existence)
 *   and only changes through {@link rewrap} / {@link recover} / {@link rekey}.
 */
export class SecretVault {
    private readonly deps: SecretVaultDeps;
    private state: VaultState = { kind: "unopened" };
    private failedAttempts = 0;
    private nextAttemptAt = 0;
    private unlockWaiters: Array<() => void> = [];

    /** @param deps See {@link SecretVaultDeps}. */
    constructor(deps: SecretVaultDeps) {
        this.deps = deps;
    }

    /** Configured unlock mode. */
    get mode(): UnlockMode {
        return this.deps.mode;
    }

    /** Whether the data key is available. */
    get isUnlocked(): boolean {
        return this.state.kind === "unlocked";
    }

    /**
     * @returns The data key.
     * @throws VaultLockedError when locked.
     */
    dataKey(): Uint8Array {
        if (this.state.kind !== "unlocked") {
            throw new VaultLockedError(this.lockedReason());
        }
        return this.state.dataKey;
    }

    /** @returns A promise that resolves once the store is unlocked (immediately when it is). */
    whenUnlocked(): Promise<void> {
        if (this.state.kind === "unlocked") {
            return Promise.resolve();
        }
        return new Promise((resolve) => this.unlockWaiters.push(resolve));
    }

    /**
     * Acquire the data key without user input, following the configured
     * mode: unseal the host wrap, read the key file, or read the reboot
     * cache. Initializes an empty store in modes `auto` / `none`.
     *
     * @returns Whether the store is unlocked afterwards.
     */
    async open(): Promise<boolean> {
        const keys = await this.deps.db.listKeys();
        const secretCount = await this.deps.db.countSecrets();
        const hostRow = keys.find((key) => key.wrap === "host");
        const passphraseRow = keys.find((key) => key.wrap === "passphrase");
        const keyFileKey = await this.deps.keyFile.get();
        const isEmpty = secretCount === 0 && keys.length === 0 && keyFileKey === null;

        if (this.deps.mode === "reboot") {
            if (passphraseRow !== undefined) {
                const cache = this.rebootCacheById(passphraseRow);
                const cached = cache === undefined ? null : await cache.get();
                if (cached !== null && (await this.isMatchingDataKey(cached))) {
                    this.setUnlocked(cached, cache?.id ?? "memory");
                    return true;
                }
                this.setLocked('waiting for the passphrase — run "familiar secrets unlock"', false);
                return false;
            }
            if (isEmpty) {
                this.setLocked(
                    'new store — run "familiar secrets unlock" to set the passphrase',
                    true,
                );
                return false;
            }
            this.setLocked(this.mismatchReason("reboot", hostRow, keyFileKey), false);
            return false;
        }

        if (this.deps.mode === "auto" && hostRow !== undefined) {
            const sealer = this.hostSealerById(hostRow);
            if (sealer === undefined) {
                this.setLocked(
                    `unknown host wrap method "${String(hostRow.kdfParams?.method)}"`,
                    false,
                );
                return false;
            }
            try {
                const dataKey = await sealer.unseal(hostRow.wrappedDek);
                if (await this.isMatchingDataKey(dataKey)) {
                    this.setUnlocked(dataKey, sealer.id);
                    return true;
                }
                this.setLocked(
                    `the host wrap (${sealer.id}) yields a data key that doesn't match the stored secrets — run "familiar secrets recover"`,
                    false,
                );
            } catch (error) {
                this.setLocked(
                    `the host wrap (${sealer.id}) can't be unsealed on this machine (${(error as Error).message}) — run "familiar secrets recover"`,
                    false,
                );
            }
            return false;
        }

        if (keyFileKey !== null && hostRow === undefined) {
            if (await this.isMatchingDataKey(keyFileKey)) {
                this.setUnlocked(keyFileKey, this.deps.keyFile.id);
                return true;
            }
            this.setLocked(
                `${this.deps.keyFile.location} holds a data key that doesn't match the stored secrets — run "familiar secrets recover"`,
                false,
            );
            return false;
        }

        if (isEmpty) {
            const dataKey = await generateDataKey();
            const method = await this.installUnlockWrap(dataKey, undefined);
            this.deps.log.info(
                `secret store: created a new data key, protected by "${method}" (mode ${this.deps.mode})`,
            );
            this.setUnlocked(dataKey, method);
            return true;
        }

        this.setLocked(
            this.mismatchReason(this.deps.mode, hostRow, keyFileKey, passphraseRow),
            false,
        );
        return false;
    }

    /**
     * Unlock with user input. In mode `reboot`, an empty store takes the
     * input as the new passphrase and creates the data key. Otherwise the
     * input is a recovery key (24 valid BIP39 words) or the passphrase.
     * The data key goes into the recorded reboot cache.
     *
     * @param input Passphrase or recovery key.
     * @throws UnlockThrottledError, UnlockFailedError
     */
    async unlock(input: string): Promise<void> {
        if (this.state.kind === "unlocked") {
            return;
        }
        this.assertAttemptAllowed();
        if (this.state.kind === "unopened") {
            await this.open();
            if (this.isUnlocked) {
                return;
            }
        }
        if (this.state.kind === "locked" && this.state.isAwaitingPassphrase) {
            if (input.length === 0) {
                throw new UnlockFailedError("The passphrase must not be empty.");
            }
            const dataKey = await generateDataKey();
            const method = await this.installUnlockWrap(dataKey, input);
            this.deps.log.info(
                `secret store: created a new data key with a passphrase, cache "${method}"`,
            );
            this.setUnlocked(dataKey, method);
            return;
        }
        if (this.deps.mode !== "reboot") {
            throw new UnlockFailedError(
                `"unlock" is only for mode "reboot" (configured: "${this.deps.mode}"). Use "familiar secrets recover" with a recovery key.`,
            );
        }
        const dataKey = await this.unwrapWithInput(input);
        if (dataKey === null) {
            this.registerFailure();
            throw new UnlockFailedError("Wrong passphrase or recovery key.");
        }
        this.failedAttempts = 0;
        const keys = await this.deps.db.listKeys();
        const passphraseRow = keys.find((key) => key.wrap === "passphrase");
        const cache = passphraseRow === undefined ? undefined : this.rebootCacheById(passphraseRow);
        if (cache !== undefined) {
            await cache.put(dataKey);
        }
        this.setUnlocked(dataKey, cache?.id ?? "memory");
    }

    /**
     * Unlock for maintenance commands (rewrap after a mode change): first
     * every non-interactive path regardless of the configured mode (host
     * wrap, key file, any reboot cache), then — when `input` is given —
     * the passphrase or a recovery key.
     *
     * @returns Whether the store is unlocked afterwards.
     * @throws UnlockThrottledError
     */
    async openForMaintenance(input?: string): Promise<boolean> {
        if (this.state.kind === "unopened") {
            await this.open();
        }
        if (this.isUnlocked) {
            return true;
        }
        const keys = await this.deps.db.listKeys();
        const hostRow = keys.find((key) => key.wrap === "host");
        const passphraseRow = keys.find((key) => key.wrap === "passphrase");
        const candidates: Array<{ method: string; load: () => Promise<Uint8Array | null> }> = [];
        if (hostRow !== undefined) {
            const sealer = this.hostSealerById(hostRow);
            if (sealer !== undefined) {
                candidates.push({
                    method: sealer.id,
                    load: () => sealer.unseal(hostRow.wrappedDek),
                });
            }
        }
        candidates.push({ method: this.deps.keyFile.id, load: () => this.deps.keyFile.get() });
        if (passphraseRow !== undefined) {
            const cache = this.rebootCacheById(passphraseRow);
            if (cache !== undefined) {
                candidates.push({ method: cache.id, load: () => cache.get() });
            }
        }
        for (const candidate of candidates) {
            try {
                const dataKey = await candidate.load();
                if (dataKey !== null && (await this.isMatchingDataKey(dataKey))) {
                    this.setUnlocked(dataKey, candidate.method);
                    return true;
                }
            } catch {
                // Try the next path.
            }
        }
        if (input === undefined) {
            return false;
        }
        this.assertAttemptAllowed();
        const dataKey = await this.unwrapWithInput(input);
        if (dataKey === null) {
            this.registerFailure();
            throw new UnlockFailedError("Wrong passphrase or recovery key.");
        }
        this.failedAttempts = 0;
        this.setUnlocked(dataKey, "passphrase");
        return true;
    }

    /**
     * Mode `reboot`: forget the data key (RAM and cache). The next start
     * — or this process, via {@link unlock} — needs the passphrase again.
     *
     * @throws Error in other modes.
     */
    async lock(): Promise<void> {
        if (this.deps.mode !== "reboot") {
            throw new Error(`"lock" is only for mode "reboot" (configured: "${this.deps.mode}").`);
        }
        const keys = await this.deps.db.listKeys();
        const passphraseRow = keys.find((key) => key.wrap === "passphrase");
        const cache = passphraseRow === undefined ? undefined : this.rebootCacheById(passphraseRow);
        await cache?.clear();
        if (this.state.kind === "unlocked") {
            await wipe(this.state.dataKey);
        }
        this.setLocked(
            'locked by the user — run "familiar secrets unlock"',
            passphraseRow === undefined,
        );
    }

    /**
     * Mode `reboot`: replace the passphrase wrap. Keeps the recorded cache.
     *
     * @throws VaultLockedError, Error (other modes, empty passphrase)
     */
    async changePassphrase(newPassphrase: string): Promise<void> {
        if (this.deps.mode !== "reboot") {
            throw new Error(
                `A passphrase only exists in mode "reboot" (configured: "${this.deps.mode}").`,
            );
        }
        if (newPassphrase.length === 0) {
            throw new Error("The passphrase must not be empty.");
        }
        const dataKey = this.dataKey();
        const keys = await this.deps.db.listKeys();
        const oldRow = keys.find((key) => key.wrap === "passphrase");
        const cacheId = oldRow === undefined ? undefined : this.rebootCacheById(oldRow)?.id;
        const row = await this.passphraseRow(
            dataKey,
            newPassphrase,
            cacheId ?? (await this.pickRebootCache()).id,
        );
        await this.deps.db.applyKeyChanges({
            deleteIds: oldRow === undefined ? [] : [oldRow.id],
            insert: [row],
        });
    }

    /**
     * Create a recovery key wrapping the current data key.
     *
     * @returns The key with its words — show them once; they are not stored.
     * @throws VaultLockedError
     */
    async addRecoveryKey(label?: string): Promise<NewRecoveryKey> {
        const dataKey = this.dataKey();
        const created = await this.recoveryRow(dataKey, label);
        await this.deps.db.applyKeyChanges({ deleteIds: [], insert: [created.row] });
        return created.key;
    }

    /** @returns The recovery keys (id, label, creation date). */
    async listRecoveryKeys(): Promise<RecoveryKeyInfo[]> {
        const keys = await this.deps.db.listKeys();
        return keys
            .filter((key) => key.wrap === "recovery")
            .map((key) => ({ id: key.id, label: key.label, createdAt: key.createdAt }));
    }

    /**
     * Remove a recovery key.
     *
     * @throws Error when no recovery key has this id.
     */
    async removeRecoveryKey(id: string): Promise<void> {
        const keys = await this.deps.db.listKeys();
        if (!keys.some((key) => key.wrap === "recovery" && key.id === id)) {
            throw new Error(
                `No recovery key with id "${id}". List them with "familiar secrets recovery-key list".`,
            );
        }
        await this.deps.db.applyKeyChanges({ deleteIds: [id], insert: [] });
    }

    /**
     * Restore access with a recovery key: recreate the wrap of the
     * configured mode (new hardware, forgotten passphrase). Data is not
     * re-encrypted.
     *
     * @param recoveryKey The 24 words.
     * @param newPassphrase Required in mode `reboot`.
     * @returns The method now protecting the data key.
     * @throws UnlockThrottledError, UnlockFailedError, Error (missing passphrase)
     */
    async recover(recoveryKey: string, newPassphrase?: string): Promise<string> {
        if (
            this.deps.mode === "reboot" &&
            (newPassphrase === undefined || newPassphrase.length === 0)
        ) {
            throw new Error('Mode "reboot" needs a new passphrase to recover.');
        }
        this.assertAttemptAllowed();
        if (!isRecoveryKey(recoveryKey)) {
            this.registerFailure();
            throw new UnlockFailedError("That is not a valid 24-word recovery key.");
        }
        const dataKey = await this.unwrapWithRecoveryKey(recoveryKey);
        if (dataKey === null) {
            this.registerFailure();
            throw new UnlockFailedError(
                "The recovery key doesn't match any recovery key of this store.",
            );
        }
        this.failedAttempts = 0;
        const method = await this.installUnlockWrap(dataKey, newPassphrase);
        this.setUnlocked(dataKey, method);
        return method;
    }

    /**
     * Recreate the wrap of the configured mode with the strongest method
     * whose trial run succeeds (after a TPM was added or the mode
     * changed), and remove the previous one. Data is not re-encrypted.
     *
     * @param newPassphrase Required when the configured mode is `reboot`.
     * @returns The method now protecting the data key.
     * @throws VaultLockedError
     */
    async rewrap(newPassphrase?: string): Promise<string> {
        const dataKey = this.dataKey();
        if (
            this.deps.mode === "reboot" &&
            (newPassphrase === undefined || newPassphrase.length === 0)
        ) {
            throw new Error('Mode "reboot" needs a passphrase to rewrap.');
        }
        const method = await this.installUnlockWrap(dataKey, newPassphrase);
        this.setUnlocked(dataKey, method);
        return method;
    }

    /**
     * New data key: re-encrypt every secret, replace all wraps and all
     * recovery keys in one transaction. Use when a recovery key, the
     * passphrase or the data key may have leaked.
     *
     * @param options.newPassphrase Required in mode `reboot`.
     * @param options.recoveryKeyCount Recovery keys to create (defaults to the current count, at least 1).
     * @returns The new recovery keys — show them once.
     * @throws VaultLockedError
     */
    async rekey(options: {
        readonly newPassphrase?: string;
        readonly recoveryKeyCount?: number;
    }): Promise<RekeyResult> {
        const oldKey = this.dataKey();
        if (
            this.deps.mode === "reboot" &&
            (options.newPassphrase === undefined || options.newPassphrase.length === 0)
        ) {
            throw new Error('Mode "reboot" needs a passphrase to rekey.');
        }
        const keys = await this.deps.db.listKeys();
        const recoveryCount =
            options.recoveryKeyCount ??
            Math.max(1, keys.filter((key) => key.wrap === "recovery").length);
        const newKey = await generateDataKey();
        const secrets = await this.deps.db.listSecrets();
        const reencrypted = [];
        for (const secret of secrets) {
            const binding = { name: secret.name, format: secret.format, approval: secret.approval };
            const plaintext = await openEntry(oldKey, binding, secret);
            const sealed = await sealEntry(newKey, binding, plaintext);
            reencrypted.push({ name: secret.name, ...sealed });
        }
        const plan = await this.planUnlockWrap(newKey, options.newPassphrase);
        const recoveryKeys: NewRecoveryKey[] = [];
        const recoveryRows: KeyWrite[] = [];
        for (let index = 0; index < recoveryCount; index++) {
            const created = await this.recoveryRow(newKey, undefined);
            recoveryKeys.push(created.key);
            recoveryRows.push(created.row);
        }
        await this.deps.db.rekey(reencrypted, [...plan.rows, ...recoveryRows]);
        await plan.afterCommit();
        await wipe(oldKey);
        this.setUnlocked(newKey, plan.method);
        return { recoveryKeys };
    }

    /** @returns The current status. */
    async status(): Promise<VaultStatus> {
        const keys = await this.deps.db.listKeys();
        return {
            mode: this.deps.mode,
            method: await this.recordedMethod(keys),
            isUnlocked: this.isUnlocked,
            lockedReason: this.state.kind === "unlocked" ? null : this.lockedReason(),
            isAwaitingPassphrase: this.state.kind === "locked" && this.state.isAwaitingPassphrase,
            recoveryKeyCount: keys.filter((key) => key.wrap === "recovery").length,
            secretCount: await this.deps.db.countSecrets(),
        };
    }

    /** @returns Why the store is locked (or `"unlocked"`). */
    lockedReason(): string {
        switch (this.state.kind) {
            case "unopened":
                return "the store has not been opened yet";
            case "locked":
                return this.state.reason;
            case "unlocked":
                return "unlocked";
        }
    }

    // ───────── internals ─────────

    /**
     * Install the unlock wrap of the configured mode for `dataKey` and
     * remove every other host / passphrase wrap, the key file and old
     * reboot caches.
     *
     * @returns The chosen method.
     */
    private async installUnlockWrap(
        dataKey: Uint8Array,
        passphrase: string | undefined,
    ): Promise<string> {
        const plan = await this.planUnlockWrap(dataKey, passphrase);
        const keys = await this.deps.db.listKeys();
        const replaced = keys.filter((key) => key.wrap !== "recovery");
        await this.deps.db.applyKeyChanges({
            deleteIds: replaced.map((key) => key.id),
            insert: plan.rows,
        });
        await plan.afterCommit();
        for (const row of replaced) {
            if (row.wrap !== "passphrase") {
                continue;
            }
            const oldCache = this.rebootCacheById(row);
            if (oldCache !== undefined && oldCache.id !== plan.method) {
                await oldCache.clear();
            }
        }
        return plan.method;
    }

    /**
     * Decide the wrap of the configured mode for `dataKey` (trial runs
     * pick the method) without touching the database yet.
     *
     * @returns Rows to insert, the method, and the file/cache step to run after the commit.
     */
    private async planUnlockWrap(
        dataKey: Uint8Array,
        passphrase: string | undefined,
    ): Promise<{ rows: KeyWrite[]; method: string; afterCommit: () => Promise<void> }> {
        const keyFile = this.deps.keyFile;
        if (this.deps.mode === "reboot") {
            if (passphrase === undefined || passphrase.length === 0) {
                throw new Error('Mode "reboot" needs a passphrase.');
            }
            const cache = await this.pickRebootCache();
            const row = await this.passphraseRow(dataKey, passphrase, cache.id);
            return {
                rows: [row],
                method: cache.id,
                afterCommit: async () => {
                    await cache.put(dataKey);
                    await keyFile.clear();
                },
            };
        }
        if (this.deps.mode === "auto") {
            for (const sealer of this.deps.hostSealers) {
                if (!(await sealer.probe())) {
                    continue;
                }
                const blob = await sealer.seal(dataKey);
                return {
                    rows: [
                        {
                            id: randomUUID(),
                            wrap: "host",
                            label: null,
                            wrappedDek: blob,
                            kdfParams: { method: sealer.id },
                        },
                    ],
                    method: sealer.id,
                    afterCommit: () => keyFile.clear(),
                };
            }
            this.deps.log.warn(
                `secret store: no systemd-creds method works here — falling back to the unprotected key file ${keyFile.location}`,
            );
        }
        if (!(await keyFile.probe())) {
            throw new Error(`Cannot write the key file ${keyFile.location}.`);
        }
        return { rows: [], method: keyFile.id, afterCommit: () => keyFile.put(dataKey) };
    }

    /** @returns The first reboot cache whose trial run succeeds. */
    private async pickRebootCache(): Promise<DekCache> {
        for (const cache of this.deps.rebootCaches) {
            if (await cache.probe()) {
                return cache;
            }
        }
        throw new Error("No reboot cache works on this machine (not even process memory).");
    }

    /** @returns A new passphrase row for `dataKey`. */
    private async passphraseRow(
        dataKey: Uint8Array,
        passphrase: string,
        cacheId: DekCacheId,
    ): Promise<KeyWrite> {
        const params = await newPassphraseKdfParams(this.deps.passphraseKdfCost);
        const wrappingKey = await derivePassphraseKey(passphrase, params);
        const id = randomUUID();
        const wrappedDek = await wrapDataKey(wrappingKey, dataKey, "passphrase", id);
        await wipe(wrappingKey);
        return {
            id,
            wrap: "passphrase",
            label: null,
            wrappedDek,
            kdfParams: { ...params, cache: cacheId },
        };
    }

    /** @returns A new recovery row for `dataKey` plus its words. */
    private async recoveryRow(
        dataKey: Uint8Array,
        label: string | undefined,
    ): Promise<{ row: KeyWrite; key: NewRecoveryKey }> {
        const words = generateRecoveryKey();
        const wrappingKey = await deriveRecoveryKey(words);
        const id = randomUUID();
        const wrappedDek = await wrapDataKey(wrappingKey, dataKey, "recovery", id);
        await wipe(wrappingKey);
        const normalizedLabel = label === undefined || label.trim() === "" ? null : label.trim();
        return {
            row: { id, wrap: "recovery", label: normalizedLabel, wrappedDek, kdfParams: null },
            key: { id, label: normalizedLabel, words },
        };
    }

    /** @returns The data key unwrapped with a recovery key or the passphrase, or `null` when neither fits. */
    private async unwrapWithInput(input: string): Promise<Uint8Array | null> {
        if (isRecoveryKey(input)) {
            return this.unwrapWithRecoveryKey(input);
        }
        const keys = await this.deps.db.listKeys();
        const passphraseRow = keys.find((key) => key.wrap === "passphrase");
        if (passphraseRow === undefined) {
            return null;
        }
        const wrappingKey = await derivePassphraseKey(
            input,
            parsePassphraseKdfParams(passphraseRow.kdfParams),
        );
        try {
            return await unwrapDataKey(
                wrappingKey,
                passphraseRow.wrappedDek,
                "passphrase",
                passphraseRow.id,
            );
        } catch (error) {
            if (error instanceof SecretDecryptionError) {
                return null;
            }
            throw error;
        } finally {
            await wipe(wrappingKey);
        }
    }

    /** @returns The data key from the first recovery row the key opens, or `null`. */
    private async unwrapWithRecoveryKey(recoveryKey: string): Promise<Uint8Array | null> {
        const keys = await this.deps.db.listKeys();
        const wrappingKey = await deriveRecoveryKey(recoveryKey);
        try {
            for (const row of keys.filter((key) => key.wrap === "recovery")) {
                try {
                    return await unwrapDataKey(wrappingKey, row.wrappedDek, "recovery", row.id);
                } catch (error) {
                    if (!(error instanceof SecretDecryptionError)) {
                        throw error;
                    }
                }
            }
            return null;
        } finally {
            await wipe(wrappingKey);
        }
    }

    /**
     * Whether `dataKey` opens the stored secrets (checked on the first
     * one; an empty store accepts any key).
     */
    private async isMatchingDataKey(dataKey: Uint8Array): Promise<boolean> {
        const [first] = await this.deps.db.listSecrets();
        if (first === undefined) {
            return true;
        }
        try {
            await openEntry(
                dataKey,
                { name: first.name, format: first.format, approval: first.approval },
                first,
            );
            return true;
        } catch {
            return false;
        }
    }

    /** @returns The method recorded in the database / on disk, or `null` before initialization. */
    private async recordedMethod(keys: readonly StoredKey[]): Promise<string | null> {
        if (this.state.kind === "unlocked") {
            return this.state.method;
        }
        const hostRow = keys.find((key) => key.wrap === "host");
        if (hostRow !== undefined) {
            return String(hostRow.kdfParams?.method ?? "unknown");
        }
        const passphraseRow = keys.find((key) => key.wrap === "passphrase");
        if (passphraseRow !== undefined) {
            return String(passphraseRow.kdfParams?.cache ?? "unknown");
        }
        return (await this.deps.keyFile.get()) === null ? null : this.deps.keyFile.id;
    }

    /** @returns The host sealer recorded in `row`, if known. */
    private hostSealerById(row: StoredKey): HostSealer | undefined {
        const method = row.kdfParams?.method as HostSealerId | undefined;
        return this.deps.hostSealers.find((sealer) => sealer.id === method);
    }

    /** @returns The reboot cache recorded in a passphrase row, if known. */
    private rebootCacheById(row: StoredKey): DekCache | undefined {
        const cacheId = row.kdfParams?.cache as DekCacheId | undefined;
        return this.deps.rebootCaches.find((cache) => cache.id === cacheId);
    }

    /** @returns A locked-reason for a store whose wraps don't fit the configured mode. */
    private mismatchReason(
        mode: UnlockMode,
        hostRow: StoredKey | undefined,
        keyFileKey: Uint8Array | null,
        passphraseRow?: StoredKey,
    ): string {
        const existing = [
            hostRow === undefined ? null : `host wrap (${String(hostRow.kdfParams?.method)})`,
            passphraseRow === undefined ? null : "passphrase wrap",
            keyFileKey === null ? null : "key file",
        ].filter((entry) => entry !== null);
        if (existing.length > 0) {
            return `the store is protected by ${existing.join(" and ")}, not by mode "${mode}" — run "familiar secrets rewrap" to switch`;
        }
        return `no unlock wrap exists for this store — run "familiar secrets recover" with a recovery key`;
    }

    /** @throws UnlockThrottledError when the failure delay hasn't passed. */
    private assertAttemptAllowed(): void {
        const now = this.now();
        if (now < this.nextAttemptAt) {
            throw new UnlockThrottledError(this.nextAttemptAt - now);
        }
    }

    /** Count a failed attempt and push the next allowed attempt out (1 s · 2ⁿ, max 5 min). */
    private registerFailure(): void {
        this.failedAttempts++;
        const delay = Math.min(
            FIRST_FAILURE_DELAY_MS * 2 ** (this.failedAttempts - 1),
            MAX_FAILURE_DELAY_MS,
        );
        this.nextAttemptAt = this.now() + delay;
        this.deps.log.warn(
            `secret store: failed unlock attempt #${this.failedAttempts}, next attempt in ${delay / 1000} s`,
        );
    }

    /** @returns The current time in ms. */
    private now(): number {
        return this.deps.now?.() ?? Date.now();
    }

    /** Switch to unlocked and release waiters. */
    private setUnlocked(dataKey: Uint8Array, method: string): void {
        this.state = { kind: "unlocked", dataKey, method };
        const waiters = this.unlockWaiters;
        this.unlockWaiters = [];
        for (const resolve of waiters) {
            resolve();
        }
    }

    /** Switch to locked and log why. */
    private setLocked(reason: string, isAwaitingPassphrase: boolean): void {
        this.state = { kind: "locked", reason, isAwaitingPassphrase };
        this.deps.log.warn(`secret store locked: ${reason}`);
    }
}
