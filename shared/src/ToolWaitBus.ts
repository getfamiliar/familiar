import { randomUUID } from "node:crypto";
import type { PostgresConnection } from "./PostgresConnection.js";

/** One persisted tool wait (`tool_waits`). */
export interface ToolWaitRow {
    readonly id: string;
    readonly agentrunId: string;
    readonly toolCallId: string;
    /** Agent-facing key of the suspended tool. */
    readonly tool: string;
    readonly state: "pending" | "settled";
    readonly createdAt: string;
    readonly settledAt: string | null;
}

/** Input to {@link ToolWaitBus.create}. */
export interface NewToolWait {
    readonly agentrunId: string;
    readonly toolCallId: string;
    readonly tool: string;
}

/** Raw row shape returned by SELECT. */
interface RawRow {
    id: string;
    agentrun_id: string;
    tool_call_id: string;
    tool: string;
    state: "pending" | "settled";
    created_at: Date;
    settled_at: Date | null;
}

/**
 * Domain client for `tool_waits`: the persisted waits of suspended host
 * tool calls (see `ToolSuspend.ts`). The host creates a row when a tool
 * suspends and settles it when the tool can answer; the settle UPDATE
 * NOTIFYs `tool_waits_settled`, which wakes the parked run.
 */
export class ToolWaitBus {
    private readonly connection: PostgresConnection;

    /** @param connection The bus-state database. */
    constructor(connection: PostgresConnection) {
        this.connection = connection;
    }

    /**
     * Persist a new pending wait.
     *
     * @param wait The suspended call.
     * @returns The new row.
     */
    async create(wait: NewToolWait): Promise<ToolWaitRow> {
        const result = await this.connection.getPool().query<RawRow>(
            `INSERT INTO tool_waits (id, agentrun_id, tool_call_id, tool)
             VALUES ($1, $2, $3, $4)
             RETURNING *`,
            [randomUUID(), wait.agentrunId, wait.toolCallId, wait.tool],
        );
        return mapRow(result.rows[0]);
    }

    /**
     * Settle a pending wait (fires the wake-up NOTIFY).
     *
     * @param waitId The wait.
     * @returns Whether it was pending.
     */
    async settle(waitId: string): Promise<boolean> {
        const result = await this.connection.getPool().query(
            `UPDATE tool_waits SET state = 'settled', settled_at = now()
                 WHERE id = $1 AND state = 'pending'`,
            [waitId],
        );
        return (result.rowCount ?? 0) > 0;
    }

    /**
     * @param waitId The wait.
     * @returns The row, or `undefined` when unknown.
     */
    async get(waitId: string): Promise<ToolWaitRow | undefined> {
        const result = await this.connection
            .getPool()
            .query<RawRow>(`SELECT * FROM tool_waits WHERE id = $1`, [waitId]);
        const row = result.rows[0];
        return row === undefined ? undefined : mapRow(row);
    }
}

/** Convert a snake_case raw row into the camelCase domain shape. */
function mapRow(raw: RawRow): ToolWaitRow {
    return {
        id: raw.id,
        agentrunId: String(raw.agentrun_id),
        toolCallId: raw.tool_call_id,
        tool: raw.tool,
        state: raw.state,
        createdAt: raw.created_at.toISOString(),
        settledAt: raw.settled_at === null ? null : raw.settled_at.toISOString(),
    };
}
