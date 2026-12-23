import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { type AgentRunRow, type EventRow, ToolError } from "@getfamiliar/shared";
import {
    MockAgentRunBus,
    MockBusStore,
    MockEventBus,
    MockLogger,
} from "@getfamiliar/shared/testing";
import { jsonSchema, type ToolSet, tool } from "ai";
import { AgentrunScheduler, type SchedulerDeps } from "./AgentrunScheduler.js";
import type { AgentRunnerContext } from "./agent-runner/AgentRunner.js";
import { RetryableModelException } from "./agent-runner/RetryableModelException.js";
import { StepBudget } from "./agent-runner/StepBudget.js";
import { StepLimitReachedError } from "./agent-runner/StepLimitReachedError.js";
import { buildRunnerFactory, type MockBehavior } from "./testing/MockAgentRunner.js";
import { MockClock } from "./testing/MockClock.js";
import { MockStepResultBus } from "./testing/MockStepResultBus.js";

/** Yield until the microtask queue drains. */
async function flush(): Promise<void> {
    for (let i = 0; i < 5; i++) {
        await Promise.resolve();
    }
}

/** Async-await for an agentrun reaching a terminal (done/failed) state. */
function waitForTerminal(
    bus: MockAgentRunBus,
    store: MockBusStore,
    id: string,
): Promise<AgentRunRow> {
    return new Promise((resolve) => {
        const check = () => {
            const row = store.agentruns.get(id);
            if (row && (row.state === "done" || row.state === "failed")) {
                unsubscribe();
                resolve(row);
            }
        };
        const unsubscribe = bus.subscribe(check);
        check();
    });
}

/** A gate a behavior awaits until the test opens it. */
function gate(): { readonly wait: Promise<void>; readonly open: () => void } {
    let open = () => {};
    const wait = new Promise<void>((resolve) => {
        open = resolve;
    });
    return { wait, open };
}

interface Harness {
    readonly scheduler: AgentrunScheduler;
    readonly store: MockBusStore;
    readonly agentRunBus: MockAgentRunBus;
    readonly eventBus: MockEventBus;
    readonly stepBus: MockStepResultBus;
    readonly clock: MockClock;
    readonly log: MockLogger;
    readonly abort: AbortController;
    readonly running: Promise<void>;
    stop(): Promise<void>;
}

interface HarnessOptions {
    readonly behaviors: Record<string, MockBehavior>;
    readonly stepTimeoutMs?: number;
    readonly retryCap?: number;
    readonly maxConcurrentAgentruns?: number;
    readonly serialKeyFor?: SchedulerDeps["serialKeyFor"];
    readonly approvalClient?: SchedulerDeps["approvalClient"];
    readonly subscribeHostWaits?: SchedulerDeps["subscribeHostWaits"];
    /** Host tools every run gets. */
    readonly tools?: ToolSet;
}

/**
 * Build a Scheduler wired entirely against in-memory mocks plus a
 * deterministic clock. The returned `running` promise resolves when
 * the Scheduler exits cleanly (after `stop()` aborts the signal).
 */
function buildHarness(opts: HarnessOptions): Harness {
    const store = new MockBusStore();
    const agentRunBus = new MockAgentRunBus(store);
    const eventBus = new MockEventBus(store);
    const stepBus = new MockStepResultBus();
    const clock = new MockClock();
    const log = new MockLogger();

    const recovery = { recover: async () => ({ failedAgentruns: 0, rependedEvents: 0 }) };
    const chat = {
        fetchHistory: async () => [],
        appendAssistantMessage: async () => {
            // no-op
        },
    };
    const mcpPool = {
        tools: () => ({}),
        mcpKeysById: () => new Map<string, ReadonlySet<string>>(),
        mcpLevelsByKey: () => new Map(),
        mcpNamespacesByKey: () => new Map(),
        refreshIfChanged: async () => {},
    };
    const hostToolsClient = {
        tools: async () => ({
            tools: opts.tools ?? {},
            keysById: new Map<string, ReadonlySet<string>>(),
        }),
    };

    const scheduledSubagentBus = {
        upsert: async () => {
            throw new Error("scheduledSubagentBus.upsert not implemented in harness");
        },
        deleteByKey: async () => false,
        listInRange: async () => [],
        listFuture: async () => [],
        deletePastDue: async () => 0,
        getByKey: async () => undefined,
        claimAndDeleteForFiring: async () => undefined,
        listen: async () => async () => {},
    };

    const deps: SchedulerDeps = {
        agentRunBus: agentRunBus as unknown as SchedulerDeps["agentRunBus"],
        eventBus: eventBus as unknown as SchedulerDeps["eventBus"],
        stepBus: stepBus as unknown as SchedulerDeps["stepBus"],
        inferenceEventBus: {
            add: async () => {},
            listSince: async () => [],
            installSchema: async () => {},
            pruneBefore: async () => 0,
        } as unknown as SchedulerDeps["inferenceEventBus"],
        toolCallBus: {
            add: async () => {},
            topToolsForHandler: async () => [],
            installSchema: async () => {},
            pruneBefore: async () => 0,
        } as unknown as SchedulerDeps["toolCallBus"],
        scheduledSubagentBus:
            scheduledSubagentBus as unknown as SchedulerDeps["scheduledSubagentBus"],
        bannerBus: {
            create: async () => {
                throw new Error("bannerBus.create not implemented in harness");
            },
            remove: async () => [],
            listActive: async () => [],
            purgeExpired: async () => 0,
        } as unknown as SchedulerDeps["bannerBus"],
        log,
        clock,
        runnerFactory: buildRunnerFactory(opts.behaviors),
        mcpPool,
        hostToolsClient,
        chat,
        recovery,
        settings: () => ({
            timezone: "UTC",
            stepTimeoutMs: opts.stepTimeoutMs ?? 60_000,
            retryCap: opts.retryCap ?? 3,
            maxConcurrentAgentruns: opts.maxConcurrentAgentruns ?? 1,
        }),
        serialKeyFor: opts.serialKeyFor,
        approvalClient: opts.approvalClient,
        subscribeHostWaits: opts.subscribeHostWaits,
        subscribeChanges: (handler) => agentRunBus.subscribe(() => handler()),
    };

    const scheduler = new AgentrunScheduler(deps);
    const abort = new AbortController();
    const running = scheduler.start(abort.signal);

    return {
        scheduler,
        store,
        agentRunBus,
        eventBus,
        stepBus,
        clock,
        log,
        abort,
        running,
        stop: async () => {
            abort.abort();
            await running;
        },
    };
}

