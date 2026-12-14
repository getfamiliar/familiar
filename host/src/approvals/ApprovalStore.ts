import type { ApprovalOriginType, ApprovalStatus, PostgresConnection } from "@getfamiliar/shared";

/** One row of the `approvals` table, camelCased. Times are UTC ISO-8601. */
export interface ApprovalRow {
    readonly id: string;
    readonly hash: string;
    readonly originType: ApprovalOriginType;
    readonly originId: string;
    readonly originTopic: string;
    readonly tool: string;
    readonly args: Record<string, unknown>;
    readonly summary: string | null;
    readonly status: ApprovalStatus;
    readonly feedback: string | null;
    readonly channel: string | null;
    readonly messageRef: string | null;
    readonly waitingAgentrunId: string | null;
    readonly waitingToolCallId: string | null;
    readonly createdAt: string;
    readonly expiresAt: string;
    readonly preparedAt: string | null;
    readonly deliveredAt: string | null;
    readonly decidedAt: string | null;
    readonly decidedBy: string | null;
    readonly decidedVia: string | null;
}

/** Input of {@link ApprovalStore.create}. */
export interface NewApproval {
    readonly id: string;
    readonly hash: string;
    readonly originType: ApprovalOriginType;
    readonly originId: string;
    readonly originTopic: string;
    readonly tool: string;
    readonly args: Record<string, unknown>;
    readonly channel: string | null;
    /** The parked run; null for plugin approvals without a run. */
    readonly waitingAgentrunId: string | null;
    /** The parked tool call; null for plugin approvals (no container wake-up). */
    readonly waitingToolCallId: string | null;
    /** UTC ISO-8601 deadline. */
    readonly expiresAt: string;
}

/** A terminal decision written by {@link ApprovalStore.decide}. */
export interface ApprovalDecisionWrite {
    readonly status: "allowed" | "denied" | "expired" | "superseded";
    readonly feedback: string | null;
    readonly decidedBy: string;
    /** Channel / surface the decision came through (`telegram`, `web-ui`, `system`, …). */
    readonly decidedVia: string;
}

/** Raw row as `pg` returns it. */
interface RawRow {
    id: string;
    hash: string;
    origin_type: ApprovalOriginType;
    origin_id: string;
    origin_topic: string;
    tool: string;
    args: Record<string, unknown>;
    summary: string | null;
    status: ApprovalStatus;
    feedback: string | null;
    channel: string | null;
    message_ref: string | null;
    waiting_agentrun_id: string | null;
    waiting_tool_call_id: string | null;
    created_at: Date;
    expires_at: Date;
    prepared_at: Date | null;
    delivered_at: Date | null;
    decided_at: Date | null;
    decided_by: string | null;
    decided_via: string | null;
}

/**
 * Postgres access for the `approvals` table (schema in `SCHEMA_SQL`).
 * Host-only: the agent container never touches approvals. Every status
 * transition is a guarded `UPDATE … WHERE status = <expected>` so two
 * concurrent deciders (a button click and the expiry sweep) can't both
 * win.
 */
export class ApprovalStore {
    private readonly ensureConnection: () => Promise<PostgresConnection>;

    /**
     * @param ensureConnection Opens (or returns) the host's shared postgres connection.
     */
    constructor(ensureConnection: () => Promise<PostgresConnection>) {
        this.ensureConnection = ensureConnection;
    }

    /**
     * Run one query on the shared pool.
     *
     * @param sql SQL text.
     * @param values Positional parameters.
     * @returns The mapped rows.
     */
    private async query(sql: string, values: readonly unknown[] = []): Promise<ApprovalRow[]> {
        const connection = await this.ensureConnection();
        const result = await connection.getPool().query<RawRow>(sql, [...values]);
        return result.rows.map(mapRow);
    }

    /**
     * Insert a new pending approval.
     *
     * @param approval The approval to create.
     * @returns The stored row.
     */
    async create(approval: NewApproval): Promise<ApprovalRow> {
        const [row] = await this.query(
            `INSERT INTO approvals (id, hash, origin_type, origin_id, origin_topic, tool, args, channel,
                                    waiting_agentrun_id, waiting_tool_call_id, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11)
             RETURNING *`,
            [
                approval.id,
                approval.hash,
                approval.originType,
                approval.originId,
                approval.originTopic,
                approval.tool,
                JSON.stringify(approval.args),
                approval.channel,
                approval.waitingAgentrunId,
                approval.waitingToolCallId,
                approval.expiresAt,
            ],
        );
        return row;
    }

