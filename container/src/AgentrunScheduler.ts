import { randomUUID } from "node:crypto";
import {
    AGENTRUNS_CHANNEL,
    type AgentRunBus,
    type AgentRunRow,
    APPROVALS_DECIDED_CHANNEL,
    type BannerBus,
    type EventBus,
    type FileReadBus,
    type InferenceEventBus,
    type Logger,
    type NewStepResult,
    type NotificationHandler,
    type PostgresConnection,
    type ScheduledSubagentBus,
    type StepResultBus,
    TOOL_WAITS_SETTLED_CHANNEL,
    type ToolCallBus,
    ToolError,
} from "@getfamiliar/shared";
import type { AgentRunner, AgentRunnerContext } from "./agent-runner/AgentRunner.js";
import { AgentRunTimeoutError } from "./agent-runner/AgentRunTimeoutError.js";
import { formatInferenceError } from "./agent-runner/formatInferenceError.js";
import { RetryableModelException } from "./agent-runner/RetryableModelException.js";
import { StepLimitReachedError } from "./agent-runner/StepLimitReachedError.js";
import type { ChatManager } from "./chat/ChatManager.js";
import { type ApprovalClient, unwrapGateResponse } from "./host-tools/ApprovalClient.js";
import type { HostToolsClient, HostToolWait } from "./host-tools/HostToolsClient.js";
import type { McpClientPool } from "./mcp/McpClientPool.js";
import type { Clock, TimerHandle } from "./testing/MockClock.js";
import { buildContainerToolRunContext } from "./tools/ContainerToolRunContext.js";
import { ToolsFactory } from "./tools/ToolsFactory.js";
import type { AgentrunRecovery } from "./utils/AgentrunRecovery.js";

/** Default for {@link SchedulerSettings.maxConcurrentAgentruns} (`core.maxConcurrentAgentruns`). */
export const DEFAULT_MAX_CONCURRENT_AGENTRUNS = 8;

/** Reloadable knobs of the {@link AgentrunScheduler}; see {@link SchedulerDeps.settings}. */
export interface SchedulerSettings {
    /**
     * IANA timezone string — typically `core.timezone` from the passed
     * container config, resolved by `resolveTimezone()`. Threaded into
     * agent-facing tools that need to convert between wall-clock and UTC
     * (currently `schedule_subagent` / `get_scheduled_subagents`).
     */
    readonly timezone: string;
    /**
     * Wall-clock budget (`core.agentStepTimeout`) with two uses:
     *
     * - per **tool call**: a call that exceeds it fails with a
     *   `ToolTimeout` tool error, and the run goes on;
     * - for whatever else a step does (building tools and prompts,
     *   persisting): one timer, reset on every completed SDK step, that
     *   aborts the run when it expires. It is stopped during model calls,
     *   which have their own limits (see `StreamedModelCall.ts`), and
     *   during tool calls.
     *
     * Both stop while the run is parked (subagent, approval, host wait).
     */
    readonly stepTimeoutMs: number;
    /** Default retry cap; overridden per-handler via YAML frontmatter. */
    readonly retryCap: number;
    /**
     * Dynamic-tool-loading knobs, sourced from `core.*` config. Each is
     * optional — an undefined value lets the `ToolsFactory` call-site
     * default apply (defaults live there, not here).
     */
    readonly maxToolDescriptionChars?: number;
    readonly toolDefinitionsContextFraction?: number;
    readonly toolHeuristicRunWindow?: number;
    /**
     * Safety cap on agentruns executing (not paused) at once. Runs start
     * immediately up to this cap; provider limits are enforced per model
     * request (`inference.concurrency`), not here. Read on every pick, so a
     * config reload applies at once. Defaults to
     * {@link DEFAULT_MAX_CONCURRENT_AGENTRUNS}.
     */
    readonly maxConcurrentAgentruns?: number;
}

/**
 * Deps the {@link AgentrunScheduler} takes from the outside. Production
 * wiring assembles real implementations of each (postgres-backed
 * buses, real clock, etc.); tests pass mocks from `shared/testing` and
 * `container/src/testing`.
 *
 * The Scheduler intentionally does not own any of these — every dep is
 * injected so a single class is exercised end-to-end in unit tests.
 */
