import type { DatabaseApi } from "@getfamiliar/shared";

/** Lifecycle of one research request. */
export type ResearchState = "running" | "done" | "failed";

/** One `research.requests` row. */
export interface ResearchRequest {
    readonly id: string;
    readonly callerEventId: string;
    readonly callerAgentrunId: string;
    readonly query: string;
    readonly queryHash: string;
    /** Event of the quarantined research run, once emitted. */
    readonly researchEventId: string | null;
    /** Tool wait of the suspended `research_query` call. */
    readonly waitId: string | null;
    readonly state: ResearchState;
    readonly pageViews: number;
    readonly searches: number;
    readonly maxPageViews: number;
    readonly maxSearches: number;
    readonly report: string | null;
    readonly error: string | null;
    readonly warnings: readonly string[];
}

/** Kind of an outbound access. */
export type AccessKind = "search" | "fetch";

/** Raw row as postgres returns it. */
interface RawRequest {
    id: string;
    caller_event_id: string;
    caller_agentrun_id: string;
    query: string;
    query_hash: string;
    research_event_id: string | null;
    wait_id: string | null;
    state: ResearchState;
    page_views: number;
    searches: number;
    max_page_views: number;
    max_searches: number;
    report: string | null;
    error: string | null;
    warnings: unknown;
}

/** Schema of the plugin's tables. */
const SCHEMA_SQL = `
CREATE SCHEMA IF NOT EXISTS research;
CREATE TABLE IF NOT EXISTS research.requests (
    id bigserial PRIMARY KEY,
    caller_event_id bigint NOT NULL,
    caller_agentrun_id bigint NOT NULL,
    query text NOT NULL,
    query_hash text NOT NULL,
    research_event_id bigint,
    wait_id text,
    state text NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'done', 'failed')),
    page_views integer NOT NULL DEFAULT 0,
    searches integer NOT NULL DEFAULT 0,
    max_page_views integer NOT NULL,
    max_searches integer NOT NULL,
    report text,
    error text,
    warnings jsonb NOT NULL DEFAULT '[]'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
-- One live (or finished) request per caller run and query; a failed one may be retried.
CREATE UNIQUE INDEX IF NOT EXISTS requests_caller_query
    ON research.requests (caller_agentrun_id, query_hash) WHERE state <> 'failed';
CREATE INDEX IF NOT EXISTS requests_research_event ON research.requests (research_event_id);
CREATE INDEX IF NOT EXISTS requests_wait ON research.requests (wait_id);
-- Audit trail of every outbound access of a research run.
CREATE TABLE IF NOT EXISTS research.accesses (
    id bigserial PRIMARY KEY,
    request_id bigint NOT NULL REFERENCES research.requests (id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('search', 'fetch')),
    target text NOT NULL,
    engine text,
    outcome text NOT NULL,
    bytes integer,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS accesses_request ON research.accesses (request_id);
`;

/** Columns selected for a request. */
const REQUEST_COLUMNS = `id::text, caller_event_id::text, caller_agentrun_id::text, query, query_hash,
    research_event_id::text, wait_id, state, page_views, searches, max_page_views, max_searches,
    report, error, warnings`;

/**
 * Map a raw row.
 *
 * @param raw Row.
 * @returns The request.
 */
function mapRequest(raw: RawRequest): ResearchRequest {
    return {
        id: raw.id,
        callerEventId: raw.caller_event_id,
        callerAgentrunId: raw.caller_agentrun_id,
        query: raw.query,
        queryHash: raw.query_hash,
        researchEventId: raw.research_event_id,
        waitId: raw.wait_id,
        state: raw.state,
        pageViews: raw.page_views,
        searches: raw.searches,
        maxPageViews: raw.max_page_views,
        maxSearches: raw.max_searches,
        report: raw.report,
        error: raw.error,
        warnings: Array.isArray(raw.warnings) ? raw.warnings.map(String) : [],
    };
}

/** Persistence of research requests and their outbound accesses (schema `research`). */
export class ResearchStore {
    /** @param database The plugin's database access. */
    constructor(private readonly database: DatabaseApi) {}