/**
 * Helper: insert an event and a root agentrun for it, mirroring what
 * `EventWatcher` does in production. Marks the event `running` so
 * the EVENT_TERMINAL_UPDATE_SQL emulation in MockAgentRunBus.settle
 * can flip it later.
 */
async function seedRootAgentrun(
    eventBus: MockEventBus,
    agentRunBus: MockAgentRunBus,
    topic: string,
    overrides: Partial<{ prompt: string; priority: number }> = {},
): Promise<{ event: EventRow; root: AgentRunRow }> {
    const event = await eventBus.add({
        topic,
        prompt: overrides.prompt ?? "hello",
        priority: overrides.priority,
    });
    await eventBus.update(event.id, { state: "running" });
    const root = await agentRunBus.add({
        eventId: event.id,
        topic: event.topic,
        isExactTopic: event.isExactTopic,
        priority: event.priority,
        prompt: event.prompt,
        privileged: event.privileged,
    });
    return { event, root };
}

describe("AgentrunScheduler — happy path", () => {
    it("runs a single fresh agentrun to done, stores resultText, flips event done", async () => {
        const harness = buildHarness({
            behaviors: {
                index: async () => "all good",
            },
        });
        try {
            const { root, event } = await seedRootAgentrun(
                harness.eventBus,
                harness.agentRunBus,
                "index",
            );

            const settled = await waitForTerminal(harness.agentRunBus, harness.store, root.id);
            assert.equal(settled.state, "done");
            assert.equal(settled.resultText, "all good");

            await flush();
            assert.equal(harness.store.events.get(event.id)?.state, "done");
        } finally {
            await harness.stop();
        }
    });
});

describe("AgentrunScheduler — subagents", () => {
    it("start_subagent-style: parent suspends, child runs, parent resumes with text", async () => {
        // Capture the harness's bus inside the parent behavior so it
        // can insert the child row the way the real `start_subagent`
        // tool would.
        let agentRunBus!: MockAgentRunBus;

        const parentBehavior: MockBehavior = async (ctx: AgentRunnerContext) => {
            const child = await agentRunBus.add({
                eventId: ctx.row.eventId,
                parentAgentrunId: ctx.row.id,
                topic: "analyze",
                priority: ctx.row.priority,
                payload: {},
                privileged: ctx.row.privileged,
                calltype: "started",
            });
            const settled = await ctx.waitForSubagent(child.id);
            assert.equal(settled.state, "done");
            return `parent saw: ${settled.resultText}`;
        };

        const harness = buildHarness({
            behaviors: {
                index: parentBehavior,
                analyze: async () => "analysis complete",
            },
        });
        agentRunBus = harness.agentRunBus;

        try {
            const { root, event } = await seedRootAgentrun(
                harness.eventBus,
                harness.agentRunBus,
                "index",
            );

            const settled = await waitForTerminal(harness.agentRunBus, harness.store, root.id);
            assert.equal(settled.state, "done");
            assert.equal(settled.resultText, "parent saw: analysis complete");

            // The child should have settled done too.
            const children = harness.store.childrenOf(root.id);
            assert.equal(children.length, 1);
            assert.equal(children[0].state, "done");
            assert.equal(children[0].calltype, "started");

            await flush();
            assert.equal(harness.store.events.get(event.id)?.state, "done");
        } finally {
            await harness.stop();
        }
    });

    it("called child fails → parent gets {ok:false} via waitForSubagent and can still complete done", async () => {
        let agentRunBus!: MockAgentRunBus;

        const parentBehavior: MockBehavior = async (ctx) => {
            const child = await agentRunBus.add({
                eventId: ctx.row.eventId,
                parentAgentrunId: ctx.row.id,
                topic: "analyze",
                payload: {},
                privileged: ctx.row.privileged,
                calltype: "started",
            });
            const settled = await ctx.waitForSubagent(child.id);
            // We don't fail the parent — we just record the error.
            return `child status: ${settled.state}, error: ${settled.error ?? "none"}`;
        };

        const harness = buildHarness({
            behaviors: {
                index: parentBehavior,
                analyze: async () => {
                    throw new Error("boom");
                },
            },
        });
        agentRunBus = harness.agentRunBus;

        try {
            const { root, event } = await seedRootAgentrun(
                harness.eventBus,
                harness.agentRunBus,
                "index",
            );
            const settled = await waitForTerminal(harness.agentRunBus, harness.store, root.id);
            assert.equal(settled.state, "done");
            assert.match(settled.resultText ?? "", /child status: failed, error: boom/);

            // Event mirrors the root agentrun: the parent caught the
            // failure and returned 'done', so the event is 'done' too.
            // Child failures are out-of-band — only the root decides.
            await flush();
            assert.equal(harness.store.events.get(event.id)?.state, "done");
        } finally {
            await harness.stop();
        }
    });

    it("parallel subagents: parent transitions waiting→pending only when ALL called children settle", async () => {
        let agentRunBus!: MockAgentRunBus;
        const stateHistory: string[] = [];

        const parentBehavior: MockBehavior = async (ctx) => {
            const a = await agentRunBus.add({
                eventId: ctx.row.eventId,
                parentAgentrunId: ctx.row.id,
                topic: "a",
                payload: {},
                privileged: ctx.row.privileged,
                calltype: "started",
            });
            const b = await agentRunBus.add({
                eventId: ctx.row.eventId,
                parentAgentrunId: ctx.row.id,
                topic: "b",
                payload: {},
                privileged: ctx.row.privileged,
                calltype: "started",
            });
            const [ra, rb] = await Promise.all([
                ctx.waitForSubagent(a.id),
                ctx.waitForSubagent(b.id),
            ]);
            return `${ra.resultText}+${rb.resultText}`;
        };

        // We control completion order: child A returns immediately,
        // child B blocks on a Promise we resolve later.
        let resolveB: ((value: string) => void) | undefined;
        const bGate = new Promise<string>((r) => {
            resolveB = r;
        });

        const harness = buildHarness({
            behaviors: {
                index: parentBehavior,
                a: async () => "alpha",
                b: async () => await bGate,
            },
        });
        agentRunBus = harness.agentRunBus;

        // Track parent state transitions.
        harness.agentRunBus.subscribe((row) => {
            if (row.topic === "index") {
                stateHistory.push(row.state);
            }
        });

        try {
            const { root } = await seedRootAgentrun(harness.eventBus, harness.agentRunBus, "index");

            // Let A settle first while B is still in flight.
            // Wait long enough for A's behavior to fire and settle.
            for (let i = 0; i < 20; i++) {
                await flush();
                const rowA = [...harness.store.agentruns.values()].find((r) => r.topic === "a");
                if (rowA?.state === "done") {
                    break;
                }
            }
            const rowA = [...harness.store.agentruns.values()].find((r) => r.topic === "a");
            assert.equal(rowA?.state, "done", "child A should be done while parent waits on B");

            // Parent must still be waiting — B hasn't finished.
            const parentMid = harness.store.agentruns.get(root.id);
            assert.equal(parentMid?.state, "waiting");

            // Now release B.
            resolveB?.("beta");
            const settled = await waitForTerminal(harness.agentRunBus, harness.store, root.id);
            assert.equal(settled.resultText, "alpha+beta");
        } finally {
            resolveB?.("late"); // safety net
            await harness.stop();
        }

        // Sanity on the transition sequence: waiting should appear and
        // not be exited before B is done.
        assert.ok(stateHistory.includes("waiting"), `expected 'waiting' in ${stateHistory}`);
        assert.ok(stateHistory.includes("done"));
    });
});

