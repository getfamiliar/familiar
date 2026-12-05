import type { DekCache } from "./DekMethods.js";

/**
 * Last-resort `reboot` cache: the data key lives only in this process's
 * RAM, so every service start needs the passphrase again. Shared by all
 * instances in one process (the vault holds the key in RAM anyway).
 */
export class ProcessMemoryCache implements DekCache {
    readonly id = "memory" as const;
    readonly location = "process memory only";
    private dataKey: Uint8Array | null = null;

    async probe(): Promise<boolean> {
        return true;
    }

    async put(dataKey: Uint8Array): Promise<void> {
        this.dataKey = new Uint8Array(dataKey);
    }

    async get(): Promise<Uint8Array | null> {
        return this.dataKey === null ? null : new Uint8Array(this.dataKey);
    }

    async clear(): Promise<void> {
        this.dataKey?.fill(0);
        this.dataKey = null;
    }
}