    /** Create the schema and tables idempotently. */
    async open(): Promise<void> {
        await this.database.query(SCHEMA_SQL);
    }

    /**
     * The non-failed request of a caller run for a query, if any.
     *
     * @param callerAgentrunId Calling run.
     * @param queryHash Hash of the normalized query.
     * @returns The request, or `undefined`.
     */
    async findActive(
        callerAgentrunId: string,
        queryHash: string,
    ): Promise<ResearchRequest | undefined> {
        const rows = await this.database.query(
            `SELECT ${REQUEST_COLUMNS} FROM research.requests
             WHERE caller_agentrun_id = $1 AND query_hash = $2 AND state <> 'failed'`,
            [callerAgentrunId, queryHash],
        );
        return rows[0] ? mapRequest(rows[0] as unknown as RawRequest) : undefined;
    }

    /**
     * Insert a running request.
     *
     * @param input Caller, query and budgets.
     * @returns The request.
     */
    async create(input: {
        readonly callerEventId: string;
        readonly callerAgentrunId: string;
        readonly query: string;
        readonly queryHash: string;
        readonly waitId: string;
        readonly maxPageViews: number;
        readonly maxSearches: number;
    }): Promise<ResearchRequest> {
        const rows = await this.database.query(
            `INSERT INTO research.requests
                (caller_event_id, caller_agentrun_id, query, query_hash, wait_id, max_page_views, max_searches)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             RETURNING ${REQUEST_COLUMNS}`,
            [
                input.callerEventId,
                input.callerAgentrunId,
                input.query,
                input.queryHash,
                input.waitId,
                input.maxPageViews,
                input.maxSearches,
            ],
        );
        return mapRequest(rows[0] as unknown as RawRequest);
    }

    /**
     * Record the research event of a request.
     *
     * @param requestId Request.
     * @param eventId Research event.
     */
    async setResearchEvent(requestId: string, eventId: string): Promise<void> {
        await this.database.query(
            "UPDATE research.requests SET research_event_id = $2, updated_at = now() WHERE id = $1",
            [requestId, eventId],
        );
    }

    /**
     * Point a running request at a new tool wait (the caller's call was replayed).
     *
     * @param requestId Request.
     * @param waitId New wait.
     */
    async setWait(requestId: string, waitId: string): Promise<void> {
        await this.database.query(
            "UPDATE research.requests SET wait_id = $2, updated_at = now() WHERE id = $1",
            [requestId, waitId],
        );
    }

    /**
     * Load a request by id.
     *
     * @param requestId Request.
     * @returns The request, or `undefined`.
     */
    async get(requestId: string): Promise<ResearchRequest | undefined> {
        const rows = await this.database.query(
            `SELECT ${REQUEST_COLUMNS} FROM research.requests WHERE id = $1`,
            [requestId],
        );
        return rows[0] ? mapRequest(rows[0] as unknown as RawRequest) : undefined;
    }

    /**
     * Load the request a tool wait belongs to.
     *
     * @param waitId Tool wait.
     * @returns The request, or `undefined`.
     */
    async byWait(waitId: string): Promise<ResearchRequest | undefined> {
        const rows = await this.database.query(
            `SELECT ${REQUEST_COLUMNS} FROM research.requests WHERE wait_id = $1`,
            [waitId],
        );
        return rows[0] ? mapRequest(rows[0] as unknown as RawRequest) : undefined;
    }

    /**
     * The running request whose quarantined run has this event.
     *
     * @param eventId Research event.
     * @returns The request, or `undefined`.
     */
    async runningByResearchEvent(eventId: string): Promise<ResearchRequest | undefined> {
        const rows = await this.database.query(
            `SELECT ${REQUEST_COLUMNS} FROM research.requests WHERE research_event_id = $1 AND state = 'running'`,
            [eventId],
        );
        return rows[0] ? mapRequest(rows[0] as unknown as RawRequest) : undefined;
    }

