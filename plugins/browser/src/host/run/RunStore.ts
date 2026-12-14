import type { DatabaseApi } from "@getfamiliar/shared";

/** Lifecycle of a run. */
export type RunStatus = "queued" | "running" | "succeeded" | "failed" | "superseded";

/**
 * How a run was started: by the agent, from the web UI, or as the check
 * after the user renewed the access by hand (runs up to the access gate).
 */
export type RunOrigin = "agent" | "ui" | "renewal";

/** One row of `browser.runs`. */
export interface RunRow {
    readonly id: string;
    readonly automationId: string;
    readonly origin: RunOrigin;
    readonly waitId: string | null;
    readonly eventId: string | null;
    readonly agentrunId: string | null;
    readonly status: RunStatus;
    readonly prompt: string;
    readonly result: RunResult | null;
    readonly error: string | null;
    readonly versionUsed: number | null;
    readonly healed: boolean;
    readonly createdAt: Date;
    readonly startedAt: Date | null;
    readonly finishedAt: Date | null;
}

/** What a finished run returns to its caller. */
export interface RunResult {
    /** Markdown answer for the caller. */
    readonly summary: string;
    /** Raw extract results by key. */
    readonly data?: Record<string, unknown>;
    /** Files: scratch names for agent runs, run-folder names for UI runs. */
    readonly files?: readonly {
        readonly name: string;
        readonly bytes: number;
        readonly path?: string;
    }[];
    /** Action automations: the control step's verdict. */
    readonly check?: { readonly achieved: boolean; readonly evidence: string };
    readonly healedSteps?: readonly string[];
    readonly skippedSteps?: readonly string[];
    readonly failedStep?: {
        readonly stepId: string;
        readonly intent: string;
        readonly reason: string;
        /** The step is an access gate: the user has to renew the access by hand. */
        readonly accessExpired?: boolean;
    };
}

const SCHEMA_SQL = `
CREATE SCHEMA IF NOT EXISTS browser;
CREATE TABLE IF NOT EXISTS browser.runs (
    id           TEXT PRIMARY KEY,
    automation_id TEXT NOT NULL,
    origin       TEXT NOT NULL,
    wait_id      TEXT UNIQUE,
    event_id     TEXT,
    agentrun_id  TEXT,
    status       TEXT NOT NULL,
    prompt       TEXT NOT NULL DEFAULT '',
    result       JSONB,
    error        TEXT,
    version_used INTEGER,
    healed       BOOLEAN NOT NULL DEFAULT FALSE,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at   TIMESTAMPTZ,
    finished_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS runs_automation_idx ON browser.runs (automation_id, created_at DESC);
`;

/** Raw row as postgres returns it. */
type DbRow = {
    id: string;
    automation_id: string;
    origin: RunOrigin;
    wait_id: string | null;
    event_id: string | null;
    agentrun_id: string | null;
    status: RunStatus;
    prompt: string;
    result: RunResult | null;
    error: string | null;
    version_used: number | null;
    healed: boolean;
    created_at: Date;
    started_at: Date | null;
    finished_at: Date | null;
};

/**
 * Map a database row.
 *
 * @param row Raw row.
 * @returns Typed row.
 */
function toRun(row: DbRow): RunRow {
    return {
        id: row.id,
        automationId: row.automation_id,
        origin: row.origin,
        waitId: row.wait_id,
        eventId: row.event_id,
        agentrunId: row.agentrun_id,
        status: row.status,
        prompt: row.prompt,
        result: row.result,
        error: row.error,
        versionUsed: row.version_used,
        healed: row.healed,
        createdAt: row.created_at,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
    };
}

/** Runs of browser automations in the plugin's own postgres schema `browser`. */
export class RunStore {
    constructor(private readonly db: DatabaseApi) {}

    /** Create schema and table (idempotent). */
    async ensureSchema(): Promise<void> {
        await this.db.query(SCHEMA_SQL);
    }

    /**
     * Insert a queued run.
     *
     * @returns The row.
     */
    async insert(run: {
        id: string;
        automationId: string;
        origin: RunOrigin;
        waitId?: string;
        eventId?: string;
        agentrunId?: string;
        prompt: string;
    }): Promise<RunRow> {
        const rows = await this.db.query<DbRow>(
            `INSERT INTO browser.runs (id, automation_id, origin, wait_id, event_id, agentrun_id, status, prompt)
             VALUES ($1, $2, $3, $4, $5, $6, 'queued', $7) RETURNING *`,
            [
                run.id,
                run.automationId,
                run.origin,
                run.waitId ?? null,
                run.eventId ?? null,
                run.agentrunId ?? null,
                run.prompt,
            ],
        );
        return toRun(rows[0] as DbRow);
    }

