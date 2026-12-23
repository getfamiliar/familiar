import type { InferenceEventRow, InferenceOutcome, NewInferenceEvent } from "./InferenceEvent.js";
import type { PostgresConnection } from "./PostgresConnection.js";
import { SCHEMA_SQL } from "./Schema.js";

interface RawInferenceEventRow {
    id: string;
    provider: string;
    model: string;
    agent_run_id: string | null;
    outcome: string;
    status_code: number | null;
    error_excerpt: string | null;
    duration_ms: number | null;
    partial_output: string | null;
    occurred_at: Date;
}

/**
 * Domain client for the `inference_events` table — every upstream model
 * HTTP call AgentRunner attempted, classified into success / retryable /
 * fatal. Append-only: there is no update or delete on this table outside
 * the global retention sweep. Mirrors {@link import("./AgentRunBus.js").AgentRunBus}
 * in its constructor + Pool access pattern; does not own connection
 * lifecycle.
 */
export class InferenceEventBus {
    private readonly connection: PostgresConnection;

    constructor(connection: PostgresConnection) {
        this.connection = connection;
    }

    /**
     * Apply the bus-state schema (idempotent). Same SQL bundle every
     * other bus client installs; calling any one is sufficient on
     * daemon start.
     */
    async installSchema(): Promise<void> {
        await this.connection.getPool().query(SCHEMA_SQL);
    }

    /**
     * Insert one inference event. Fire-and-forget from AgentRunner; any
     * thrown error is the caller's responsibility to log — we don't want
     * to mask a real model error with an audit-table write error.
     */
    async add(row: NewInferenceEvent): Promise<void> {
        await this.connection.getPool().query(
            `INSERT INTO inference_events
                (provider, model, agent_run_id, outcome, status_code, error_excerpt,
                 duration_ms, partial_output)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
                row.provider,
                row.model,
                row.agentRunId ?? null,
                row.outcome,
                row.statusCode ?? null,
                row.errorExcerpt ?? null,
                row.durationMs ?? null,
                // Postgres text cannot hold NUL, which a model may emit.
                row.partialOutput?.replaceAll(String.fromCharCode(0), "") ?? null,
            ],
        );
    }

    /**
     * Fetch every inference event with `occurred_at >= since`, optionally
     * filtered to one model id. Ordered by `occurred_at DESC` so the
     * reflection tool's "last successful call" lookup is the first hit.
     */
    async listSince(since: Date, model?: string): Promise<readonly InferenceEventRow[]> {
        const pool = this.connection.getPool();
        const result =
            model === undefined
                ? await pool.query<RawInferenceEventRow>(
                      `SELECT * FROM inference_events
                       WHERE occurred_at >= $1
                       ORDER BY occurred_at DESC`,
                      [since],
                  )
                : await pool.query<RawInferenceEventRow>(
                      `SELECT * FROM inference_events
                       WHERE occurred_at >= $1 AND model = $2
                       ORDER BY occurred_at DESC`,
                      [since, model],
                  );
        return result.rows.map(mapRow);
    }

    /**
     * Fetch the aborted model calls (rows with a `partial_output`) of the
     * given agentruns, for the event / agentrun reports.
     *
     * @param agentRunIds Agentrun ids.
     * @returns Agentrun id → its aborted calls, oldest first; runs without any are absent.
     */
    async listAbortedCallsByRun(
        agentRunIds: readonly string[],
    ): Promise<ReadonlyMap<string, readonly InferenceEventRow[]>> {
        const byRun = new Map<string, InferenceEventRow[]>();
        if (agentRunIds.length === 0) {
            return byRun;
        }
        const result = await this.connection.getPool().query<RawInferenceEventRow>(
            `SELECT * FROM inference_events
             WHERE agent_run_id = ANY($1::bigint[]) AND partial_output IS NOT NULL
             ORDER BY id`,
            [agentRunIds],
        );
        for (const row of result.rows.map(mapRow)) {
            const runId = String(row.agentRunId);
            byRun.set(runId, [...(byRun.get(runId) ?? []), row]);
        }
        return byRun;
    }

    /**
     * Delete rows older than `cutoff`. Returns the number of rows
     * removed. Run from the same retention pass that prunes daemon log
     * files so the two retention policies stay aligned with
     * `core.logRetentionDays`.
     */
    async pruneBefore(cutoff: Date): Promise<number> {
        const result = await this.connection
            .getPool()
            .query(`DELETE FROM inference_events WHERE occurred_at < $1`, [cutoff]);
        return result.rowCount ?? 0;
    }
}

function mapRow(raw: RawInferenceEventRow): InferenceEventRow {
    return {
        id: raw.id,
        provider: raw.provider,
        model: raw.model,
        agentRunId: raw.agent_run_id,
        outcome: raw.outcome as InferenceOutcome,
        statusCode: raw.status_code,
        errorExcerpt: raw.error_excerpt,
        durationMs: raw.duration_ms,
        partialOutput: raw.partial_output,
        occurredAt: raw.occurred_at,
    };
}