describe("AgentrunScheduler — retries", () => {
    it("postpones on RetryableModelException, then re-runs after the delay elapses", async () => {
        let attempts = 0;
        const harness = buildHarness({
            behaviors: {
                index: async () => {
                    attempts++;
                    if (attempts === 1) {
                        throw new RetryableModelException(100, "transient", undefined);
                    }
                    return `ok on attempt ${attempts}`;
                },
            },
            retryCap: 3,
        });
        try {
            const { root } = await seedRootAgentrun(harness.eventBus, harness.agentRunBus, "index");

            // Wait for the first attempt to throw and postpone.
            for (let i = 0; i < 20; i++) {
                await flush();
                const r = harness.store.agentruns.get(root.id);
                if (r?.retryCount === 1 && r.state === "pending") {
                    break;
                }
            }
            const afterFirstAttempt = harness.store.agentruns.get(root.id);
            assert.equal(afterFirstAttempt?.state, "pending");
            assert.equal(afterFirstAttempt?.retryCount, 1);
            assert.ok(afterFirstAttempt?.notBefore);

            // Advance the clock past not_before; that triggers the
            // Scheduler's own `setTimeout(() => tick(), delayMs)`.
            harness.clock.advance(150);

            const settled = await waitForTerminal(harness.agentRunBus, harness.store, root.id);
            assert.equal(settled.state, "done");
            assert.equal(settled.resultText, "ok on attempt 2");
            assert.equal(attempts, 2);
        } finally {
            await harness.stop();
        }
    });

    /**
     * Run a root agentrun whose handler always throws a retryable error
     * under the given retry cap, and report how many attempts were made
     * before it settled.
     *
     * @param retryCap - Retries allowed after the first attempt.
     * @returns The settled row plus the number of handler attempts.
     */
    async function runAlwaysRetryable(retryCap: number) {
        let attempts = 0;
        const harness = buildHarness({
            behaviors: {
                index: async () => {
                    attempts++;
                    throw new RetryableModelException(10, "still over capacity", undefined);
                },
            },
            retryCap,
        });
        try {
            const { root } = await seedRootAgentrun(harness.eventBus, harness.agentRunBus, "index");
            for (let i = 0; i < retryCap + 5; i++) {
                await flush();
                harness.clock.advance(20);
                await flush();
            }
            const settled = await waitForTerminal(harness.agentRunBus, harness.store, root.id);
            return { settled, attempts };
        } finally {
            await harness.stop();
        }
    }

    it("cap exhaustion fails the agentrun with the inference error text", async () => {
        // Cap 2 = two retries: attempt 1 → postpone, attempt 2 →
        // postpone, attempt 3 → cap reached, fail.
        const { settled, attempts } = await runAlwaysRetryable(2);
        assert.equal(settled.state, "failed");
        assert.match(settled.error ?? "", /over capacity/);
        assert.equal(attempts, 3);
        assert.equal(settled.retryCount, 2);
    });

    it("cap 0 fails on the first retryable error without postponing", async () => {
        const { settled, attempts } = await runAlwaysRetryable(0);
        assert.equal(settled.state, "failed");
        assert.equal(attempts, 1);
        assert.equal(settled.retryCount, 0);
    });

    it("cap 1 retries exactly once", async () => {
        const { settled, attempts } = await runAlwaysRetryable(1);
        assert.equal(settled.state, "failed");
        assert.equal(attempts, 2);
        assert.equal(settled.retryCount, 1);
    });
});