export interface SchedulerDeps {
    readonly agentRunBus: AgentRunBus;
    readonly eventBus: EventBus;
    readonly stepBus: StepResultBus;
    /**
     * Audit-table client for `inference_events`. The Scheduler wraps it
     * in `recordInferenceEvent` on the {@link AgentRunnerContext} and
     * swallows any write error — an audit-table outage must not turn
     * a successful agentrun into a failed one.
     */
    readonly inferenceEventBus: InferenceEventBus;
    /**
     * Append-only `tool_calls` client. The Scheduler threads it into
     * `ToolsFactory.build` so every tool invocation is recorded (audit
     * + heuristic preloader) and past usage drives which tools load up
     * front. Write failures are swallowed inside the tool wrapper.
     */
    readonly toolCallBus: ToolCallBus;
    /** Read log: `fs_read` records every workspace file a run reads. Optional for tests. */
    readonly fileReadBus?: FileReadBus;
    readonly scheduledSubagentBus: ScheduledSubagentBus;
    /** Banner store: backs the `banner_*` tools and `{BANNER_LIST}`. */
    readonly bannerBus: BannerBus;
    readonly log: Logger;
    readonly clock: Clock;
    /**
     * Factory for the per-row {@link AgentRunner}. Production returns
     * `new AgentRunner()`; tests slot in `MockAgentRunner` instances.
     * The row is passed in case a future runner implementation wants
     * to vary by handler type.
     */
    readonly runnerFactory: (row: AgentRunRow) => AgentRunner;
    /** Pool used to assemble MCP tools per runner. */
    readonly mcpPool: Pick<
        McpClientPool,
        "tools" | "mcpKeysById" | "mcpLevelsByKey" | "mcpNamespacesByKey" | "refreshIfChanged"
    >;
    /** Bastion client used to fetch host-side tools (plugin and core) per runner. */
    readonly hostToolsClient: Pick<HostToolsClient, "tools">;
    /** Shared chat manager — methods take `eventId` per call. */
    readonly chat: Pick<ChatManager, "fetchHistory" | "appendAssistantMessage">;
    /** Startup recovery helper. Implementations expose `recover()` only. */
    readonly recovery: Pick<AgentrunRecovery, "recover">;
    /**
     * Reloadable settings, read when a run starts (step budget, timezone,
     * tool knobs) or settles (retry cap). Production reads them from the
     * passed container config, so a host config reload applies them from
     * the next run on.
     */
    readonly settings: () => SchedulerSettings;
    /**
     * Refresh the passed-config overlay from the bastion before a fresh
     * run starts (see `refreshPassedConfig`). Optional — tests omit it.
     */
    readonly refreshPassedConfig?: () => Promise<void>;
    /**
     * Serialization key of a pending row, or `null` when the row may run
     * in parallel with anything. Rows sharing a key run one at a time,
     * in pick order (priority, then id). Production resolves the row's
     * handler and returns its path when the handler declares
     * `serial: true`. Optional — omitted means nothing is serialized.
     */
    readonly serialKeyFor?: (row: AgentRunRow) => string | null;
    /**
     * Subscribe to "something might have changed, recheck eligibility"
     * signals. Production passes a closure that registers on
     * `agentruns_changed` via {@link PostgresConnection.listen}; tests
     * pass a closure that hooks into `MockAgentRunBus.subscribe`.
     *
     * The Scheduler also wakes itself internally on every run
     * settlement, so this hook is strictly additive (catches inserts
     * the Scheduler didn't perform — root agentruns from the
     * input-event watcher being the main case).
     */
    readonly subscribeChanges: (handler: () => void) => () => void;
    /**
     * Client of the host's approval gate. Optional — without it,
     * approval-level tools refuse (tests, catalog paths).
     */
    readonly approvalClient?: Pick<ApprovalClient, "request" | "resume">;
    /**
     * Subscribe to settled host waits — approval decisions
     * (`approvals_decided`) and settled tool waits of suspended host
     * tools (`tool_waits_settled`): the handler
     * gets the waiting agentrun and tool-call id. Production listens on
     * postgres ({@link subscribeHostWaits}); optional for tests.
     */
    readonly subscribeHostWaits?: (
        handler: (agentrunId: string, toolCallId: string) => void,
    ) => () => void;
}

/** A parked `start_subagent` call, resolved with the child's settled row. */
interface ChildWaiter {
    readonly kind: "child";
    readonly childId: string;
    readonly resolve: (row: AgentRunRow) => void;
    readonly reject: (err: Error) => void;
}

/**
 * A tool call parked on the host — an approval or a suspended host tool —
 * resolved once the host settled it.
 */
interface HostWaiter {
    readonly kind: "host";
    readonly toolCallId: string;
    /** Set when the settle NOTIFY arrived; the run may resume. */
    isSettled: boolean;
    readonly resolve: () => void;
    readonly reject: (err: Error) => void;
}

type Waiter = ChildWaiter | HostWaiter;

/** Key of a host waiter in {@link ActiveAgent.waiters} (child waiters use the child id). */
function hostWaiterKey(toolCallId: string): string {
    return `host:${toolCallId}`;
}

/** The time limit of one tool call in flight. */
interface ToolDeadline {
    /** Fails the tool call. */
    readonly expire: () => void;
    /** The running timer; `null` while the run is parked. */
    handle: TimerHandle | null;
}

interface ActiveAgent {
    readonly id: string;
    /** Parent agentrun id, for the serial check's ancestor exemption. */
    readonly parentId: string | null;
    /** Serialization key the run holds (see {@link SchedulerDeps.serialKeyFor}). */
    readonly serialKey: string | null;
    /** Resolves with the runner's final text or rejects with the runner's error. */
    readonly runPromise: Promise<string>;
    readonly abortController: AbortController;
    /**
     * Parked calls: `waitForSubagent` keyed by the child agentrun id,
     * host waits (approvals, suspended host tools) keyed by {@link hostWaiterKey}.
     */
    readonly waiters: Map<string, Waiter>;
    /**
     * Tool calls of this run that submitted a gated call and may still
     * park; a settle NOTIFY arriving before they park is remembered in
     * {@link settledHostWaits}.
     */
    readonly expectedHostWaits: Set<string>;
    /** Tool calls whose host wait was settled before they parked. */
    readonly settledHostWaits: Set<string>;
    /** `true` while the runner is parked on at least one waiter. */
    paused: boolean;
    /**
     * Number of activities that watch their own time: model calls, waits
     * for an `inference.concurrency` slot, tool calls. The step timer is
     * stopped while there is one; the run still counts as executing.
     */
    stepTimerHolds: number;
    /** Tool calls in flight with their own time limit. */
    readonly toolDeadlines: Set<ToolDeadline>;
    /** `true` once the run has ended; no timer may be armed any more. */
    isSettled: boolean;
    /**
     * Active per-step timeout. Re-armed on every completed step via
     * {@link AgentrunScheduler.resetStepTimeout}; cleared during pauses
     * and re-armed (with a fresh full step budget) on resume.
     */
    timeoutHandle: TimerHandle | null;
    /** Per-step budget, read from the settings when the run started. */
    readonly stepTimeoutMs: number;
}

/**
 * Outcome the Scheduler classifies a run-promise resolution into. The
 * settlement code uses these to choose between `settle(done)`,
 * `settle(failed)`, and `postpone`.
 */
