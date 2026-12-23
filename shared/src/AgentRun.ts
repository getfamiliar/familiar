/**
 * Lifecycle states for an `agentruns` row.
 *
 * Each agentrun is a single agent invocation that responds to (or
 * descends from) an `events` row. Transitions:
 *
 * - `pending`: ready to be picked by the {@link AgentrunScheduler}.
 *   Either fresh (no in-memory runner) or a paused runner that has
 *   been re-pended after its `start_subagent` children all settled.
 * - `running`: actively executing JS / making model calls. The
 *   Scheduler holds an in-memory entry for this row.
 * - `waiting`: parked inside a `start_subagent` tool callback. The
 *   in-memory runner is still alive but its `agent.generate()` is
 *   awaiting the subagent. Moves back to `pending` once every
 *   `calltype='started'` child of this row has settled.
 * - `done` / `failed`: terminal. Set by {@link AgentRunBus.settle},
 *   which also recomputes the parent event's terminal state in the
 *   same transaction.
 */
export type AgentRunState = "pending" | "running" | "waiting" | "done" | "failed";

/**
 * How a child agentrun was spawned. `null` for root agentruns (those
 * created by the input-event watcher in response to an event). See
 * the matching SQL CHECK in `Schema.ts`.
 */
export type AgentRunCallType = "scheduled" | "started";

/**
 * Shape of a row in the `agentruns` table after JSON-decoding from
 * postgres. `id`, `eventId`, and `parentAgentrunId` are kept as strings
 * because postgres `bigint` exceeds JavaScript's safe integer range.
 */
export interface AgentRunRow {
    /** Database primary key (bigint as string). */
    readonly id: string;
    /** FK to {@link EventRow.id} — the root event this tree responds to. */
    readonly eventId: string;
    /**
     * FK to another {@link AgentRunRow.id}, or `null` for the root
     * agentrun of an event. Forms the response tree.
     */
    readonly parentAgentrunId: string | null;
    /**
     * The handler's address. Root agentruns copy the event's topic;
     * spawned children carry the topic the spawning tool named. For
     * topic `chat:whatsapp` the handler file is
     * `workspace/chat/whatsapp.md` (or `workspace/chat/whatsapp/index.md`).
     */
    readonly topic: string;
    /**
     * `true` when the topic must resolve to its own handler file;
     * `false` when resolution may fall back up the topic chain
     * (`chat:whatsapp` → `chat`). Root agentruns copy the event's
     * {@link EventRow.isExactTopic}; spawned children are always exact.
     */
    readonly isExactTopic: boolean;
    /**
     * Workspace-relative path of the handler file the run executed, e.g.
     * `mail/index.md`. With fallback it is less specific than
     * {@link topic}. `null` until the file is loaded, and for runs whose
     * handler could not be loaded.
     */
    readonly handlerPath: string | null;
    /**
     * Resolved model id actually used for this run, of the form
     * `<provider>/<modelId>` (e.g. `featherless/zai-org/GLM-5.1`).
     * Distinct from the handler's *declared* model in markdown:
     * carries the resolved provider prefix even when the handler
     * left it bare. `null` for any agentrun that never reached the
     * `agent.generate()` call (handler-load failures, etc.).
     * Stamped by AgentRunner immediately after model resolution and
     * never mutated afterwards.
     */
    readonly model: string | null;
    /**
     * Higher = processed first within a queue. Inherited from the
     * originating event at spawn; constant per row for now.
     */
    readonly priority: number;
    /** Lifecycle state — see {@link AgentRunState}. */
    readonly state: AgentRunState;
    /** Optional prompt seed supplied by the queueing caller. */
    readonly prompt: string | null;
    /**
     * Resolved prompt the agent ran under: the rendered prompt
     * template (system prompt, then the user-message head). Populated by
     * AgentRunner only when `core.logSystemPrompt` is enabled;
     * otherwise `null`. Read by the report layer's
     * `renderAgentrunStart` when `withDetails` is on.
     */
    readonly systemPrompt: string | null;
    /**
     * Verbatim model-message array assembled for the first
     * `agent.generate()` call (prior history plus the run's leading
     * user turn). Populated by AgentRunner only when
     * `inference.captureInitialMessageHistory` is enabled; otherwise
     * `null`. Surfaced by the report layer's `-vv` view. Kept `unknown`
     * (like {@link payload}) rather than coupled to the SDK
     * `ModelMessage` type.
     */
    readonly initialMessages: unknown;
    /** Spawn-time inputs from the calling agent (or the root event). */
    readonly payload: unknown;
    /** Structured terminal output (arbitrary JSON) when the run reaches `done` / `failed`. */
    readonly result: unknown;
    /**
     * The agent's final text output. Populated by the agentrun watcher
     * on success. Distinct from {@link result} so callers (notably
     * `HostContext.events.emit`'s await-and-return path) have a
     * typed, dedicated text channel without rummaging in JSON.
     */
    readonly resultText: string | null;
    /** Error message when state is `failed`. */
    readonly error: string | null;
    /**
     * Inherited from the originating event (root agentrun) or the parent
     * agentrun (children spawned via `schedule_subagent` / `start_subagent`).
     * `true` when the run descends from a trusted user-input source;
     * `false` otherwise. Tools that gate risky behavior on the call
     * site's trust level read this flag rather than rummaging through
     * the event payload.
     */
    readonly privileged: boolean;
    /**
     * Effective origin of the lineage for tool namespaces
     * (`shared/src/ToolNamespaces.ts`): children copy their parent's
     * effective origin, root rows copy {@link import("./Event.js").EventRow.originTopic}.
     * `null` ⇒ the run is its own origin (the topic of its resolved
     * handler file). Prevents a run from reaching namespaced tools by
     * spawning a subagent inside the namespace.
     */
    readonly originTopic: string | null;
    /**
     * How this agentrun was spawned. `null` for root agentruns;
     * `'scheduled'` for children spawned by `schedule_subagent` without a
     * future `when` (fire-and-forget immediate dispatch); `'started'`
     * for children of `start_subagent` (parent parks in `waiting` until
     * this row settles).
     */
    readonly calltype: AgentRunCallType | null;
    /**
     * Number of retries already made. Bumped each time `AgentRunner`
     * postpones the row due to a retryable inference error. Compared
     * against the `maxRetries` cap (retries after the first attempt)
     * whenever an attempt fails retryably; once `retry_count >= cap`
     * the run settles `failed` instead of being postponed again.
     */
    readonly retryCount: number;
    /**
     * Earliest moment the agentrun watcher is allowed to re-claim
     * this row. `null` means "claim immediately" (default for fresh
     * inserts). A future timestamp parks the row so other agentruns
     * — potentially using different models — can use the watcher
     * slot in the meantime.
     */
    readonly notBefore: Date | null;
    /** Insert timestamp — postgres `now()` at INSERT. */
    readonly createdAt: Date;
    /** Last update timestamp — bumped to `now()` on every update. */
    readonly updatedAt: Date;
}

