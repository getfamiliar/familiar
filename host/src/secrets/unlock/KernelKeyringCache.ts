import { randomBytes } from "node:crypto";
import type { DekCache } from "./DekMethods.js";
import { runCommand } from "./RunCommand.js";

/**
 * Keeps the data key in the user's kernel keyring (`@u`) via the
 * `keyctl` binary (package `keyutils`). The keyring survives service
 * restarts but not a reboot, which is exactly mode `reboot`'s contract.
 * The key travels over stdin/stdout, base64-encoded.
 */
export class KernelKeyringCache implements DekCache {
    readonly id = "keyring" as const;
    readonly location: string;
    private readonly description: string;

    /** @param instanceId Distinguishes several familiar installations of the same user. */
    constructor(instanceId: string) {
        this.description = `familiar-dek-${instanceId}`;
        this.location = `kernel keyring @u, key "${this.description}"`;
    }

    async probe(): Promise<boolean> {
        const description = `${this.description}-probe`;
        try {
            const sample = randomBytes(32);
            if (!(await addKey(description, sample))) {
                return false;
            }
            const readBack = await readKey(description);
            return readBack !== null && Buffer.from(readBack).equals(sample);
        } catch {
            return false;
        } finally {
            await unlinkKey(description);
        }
    }

    async put(dataKey: Uint8Array): Promise<void> {
        if (!(await addKey(this.description, Buffer.from(dataKey)))) {
            throw new Error(`keyctl could not store the data key in ${this.location}.`);
        }
    }

    async get(): Promise<Uint8Array | null> {
        return readKey(this.description);
    }

    async clear(): Promise<void> {
        await unlinkKey(this.description);
    }
}

/** @returns Whether `keyctl padd` stored `bytes` under `description` (replacing an existing key). */
async function addKey(description: string, bytes: Buffer): Promise<boolean> {
    const result = await runCommand(
        "keyctl",
        ["padd", "user", description, "@u"],
        Buffer.from(bytes.toString("base64"), "utf8"),
    );
    return result.code === 0;
}

/** @returns The key id of `description` in `@u`, or `null`. */
async function findKey(description: string): Promise<string | null> {
    const result = await runCommand("keyctl", ["search", "@u", "user", description]);
    if (result.code !== 0) {
        return null;
    }
    const id = result.stdout.toString("utf8").trim();
    return id === "" ? null : id;
}

/** @returns The decoded key bytes, or `null` when the key doesn't exist. */
async function readKey(description: string): Promise<Uint8Array | null> {
    const id = await findKey(description);
    if (id === null) {
        return null;
    }
    const result = await runCommand("keyctl", ["pipe", id]);
    if (result.code !== 0) {
        return null;
    }
    const bytes = Buffer.from(result.stdout.toString("utf8").trim(), "base64");
    return bytes.length === 0 ? null : new Uint8Array(bytes);
}

/** Remove `description` from `@u`; no-op when missing or when `keyctl` is absent. */
async function unlinkKey(description: string): Promise<void> {
    const id = await findKey(description);
    if (id !== null) {
        await runCommand("keyctl", ["unlink", id, "@u"]);
    }
}
