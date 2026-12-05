import type { PostgresConnection, SecretApproval } from "@getfamiliar/shared";

/** `secret_keys.wrap`: how a row protects the data key. */
export type WrapKind = "host" | "passphrase" | "recovery";

/** One `secrets` row. */
export interface StoredSecret {
    readonly name: string;
    readonly approval: SecretApproval;
    readonly label: string | null;
    readonly format: number;
    readonly nonce: Uint8Array;
    readonly ciphertext: Uint8Array;
    readonly createdAt: Date;
    readonly updatedAt: Date;
}

/** Columns written by {@link SecretStoreDb.putSecret}; timestamps are set by the store. */
export type SecretWrite = Omit<StoredSecret, "createdAt" | "updatedAt">;

/** One `secret_keys` row. */
export interface StoredKey {
    readonly id: string;
    readonly wrap: WrapKind;
    readonly label: string | null;
    readonly wrappedDek: Uint8Array;
    readonly kdfParams: Record<string, unknown> | null;
    readonly createdAt: Date;
}

/** Columns written by {@link SecretStoreDb.applyKeyChanges}. */
export type KeyWrite = Omit<StoredKey, "createdAt">;

/** `secret_access_log.action`. */
export type SecretAccessAction = "get" | "set" | "delete" | "denied";

/** One access-log entry to append. Never carries values. */
export interface NewAccessLogEntry {
    readonly name: string;
    readonly action: SecretAccessAction;
    readonly actor: string;
    readonly detail?: string;
}

/** One `secret_access_log` row. */
export interface AccessLogEntry extends NewAccessLogEntry {
    readonly id: number;
    readonly at: Date;
}

/** Re-encrypted ciphertext of one secret during a rekey. */
export interface ReencryptedSecret {
    readonly name: string;
    readonly nonce: Uint8Array;
    readonly ciphertext: Uint8Array;
}

/**
 * Persistence of the secret store (`secrets`, `secret_keys`,
 * `secret_access_log`). Stores bytes only; all cryptography happens in
 * the vault / provider above it.
 */
export interface SecretStoreDb {
    /** @returns All secrets whose name starts with `prefix` (all when omitted), ordered by name. */
    listSecrets(prefix?: string): Promise<StoredSecret[]>;
    /** @returns One secret, or `undefined`. */
    getSecret(name: string): Promise<StoredSecret | undefined>;
    /** Insert or replace one secret (`updated_at` = now). */
    putSecret(secret: SecretWrite): Promise<void>;
    /** @returns Whether a row was deleted. */
    deleteSecret(name: string): Promise<boolean>;
    /** @returns Number of rows in `secrets`. */
    countSecrets(): Promise<number>;
    /** @returns All `secret_keys` rows, oldest first. */
    listKeys(): Promise<StoredKey[]>;
    /**
     * Delete and insert `secret_keys` rows in one transaction (deletes
     * first, so a wrap can be replaced despite the one-per-kind index).
     */
    applyKeyChanges(changes: {
        readonly deleteIds: readonly string[];
        readonly insert: readonly KeyWrite[];
    }): Promise<void>;
    /**
     * Rekey in one transaction: overwrite every secret's nonce and
     * ciphertext, delete every `secret_keys` row, insert `keys`.
     *
     * @throws Error when `secrets` doesn't cover exactly the stored rows.
     */
    rekey(secrets: readonly ReencryptedSecret[], keys: readonly KeyWrite[]): Promise<void>;
    /** Append one access-log entry. */
    appendAccessLog(entry: NewAccessLogEntry): Promise<void>;
    /** @returns The newest `limit` entries (optionally of one secret), newest first. */
    listAccessLog(options: {
        readonly name?: string;
        readonly limit: number;
    }): Promise<AccessLogEntry[]>;
    /** @returns Number of access-log entries older than `cutoff` that were deleted. */
    pruneAccessLog(cutoff: Date): Promise<number>;
}

/** Raw `secrets` row as returned by `pg`. */
interface RawSecretRow {
    name: string;
    approval: SecretApproval;
    label: string | null;
    format: number;
    nonce: Buffer;
    ciphertext: Buffer;
    created_at: Date;
    updated_at: Date;
}