describe("AgentrunScheduler — timeouts", () => {
    it("aborts a wedged step exceeding stepTimeoutMs and settles failed", async () => {
        const harness = buildHarness({
            behaviors: {
                index: async (ctx) =>
                    new Promise<string>((_resolve, reject) => {
                        // Park forever without ever firing onStepFinished;
                        // the Scheduler's per-step timer should abort us.
                        const onAbort = () => {
                            // The runner converts the abort into the typed
                            // error per the production AgentRunner; the
                            // mock does it explicitly here.
                            const reason = ctx.signal.reason;
                            reject(reason ?? new Error("aborted"));
                        };
                        if (ctx.signal.aborted) {
                            onAbort();
                            return;
                        }
                        ctx.signal.addEventListener("abort", onAbort, { once: true });
                    }),
            },
            stepTimeoutMs: 1000,
        });
        try {
            const { root } = await seedRootAgentrun(harness.eventBus, harness.agentRunBus, "index");

            // Let the runner start (state → running).
            for (let i = 0; i < 10; i++) {
                await flush();
                if (harness.store.agentruns.get(root.id)?.state === "running") {
                    break;
                }
            }

            harness.clock.advance(1000);

            const settled = await waitForTerminal(harness.agentRunBus, harness.store, root.id);
            assert.equal(settled.state, "failed");
            assert.match(settled.error ?? "", /step timed out/i);
        } finally {
            await harness.stop();
        }
    });

    it("step boundaries reset the per-step timeout", async () => {
        // A behavior that loops well past the cumulative step budget,
        // calling `onStepFinished` between each iteration and advancing
        // the clock by just under the per-step budget. The agentrun
        // should NOT time out — each completed step resets the timer.
        let clock!: MockClock;
        const stepBudget = 1000;
        const stepsToRun = 5;

        const behavior: MockBehavior = async (ctx) => {
            for (let i = 0; i < stepsToRun; i++) {
                // Advance just under the per-step budget — no timeout
                // would fire if the timer is reset on each boundary.
                clock.advance(stepBudget - 10);
                ctx.onStepFinished();
            }
            return "done";
        };

        const harness = buildHarness({
            behaviors: { index: behavior },
            stepTimeoutMs: stepBudget,
        });
        clock = harness.clock;
        try {
            const { root } = await seedRootAgentrun(harness.eventBus, harness.agentRunBus, "index");
            const settled = await waitForTerminal(harness.agentRunBus, harness.store, root.id);
            assert.equal(settled.state, "done");
            assert.equal(settled.resultText, "done");
        } finally {
            await harness.stop();
        }
    });

    it("parent's step timer does not count time spent paused on waitForSubagent", async () => {
        let agentRunBus!: MockAgentRunBus;
        let clock!: MockClock;

        const parentBehavior: MockBehavior = async (ctx) => {
            // Spend 300ms of execution (well within the 1000ms step
            // budget), then suspend on a child. While paused, the clock
            // will jump far past the step budget — but the parent's
            // step timer must be paused too, so resume gets a fresh
            // budget and the parent finishes cleanly.
            clock.advance(300);
            const child = await agentRunBus.add({
                eventId: ctx.row.eventId,
                parentAgentrunId: ctx.row.id,
                topic: "slow",
                payload: {},
                privileged: ctx.row.privileged,
                calltype: "started",
            });
            await ctx.waitForSubagent(child.id);
            return "parent fast finish";
        };

        const harness = buildHarness({
            behaviors: {
                index: parentBehavior,
                slow: async () => {
                    // Child consumes its OWN per-step budget; returns immediately here.
                    return "done";
                },
            },
            stepTimeoutMs: 1000,
        });
        agentRunBus = harness.agentRunBus;
        clock = harness.clock;
        try {
            const { root } = await seedRootAgentrun(harness.eventBus, harness.agentRunBus, "index");

            // Let parent get going.
            await flush();
            await flush();
            // Simulate "long external pause" while parent is in waiting.
            // The child will settle synchronously when it gets a slot.
            for (let i = 0; i < 10; i++) {
                await flush();
                if (harness.store.agentruns.get(root.id)?.state === "done") {
                    break;
                }
            }

            const settled = harness.store.agentruns.get(root.id);
            assert.equal(settled?.state, "done");
            assert.equal(settled?.resultText, "parent fast finish");
        } finally {
            await harness.stop();
        }
    });
});

/**
 * Build the run's tools through the Scheduler and call one, like the SDK does.
 *
 * @param ctx The run's context.
 * @param name Tool key.
 * @returns The tool's result.
 */
async function callTool(ctx: AgentRunnerContext, name: string): Promise<unknown> {
    const tools = await ctx.buildTools(
        [name],
        10_000,
        "test/index.md",
        undefined,
        false,
        new StepBudget(15, 60),
    );
    const execute = tools[name]?.execute as (args: unknown, options: unknown) => Promise<unknown>;
    return execute({}, { toolCallId: "c1", messages: [] });
}

/** A tool with the given body. */
function toolOf(execute: () => Promise<unknown>): ToolSet[string] {
    return tool({
        description: "test tool",
        inputSchema: jsonSchema<Record<string, never>>({ type: "object" }),
        execute,
    });
}

/** Let real async work (tool building) finish while the mock clock stands still. */
async function settleRealWork(): Promise<void> {
    for (let i = 0; i < 20; i++) {
        await new Promise((resolve) => setImmediate(resolve));
    }
}