    /**
     * Mark earlier unfinished runs of the same agentrun and automation as
     * superseded (a replayed tool call after a restart starts a new one).
     *
     * @returns Wait ids of the superseded rows.
     */
    async supersede(agentrunId: string, automationId: string, exceptId: string): Promise<string[]> {
        const rows = await this.db.query<{ wait_id: string | null }>(
            `UPDATE browser.runs SET status = 'superseded', finished_at = now()
             WHERE agentrun_id = $1 AND automation_id = $2 AND id <> $3 AND status IN ('queued', 'running')
             RETURNING wait_id`,
            [agentrunId, automationId, exceptId],
        );
        return rows.flatMap((row) => (row.wait_id ? [row.wait_id] : []));
    }

    /** Mark a run as started. */
    async markRunning(id: string, version: number): Promise<void> {
        await this.db.query(
            "UPDATE browser.runs SET status = 'running', started_at = now(), version_used = $2 WHERE id = $1 AND status = 'queued'",
            [id, version],
        );
    }

    /**
     * Insert a run that is already over (the check after renewing access,
     * which runs inside the renewal session, not through the run service).
     *
     * @returns The row.
     */
    async insertFinished(run: {
        id: string;
        automationId: string;
        origin: RunOrigin;
        prompt: string;
        status: "succeeded" | "failed";
        result: RunResult;
        error: string | null;
        versionUsed: number;
        startedAt: Date;
    }): Promise<RunRow> {
        const rows = await this.db.query<DbRow>(
            `INSERT INTO browser.runs (id, automation_id, origin, status, prompt, result, error, version_used, created_at, started_at, finished_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9, now()) RETURNING *`,
            [
                run.id,
                run.automationId,
                run.origin,
                run.status,
                run.prompt,
                JSON.stringify(run.result),
                run.error,
                run.versionUsed,
                run.startedAt,
            ],
        );
        return toRun(rows[0] as DbRow);
    }

    /** Store a run's end. */
    async finish(
        id: string,
        status: "succeeded" | "failed",
        result: RunResult | null,
        error: string | null,
        healed: boolean,
    ): Promise<void> {
        await this.db.query(
            `UPDATE browser.runs SET status = $2, result = $3, error = $4, healed = $5, finished_at = now()
             WHERE id = $1 AND status IN ('queued', 'running')`,
            [id, status, result === null ? null : JSON.stringify(result), error, healed],
        );
    }

    /**
     * Fail runs the previous daemon left unfinished.
     *
     * @returns Their wait ids (to settle).
     */
    async failInterrupted(): Promise<string[]> {
        const rows = await this.db.query<{ wait_id: string | null }>(
            `UPDATE browser.runs SET status = 'failed', error = 'interrupted by a daemon restart', finished_at = now()
             WHERE status IN ('queued', 'running') RETURNING wait_id`,
        );
        return rows.flatMap((row) => (row.wait_id ? [row.wait_id] : []));
    }

    /** Run by wait id. */
    async byWaitId(waitId: string): Promise<RunRow | undefined> {
        const rows = await this.db.query<DbRow>("SELECT * FROM browser.runs WHERE wait_id = $1", [
            waitId,
        ]);
        return rows[0] ? toRun(rows[0]) : undefined;
    }

    /** Run by id. */
    async byId(id: string): Promise<RunRow | undefined> {
        const rows = await this.db.query<DbRow>("SELECT * FROM browser.runs WHERE id = $1", [id]);
        return rows[0] ? toRun(rows[0]) : undefined;
    }

    /** Latest runs of an automation (or all). */
    async recent(automationId?: string, limit = 20): Promise<RunRow[]> {
        const rows =
            automationId === undefined
                ? await this.db.query<DbRow>(
                      "SELECT * FROM browser.runs ORDER BY created_at DESC LIMIT $1",
                      [limit],
                  )
                : await this.db.query<DbRow>(
                      "SELECT * FROM browser.runs WHERE automation_id = $1 ORDER BY created_at DESC LIMIT $2",
                      [automationId, limit],
                  );
        return rows.map(toRun);
    }

    /**
     * The newest finished (succeeded or failed) run of every automation —
     * what decides whether an automation needs attention.
     *
     * @returns One row per automation that has finished runs.
     */
    async latestFinished(): Promise<RunRow[]> {
        const rows = await this.db.query<DbRow>(
            `SELECT DISTINCT ON (automation_id) * FROM browser.runs
             WHERE status IN ('succeeded', 'failed')
             ORDER BY automation_id, created_at DESC`,
        );
        return rows.map(toRun);
    }

    /** Delete an automation's runs. */
    async deleteFor(automationId: string): Promise<void> {
        await this.db.query("DELETE FROM browser.runs WHERE automation_id = $1", [automationId]);
    }
}
