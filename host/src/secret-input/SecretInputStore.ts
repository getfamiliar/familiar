import type { PostgresConnection, SecretInputStatus, SecretInputView } from "@getfamiliar/shared";

/** One row of `secret_input_requests`, camelCased. Times are UTC ISO-8601. Never holds a value. */
export interface SecretInputRow {
    readonly id: string;
    readonly waitId: string | null;
    readonly originEventId: string;
    readonly agentrunId: string | null;
    readonly secretName: string;
    readonly title: string;
    readonly description: string | null;
    readonly pattern: string | null;
    readonly isOverwrite: boolean;
    readonly isOneTime: boolean;
    readonly channel: string;
    readonly messageRef: string | null;
    readonly status: SecretInputStatus;
    readonly applyReport: string | null;
    readonly createdAt: string;
    readonly expiresAt: string;
    readonly settledAt: string | null;
    readonly settledBy: string | null;
}

/** Input of {@link SecretInputStore.create}. */
export interface NewSecretInput {
    readonly id: string;
    readonly waitId: string | null;
    readonly originEventId: string;
    readonly agentrunId: string | null;
    readonly secretName: string;
    readonly title: string;
    readonly description: string | null;
    readonly pattern: string | null;
    readonly isOverwrite: boolean;
    readonly isOneTime?: boolean;
    readonly channel: string;
    /** UTC ISO-8601 deadline. */
    readonly expiresAt: string;
}

/** Raw row as `pg` returns it. */
interface RawRow {
    id: string;
    wait_id: string | null;
    origin_event_id: string;
    agentrun_id: string | null;
    secret_name: string;
    title: string;
    description: string | null;
    pattern: string | null;
    is_overwrite: boolean;
    is_one_time: boolean | null;
    channel: string;
    message_ref: string | null;
    status: SecretInputStatus;
    apply_report: string | null;
    created_at: Date;
    expires_at: Date;
    settled_at: Date | null;
    settled_by: string | null;
}

/**
 * Postgres access for `secret_input_requests` (schema in `SCHEMA_SQL`).
 * Status changes away from `pending` are guarded (`WHERE status =
 * 'pending'`), so concurrent submit / cancel / expiry settle a request
 * exactly once.
 */
export class SecretInputStore {
    private readonly connect: () => Promise<PostgresConnection>;

    /** @param connect Opens (or reuses) the host's database connection. */
    constructor(connect: () => Promise<PostgresConnection>) {
        this.connect = connect;
    }

    /**
     * Insert a new pending request.
     *
     * @returns The stored row.
     */
    async create(input: NewSecretInput): Promise<SecretInputRow> {
        const rows = await this.query(
            `INSERT INTO secret_input_requests
               (id, wait_id, origin_event_id, agentrun_id, secret_name, title, description,
                pattern, is_overwrite, channel, expires_at, is_one_time)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
             RETURNING *`,
            [
                input.id,
                input.waitId,
                input.originEventId,
                input.agentrunId,
                input.secretName,
                input.title,
                input.description,
                input.pattern,
                input.isOverwrite,
                input.channel,
                input.expiresAt,
                input.isOneTime === true,
            ],
        );
        return mapRow(rows[0]);
    }

    /** @returns The request, or `undefined`. */
    async get(id: string): Promise<SecretInputRow | undefined> {
        const rows = await this.query(`SELECT * FROM secret_input_requests WHERE id = $1`, [id]);
        return rows[0] === undefined ? undefined : mapRow(rows[0]);
    }

    /** @returns The request a parked tool call waits on, or `undefined`. */
    async getByWaitId(waitId: string): Promise<SecretInputRow | undefined> {
        const rows = await this.query(`SELECT * FROM secret_input_requests WHERE wait_id = $1`, [
            waitId,
        ]);
        return rows[0] === undefined ? undefined : mapRow(rows[0]);
    }