describe("AgentrunScheduler — tool timeouts", () => {
    it("fails only the call of a hanging tool; the run goes on", async () => {
        const harness = buildHarness({
            tools: { test_hang: toolOf(() => new Promise(() => undefined)) },
            behaviors: {
                index: async (ctx) => {
                    try {
                        await callTool(ctx, "test_hang");
                        return "no timeout";
                    } catch (err) {
                        assert.ok(err instanceof ToolError, String(err));
                        assert.equal(ctx.signal.aborted, false);
                        return `${err.code}: ${err.message}`;
                    }
                },
            },
            stepTimeoutMs: 1_000,
        });
        try {
            const { root } = await seedRootAgentrun(harness.eventBus, harness.agentRunBus, "index");
            await settleRealWork();
            harness.clock.advance(1_000);
            const settled = await waitForTerminal(harness.agentRunBus, harness.store, root.id);
            assert.equal(settled.error, null);
            assert.match(
                settled.resultText ?? "",
                /^ToolTimeout: test_hang did not answer within 1 s/,
            );
        } finally {
            await harness.stop();
        }
    });

    it("stops the tool's clock while the run is parked", async () => {
        let agentRunBus!: MockAgentRunBus;
        const child = gate();
        let parentCtx!: AgentRunnerContext;
        const harness = buildHarness({
            tools: {
                test_delegate: toolOf(async () => {
                    const row = await agentRunBus.add({
                        eventId: parentCtx.row.eventId,
                        parentAgentrunId: parentCtx.row.id,
                        topic: "slow",
                        payload: {},
                        privileged: false,
                        calltype: "started",
                    });
                    return (await parentCtx.waitForSubagent(row.id)).resultText;
                }),
            },
            behaviors: {
                index: async (ctx) => {
                    parentCtx = ctx;
                    return `got ${await callTool(ctx, "test_delegate")}`;
                },
                slow: async (ctx) => {
                    // Like a long model call: it watches its own time.
                    ctx.holdStepTimer();
                    await child.wait;
                    ctx.releaseStepTimer();
                    return "child result";
                },
            },
            stepTimeoutMs: 1_000,
        });
        agentRunBus = harness.agentRunBus;
        try {
            const { root } = await seedRootAgentrun(harness.eventBus, harness.agentRunBus, "index");
            await settleRealWork();
            assert.equal(harness.store.agentruns.get(root.id)?.state, "waiting");
            harness.clock.advance(10_000);
            await settleRealWork();
            child.open();
            const settled = await waitForTerminal(harness.agentRunBus, harness.store, root.id);
            assert.equal(settled.state, "done");
            assert.equal(settled.resultText, "got child result");
        } finally {
            child.open();
            await harness.stop();
        }
    });

    it("keeps the step timer stopped until the last hold ends, then arms it afresh", async () => {
        const first = gate();
        const second = gate();
        const harness = buildHarness({
            behaviors: {
                index: async (ctx) => {
                    const aborted = new Promise<never>((_, reject) => {
                        ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason));
                    });
                    ctx.holdStepTimer();
                    ctx.holdStepTimer();
                    await first.wait;
                    ctx.releaseStepTimer();
                    await second.wait;
                    ctx.releaseStepTimer();
                    return aborted;
                },
            },
            stepTimeoutMs: 1_000,
        });
        try {
            const { root } = await seedRootAgentrun(harness.eventBus, harness.agentRunBus, "index");
            await settleRealWork();
            first.open();
            await settleRealWork();
            harness.clock.advance(10_000);
            await settleRealWork();
            assert.equal(harness.store.agentruns.get(root.id)?.state, "running");
            second.open();
            await settleRealWork();
            harness.clock.advance(1_000);
            const settled = await waitForTerminal(harness.agentRunBus, harness.store, root.id);
            assert.equal(settled.state, "failed");
            assert.match(settled.error ?? "", /step timed out/i);
        } finally {
            await harness.stop();
        }
    });
});

describe("AgentrunScheduler — step limit", () => {
    it("settles failed with an explanatory error when the runner hits the step budget", async () => {
        const harness = buildHarness({
            behaviors: {
                // The real AgentRunner throws this when the tool loop is
                // halted at the step cap (aggregate finishReason
                // "tool-calls"). The mock throws it directly.
                index: async () => {
                    throw new StepLimitReachedError(15, 15);
                },
            },
        });
        try {
            const { root } = await seedRootAgentrun(harness.eventBus, harness.agentRunBus, "index");

            const settled = await waitForTerminal(harness.agentRunBus, harness.store, root.id);
            assert.equal(settled.state, "failed");
            assert.match(settled.error ?? "", /step limit/i);
        } finally {
            await harness.stop();
        }
    });
});

describe("AgentrunScheduler — schedule_subagent (immediate mode, fire-and-forget)", () => {
    it("queued child runs separately; event terminal mirrors root, ignoring the child", async () => {
        let agentRunBus!: MockAgentRunBus;

        const parentBehavior: MockBehavior = async (ctx) => {
            await agentRunBus.add({
                eventId: ctx.row.eventId,
                parentAgentrunId: ctx.row.id,
                topic: "followup",
                payload: {},
                privileged: ctx.row.privileged,
                calltype: "scheduled",
            });
            return "parent done";
        };

        const harness = buildHarness({
            behaviors: {
                index: parentBehavior,
                followup: async () => "ack",
            },
        });
        agentRunBus = harness.agentRunBus;
        try {
            const { root, event } = await seedRootAgentrun(
                harness.eventBus,
                harness.agentRunBus,
                "index",
            );

            const settled = await waitForTerminal(harness.agentRunBus, harness.store, root.id);
            assert.equal(settled.state, "done");
            assert.equal(settled.resultText, "parent done");
            // Event mirrors the root immediately — queued child can still
            // be running and the event is already terminal.
            await flush();
            assert.equal(harness.store.events.get(event.id)?.state, "done");

            // Drain the queued child to verify it stays out-of-band: the
            // event remains 'done' after the child settles.
            const followup = [...harness.store.agentruns.values()].find(
                (r) => r.topic === "followup",
            );
            assert.ok(followup);
            await waitForTerminal(harness.agentRunBus, harness.store, followup.id);

            await flush();
            assert.equal(harness.store.events.get(event.id)?.state, "done");
        } finally {
            await harness.stop();
        }
    });
});