type RunOutcome =
    | { readonly kind: "ok"; readonly text: string }
    | { readonly kind: "retryable"; readonly error: RetryableModelException }
    | { readonly kind: "timeout"; readonly error: AgentRunTimeoutError }
    | { readonly kind: "stepLimit"; readonly error: StepLimitReachedError }
    | { readonly kind: "shutdown" }
    | { readonly kind: "failed"; readonly error: Error };

/**
 * Owns the entire agentrun runtime inside the container — replaces
 * the older `AgentrunWatcher`.
 *
 * Responsibilities:
 *
 * 1. **Disaster recovery.** On `start()`, run the recovery helper to
 *    unwind anything left in `running` / `waiting` by a previous
 *    daemon, and re-pend events stuck in `running`.
 * 2. **Single source of truth on what's executing.** Holds an
 *    in-memory map of `ActiveAgent` records. The map distinguishes
 *    *executing* (making progress / model calls) from *paused*
 *    (parked on `waitForSubagent`). Only the safety cap
 *    `maxConcurrentAgentruns` gates on the executing count; provider
 *    limits live in the per-request `InferenceConcurrencyLimiter`.
 * 3. **Picking next work.** `pickAndDispatch()` reads eligible
 *    pending rows from the bus, prefers ones already in the map
 *    (resume candidates), and starts or resumes them until the
 *    safety cap is reached. Fresh rows whose serialization key is
 *    held by another active run are skipped until it settles.
 * 4. **Subagent suspension.** When the start_subagent tool calls
 *    `waitForSubagent(childId)` via the per-runner closure, the
 *    Scheduler flips the parent to `waiting`, pauses its timeout,
 *    and parks a promise. When the awaited child settles AND every
 *    `calltype='started'` sibling is also settled, the parent moves
 *    `waiting → pending` and the next pick picks it up as a resume.
 * 5. **Timeouts, retries, failure routing.** Owns the abort
 *    controller, the per-step timer (reset on every completed step
 *    via the runner's `onStepFinished` callback, paused during
 *    `waitForSubagent`), and the classification of run promise
 *    outcomes (ok / retryable / timeout / shutdown / failed). The
 *    runner stays free of any DB / lifecycle plumbing.
 */
export class AgentrunScheduler {
    private readonly active = new Map<string, ActiveAgent>();
    /** Re-entry guard for {@link pickAndDispatch}. */
    private dispatching = false;
    private dispatchAgain = false;
    private isShuttingDown = false;

    constructor(private readonly deps: SchedulerDeps) {}

    /**
     * Long-running entry. Returns when `signal` aborts and all
     * in-flight runners have unwound.
     */
    async start(signal: AbortSignal): Promise<void> {
        const { log } = this.deps;
        log.info("agentrun scheduler starting");

        await this.deps.recovery.recover();

        const unsubscribe = this.deps.subscribeChanges(() => this.tick());
        const unsubscribeHostWaits =
            this.deps.subscribeHostWaits?.((agentrunId, toolCallId) => {
                void this.onHostWaitSettled(agentrunId, toolCallId);
            }) ?? (() => {});

        // Pull whatever the recovery exposed before we register for
        // wake hints — covers the cold-start case where no NOTIFY
        // would arrive (rows already pending from the start).
        this.tick();

        // Block until shutdown.
        await new Promise<void>((resolve) => {
            const onAbort = () => {
                signal.removeEventListener("abort", onAbort);
                resolve();
            };
            if (signal.aborted) {
                resolve();
                return;
            }
            signal.addEventListener("abort", onAbort, { once: true });
        });

        log.info("agentrun scheduler shutting down");
        this.isShuttingDown = true;
        unsubscribe();
        unsubscribeHostWaits();

        // Abort every active runner. The runners' promises settle with
        // an AbortError; `onRunSettled` short-circuits the DB writes
        // (recovery on next start will sweep). Wait for all of them
        // to unwind before returning.
        for (const active of this.active.values()) {
            active.abortController.abort(new Error("scheduler shutdown"));
            if (active.timeoutHandle !== null) {
                this.deps.clock.clearTimeout(active.timeoutHandle);
                active.timeoutHandle = null;
            }
        }
        const inflight = [...this.active.values()].map((a) =>
            a.runPromise.then(
                () => undefined,
                () => undefined,
            ),
        );
        await Promise.allSettled(inflight);
        this.active.clear();
        log.info("agentrun scheduler stopped");
    }

    /**
     * Public wake hint. Idempotent and re-entrant — concurrent calls
     * coalesce. NOTIFY handlers and the internal "a run just settled"
     * path both end up here.
     */
    tick(): void {
        if (this.dispatching) {
            this.dispatchAgain = true;
            return;
        }
        void this.runPickLoop();
    }

    /**
     * Re-entrant pick loop: each tick triggers at least one
     * `pickAndDispatch` pass. If another tick lands while a pass is
     * in flight, we restart once the current pass completes. This
     * guarantees the picker has seen every state change without
     * stacking parallel picks.
     */
    private async runPickLoop(): Promise<void> {
        this.dispatching = true;
        try {
            do {
                this.dispatchAgain = false;
                await this.pickAndDispatch();
            } while (this.dispatchAgain);
        } finally {
            this.dispatching = false;
        }
    }

    private async pickAndDispatch(): Promise<void> {
        if (this.isShuttingDown) {
            return;
        }
        const eligible = await this.deps.agentRunBus.listEligible();
        if (eligible.length === 0) {
            return;
        }

        // Prefer resume candidates (already in the active map, paused).
        // listEligible returns by (priority desc, id asc); we preserve
        // that order within each partition.
        const resumeCandidates: AgentRunRow[] = [];
        const freshCandidates: AgentRunRow[] = [];
        for (const row of eligible) {
            if (this.active.has(row.id)) {
                resumeCandidates.push(row);
            } else {
                freshCandidates.push(row);
            }
        }
        const candidates = [...resumeCandidates, ...freshCandidates];
        const maxConcurrent =
            this.deps.settings().maxConcurrentAgentruns ?? DEFAULT_MAX_CONCURRENT_AGENTRUNS;

        for (const row of candidates) {
            if (this.executingCount() >= maxConcurrent) {
                break;
            }
            if (this.active.has(row.id)) {
                await this.resumePaused(row);
                continue;
            }
            const serialKey = this.serialKeyFor(row);
            if (serialKey !== null && this.hasSerialKeyHolder(serialKey, row)) {
                continue;
            }
            await this.startFresh(row, serialKey);
        }
    }