/** Input shape for {@link AgentRunBus.add}. */
export interface NewAgentRun {
    /** FK to the root event. Required. */
    readonly eventId: string;
    /** FK to the parent agentrun, or omitted/null for the root agentrun. */
    readonly parentAgentrunId?: string | null;
    /** Handler address — the event's topic for roots, the named topic for children. Required. */
    readonly topic: string;
    /**
     * Whether handler resolution must match the topic exactly. Default
     * `true` (the column default) — only the input-event watcher passes
     * `false`, for events whose topic may fall back up the chain.
     */
    readonly isExactTopic?: boolean;
    /** Defaults to 50; usually inherited from the event. */
    readonly priority?: number;
    /** Initial state; default `"pending"`. */
    readonly state?: AgentRunState;
    /** Optional prompt seed. */
    readonly prompt?: string | null;
    /** Optional spawn-time payload. */
    readonly payload?: unknown;
    /**
     * Trust flag. Default `false` — the SQL column default covers
     * omission. Callers usually copy the value from the originating
     * event (root agentrun) or parent agentrun (children).
     */
    readonly privileged?: boolean;
    /** See {@link AgentRunRow.originTopic}. Default `null`. */
    readonly originTopic?: string | null;
    /**
     * How this agentrun was spawned. Omitted / `null` for root rows
     * inserted by the input-event watcher. Set to `'scheduled'` or
     * `'started'` by the tool that spawned the child.
     */
    readonly calltype?: AgentRunCallType | null;
}

/** Patch shape for {@link AgentRunBus.update}. */
export interface AgentRunPatch {
    readonly state?: AgentRunState;
    readonly payload?: unknown;
    readonly result?: unknown;
    readonly resultText?: string | null;
    readonly error?: string | null;
    readonly priority?: number;
    readonly model?: string | null;
    readonly handlerPath?: string;
    readonly systemPrompt?: string | null;
    readonly initialMessages?: unknown;
    readonly calltype?: AgentRunCallType | null;
}