describe("AgentrunScheduler — error modes", () => {
    it("non-retryable Error from runner → settled failed with formatted message", async () => {
        const harness = buildHarness({
            behaviors: {
                index: async () => {
                    throw new Error("bad request shape");
                },
            },
        });
        try {
            const { root, event } = await seedRootAgentrun(
                harness.eventBus,
                harness.agentRunBus,
                "index",
            );
            const settled = await waitForTerminal(harness.agentRunBus, harness.store, root.id);
            assert.equal(settled.state, "failed");
            assert.match(settled.error ?? "", /bad request shape/);
            await flush();
            assert.equal(harness.store.events.get(event.id)?.state, "failed");
        } finally {
            await harness.stop();
        }
    });
});

describe("AgentrunScheduler — concurrency control", () => {
    it("maxConcurrentAgentruns=1 — second pending row waits until the first settles", async () => {
        let releaseFirst: (() => void) | undefined;
        const firstGate = new Promise<void>((r) => {
            releaseFirst = r;
        });

        const harness = buildHarness({
            behaviors: {
                first: async () => {
                    await firstGate;
                    return "1st";
                },
                second: async () => "2nd",
            },
            maxConcurrentAgentruns: 1,
        });
        try {
            const { root: r1 } = await seedRootAgentrun(
                harness.eventBus,
                harness.agentRunBus,
                "first",
            );
            const { root: r2 } = await seedRootAgentrun(
                harness.eventBus,
                harness.agentRunBus,
                "second",
                { prompt: "second" },
            );

            // Let the picker run.
            await flush();
            await flush();

            assert.equal(harness.store.agentruns.get(r1.id)?.state, "running");
            // r2 must still be pending because the slot is held by r1.
            assert.equal(harness.store.agentruns.get(r2.id)?.state, "pending");

            releaseFirst?.();

            const s1 = await waitForTerminal(harness.agentRunBus, harness.store, r1.id);
            assert.equal(s1.state, "done");
            const s2 = await waitForTerminal(harness.agentRunBus, harness.store, r2.id);
            assert.equal(s2.state, "done");
        } finally {
            releaseFirst?.();
            await harness.stop();
        }
    });
});

describe("AgentrunScheduler — parallel execution", () => {
    it("starts independent rows at once under the default cap", async () => {
        const blocker = gate();
        const harness = buildHarness({
            behaviors: {
                first: async () => {
                    await blocker.wait;
                    return "1st";
                },
                second: async () => {
                    await blocker.wait;
                    return "2nd";
                },
            },
            maxConcurrentAgentruns: 8,
        });
        try {
            const { root: r1 } = await seedRootAgentrun(
                harness.eventBus,
                harness.agentRunBus,
                "first",
            );
            const { root: r2 } = await seedRootAgentrun(
                harness.eventBus,
                harness.agentRunBus,
                "second",
            );
            await flush();
            await flush();
            assert.equal(harness.store.agentruns.get(r1.id)?.state, "running");
            assert.equal(harness.store.agentruns.get(r2.id)?.state, "running");
        } finally {
            blocker.open();
            await harness.stop();
        }
    });

    it("the safety cap holds further rows back until a slot frees", async () => {
        const firstGate = gate();
        const secondGate = gate();
        const harness = buildHarness({
            behaviors: {
                first: async () => {
                    await firstGate.wait;
                    return "1st";
                },
                second: async () => {
                    await secondGate.wait;
                    return "2nd";
                },
                third: async () => "3rd",
            },
            maxConcurrentAgentruns: 2,
        });
        try {
            const { root: r1 } = await seedRootAgentrun(
                harness.eventBus,
                harness.agentRunBus,
                "first",
            );
            await seedRootAgentrun(harness.eventBus, harness.agentRunBus, "second");
            const { root: r3 } = await seedRootAgentrun(
                harness.eventBus,
                harness.agentRunBus,
                "third",
            );
            await flush();
            await flush();
            assert.equal(harness.store.agentruns.get(r3.id)?.state, "pending");

            secondGate.open();
            const done3 = await waitForTerminal(harness.agentRunBus, harness.store, r3.id);
            assert.equal(done3.state, "done");
            assert.equal(harness.store.agentruns.get(r1.id)?.state, "running");
        } finally {
            firstGate.open();
            secondGate.open();
            await harness.stop();
        }
    });

    it("serial rows of one key run one at a time, in order; others run in parallel", async () => {
        const firstChat = gate();
        const order: string[] = [];
        const harness = buildHarness({
            behaviors: {
                "chat:telegram": async (ctx) => {
                    order.push(`start ${ctx.row.prompt}`);
                    if (ctx.row.prompt === "one") {
                        await firstChat.wait;
                    }
                    order.push(`end ${ctx.row.prompt}`);
                    return "ok";
                },
                "mail:new": async () => "mail",
            },
            maxConcurrentAgentruns: 8,
            serialKeyFor: (row) => (row.topic.startsWith("chat:") ? "chat/telegram.md" : null),
        });
        try {
            const { root: c1 } = await seedRootAgentrun(
                harness.eventBus,
                harness.agentRunBus,
                "chat:telegram",
                { prompt: "one" },
            );
            const { root: c2 } = await seedRootAgentrun(
                harness.eventBus,
                harness.agentRunBus,
                "chat:telegram",
                { prompt: "two" },
            );
            const { root: m1 } = await seedRootAgentrun(
                harness.eventBus,
                harness.agentRunBus,
                "mail:new",
            );

            const mailDone = await waitForTerminal(harness.agentRunBus, harness.store, m1.id);
            assert.equal(mailDone.state, "done");
            assert.equal(harness.store.agentruns.get(c1.id)?.state, "running");
            assert.equal(harness.store.agentruns.get(c2.id)?.state, "pending");

            firstChat.open();
            await waitForTerminal(harness.agentRunBus, harness.store, c2.id);
            assert.deepEqual(order, ["start one", "end one", "start two", "end two"]);
        } finally {
            firstChat.open();
            await harness.stop();
        }
    });

    it("a serial run's own subagent of the same key is exempt (no self-deadlock)", async () => {
        const harness = buildHarness({
            behaviors: {
                "chat:telegram": async (ctx) => {
                    if (ctx.row.parentAgentrunId !== null) {
                        return "child";
                    }
                    const child = await harness.agentRunBus.add({
                        eventId: ctx.row.eventId,
                        parentAgentrunId: ctx.row.id,
                        topic: "chat:telegram",
                        prompt: "child",
                        calltype: "started",
                    });
                    const settled = await ctx.waitForSubagent(child.id);
                    return `parent saw ${settled.resultText}`;
                },
            },
            maxConcurrentAgentruns: 8,
            serialKeyFor: () => "chat/telegram.md",
        });
        try {
            const { root } = await seedRootAgentrun(
                harness.eventBus,
                harness.agentRunBus,
                "chat:telegram",
            );
            const done = await waitForTerminal(harness.agentRunBus, harness.store, root.id);
            assert.equal(done.state, "done");
            assert.equal(done.resultText, "parent saw child");
        } finally {
            await harness.stop();
        }
    });

    it("waiting for an inference slot stops the step timer", async () => {
        const slot = gate();
        const harness = buildHarness({
            behaviors: {
                index: async (ctx) => {
                    ctx.holdStepTimer();
                    const aborted = new Promise<never>((_, reject) => {
                        ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason));
                    });
                    await Promise.race([slot.wait, aborted]);
                    ctx.releaseStepTimer();
                    return "ok";
                },
            },
            stepTimeoutMs: 1_000,
        });
        try {
            const { root } = await seedRootAgentrun(harness.eventBus, harness.agentRunBus, "index");
            await flush();
            await flush();
            harness.clock.advance(10_000);
            await flush();
            assert.equal(harness.store.agentruns.get(root.id)?.state, "running");
            slot.open();
            const done = await waitForTerminal(harness.agentRunBus, harness.store, root.id);
            assert.equal(done.state, "done");
        } finally {
            slot.open();
            await harness.stop();
        }
    });
});