    /**
     * Resolve a row's serialization key through the injected resolver.
     * A resolver error (e.g. a missing handler) yields `null`: the run
     * starts and fails with the real error in the runner.
     */
    private serialKeyFor(row: AgentRunRow): string | null {
        if (this.deps.serialKeyFor === undefined) {
            return null;
        }
        try {
            return this.deps.serialKeyFor(row);
        } catch (err) {
            this.deps.log.debug(
                { agentrunId: row.id, err: err instanceof Error ? err.message : String(err) },
                `could not resolve the serialization key of agentrun ${row.id} [${row.topic}]; starting it unserialized`,
            );
            return null;
        }
    }

    /**
     * Whether another active run (executing or paused) holds `serialKey`.
     * The candidate's own ancestors don't count: a serial handler that
     * awaits a subagent of the same handler must not deadlock on itself.
     */
    private hasSerialKeyHolder(serialKey: string, row: AgentRunRow): boolean {
        const ancestorIds = new Set<string>();
        let parentId = row.parentAgentrunId;
        while (parentId !== null && parentId !== undefined && !ancestorIds.has(parentId)) {
            ancestorIds.add(parentId);
            parentId = this.active.get(parentId)?.parentId ?? null;
        }
        for (const active of this.active.values()) {
            if (active.serialKey === serialKey && !ancestorIds.has(active.id)) {
                return true;
            }
        }
        return false;
    }

    /** Count of runners currently executing (not paused). */
    private executingCount(): number {
        let n = 0;
        for (const a of this.active.values()) {
            if (!a.paused) {
                n++;
            }
        }
        return n;
    }

    /**
     * Begin a fresh runner for `row`. Inserts the map entry, builds
     * the context (including the per-row `waitForSubagent` closure),
     * and launches `runner.run(ctx)` fire-and-forget.
     */
    private async startFresh(row: AgentRunRow, serialKey: string | null): Promise<void> {
        const { agentRunBus, log, runnerFactory } = this.deps;

        await agentRunBus.update(row.id, { state: "running" });
        // Pick up a host config reload before reading any setting; the
        // run keeps this snapshot of the step budget until it settles.
        if (this.deps.refreshPassedConfig !== undefined) {
            await this.deps.refreshPassedConfig();
        }

        const abortController = new AbortController();
        const active: ActiveAgent = {
            id: row.id,
            parentId: row.parentAgentrunId ?? null,
            serialKey,
            runPromise: undefined as unknown as Promise<string>, // filled below
            abortController,
            waiters: new Map(),
            expectedHostWaits: new Set(),
            settledHostWaits: new Set(),
            paused: false,
            stepTimerHolds: 0,
            toolDeadlines: new Set(),
            isSettled: false,
            timeoutHandle: null,
            stepTimeoutMs: this.deps.settings().stepTimeoutMs,
        };
        active.timeoutHandle = this.armTimeout(active);

        const ctx = await this.buildContext(row, active);
        const runner = runnerFactory(row);
        const parentSuffix = row.parentAgentrunId ? ` (parent=${row.parentAgentrunId})` : "";
        log.info(
            { agentrunId: row.id, topic: row.topic },
            `agentrun ${row.id} started [${row.topic}]${parentSuffix}`,
        );

        const runPromise = runner.run(ctx);
        (active as { runPromise: Promise<string> }).runPromise = runPromise;
        this.active.set(row.id, active);

        // Hook completion / failure asynchronously. No await — startFresh
        // returns once the runner is launched.
        runPromise.then(
            (text) => this.onRunSettled(row.id, { kind: "ok", text }),
            (err) => this.onRunSettled(row.id, this.classifyError(err)),
        );
    }

    /**
     * Resume a paused runner. Flips state `pending → running` (the
     * parent transitions to `pending` when its last called child
     * settled), arms a fresh full per-step timeout for the resumed
     * step (the tool call that triggered `waitForSubagent` is about
     * to return; the SDK continues that step until its next
     * `onStepEnd`), marks the entry executing, and resolves every
     * parked waiter with its corresponding child's settled row. Tool
     * callbacks unblock; the runner's `agent.generate` continues from
     * the next step.
     */
    private async resumePaused(row: AgentRunRow): Promise<void> {
        const { agentRunBus } = this.deps;
        const active = this.active.get(row.id);
        if (!active) {
            // Defensive: pickAndDispatch only routes here when the
            // row is in the active map.
            return;
        }

        await agentRunBus.update(row.id, { state: "running" });

        active.paused = false;
        this.resetStepTimeout(active);
        for (const deadline of active.toolDeadlines) {
            this.armToolDeadline(active, deadline);
        }

        // Resolve every parked waiter. Fetch each child's settled row
        // through the bus so the tool callback receives an up-to-date
        // snapshot (including resultText / error). Host waiters just
        // continue: the tool fetches its outcome from the host.
        const entries = [...active.waiters.values()];
        active.waiters.clear();
        for (const waiter of entries) {
            if (waiter.kind === "host") {
                waiter.resolve();
                continue;
            }
            const childId = waiter.childId;
            const child = await agentRunBus.getById(childId);
            if (!child) {
                waiter.reject(new Error(`child agentrun ${childId} disappeared`));
                continue;
            }
            waiter.resolve(child);
        }
    }