    /**
     * @param channel Chat channel id, or `null` for every channel.
     * @returns Pending requests, oldest first.
     */
    async listPending(channel: string | null): Promise<SecretInputRow[]> {
        const rows =
            channel === null
                ? await this.query(
                      `SELECT * FROM secret_input_requests WHERE status = 'pending'
                       ORDER BY created_at ASC, id ASC`,
                  )
                : await this.query(
                      `SELECT * FROM secret_input_requests WHERE status = 'pending' AND channel = $1
                       ORDER BY created_at ASC, id ASC`,
                      [channel],
                  );
        return rows.map(mapRow);
    }

    /**
     * @param originEventId The event of the asking run.
     * @param secretName The requested secret.
     * @returns Pending requests for the same secret from the same event (a replayed run).
     */
    async listPendingForSecret(
        originEventId: string,
        secretName: string,
    ): Promise<SecretInputRow[]> {
        const rows = await this.query(
            `SELECT * FROM secret_input_requests
             WHERE status = 'pending' AND origin_event_id = $1 AND secret_name = $2`,
            [originEventId, secretName],
        );
        return rows.map(mapRow);
    }

    /** @returns Pending requests past their deadline. */
    async listDue(): Promise<SecretInputRow[]> {
        const rows = await this.query(
            `SELECT * FROM secret_input_requests WHERE status = 'pending' AND expires_at <= now()`,
        );
        return rows.map(mapRow);
    }

    /** Remember where a request was shown. */
    async setMessageRef(id: string, messageRef: string | null): Promise<void> {
        await this.query(`UPDATE secret_input_requests SET message_ref = $2 WHERE id = $1`, [
            id,
            messageRef,
        ]);
    }

    /** Store the report of the reload that applied the new secret. */
    async setApplyReport(id: string, report: string): Promise<void> {
        await this.query(`UPDATE secret_input_requests SET apply_report = $2 WHERE id = $1`, [
            id,
            report,
        ]);
    }

    /**
     * Move a pending request to a terminal status.
     *
     * @returns The settled row, or `undefined` when it was no longer pending.
     */
    async settle(
        id: string,
        status: Exclude<SecretInputStatus, "pending">,
        settledBy: string,
    ): Promise<SecretInputRow | undefined> {
        const rows = await this.query(
            `UPDATE secret_input_requests
             SET status = $2, settled_at = now(), settled_by = $3
             WHERE id = $1 AND status = 'pending'
             RETURNING *`,
            [id, status, settledBy],
        );
        return rows[0] === undefined ? undefined : mapRow(rows[0]);
    }

    /** Run one statement. */
    private async query(sql: string, values?: readonly unknown[]): Promise<RawRow[]> {
        const connection = await this.connect();
        const result = await connection
            .getPool()
            .query<RawRow>(sql, values === undefined ? undefined : [...values]);
        return result.rows;
    }
}

/**
 * Project a row onto the plugin-facing view.
 *
 * @param row The stored request.
 * @returns The view (no ids of runs or waits).
 */
export function toSecretInputView(row: SecretInputRow): SecretInputView {
    return {
        id: row.id,
        secretName: row.secretName,
        title: row.title,
        description: row.description,
        pattern: row.pattern,
        isOverwrite: row.isOverwrite,
        isOneTime: row.isOneTime,
        channel: row.channel,
        status: row.status,
        createdAt: row.createdAt,
        expiresAt: row.expiresAt,
        settledBy: row.settledBy,
    };
}

/** Convert a snake_case raw row. */
function mapRow(raw: RawRow): SecretInputRow {
    return {
        id: raw.id,
        waitId: raw.wait_id,
        originEventId: String(raw.origin_event_id),
        agentrunId: raw.agentrun_id === null ? null : String(raw.agentrun_id),
        secretName: raw.secret_name,
        title: raw.title,
        description: raw.description,
        pattern: raw.pattern,
        isOverwrite: raw.is_overwrite,
        isOneTime: raw.is_one_time === true,
        channel: raw.channel,
        messageRef: raw.message_ref,
        status: raw.status,
        applyReport: raw.apply_report,
        createdAt: raw.created_at.toISOString(),
        expiresAt: raw.expires_at.toISOString(),
        settledAt: raw.settled_at === null ? null : raw.settled_at.toISOString(),
        settledBy: raw.settled_by,
    };
}