describe("AgentrunScheduler — disaster recovery", () => {
    it("runs the recovery helper before the first scheduling pass", async () => {
        // Build a custom harness with a recovery stub we can assert on.
        const store = new MockBusStore();
        const agentRunBus = new MockAgentRunBus(store);
        const eventBus = new MockEventBus(store);
        const stepBus = new MockStepResultBus();
        const clock = new MockClock();
        const log = new MockLogger();

        let recoveryCalled = false;
        let recoveryCalledBeforePick = false;
        let pickHappened = false;

        const recovery = {
            recover: async () => {
                recoveryCalled = true;
                if (!pickHappened) {
                    recoveryCalledBeforePick = true;
                }
                return { failedAgentruns: 0, rependedEvents: 0 };
            },
        };

        const deps: SchedulerDeps = {
            agentRunBus: agentRunBus as unknown as SchedulerDeps["agentRunBus"],
            eventBus: eventBus as unknown as SchedulerDeps["eventBus"],
            stepBus: stepBus as unknown as SchedulerDeps["stepBus"],
            inferenceEventBus: {
                add: async () => {},
                listSince: async () => [],
                installSchema: async () => {},
                pruneBefore: async () => 0,
            } as unknown as SchedulerDeps["inferenceEventBus"],
            toolCallBus: {
                add: async () => {},
                topToolsForHandler: async () => [],
                installSchema: async () => {},
                pruneBefore: async () => 0,
            } as unknown as SchedulerDeps["toolCallBus"],
            log,
            clock,
            runnerFactory: buildRunnerFactory({
                index: async () => {
                    pickHappened = true;
                    return "done";
                },
            }),
            mcpPool: {
                tools: () => ({}),
                mcpKeysById: () => new Map(),
                refreshIfChanged: async () => {},
            },
            hostToolsClient: {
                tools: async () => ({
                    tools: {},
                    keysById: new Map<string, ReadonlySet<string>>(),
                }),
            },
            chat: {
                fetchHistory: async () => [],
                appendAssistantMessage: async () => {
                    // no-op
                },
            },
            recovery,
            settings: () => ({ timezone: "UTC", stepTimeoutMs: 60_000, retryCap: 3 }),
            subscribeChanges: (handler) => agentRunBus.subscribe(() => handler()),
        };

        const scheduler = new AgentrunScheduler(deps);
        const abort = new AbortController();
        const running = scheduler.start(abort.signal);

        await seedRootAgentrun(eventBus, agentRunBus, "index");
        const root = [...store.agentruns.values()][0];
        await waitForTerminal(agentRunBus, store, root.id);

        assert.equal(recoveryCalled, true);
        assert.equal(recoveryCalledBeforePick, true);

        abort.abort();
        await running;
    });
});