    /**
     * The per-runner `waitForSubagent` callback handed into the tools
     * via `ToolsFactoryContext`. Suspends the parent and returns a
     * promise that resolves once the Scheduler decides the parent can
     * resume.
     */
    private async waitForSubagent(parentId: string, childId: string): Promise<AgentRunRow> {
        const active = this.active.get(parentId);
        if (!active) {
            throw new Error(`waitForSubagent: parent ${parentId} is not in the active map`);
        }
        await this.pause(active);
        return new Promise<AgentRunRow>((resolve, reject) => {
            active.waiters.set(childId, { kind: "child", childId, resolve, reject });
        });
    }

    /**
     * Park a run: stop its step timer, mark it paused (its executing slot
     * is free), flip it to `waiting`. A no-op for a run already paused by
     * a parallel tool call.
     */
    private async pause(active: ActiveAgent): Promise<void> {
        const { agentRunBus, clock } = this.deps;
        const parentId = active.id;

        // First waiter in this pause window: stop the timer, mark
        // paused, flip DB state. The parent is parked mid-step inside
        // the tool call that triggered this — its step timer must not
        // tick while the child runs through its own (possibly many)
        // steps. On resume we arm a fresh full step budget for the
        // continuation of the suspended step.
        // Subsequent waiters from parallel tool calls skip the
        // bookkeeping — the parent is already paused.
        if (!active.paused) {
            if (active.timeoutHandle !== null) {
                clock.clearTimeout(active.timeoutHandle);
                active.timeoutHandle = null;
            }
            for (const deadline of active.toolDeadlines) {
                this.stopToolDeadline(deadline);
            }
            active.paused = true;
            await agentRunBus.update(parentId, { state: "waiting" });
            // Pausing freed our executing slot — let the picker run.
            this.tick();
        }
    }

    /**
     * Run one call of an approval-level tool through the host's approval
     * gate. A `pending` answer parks the run (slot freed, step timer off)
     * until the decision NOTIFY; then the outcome is fetched from the host.
     *
     * @param row The calling agentrun.
     * @param toolKey Agent-facing tool key.
     * @param args The model's arguments.
     * @param toolCallId The model's tool-call id, if the SDK passed one.
     * @param limit Inline result budget in tokens.
     * @returns The tool's result.
     * @throws ToolError for a denial, expiry or failure.
     */
    private async runApprovalGate(
        row: AgentRunRow,
        toolKey: string,
        args: unknown,
        toolCallId: string | undefined,
        limit: number,
    ): Promise<unknown> {
        const client = this.deps.approvalClient;
        const active = this.active.get(row.id);
        if (client === undefined || active === undefined) {
            throw new ToolError(
                "ApprovalUnavailable",
                `Tool "${toolKey}" needs the user's approval, but the approval gate is not available; the call was refused.`,
            );
        }
        const callId = toolCallId ?? randomUUID();
        active.expectedHostWaits.add(callId);
        try {
            let response = await client.request({
                agentrunId: row.id,
                toolCallId: callId,
                tool: toolKey,
                args,
                toolCallOffloadingLimit: limit,
            });
            while (response.status === "pending") {
                this.deps.log.info(
                    { agentrunId: row.id, approvalId: response.approvalId, tool: toolKey },
                    `agentrun ${row.id} waits for approval ${response.approvalId} of tool ${toolKey}`,
                );
                await this.waitForHost(active, callId);
                response = await client.resume({
                    agentrunId: row.id,
                    approvalId: response.approvalId,
                    toolCallOffloadingLimit: limit,
                });
            }
            return unwrapGateResponse(response);
        } finally {
            active.expectedHostWaits.delete(callId);
            active.settledHostWaits.delete(callId);
        }
    }

    /**
     * The per-run hooks that park suspended host tool calls (see
     * {@link HostToolWait}): the same waiter machinery as the approval
     * gate, woken by `tool_waits_settled`.
     *
     * @param active The run.
     * @returns The hooks for its host tools.
     */
    private hostToolWaitFor(active: ActiveAgent): HostToolWait {
        return {
            expect: (toolCallId) => {
                active.expectedHostWaits.add(toolCallId);
            },
            wait: (toolCallId) => this.waitForHost(active, toolCallId),
            release: (toolCallId) => {
                active.expectedHostWaits.delete(toolCallId);
                active.settledHostWaits.delete(toolCallId);
            },
        };
    }

    /**
     * Park until the host settled the wait of `toolCallId` (an approval
     * decision or a suspended host tool's wait). Returns at once
     * when the settle NOTIFY already arrived.
     */
    private async waitForHost(active: ActiveAgent, toolCallId: string): Promise<void> {
        if (active.settledHostWaits.delete(toolCallId)) {
            return;
        }
        await this.pause(active);
        await new Promise<void>((resolve, reject) => {
            const signal = active.abortController.signal;
            const onAbort = () => {
                active.waiters.delete(hostWaiterKey(toolCallId));
                reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
            };
            if (signal.aborted) {
                onAbort();
                return;
            }
            signal.addEventListener("abort", onAbort, { once: true });
            active.waiters.set(hostWaiterKey(toolCallId), {
                kind: "host",
                toolCallId,
                isSettled: false,
                resolve: () => {
                    signal.removeEventListener("abort", onAbort);
                    resolve();
                },
                reject,
            });
            // The settle NOTIFY may have landed while we paused.
            if (active.settledHostWaits.delete(toolCallId)) {
                const waiter = active.waiters.get(hostWaiterKey(toolCallId));
                if (waiter?.kind === "host") {
                    waiter.isSettled = true;
                }
                void this.resumeIfReady(active);
            }
        });
    }