    /** @returns Every running request (for clean-up after a restart). */
    async listRunning(): Promise<ResearchRequest[]> {
        const rows = await this.database.query(
            `SELECT ${REQUEST_COLUMNS} FROM research.requests WHERE state = 'running'`,
        );
        return (rows as unknown as RawRequest[]).map(mapRequest);
    }

    /**
     * Take one unit of a running request's budget, atomically.
     *
     * @param requestId Request.
     * @param kind `fetch` (page views) or `search`.
     * @returns Units left after this one, or `null` when the budget is exhausted or the request is no longer running.
     */
    async takeBudget(requestId: string, kind: AccessKind): Promise<number | null> {
        const [used, max] =
            kind === "fetch" ? ["page_views", "max_page_views"] : ["searches", "max_searches"];
        const rows = await this.database.query(
            `UPDATE research.requests SET ${used} = ${used} + 1, updated_at = now()
             WHERE id = $1 AND state = 'running' AND ${used} < ${max}
             RETURNING ${max} - ${used} AS remaining`,
            [requestId],
        );
        const row = rows[0] as { remaining: number } | undefined;
        return row === undefined ? null : Number(row.remaining);
    }

    /**
     * Record an outbound access.
     *
     * @param requestId Request.
     * @param access What was accessed and how it went.
     */
    async recordAccess(
        requestId: string,
        access: {
            readonly kind: AccessKind;
            readonly target: string;
            readonly engine?: string;
            readonly outcome: string;
            readonly bytes?: number;
        },
    ): Promise<void> {
        await this.database.query(
            `INSERT INTO research.accesses (request_id, kind, target, engine, outcome, bytes) VALUES ($1, $2, $3, $4, $5, $6)`,
            [
                requestId,
                access.kind,
                access.target.slice(0, 2000),
                access.engine ?? null,
                access.outcome,
                access.bytes ?? null,
            ],
        );
    }

    /**
     * URLs the request fetched successfully, in order.
     *
     * @param requestId Request.
     * @returns The URLs.
     */
    async listFetchedUrls(requestId: string): Promise<string[]> {
        const rows = await this.database.query(
            `SELECT DISTINCT ON (target) target, id FROM research.accesses
             WHERE request_id = $1 AND kind = 'fetch' AND outcome = 'ok' ORDER BY target, id`,
            [requestId],
        );
        return (rows as unknown as { target: string; id: string }[])
            .sort((a, b) => Number(a.id) - Number(b.id))
            .map((row) => row.target);
    }

    /**
     * Engines that answered the request's searches.
     *
     * @param requestId Request.
     * @returns Distinct engine ids.
     */
    async listEngines(requestId: string): Promise<string[]> {
        const rows = await this.database.query(
            "SELECT DISTINCT engine FROM research.accesses WHERE request_id = $1 AND kind = 'search' AND engine IS NOT NULL",
            [requestId],
        );
        return (rows as unknown as { engine: string }[]).map((row) => row.engine);
    }

    /**
     * Finish a running request with its report. No-op when it is not running any more.
     *
     * @param requestId Request.
     * @param report Sanitized report.
     * @param warnings Sanitizer findings.
     * @returns Whether the request was running.
     */
    async complete(
        requestId: string,
        report: string,
        warnings: readonly string[],
    ): Promise<boolean> {
        const rows = await this.database.query(
            `UPDATE research.requests SET state = 'done', report = $2, warnings = $3::jsonb, updated_at = now()
             WHERE id = $1 AND state = 'running' RETURNING id`,
            [requestId, report, JSON.stringify(warnings)],
        );
        return rows.length > 0;
    }

    /**
     * Fail a running request. No-op when it is not running any more.
     *
     * @param requestId Request.
     * @param error Self-contained reason.
     * @returns Whether the request was running.
     */
    async fail(requestId: string, error: string): Promise<boolean> {
        const rows = await this.database.query(
            `UPDATE research.requests SET state = 'failed', error = $2, updated_at = now()
             WHERE id = $1 AND state = 'running' RETURNING id`,
            [requestId, error],
        );
        return rows.length > 0;
    }
}