/** Raw `secret_keys` row as returned by `pg`. */
interface RawKeyRow {
    id: string;
    wrap: WrapKind;
    label: string | null;
    wrapped_dek: Buffer;
    kdf_params: Record<string, unknown> | null;
    created_at: Date;
}

/** Raw `secret_access_log` row as returned by `pg`. */
interface RawLogRow {
    id: string;
    at: Date;
    name: string;
    action: SecretAccessAction;
    actor: string;
    detail: string | null;
}

/** @returns A `Uint8Array` view copy of a pg `Buffer`. */
function toBytes(buffer: Buffer): Uint8Array {
    return new Uint8Array(buffer);
}

/** @returns A `Buffer` for a pg parameter. */
function toBuffer(bytes: Uint8Array): Buffer {
    return Buffer.from(bytes);
}

/** @returns The row mapped to {@link StoredSecret}. */
function toSecret(row: RawSecretRow): StoredSecret {
    return {
        name: row.name,
        approval: row.approval,
        label: row.label,
        format: row.format,
        nonce: toBytes(row.nonce),
        ciphertext: toBytes(row.ciphertext),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}

/** @returns The row mapped to {@link StoredKey}. */
function toKey(row: RawKeyRow): StoredKey {
    return {
        id: row.id,
        wrap: row.wrap,
        label: row.label,
        wrappedDek: toBytes(row.wrapped_dek),
        kdfParams: row.kdf_params,
        createdAt: row.created_at,
    };
}

/** @returns `text` with LIKE wildcards escaped, for a prefix match. */
function escapeLike(text: string): string {
    return text.replace(/[\\%_]/g, "\\$&");
}

const SECRET_COLUMNS = "name, approval, label, format, nonce, ciphertext, created_at, updated_at";
const KEY_COLUMNS = "id, wrap, label, wrapped_dek, kdf_params, created_at";

/** {@link SecretStoreDb} on the bus-state postgres. */
export class PostgresSecretStoreDb implements SecretStoreDb {
    private readonly connect: () => Promise<PostgresConnection>;

    /** @param connect Returns the (shared) connection; called per operation. */
    constructor(connect: () => Promise<PostgresConnection>) {
        this.connect = connect;
    }

    async listSecrets(prefix?: string): Promise<StoredSecret[]> {
        const pool = (await this.connect()).getPool();
        const result = await pool.query<RawSecretRow>(
            `SELECT ${SECRET_COLUMNS} FROM secrets WHERE name LIKE $1 ESCAPE '\\' ORDER BY name`,
            [`${escapeLike(prefix ?? "")}%`],
        );
        return result.rows.map(toSecret);
    }

    async getSecret(name: string): Promise<StoredSecret | undefined> {
        const pool = (await this.connect()).getPool();
        const result = await pool.query<RawSecretRow>(
            `SELECT ${SECRET_COLUMNS} FROM secrets WHERE name = $1`,
            [name],
        );
        const row = result.rows[0];
        return row === undefined ? undefined : toSecret(row);
    }

    async putSecret(secret: SecretWrite): Promise<void> {
        const pool = (await this.connect()).getPool();
        await pool.query(
            `INSERT INTO secrets (name, approval, label, format, nonce, ciphertext)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (name) DO UPDATE SET
               approval = EXCLUDED.approval, label = EXCLUDED.label, format = EXCLUDED.format,
               nonce = EXCLUDED.nonce, ciphertext = EXCLUDED.ciphertext, updated_at = now()`,
            [
                secret.name,
                secret.approval,
                secret.label,
                secret.format,
                toBuffer(secret.nonce),
                toBuffer(secret.ciphertext),
            ],
        );
    }

    async deleteSecret(name: string): Promise<boolean> {
        const pool = (await this.connect()).getPool();
        const result = await pool.query("DELETE FROM secrets WHERE name = $1", [name]);
        return (result.rowCount ?? 0) > 0;
    }

    async countSecrets(): Promise<number> {
        const pool = (await this.connect()).getPool();
        const result = await pool.query<{ count: string }>("SELECT count(*) AS count FROM secrets");
        return Number(result.rows[0]?.count ?? 0);
    }

    async listKeys(): Promise<StoredKey[]> {
        const pool = (await this.connect()).getPool();
        const result = await pool.query<RawKeyRow>(
            `SELECT ${KEY_COLUMNS} FROM secret_keys ORDER BY created_at, id`,
        );
        return result.rows.map(toKey);
    }

    async applyKeyChanges(changes: {
        readonly deleteIds: readonly string[];
        readonly insert: readonly KeyWrite[];
    }): Promise<void> {
        const client = await (await this.connect()).getPool().connect();
        try {
            await client.query("BEGIN");
            if (changes.deleteIds.length > 0) {
                await client.query("DELETE FROM secret_keys WHERE id = ANY($1::uuid[])", [
                    [...changes.deleteIds],
                ]);
            }
            for (const key of changes.insert) {
                await insertKey(client, key);
            }
            await client.query("COMMIT");
        } catch (error) {
            await client.query("ROLLBACK");
            throw error;
        } finally {
            client.release();
        }
    }

    async rekey(secrets: readonly ReencryptedSecret[], keys: readonly KeyWrite[]): Promise<void> {
        const client = await (await this.connect()).getPool().connect();
        try {
            await client.query("BEGIN");
            const count = await client.query<{ count: string }>(
                "SELECT count(*) AS count FROM secrets",
            );
            if (Number(count.rows[0]?.count ?? 0) !== secrets.length) {
                throw new Error(
                    "rekey aborted: the set of secrets changed while re-encrypting — run it again.",
                );
            }
            for (const secret of secrets) {
                const updated = await client.query(
                    "UPDATE secrets SET nonce = $2, ciphertext = $3, updated_at = now() WHERE name = $1",
                    [secret.name, toBuffer(secret.nonce), toBuffer(secret.ciphertext)],
                );
                if (updated.rowCount !== 1) {
                    throw new Error(
                        `rekey aborted: secret "${secret.name}" disappeared — run it again.`,
                    );
                }
            }
            await client.query("DELETE FROM secret_keys");
            for (const key of keys) {
                await insertKey(client, key);
            }
            await client.query("COMMIT");
        } catch (error) {
            await client.query("ROLLBACK");
            throw error;
        } finally {
            client.release();
        }
    }

    async appendAccessLog(entry: NewAccessLogEntry): Promise<void> {
        const pool = (await this.connect()).getPool();
        await pool.query(
            "INSERT INTO secret_access_log (name, action, actor, detail) VALUES ($1, $2, $3, $4)",
            [entry.name, entry.action, entry.actor, entry.detail ?? null],
        );
    }

    async listAccessLog(options: {
        readonly name?: string;
        readonly limit: number;
    }): Promise<AccessLogEntry[]> {
        const pool = (await this.connect()).getPool();
        const result =
            options.name === undefined
                ? await pool.query<RawLogRow>(
                      "SELECT id, at, name, action, actor, detail FROM secret_access_log ORDER BY id DESC LIMIT $1",
                      [options.limit],
                  )
                : await pool.query<RawLogRow>(
                      "SELECT id, at, name, action, actor, detail FROM secret_access_log WHERE name = $1 ORDER BY id DESC LIMIT $2",
                      [options.name, options.limit],
                  );
        return result.rows.map((row) => ({
            id: Number(row.id),
            at: row.at,
            name: row.name,
            action: row.action,
            actor: row.actor,
            ...(row.detail === null ? {} : { detail: row.detail }),
        }));
    }

    async pruneAccessLog(cutoff: Date): Promise<number> {
        const pool = (await this.connect()).getPool();
        const result = await pool.query("DELETE FROM secret_access_log WHERE at < $1", [cutoff]);
        return result.rowCount ?? 0;
    }
}

/** Insert one `secret_keys` row on a transaction client. */
async function insertKey(
    client: { query(text: string, values: unknown[]): Promise<unknown> },
    key: KeyWrite,
): Promise<void> {
    await client.query(
        "INSERT INTO secret_keys (id, wrap, label, wrapped_dek, kdf_params) VALUES ($1, $2, $3, $4, $5)",
        [
            key.id,
            key.wrap,
            key.label,
            toBuffer(key.wrappedDek),
            key.kdfParams === null ? null : JSON.stringify(key.kdfParams),
        ],
    );
}