    /**
     * A host wait of one of our runs was settled (NOTIFY). Wake the parked
     * call, or remember the settlement for a call that hasn't parked yet.
     */
    private async onHostWaitSettled(agentrunId: string, toolCallId: string): Promise<void> {
        const active = this.active.get(agentrunId);
        if (active === undefined) {
            return;
        }
        const waiter = active.waiters.get(hostWaiterKey(toolCallId));
        if (waiter?.kind === "host") {
            waiter.isSettled = true;
            await this.resumeIfReady(active);
            return;
        }
        if (active.expectedHostWaits.has(toolCallId)) {
            active.settledHostWaits.add(toolCallId);
        }
    }

    /**
     * Re-pend a paused run once nothing it waits for is open: every
     * host wait settled and every started child settled.
     */
    private async resumeIfReady(active: ActiveAgent): Promise<void> {
        if (!active.paused || this.isShuttingDown || hasUnsettledHostWait(active)) {
            return;
        }
        const { agentRunBus } = this.deps;
        const isWaitingForChild = [...active.waiters.values()].some((w) => w.kind === "child");
        if (isWaitingForChild && !(await agentRunBus.areAllStartedChildrenSettled(active.id))) {
            return;
        }
        const row = await agentRunBus.getById(active.id);
        if (row?.state === "waiting") {
            await agentRunBus.update(active.id, { state: "pending" });
        }
    }

    /**
     * Settle the run-promise outcome. Owns every DB write that
     * follows a runner reaching the end of its `run()` call —
     * `settle(done)`, `settle(failed)`, or `postpone`. After the
     * write, may transition a parent `waiting → pending` (which
     * `pickAndDispatch` will pick up as a resume candidate).
     */
    private async onRunSettled(id: string, outcome: RunOutcome): Promise<void> {
        const { agentRunBus, log } = this.deps;
        const active = this.active.get(id);
        if (active) {
            active.isSettled = true;
            if (active.timeoutHandle !== null) {
                this.deps.clock.clearTimeout(active.timeoutHandle);
                active.timeoutHandle = null;
            }
            for (const deadline of active.toolDeadlines) {
                this.stopToolDeadline(deadline);
            }
            this.active.delete(id);
        }

        if (this.isShuttingDown) {
            // Recovery on next startup will sweep these. Skip the
            // settle write so we don't race the orphan-recovery
            // helper.
            return;
        }

        const row = await agentRunBus.getById(id);
        if (!row) {
            log.warn({ agentrunId: id }, "onRunSettled: row vanished before settle");
            return;
        }

        try {
            switch (outcome.kind) {
                case "ok":
                    await agentRunBus.settle(id, "done", { resultText: outcome.text });
                    log.info({ agentrunId: id }, `agentrun ${id} done`);
                    break;
                case "retryable": {
                    const cap =
                        outcome.error.handlerMaxRetriesOverride ?? this.deps.settings().retryCap;
                    // `cap` counts retries after the first attempt, so
                    // `retryCount` (retries made so far) may reach it.
                    if (row.retryCount < cap) {
                        const retryNumber = row.retryCount + 1;
                        const runAfter = new Date(this.deps.clock.now() + outcome.error.delayMs);
                        await agentRunBus.postpone(id, runAfter, outcome.error.errorText);
                        log.warn(
                            {
                                agentrunId: id,
                                retryAfterMs: outcome.error.delayMs,
                                attempt: retryNumber,
                                cap,
                            },
                            `agentrun ${id} postponed after retryable inference error, retry ${retryNumber}/${cap} in ${Math.round(outcome.error.delayMs / 1000)}s`,
                        );
                        // Schedule a wake when the not_before window opens.
                        this.deps.clock.setTimeout(() => this.tick(), outcome.error.delayMs);
                    } else {
                        log.warn(
                            { agentrunId: id, cap },
                            `agentrun ${id} failed: retry cap of ${cap} exhausted`,
                        );
                        await agentRunBus.settle(id, "failed", {
                            error: outcome.error.errorText,
                        });
                    }
                    break;
                }
                case "timeout":
                    await agentRunBus.settle(id, "failed", {
                        error: outcome.error.message,
                    });
                    log.warn(
                        { agentrunId: id, elapsedMs: outcome.error.elapsedMs },
                        "agentrun timed out",
                    );
                    break;
                case "stepLimit":
                    await agentRunBus.settle(id, "failed", {
                        error: outcome.error.message,
                    });
                    log.warn(
                        {
                            agentrunId: id,
                            stepCount: outcome.error.stepCount,
                            maxSteps: outcome.error.maxSteps,
                        },
                        `agentrun ${id} reached its step limit of ${outcome.error.maxSteps} steps`,
                    );
                    break;
                case "shutdown":
                    // Mirror the isShuttingDown short-circuit above for
                    // races where the abort fires just before the flag
                    // flip. Skip settle; recovery handles it.
                    return;
                case "failed":
                    await agentRunBus.settle(id, "failed", {
                        error: formatInferenceError(outcome.error),
                    });
                    log.error(
                        {
                            agentrunId: id,
                            err: outcome.error.message,
                        },
                        `agentrun ${id} failed`,
                    );
                    break;
            }
        } catch (settleErr) {
            log.error(
                {
                    agentrunId: id,
                    err: settleErr instanceof Error ? settleErr.message : String(settleErr),
                },
                "failed to settle agentrun",
            );
        }

        // If this was a started child, check whether the parent can now
        // leave `waiting`. The parent is re-pended (which the picker
        // will resolve as a resume).
        if (row.calltype === "started" && row.parentAgentrunId) {
            const parentId = row.parentAgentrunId;
            const allDone = await agentRunBus.areAllStartedChildrenSettled(parentId);
            const parentActive = this.active.get(parentId);
            const isHostWaitOpen = parentActive !== undefined && hasUnsettledHostWait(parentActive);
            if (allDone && !isHostWaitOpen) {
                const parent = await agentRunBus.getById(parentId);
                if (parent?.state === "waiting") {
                    await agentRunBus.update(parentId, { state: "pending" });
                }
            }
        }

        // A row finishing frees a slot and possibly a parent — kick the
        // picker either way.
        this.tick();
    }