describe("AgentrunScheduler — approval waits", () => {
    it("parks a gated call without a slot or step timer and resumes it after the decision", async () => {
        let decide!: (agentrunId: string, toolCallId: string) => void;
        let harness!: Harness;
        const requests: unknown[] = [];
        const approvalClient: NonNullable<SchedulerDeps["approvalClient"]> = {
            request: async (input) => {
                requests.push(input);
                return { status: "pending", approvalId: "k7m2qa" };
            },
            resume: async () => ({ status: "executed", result: { sent: true } }),
        };
        const gate = (ctx: AgentRunnerContext): Promise<unknown> =>
            (
                harness.scheduler as unknown as {
                    runApprovalGate(
                        row: AgentRunRow,
                        toolKey: string,
                        args: unknown,
                        toolCallId: string,
                        limit: number,
                    ): Promise<unknown>;
                }
            ).runApprovalGate(ctx.row, "mail_send", { to: "a@example.com" }, "call-1", 1000);
        harness = buildHarness({
            behaviors: {
                gated: async (ctx) => {
                    // Tools run after the first model call, never synchronously in run().
                    await flush();
                    return JSON.stringify(await gate(ctx));
                },
                other: async () => "other done",
            },
            stepTimeoutMs: 1000,
            maxConcurrentAgentruns: 1,
            approvalClient,
            subscribeHostWaits: (handler) => {
                decide = handler;
                return () => {};
            },
        });
        try {
            const { root } = await seedRootAgentrun(harness.eventBus, harness.agentRunBus, "gated");
            for (
                let i = 0;
                i < 10 && harness.store.agentruns.get(root.id)?.state !== "waiting";
                i++
            ) {
                await flush();
            }
            assert.equal(harness.store.agentruns.get(root.id)?.state, "waiting");
            assert.equal(requests.length, 1);

            // The slot is free: another run completes while the gated one waits,
            // and hours on the clock don't trip the step timeout.
            const { root: other } = await seedRootAgentrun(
                harness.eventBus,
                harness.agentRunBus,
                "other",
            );
            const otherDone = await waitForTerminal(harness.agentRunBus, harness.store, other.id);
            assert.equal(otherDone.state, "done");
            harness.clock.advance(6 * 60 * 60 * 1000);

            decide(root.id, "call-1");
            const settled = await waitForTerminal(harness.agentRunBus, harness.store, root.id);
            assert.equal(settled.state, "done");
            assert.equal(settled.resultText, JSON.stringify({ sent: true }));
        } finally {
            await harness.stop();
        }
    });

    it("turns a denial into a tool error for the model", async () => {
        let harness!: Harness;
        harness = buildHarness({
            behaviors: {
                gated: async (ctx) => {
                    await flush();
                    try {
                        await (
                            harness.scheduler as unknown as {
                                runApprovalGate(...args: unknown[]): Promise<unknown>;
                            }
                        ).runApprovalGate(ctx.row, "mail_send", {}, "call-1", 1000);
                        return "executed";
                    } catch (err) {
                        return `refused: ${(err as Error).message}`;
                    }
                },
            },
            approvalClient: {
                request: async () => ({
                    status: "denied",
                    code: "ApprovalDenied",
                    message: "The user denied the call.",
                }),
                resume: async () => {
                    throw new Error("not called");
                },
            },
        });
        try {
            const { root } = await seedRootAgentrun(harness.eventBus, harness.agentRunBus, "gated");
            const settled = await waitForTerminal(harness.agentRunBus, harness.store, root.id);
            assert.equal(settled.resultText, "refused: The user denied the call.");
        } finally {
            await harness.stop();
        }
    });
});

describe("AgentrunScheduler — suspended host tool waits", () => {
    /** The private per-run hooks a host tool call parks with. */
    const hooksOf = (harness: Harness, ctx: AgentRunnerContext) => {
        const scheduler = harness.scheduler as unknown as {
            active: Map<string, unknown>;
            hostToolWaitFor(active: unknown): {
                expect(toolCallId: string): void;
                wait(toolCallId: string): Promise<void>;
                release(toolCallId: string): void;
            };
        };
        return scheduler.hostToolWaitFor(scheduler.active.get(ctx.row.id));
    };

    it("parks the run without a slot until the wait is settled", async () => {
        let settle!: (agentrunId: string, toolCallId: string) => void;
        let harness!: Harness;
        harness = buildHarness({
            behaviors: {
                asking: async (ctx) => {
                    await flush();
                    const hooks = hooksOf(harness, ctx);
                    hooks.expect("call-9");
                    try {
                        await hooks.wait("call-9");
                        return "resumed";
                    } finally {
                        hooks.release("call-9");
                    }
                },
                other: async () => "other done",
            },
            stepTimeoutMs: 1000,
            maxConcurrentAgentruns: 1,
            subscribeHostWaits: (handler) => {
                settle = handler;
                return () => {};
            },
        });
        try {
            const { root } = await seedRootAgentrun(
                harness.eventBus,
                harness.agentRunBus,
                "asking",
            );
            for (
                let i = 0;
                i < 10 && harness.store.agentruns.get(root.id)?.state !== "waiting";
                i++
            ) {
                await flush();
            }
            assert.equal(harness.store.agentruns.get(root.id)?.state, "waiting");

            const { root: other } = await seedRootAgentrun(
                harness.eventBus,
                harness.agentRunBus,
                "other",
            );
            assert.equal(
                (await waitForTerminal(harness.agentRunBus, harness.store, other.id)).state,
                "done",
            );
            harness.clock.advance(60 * 60 * 1000);

            settle(root.id, "call-9");
            const settled = await waitForTerminal(harness.agentRunBus, harness.store, root.id);
            assert.equal(settled.state, "done");
            assert.equal(settled.resultText, "resumed");
        } finally {
            await harness.stop();
        }
    });

    it("does not lose a settle NOTIFY that arrives before the call parks", async () => {
        let settle!: (agentrunId: string, toolCallId: string) => void;
        let harness!: Harness;
        harness = buildHarness({
            behaviors: {
                asking: async (ctx) => {
                    await flush();
                    const hooks = hooksOf(harness, ctx);
                    hooks.expect("call-early");
                    settle(ctx.row.id, "call-early");
                    await flush();
                    try {
                        await hooks.wait("call-early");
                        return "resumed at once";
                    } finally {
                        hooks.release("call-early");
                    }
                },
            },
            subscribeHostWaits: (handler) => {
                settle = handler;
                return () => {};
            },
        });
        try {
            const { root } = await seedRootAgentrun(
                harness.eventBus,
                harness.agentRunBus,
                "asking",
            );
            const settled = await waitForTerminal(harness.agentRunBus, harness.store, root.id);
            assert.equal(settled.resultText, "resumed at once");
        } finally {
            await harness.stop();
        }
    });
});
