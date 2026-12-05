import type {
    AccessLogEntry,
    KeyWrite,
    NewAccessLogEntry,
    ReencryptedSecret,
    SecretStoreDb,
    SecretWrite,
    StoredKey,
    StoredSecret,
} from "./SecretStoreDb.js";

/**
 * In-memory {@link SecretStoreDb} for tests. Mirrors the postgres
 * constraints that matter: one `host` and one `passphrase` wrap at most,
 * atomic key changes and rekeys.
 */
export class MemorySecretStoreDb implements SecretStoreDb {
    readonly secrets = new Map<string, StoredSecret>();
    keys: StoredKey[] = [];
    readonly log: AccessLogEntry[] = [];

    async listSecrets(prefix?: string): Promise<StoredSecret[]> {
        return [...this.secrets.values()]
            .filter((secret) => secret.name.startsWith(prefix ?? ""))
            .sort((left, right) => left.name.localeCompare(right.name));
    }

    async getSecret(name: string): Promise<StoredSecret | undefined> {
        return this.secrets.get(name);
    }

    async putSecret(secret: SecretWrite): Promise<void> {
        const now = new Date();
        const existing = this.secrets.get(secret.name);
        this.secrets.set(secret.name, {
            ...secret,
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
        });
    }

    async deleteSecret(name: string): Promise<boolean> {
        return this.secrets.delete(name);
    }

    async countSecrets(): Promise<number> {
        return this.secrets.size;
    }

    async listKeys(): Promise<StoredKey[]> {
        return [...this.keys];
    }

    async applyKeyChanges(changes: {
        readonly deleteIds: readonly string[];
        readonly insert: readonly KeyWrite[];
    }): Promise<void> {
        const next = this.keys.filter((key) => !changes.deleteIds.includes(key.id));
        for (const key of changes.insert) {
            next.push({ ...key, createdAt: new Date() });
        }
        assertOneUnlockWrapPerKind(next);
        this.keys = next;
    }

    async rekey(secrets: readonly ReencryptedSecret[], keys: readonly KeyWrite[]): Promise<void> {
        if (
            secrets.length !== this.secrets.size ||
            secrets.some((secret) => !this.secrets.has(secret.name))
        ) {
            throw new Error(
                "rekey aborted: the set of secrets changed while re-encrypting — run it again.",
            );
        }
        const nextKeys = keys.map((key) => ({ ...key, createdAt: new Date() }));
        assertOneUnlockWrapPerKind(nextKeys);
        for (const secret of secrets) {
            const existing = this.secrets.get(secret.name);
            if (existing !== undefined) {
                this.secrets.set(secret.name, {
                    ...existing,
                    nonce: secret.nonce,
                    ciphertext: secret.ciphertext,
                    updatedAt: new Date(),
                });
            }
        }
        this.keys = nextKeys;
    }

    async appendAccessLog(entry: NewAccessLogEntry): Promise<void> {
        this.log.push({ ...entry, id: this.log.length + 1, at: new Date() });
    }

    async listAccessLog(options: {
        readonly name?: string;
        readonly limit: number;
    }): Promise<AccessLogEntry[]> {
        return this.log
            .filter((entry) => options.name === undefined || entry.name === options.name)
            .reverse()
            .slice(0, options.limit);
    }

    async pruneAccessLog(cutoff: Date): Promise<number> {
        const kept = this.log.filter((entry) => entry.at >= cutoff);
        const removed = this.log.length - kept.length;
        this.log.splice(0, this.log.length, ...kept);
        return removed;
    }
}

/**
 * Mirror of the `secret_keys_one_unlock` unique index.
 *
 * @throws Error when two `host` or two `passphrase` wraps would exist.
 */
function assertOneUnlockWrapPerKind(keys: readonly StoredKey[]): void {
    for (const kind of ["host", "passphrase"] as const) {
        if (keys.filter((key) => key.wrap === kind).length > 1) {
            throw new Error(
                `duplicate key value violates unique constraint "secret_keys_one_unlock" (${kind})`,
            );
        }
    }
}