    /**
     * Translate whatever bubbled out of `runner.run` into the
     * Scheduler's outcome union. Shutdown is detected via the abort
     * signal's reason, since the runner just rethrows during a
     * shutdown abort.
     */
    private classifyError(err: unknown): RunOutcome {
        if (err instanceof RetryableModelException) {
            return { kind: "retryable", error: err };
        }
        if (err instanceof AgentRunTimeoutError) {
            return { kind: "timeout", error: err };
        }
        if (err instanceof StepLimitReachedError) {
            return { kind: "stepLimit", error: err };
        }
        // AbortError caused by shutdown.
        if (
            err instanceof Error &&
            (err.name === "AbortError" || /aborted|cancell?ed/i.test(err.message)) &&
            this.isShuttingDown
        ) {
            return { kind: "shutdown" };
        }
        if (err instanceof Error) {
            return { kind: "failed", error: err };
        }
        return { kind: "failed", error: new Error(String(err)) };
    }

    /** Arm a fresh per-step timeout with the configured budget. */
    private armTimeout(active: ActiveAgent): TimerHandle {
        const start = this.deps.clock.now();
        const budget = active.stepTimeoutMs;
        return this.deps.clock.setTimeout(() => {
            const elapsed = this.deps.clock.now() - start;
            active.abortController.abort(new AgentRunTimeoutError(elapsed));
        }, budget);
    }

    /**
     * Reset the per-step timeout after a successful SDK step. Called
     * from the per-row `onStepFinished` closure threaded into the
     * runner context. No-ops while paused as a defence in depth — the
     * SDK shouldn't be emitting steps while the runner is parked on
     * `waitForSubagent`, but if it did we'd otherwise re-arm a timer
     * the pause path just cleared.
     */
    private resetStepTimeout(active: ActiveAgent): void {
        if (active.paused || active.isSettled || active.stepTimerHolds > 0) {
            return;
        }
        if (active.timeoutHandle !== null) {
            this.deps.clock.clearTimeout(active.timeoutHandle);
            active.timeoutHandle = null;
        }
        active.timeoutHandle = this.armTimeout(active);
    }

    /**
     * Stop the step timer for an activity with its own time limit (a model
     * or tool call) or none (waiting for an inference slot). Every hold
     * needs one {@link releaseStepTimer}.
     */
    private holdStepTimer(active: ActiveAgent): void {
        active.stepTimerHolds++;
        if (active.timeoutHandle !== null) {
            this.deps.clock.clearTimeout(active.timeoutHandle);
            active.timeoutHandle = null;
        }
    }

    /** End one hold; the last one arms a fresh full step budget. */
    private releaseStepTimer(active: ActiveAgent): void {
        active.stepTimerHolds--;
        this.resetStepTimeout(active);
    }

    /**
     * Run one tool call under the step budget. The clock stands still while
     * the run is parked, and starts afresh when it resumes. On expiry only
     * the call fails; the tool itself can't be stopped, so its action may
     * still complete.
     *
     * @param active The run.
     * @param toolName Agent-facing tool key.
     * @param execute Starts the tool.
     * @returns The tool's result.
     * @throws ToolError `ToolTimeout` on expiry, else whatever the tool throws.
     */
    private async runWithToolTimeout(
        active: ActiveAgent,
        toolName: string,
        execute: () => Promise<unknown>,
    ): Promise<unknown> {
        const { log } = this.deps;
        const limitSeconds = Math.round(active.stepTimeoutMs / 1000);
        let deadline: ToolDeadline | undefined;
        this.holdStepTimer(active);
        try {
            return await new Promise<unknown>((resolve, reject) => {
                deadline = {
                    handle: null,
                    expire: () => {
                        log.warn(
                            { agentrunId: active.id, tool: toolName, limitSeconds },
                            `agentrun ${active.id}: tool ${toolName} did not answer within ${limitSeconds} s, the run goes on without its result`,
                        );
                        reject(
                            new ToolError(
                                "ToolTimeout",
                                `${toolName} did not answer within ${limitSeconds} seconds. Its action may still complete in the background: check the actual state before you call it again, and prefer a smaller request.`,
                            ),
                        );
                    },
                };
                active.toolDeadlines.add(deadline);
                if (!active.paused) {
                    this.armToolDeadline(active, deadline);
                }
                execute().then(resolve, reject);
            });
        } finally {
            if (deadline !== undefined) {
                this.stopToolDeadline(deadline);
                active.toolDeadlines.delete(deadline);
            }
            this.releaseStepTimer(active);
        }
    }

    /** Start (or restart) a tool call's timer with the full budget. */
    private armToolDeadline(active: ActiveAgent, deadline: ToolDeadline): void {
        this.stopToolDeadline(deadline);
        deadline.handle = this.deps.clock.setTimeout(deadline.expire, active.stepTimeoutMs);
    }

    /** Stop a tool call's timer, if it runs. */
    private stopToolDeadline(deadline: ToolDeadline): void {
        if (deadline.handle !== null) {
            this.deps.clock.clearTimeout(deadline.handle);
            deadline.handle = null;
        }
    }