    /**
     * @param id Approval id.
     * @returns The row, or `undefined`.
     */
    async getById(id: string): Promise<ApprovalRow | undefined> {
        const [row] = await this.query(`SELECT * FROM approvals WHERE id = $1`, [id]);
        return row;
    }

    /**
     * @param hash Approval hash.
     * @returns The newest approval with this hash, or `undefined`.
     */
    async findLatestByHash(hash: string): Promise<ApprovalRow | undefined> {
        const [row] = await this.query(
            `SELECT * FROM approvals WHERE hash = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
            [hash],
        );
        return row;
    }

    /**
     * Find the delivered request a reply on `channel` refers to.
     *
     * @param channel Chat channel id.
     * @param messageRef Channel-specific message reference.
     * @returns The newest approval with that message, or `undefined`.
     */
    async findByMessageRef(channel: string, messageRef: string): Promise<ApprovalRow | undefined> {
        const [row] = await this.query(
            `SELECT * FROM approvals WHERE channel = $1 AND message_ref = $2
             ORDER BY created_at DESC LIMIT 1`,
            [channel, messageRef],
        );
        return row;
    }

    /**
     * The chat-origin request currently shown on `channel` — delivered and
     * still pending. Chat approvals are delivered one at a time per
     * channel, so there is at most one.
     *
     * @param channel Chat channel id.
     * @returns The visible chat approval, or `undefined`.
     */
    async findVisibleChatApproval(channel: string): Promise<ApprovalRow | undefined> {
        const [row] = await this.query(
            `SELECT * FROM approvals
             WHERE channel = $1 AND origin_type = 'chat' AND status = 'pending'
               AND delivered_at IS NOT NULL
             ORDER BY delivered_at ASC LIMIT 1`,
            [channel],
        );
        return row;
    }

    /** @returns Every pending approval, oldest first. */
    async listPending(): Promise<ApprovalRow[]> {
        return this.query(
            `SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at ASC, id ASC`,
        );
    }

    /** @returns Pending approvals that are prepared but not yet delivered, oldest first. */
    async listUndelivered(): Promise<ApprovalRow[]> {
        return this.query(
            `SELECT * FROM approvals
             WHERE status = 'pending' AND prepared_at IS NOT NULL AND delivered_at IS NULL
             ORDER BY created_at ASC, id ASC`,
        );
    }

    /** @returns The number of pending approvals. */
    async countPending(): Promise<number> {
        const connection = await this.ensureConnection();
        const result = await connection
            .getPool()
            .query<{ n: string }>(`SELECT count(*) AS n FROM approvals WHERE status = 'pending'`);
        return Number(result.rows[0]?.n ?? 0);
    }

    /**
     * Point a pending approval at the run (and tool call) that waits for
     * it now — a replayed run attaching to its earlier approval.
     *
     * @param id Approval id.
     * @param agentrunId Waiting agentrun.
     * @param toolCallId Waiting tool call.
     * @returns The updated row, or `undefined` when it is no longer pending.
     */
    async attachWaiter(
        id: string,
        agentrunId: string,
        toolCallId: string,
    ): Promise<ApprovalRow | undefined> {
        const [row] = await this.query(
            `UPDATE approvals SET waiting_agentrun_id = $2, waiting_tool_call_id = $3
             WHERE id = $1 AND status = 'pending' RETURNING *`,
            [id, agentrunId, toolCallId],
        );
        return row;
    }

    /**
     * Store the summary (or none, when the summary run failed) and mark the
     * approval ready for delivery.
     *
     * @param id Approval id.
     * @param summary The summary text, or `null`.
     */
    async markPrepared(id: string, summary: string | null): Promise<void> {
        await this.query(`UPDATE approvals SET summary = $2, prepared_at = now() WHERE id = $1`, [
            id,
            summary,
        ]);
    }

    /**
     * Record the delivery of the request.
     *
     * @param id Approval id.
     * @param messageRef Channel reference of the sent message, or `null`.
     */
    async markDelivered(id: string, messageRef: string | null): Promise<void> {
        await this.query(
            `UPDATE approvals SET delivered_at = now(), message_ref = $2 WHERE id = $1`,
            [id, messageRef],
        );
    }

    /**
     * Decide a pending approval. Fires `approvals_decided` (trigger).
     *
     * @param id Approval id.
     * @param decision The terminal status and who decided.
     * @returns The decided row, or `undefined` when it was no longer pending.
     */
    async decide(id: string, decision: ApprovalDecisionWrite): Promise<ApprovalRow | undefined> {
        const [row] = await this.query(
            `UPDATE approvals
             SET status = $2, feedback = $3, decided_by = $4, decided_via = $5, decided_at = now()
             WHERE id = $1 AND status = 'pending' RETURNING *`,
            [id, decision.status, decision.feedback, decision.decidedBy, decision.decidedVia],
        );
        return row;
    }

    /**
     * Use up an allowed approval right before its execution, so it runs
     * exactly once.
     *
     * @param id Approval id.
     * @returns The consumed row, or `undefined` when it was not `allowed`.
     */
    async consume(id: string): Promise<ApprovalRow | undefined> {
        const [row] = await this.query(
            `UPDATE approvals SET status = 'consumed' WHERE id = $1 AND status = 'allowed' RETURNING *`,
            [id],
        );
        return row;
    }

    /** @returns Pending approvals whose deadline passed. */
    async listDue(): Promise<ApprovalRow[]> {
        return this.query(
            `SELECT * FROM approvals WHERE status = 'pending' AND expires_at <= now()
             ORDER BY created_at ASC`,
        );
    }

    /**
     * Pending approvals of the same origin that no live run waits for any
     * more (the waiting run settled or vanished) — candidates for
     * `superseded` once a replayed run made a different call.
     *
     * @param originId Origin event id.
     * @param exceptId Approval to keep.
     * @returns The orphaned approvals.
     */
    async listOrphans(originId: string, exceptId: string): Promise<ApprovalRow[]> {
        return this.query(
            `SELECT a.* FROM approvals a
             LEFT JOIN agentruns r ON r.id = a.waiting_agentrun_id
             WHERE a.origin_id = $1 AND a.id <> $2 AND a.status = 'pending'
               AND a.waiting_tool_call_id IS NOT NULL
               AND (r.id IS NULL OR r.state IN ('done', 'failed'))`,
            [originId, exceptId],
        );
    }

    /**
     * Add a message to the chat history of a record-only event. When
     * `isDelivered`, the row is born delivered, so chat subscriptions
     * don't send it a second time (an approval channel already showed it).
     *
     * @param eventId Event the message belongs to (its channel is the event's).
     * @param role `assistant` or `user`.
     * @param text Message text.
     * @param isDelivered Whether the channel already showed the message.
     */
    async insertChatMessage(
        eventId: string,
        role: "assistant" | "user",
        text: string,
        isDelivered: boolean,
    ): Promise<void> {
        const connection = await this.ensureConnection();
        await connection.getPool().query(
            `INSERT INTO chatmessages (event_id, role, text_content, delivered_at)
             VALUES ($1, $2, $3, CASE WHEN $4 THEN now() ELSE NULL END)`,
            [eventId, role, text, isDelivered],
        );
    }

    /**
     * @param id Agentrun id.
     * @returns The agentrun's state, or `undefined` when it doesn't exist.
     */
    async agentrunState(id: string): Promise<string | undefined> {
        const connection = await this.ensureConnection();
        const result = await connection
            .getPool()
            .query<{ state: string }>(`SELECT state FROM agentruns WHERE id = $1`, [id]);
        return result.rows[0]?.state;
    }
}

/** @returns The camelCase row. */
function mapRow(raw: RawRow): ApprovalRow {
    return {
        id: raw.id,
        hash: raw.hash,
        originType: raw.origin_type,
        originId: String(raw.origin_id),
        originTopic: raw.origin_topic,
        tool: raw.tool,
        args: raw.args ?? {},
        summary: raw.summary,
        status: raw.status,
        feedback: raw.feedback,
        channel: raw.channel,
        messageRef: raw.message_ref,
        waitingAgentrunId:
            raw.waiting_agentrun_id === null ? null : String(raw.waiting_agentrun_id),
        waitingToolCallId: raw.waiting_tool_call_id,
        createdAt: raw.created_at.toISOString(),
        expiresAt: raw.expires_at.toISOString(),
        preparedAt: raw.prepared_at?.toISOString() ?? null,
        deliveredAt: raw.delivered_at?.toISOString() ?? null,
        decidedAt: raw.decided_at?.toISOString() ?? null,
        decidedBy: raw.decided_by,
        decidedVia: raw.decided_via,
    };
}
