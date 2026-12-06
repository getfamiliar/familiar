/**
 * The two shapes an unlock method takes.
 *
 * - A {@link HostSealer} turns the data key into a machine-bound blob
 *   (stored as the `host` row of `secret_keys`) and back. Used by mode
 *   `auto` (systemd-creds with TPM or host key).
 * - A {@link DekCache} keeps the raw data key somewhere outside the
 *   database: the key file (`auto` fallback, `none`), or — for mode
 *   `reboot` — the kernel keyring, a tmpfs file or process RAM.
 */

/** Ids of the {@link HostSealer}s, stored in the `host` row's `kdf_params.method`. */
export type HostSealerId = "systemd-creds-tpm2" | "systemd-creds-host";

/** Ids of the {@link DekCache}s. */
export type DekCacheId = "keyfile" | "keyring" | "runtime-file" | "memory";

/** Plain-language description per unlock method, for status output to the user and the agent. */
const UNLOCK_METHOD_DESCRIPTIONS: Readonly<Record<HostSealerId | DekCacheId, string>> = {
    "systemd-creds-tpm2": "TPM 2.0 via systemd-creds (key bound to this machine's TPM)",
    "systemd-creds-host": "systemd host key via systemd-creds (no TPM; the host key lies on disk)",
    keyfile: "key file config/secrets.key (plain file on disk)",
    keyring: "kernel keyring cache (passphrase needed after a system restart)",
    "runtime-file": "tmpfs file in $XDG_RUNTIME_DIR (passphrase needed after a system restart)",
    memory: "process RAM only (passphrase needed after every daemon start)",
};

/**
 * @param method A recorded unlock method id (`VaultStatus.method`), or `null` before initialization.
 * @returns What the method means in plain language; an unknown id verbatim.
 */
export function describeUnlockMethod(method: string | null): string {
    if (method === null) {
        return "not initialized yet";
    }
    return Object.hasOwn(UNLOCK_METHOD_DESCRIPTIONS, method)
        ? UNLOCK_METHOD_DESCRIPTIONS[method as HostSealerId | DekCacheId]
        : method;
}

/** Seals the data key to this machine. */
export interface HostSealer {
    readonly id: HostSealerId;
    /**
     * Trial run: seal and unseal random bytes and compare. Never throws.
     *
     * @returns Whether the method works on this machine.
     */
    probe(): Promise<boolean>;
    /** @returns The sealed blob. */
    seal(dataKey: Uint8Array): Promise<Uint8Array>;
    /**
     * @returns The data key.
     * @throws Error when the blob can't be unsealed here (other machine, TPM reset, …).
     */
    unseal(blob: Uint8Array): Promise<Uint8Array>;
}

/** Keeps the raw data key outside the database. */
export interface DekCache {
    readonly id: DekCacheId;
    /** Human-readable location for status output and log lines. */
    readonly location: string;
    /**
     * Trial run: put, get and compare random bytes, then clear. Never
     * throws; must not touch a stored data key.
     *
     * @returns Whether the method works here.
     */
    probe(): Promise<boolean>;
    /** Store the data key, replacing any previous one. */
    put(dataKey: Uint8Array): Promise<void>;
    /** @returns The stored data key, or `null` when there is none. */
    get(): Promise<Uint8Array | null>;
    /** Remove the stored data key. No-op when there is none. */
    clear(): Promise<void>;
}