    /**
     * Build the {@link AgentRunnerContext} the per-row runner receives.
     * Closures over `active` so `waitForSubagent` and `recordStep` can
     * read / mutate the right map entry.
     */
    private async buildContext(row: AgentRunRow, active: ActiveAgent): Promise<AgentRunnerContext> {
        const {
            agentRunBus,
            eventBus,
            stepBus,
            inferenceEventBus,
            toolCallBus,
            fileReadBus,
            scheduledSubagentBus,
            bannerBus,
            mcpPool,
            hostToolsClient,
            chat,
            log,
        } = this.deps;
        const {
            timezone,
            maxToolDescriptionChars,
            toolDefinitionsContextFraction,
            toolHeuristicRunWindow,
        } = this.deps.settings();
        const waitForSubagent = (childId: string) => this.waitForSubagent(row.id, childId);
        const hasApprovalGate = this.deps.approvalClient !== undefined;

        const runnerLog = log.child({
            component: "agent-runner",
            agentrunId: row.id,
            topic: row.topic,
        });

        return {
            row,
            signal: active.abortController.signal,
            waitForSubagent,
            buildTools: async (
                tools,
                offloadTokenThreshold,
                handlerPath,
                contextLimit,
                isolated,
                stepBudget,
            ) => {
                const toolRunContext = buildContainerToolRunContext(
                    row.eventId,
                    offloadTokenThreshold,
                );
                // Pick up MCPs the host added / rebuilt / removed since the
                // last run (config reload); a no-op catalog GET otherwise.
                await mcpPool.refreshIfChanged();
                const hostToolset = await hostToolsClient.tools(
                    row.eventId,
                    row.id,
                    offloadTokenThreshold,
                    this.hostToolWaitFor(active),
                );
                return ToolsFactory.build({
                    approvalGate: hasApprovalGate
                        ? (toolKey, args, toolCallId) =>
                              this.runApprovalGate(
                                  row,
                                  toolKey,
                                  args,
                                  toolCallId,
                                  offloadTokenThreshold,
                              )
                        : undefined,
                    chat,
                    eventId: row.eventId,
                    tools,
                    bus: agentRunBus,
                    scheduledSubagentBus,
                    bannerBus,
                    timezone,
                    parent: row,
                    waitForSubagent,
                    stepBudget,
                    mcpTools: mcpPool.tools(),
                    mcpKeysById: mcpPool.mcpKeysById(),
                    mcpLevelsByKey: mcpPool.mcpLevelsByKey(),
                    pluginTools: hostToolset.tools,
                    pluginKeysById: hostToolset.keysById,
                    pluginGroupKeys: hostToolset.groupKeys,
                    pluginLevelsByKey: hostToolset.levelsByKey,
                    pluginNamespacesByKey: hostToolset.namespacesByKey,
                    mcpNamespacesByKey: mcpPool.mcpNamespacesByKey(),
                    toolRunContext,
                    runWithToolTimeout: (toolName, execute) =>
                        this.runWithToolTimeout(active, toolName, execute),
                    log,
                    toolCallBus,
                    fileReadBus,
                    handlerPath,
                    contextLimit,
                    isolated,
                    maxToolDescriptionChars,
                    toolDefinitionsContextFraction,
                    toolHeuristicRunWindow,
                });
            },
            eventsView: eventBus,
            agentRunsView: agentRunBus,
            chat,
            recordStep: async (step: NewStepResult) => {
                await stepBus.add(step);
            },
            onStepFinished: () => this.resetStepTimeout(active),
            holdStepTimer: () => this.holdStepTimer(active),
            releaseStepTimer: () => this.releaseStepTimer(active),
            listBanners: () => bannerBus.listActive(),
            stampHandler: async (handlerPath) => {
                await agentRunBus.update(row.id, { handlerPath });
            },
            stampModel: async (model, systemPrompt) => {
                await agentRunBus.update(row.id, {
                    model,
                    ...(systemPrompt === null ? {} : { systemPrompt }),
                });
            },
            stampInitialMessages: async (messages) => {
                await agentRunBus.update(row.id, { initialMessages: messages });
            },
            recordInferenceEvent: async (event) => {
                try {
                    await inferenceEventBus.add(event);
                } catch (err) {
                    runnerLog.warn(
                        { err: err instanceof Error ? err.message : String(err) },
                        `failed to write inference_events row for agentrun #${row.id} ` +
                            `(${event.provider}/${event.model} ${event.outcome}) — ` +
                            "audit signal will be missing this attempt",
                    );
                }
            },
            log: runnerLog,
        };
    }
}

/** Whether any host wait the run is parked on is still unsettled. */
function hasUnsettledHostWait(active: ActiveAgent): boolean {
    for (const waiter of active.waiters.values()) {
        if (waiter.kind === "host" && !waiter.isSettled) {
            return true;
        }
    }
    return false;
}

/**
 * Production wiring helper for the Scheduler's `subscribeHostWaits`:
 * listens on `approvals_decided` and `tool_waits_settled` and hands the
 * waiting agentrun and tool-call id (payload `<agentrunId>:<toolCallId>`
 * on both channels) to `handler`.
 */
export function subscribeHostWaits(
    connection: PostgresConnection,
    handler: (agentrunId: string, toolCallId: string) => void,
): () => void {
    const wrapper: NotificationHandler = (payload) => {
        const colon = payload.indexOf(":");
        if (colon <= 0) {
            return;
        }
        handler(payload.slice(0, colon), payload.slice(colon + 1));
    };
    const channels = [APPROVALS_DECIDED_CHANNEL, TOOL_WAITS_SETTLED_CHANNEL];
    for (const channel of channels) {
        void connection.listen(channel, wrapper);
    }
    let disposed = false;
    return () => {
        if (disposed) {
            return;
        }
        disposed = true;
        for (const channel of channels) {
            void connection.unlisten(channel, wrapper);
        }
    };
}

/**
 * Production wiring helper for the Scheduler's `subscribeChanges`
 * dependency. Subscribes to `agentruns_changed` on the postgres
 * connection and calls `handler` on every NOTIFY (the payload is
 * discarded — the Scheduler only needs the wake hint).
 */
export function subscribeAgentrunsChanges(
    connection: PostgresConnection,
    handler: () => void,
): () => void {
    const wrapper: NotificationHandler = () => handler();
    void connection.listen(AGENTRUNS_CHANNEL, wrapper);
    let disposed = false;
    return () => {
        if (disposed) {
            return;
        }
        disposed = true;
        void connection.unlisten(AGENTRUNS_CHANNEL, wrapper);
    };
}
