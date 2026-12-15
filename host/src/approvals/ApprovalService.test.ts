import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
    AgentRunRow,
    ApprovalChannel,
    ApprovalView,
    ConfigService,
    EmitHandle,
    EventRow,
    NewEvent,
} from "@getfamiliar/shared";
import { MockLogger } from "@getfamiliar/shared/testing";
import { ApprovalChannelRegistry } from "./ApprovalChannelRegistry.js";
import {
    APPROVAL_SUMMARY_TOPIC,
    type ApprovalBusAccess,
    ApprovalService,
    type GateResponse,
} from "./ApprovalService.js";
import type {
    ApprovalDecisionWrite,
    ApprovalRow,
    ApprovalStore,
    NewApproval,
} from "./ApprovalStore.js";
import type { GatedTool } from "./ApprovalTools.js";

/** In-memory stand-in for the `approvals` table with the store's semantics. */
class FakeApprovalStore {
    readonly rows = new Map<string, ApprovalRow>();
    readonly chatMessages: { eventId: string; text: string; isDelivered: boolean }[] = [];
    private sequence = 0;

    constructor(private readonly runStates: Map<string, string>) {}

    private update(id: string, patch: Partial<ApprovalRow>): ApprovalRow {
        const row = { ...(this.rows.get(id) as ApprovalRow), ...patch };
        this.rows.set(id, row);
        return row;
    }

    async create(approval: NewApproval): Promise<ApprovalRow> {
        this.sequence++;
        const row: ApprovalRow = {
            ...approval,
            summary: null,
            status: "pending",
            feedback: null,
            messageRef: null,
            createdAt: new Date(Date.UTC(2026, 11, 5, 12, 0, this.sequence)).toISOString(),
            preparedAt: null,
            deliveredAt: null,
            decidedAt: null,
            decidedBy: null,
            decidedVia: null,
        };
        this.rows.set(row.id, row);
        return row;
    }

    async getById(id: string) {
        return this.rows.get(id);
    }

    async findLatestByHash(hash: string) {
        return [...this.rows.values()].filter((row) => row.hash === hash).at(-1);
    }

    async findByMessageRef(channel: string, messageRef: string) {
        return [...this.rows.values()]
            .filter((row) => row.channel === channel && row.messageRef === messageRef)
            .at(-1);
    }

    async findVisibleChatApproval(channel: string) {
        return [...this.rows.values()].find(
            (row) =>
                row.channel === channel &&
                row.originType === "chat" &&
                row.status === "pending" &&
                row.deliveredAt !== null,
        );
    }

    async listPending() {
        return [...this.rows.values()].filter((row) => row.status === "pending");
    }

    async listUndelivered() {
        return [...this.rows.values()].filter(
            (row) =>
                row.status === "pending" && row.preparedAt !== null && row.deliveredAt === null,
        );
    }

    async countPending() {
        return (await this.listPending()).length;
    }

    async attachWaiter(id: string, agentrunId: string, toolCallId: string) {
        if (this.rows.get(id)?.status !== "pending") {
            return undefined;
        }
        return this.update(id, { waitingAgentrunId: agentrunId, waitingToolCallId: toolCallId });
    }

    async markPrepared(id: string, summary: string | null) {
        this.update(id, { summary, preparedAt: new Date().toISOString() });
    }

    async markDelivered(id: string, messageRef: string | null) {
        this.update(id, { messageRef, deliveredAt: new Date().toISOString() });
    }

    async decide(id: string, decision: ApprovalDecisionWrite) {
        if (this.rows.get(id)?.status !== "pending") {
            return undefined;
        }
        return this.update(id, {
            status: decision.status,
            feedback: decision.feedback,
            decidedBy: decision.decidedBy,
            decidedVia: decision.decidedVia,
            decidedAt: new Date().toISOString(),
        });
    }

    async consume(id: string) {
        if (this.rows.get(id)?.status !== "allowed") {
            return undefined;
        }
        return this.update(id, { status: "consumed" });
    }

    async listDue() {
        return [...this.rows.values()].filter(
            (row) => row.status === "pending" && Date.parse(row.expiresAt) <= Date.now(),
        );
    }

    async listOrphans(originId: string, exceptId: string) {
        return [...this.rows.values()].filter((row) => {
            const state = row.waitingAgentrunId && this.runStates.get(row.waitingAgentrunId);
            return (
                row.originId === originId &&
                row.id !== exceptId &&
                row.status === "pending" &&
                row.waitingToolCallId !== null &&
                (state === undefined || state === "done" || state === "failed")
            );
        });
    }

    async insertChatMessage(eventId: string, _role: string, text: string, isDelivered: boolean) {
        this.chatMessages.push({ eventId, text, isDelivered });
    }
}

/** A channel provider that records what it was sent. */
class FakeChannel implements ApprovalChannel {
    readonly sent: ApprovalView[] = [];
    readonly resolved: ApprovalView[] = [];
    isFailing = false;

    async send(view: ApprovalView): Promise<string> {
        if (this.isFailing) {
            throw new Error("bot blocked");
        }
        this.sent.push(view);
        return `ref-${view.id}`;
    }

    async markResolved(_messageRef: string, view: ApprovalView): Promise<void> {
        this.resolved.push(view);
    }
}

/** Let fire-and-forget work (summary, delivery) finish. */
async function drain(): Promise<void> {
    for (let i = 0; i < 20; i++) {
        await new Promise((resolve) => setImmediate(resolve));
    }
}

/**
 * A service over fakes: one handler event `7` (`mail:new`) and one chat
 * event `8` on channel `telegram`, plus the gated tool `mail_send`.
 */
function setup(
    options: { config?: Record<string, unknown>; namespaceRefusal?: string | null } = {},
) {
    const runStates = new Map<string, string>();
    const store = new FakeApprovalStore(runStates);
    const events = new Map<string, EventRow>([
        ["7", { id: "7", topic: "mail:new", isChat: false } as unknown as EventRow],
        [
            "8",
            {
                id: "8",
                topic: "chat:telegram",
                isChat: true,
                preferredChatChannelId: "telegram",
            } as unknown as EventRow,
        ],
        ["9", { id: "9", topic: APPROVAL_SUMMARY_TOPIC, isChat: false } as unknown as EventRow],
    ]);
    const runs = new Map<string, AgentRunRow>();
    const addRun = (id: string, eventId: string, state = "running") => {
        runs.set(id, { id, eventId, privileged: false } as unknown as AgentRunRow);
        runStates.set(id, state);
    };
    addRun("r1", "7");
    addRun("c1", "8");
    addRun("s1", "9");
    const recorded: NewEvent[] = [];
    const bus: ApprovalBusAccess = {
        getAgentrun: async (id) => runs.get(id),
        getEvent: async (id) => events.get(id),
        addEvent: async (event) => {
            recorded.push(event);
            return String(1000 + recorded.length);
        },
    };
    const values: Record<string, unknown> = {
        "core.defaultChatChannel": "telegram",
        ...options.config,
    };
    const config = {
        getValue: (key: string) => values[key],
        getString: (key: string, fallback?: unknown) => values[key] ?? fallback,
        getNumber: (key: string, fallback?: unknown) => values[key] ?? fallback,
    } as unknown as ConfigService;
    const channels = new ApprovalChannelRegistry();
    const channel = new FakeChannel();
    channels.register("telegram", "telegram", channel);
    const executed: Record<string, unknown>[] = [];
    const tool: GatedTool = {
        key: "mail_send",
        level: "approval",
        namespaces: [],
        describe: async () => ({ description: "Send a mail", inputSchema: {} }),
        execute: async (args) => {
            executed.push(args);
            return { sent: true };
        },
    };
    const summaries: NewEvent[] = [];
    let summaryText: string | Error = "Sends a mail to a colleague.";
    const service = new ApprovalService({
        store: store as unknown as ApprovalStore,
        bus,
        config,
        channels,
        resolveTool: (key) => (key === "mail_send" ? tool : undefined),
        namespaceRefusal: () => options.namespaceRefusal ?? null,
        emit: async (event): Promise<EmitHandle> => {
            summaries.push(event);
            const text = summaryText;
            return {
                id: "s",
                settled: text instanceof Error ? Promise.reject(text) : Promise.resolve(text),
            };
        },
        log: new MockLogger(),
    });
    const request = (agentrunId: string, args: Record<string, unknown>, toolCallId = "t1") =>
        service.request({ agentrunId, toolCallId, tool: "mail_send", args, limit: 1000 });
    return {
        service,
        store,
        channel,
        executed,
        summaries,
        recorded,
        runStates,
        addRun,
        request,
        failSummary: () => {
            summaryText = new Error("model down");
        },
    };
}

/** @returns The approval id of a pending answer. */
function pendingId(response: GateResponse): string {
    assert.equal(response.status, "pending", JSON.stringify(response));
    return response.status === "pending" ? response.approvalId : "";
}

describe("ApprovalService", () => {
    const ARGS = { to: "colleague@example.com", subject: "Hello" };

    it("refuses a namespaced tool outside its namespace before asking anyone", async () => {
        const t = setup({
            namespaceRefusal: "tool mail_send is only available to handlers in namespace(s) mail",
        });
        const response = await t.request("c1", ARGS);
        assert.equal(response.status, "failed");
        assert.equal(response.status === "failed" && response.code, "ToolNotInNamespace");
        await drain();
        assert.equal(t.summaries.length, 0, "no summary run");
        assert.equal(t.channel.sent.length, 0, "nothing delivered");
        assert.equal(t.store.rows.size, 0, "no approval row");
    });

    it("asks once, delivers with a summary, and executes exactly the approved call", async () => {
        const t = setup();
        const id = pendingId(await t.request("r1", ARGS));
        await drain();
        assert.equal(t.summaries[0].topic, APPROVAL_SUMMARY_TOPIC);
        assert.equal(t.channel.sent.length, 1);
        assert.equal(t.channel.sent[0].summary, "Sends a mail to a colleague.");
        assert.equal(t.store.rows.get(id)?.messageRef, `ref-${id}`);
        assert.equal(t.store.chatMessages.length, 1, "the request is part of the chat history");
        assert.equal(t.store.chatMessages[0].isDelivered, true);

        const decided = await t.service.decide(
            { id, channelId: "telegram", decision: "allow", decidedBy: "telegram:1" },
            "telegram",
        );
        assert.equal(decided.isRecorded, true);
        await drain();
        assert.equal(t.channel.resolved.at(-1)?.status, "allowed");

        const result = await t.service.resume({ agentrunId: "r1", approvalId: id, limit: 1000 });
        assert.deepEqual(result, { status: "executed", result: { sent: true } });
        assert.deepEqual(t.executed, [ARGS]);
        assert.equal(t.store.rows.get(id)?.status, "consumed");

        const again = await t.service.resume({ agentrunId: "r1", approvalId: id, limit: 1000 });
        assert.equal(again.status, "denied");
        assert.equal(t.executed.length, 1, "never executes twice");
    });

    it("hands the user's feedback back on a denial, and denies a replay at once", async () => {
        const t = setup();
        const id = pendingId(await t.request("r1", ARGS));
        await drain();
        await t.service.decide(
            {
                id,
                channelId: "telegram",
                decision: "deny",
                feedback: "lieber morgen",
                decidedBy: "telegram:1",
            },
            "telegram",
        );
        const result = await t.service.resume({ agentrunId: "r1", approvalId: id, limit: 1000 });
        assert.equal(result.status, "denied");
        assert.match(result.status === "denied" ? result.message : "", /lieber morgen/);
        t.addRun("r2", "7");
        const replay = await t.request("r2", { subject: "Hello", to: "colleague@example.com" });
        assert.equal(replay.status === "denied" && replay.code, "ApprovalDenied");
        assert.equal(t.executed.length, 0);
    });

    it("lets a replayed run attach to the open approval and use its decision", async () => {
        const t = setup();
        const id = pendingId(await t.request("r1", ARGS));
        await drain();
        t.runStates.set("r1", "failed");
        t.addRun("r2", "7");
        assert.equal(pendingId(await t.request("r2", ARGS, "t9")), id);
        assert.equal(t.channel.sent.length, 1, "no second request");
        assert.equal(t.store.rows.get(id)?.waitingAgentrunId, "r2");
        await t.service.decide(
            { id, channelId: "telegram", decision: "allow", decidedBy: "telegram:1" },
            "telegram",
        );
        t.addRun("r3", "7");
        const executed = await t.request("r3", ARGS);
        assert.equal(executed.status, "executed");
        const fresh = await t.request("r3", ARGS, "t2");
        assert.notEqual(pendingId(fresh), id, "a consumed approval leads to a new one");
    });

    it("supersedes an orphaned approval when a replay makes a different call", async () => {
        const t = setup();
        const old = pendingId(await t.request("r1", ARGS));
        await drain();
        t.runStates.set("r1", "failed");
        t.addRun("r2", "7");
        const fresh = pendingId(await t.request("r2", { ...ARGS, subject: "Changed" }));
        await drain();
        assert.notEqual(fresh, old);
        assert.equal(t.store.rows.get(old)?.status, "superseded");
        assert.ok(t.channel.resolved.some((view) => view.id === old));
        const stale = await t.service.decide(
            { id: old, channelId: "telegram", decision: "allow", decidedBy: "telegram:1" },
            "telegram",
        );
        assert.equal(stale.isRecorded, false);
        assert.match(stale.message, /no longer open/);
    });

    it("refuses above approval.maxPending and inside the summary run", async () => {
        const t = setup({ config: { "approval.maxPending": 1 } });
        pendingId(await t.request("r1", ARGS));
        const second = await t.request("r1", { ...ARGS, subject: "Other" }, "t2");
        assert.equal(second.status === "denied" && second.code, "ApprovalUnavailable");
        const inSummary = await t.request("s1", ARGS);
        assert.equal(inSummary.status === "denied" && inSummary.code, "ApprovalUnavailable");
    });

    it("delivers without a summary when the summary run fails", async () => {
        const t = setup();
        t.failSummary();
        pendingId(await t.request("r1", ARGS));
        await drain();
        assert.equal(t.channel.sent.length, 1);
        assert.equal(t.channel.sent[0].summary, null);
    });

    it("denies when the request cannot be delivered", async () => {
        const t = setup();
        t.channel.isFailing = true;
        const id = pendingId(await t.request("r1", ARGS));
        await drain();
        assert.equal(t.store.rows.get(id)?.status, "denied");
        const result = await t.service.resume({ agentrunId: "r1", approvalId: id, limit: 1000 });
        assert.match(result.status === "denied" ? result.message : "", /could not be delivered/);
    });

    it("expires approvals past their deadline", async () => {
        const t = setup({ config: { "approval.ttl": "1s" } });
        const id = pendingId(await t.request("r1", ARGS));
        await drain();
        const row = t.store.rows.get(id) as ApprovalRow;
        t.store.rows.set(id, { ...row, expiresAt: new Date(Date.now() - 1000).toISOString() });
        t.service.start();
        t.service.stop();
        await drain();
        const result = await t.service.resume({ agentrunId: "r1", approvalId: id, limit: 1000 });
        assert.equal(result.status === "denied" && result.code, "ApprovalExpired");
    });

    it("takes the next chat message as the answer to a visible chat approval", async () => {
        const t = setup();
        const id = pendingId(await t.request("c1", ARGS));
        await drain();
        assert.equal(t.store.rows.get(id)?.originType, "chat");
        const handle = await t.service.interceptChatMessage({
            channelId: "telegram",
            text: "nicht an den, an die andere Adresse",
            sender: "telegram:1",
        });
        assert.ok(handle !== null);
        assert.equal(t.store.rows.get(id)?.status, "denied");
        assert.equal(t.store.rows.get(id)?.feedback, "nicht an den, an die andere Adresse");
        assert.equal(t.store.rows.get(id)?.decidedBy, "telegram:1");
        assert.equal(t.recorded.at(-1)?.state, "done", "the answer is recorded, not run");
    });

    it("passes unrelated messages on while only a handler approval is open", async () => {
        const t = setup();
        const id = pendingId(await t.request("r1", ARGS));
        await drain();
        assert.equal(
            await t.service.interceptChatMessage({ channelId: "telegram", text: "ja" }),
            null,
        );
        assert.ok(
            await t.service.interceptChatMessage({
                channelId: "telegram",
                text: "ok",
                replyToMessageRef: `ref-${id}`,
            }),
        );
        assert.equal(t.store.rows.get(id)?.status, "allowed");
        const t2 = setup();
        const id2 = pendingId(await t2.request("r1", ARGS));
        await drain();
        await t2.service.interceptChatMessage({
            channelId: "telegram",
            text: `/approve ${id2} deny not today`,
        });
        assert.equal(t2.store.rows.get(id2)?.feedback, "not today");
    });

    describe("plugin approvals", () => {
        const ask = (
            t: ReturnType<typeof setup>,
            extra: Partial<Parameters<typeof t.service.requestForPlugin>[1]> = {},
        ) =>
            t.service.requestForPlugin("browser", {
                originEventId: "7",
                title: "Submit the order",
                summary: "The automation shop-order will submit the order now.",
                details: { automation: "shop-order", step: "Submit the order" },
                ...extra,
            });

        it("delivers with the plugin's summary, without a summary run, and resolves allowed", async () => {
            const t = setup();
            const outcome = ask(t);
            await drain();
            assert.equal(t.summaries.length, 0, "no summary handler for plugin approvals");
            assert.equal(t.channel.sent.length, 1);
            assert.equal(
                t.channel.sent[0].summary,
                "The automation shop-order will submit the order now.",
            );
            assert.equal(t.channel.sent[0].tool, "browser: Submit the order");
            const id = t.channel.sent[0].id;
            await t.service.decide({
                id,
                channelId: "telegram",
                decision: "allow",
                decidedBy: "telegram:1",
            });
            assert.deepEqual(await outcome, { allowed: true });
            await drain();
            assert.equal(t.store.rows.get(id)?.status, "consumed");
            assert.equal(t.executed.length, 0, "the host executes nothing for plugin approvals");
        });

        it("passes a denial with the user's feedback", async () => {
            const t = setup();
            const outcome = ask(t);
            await drain();
            await t.service.decide({
                id: t.channel.sent[0].id,
                channelId: "telegram",
                decision: "deny",
                feedback: "not this month",
                decidedBy: "telegram:1",
            });
            assert.deepEqual(await outcome, {
                allowed: false,
                reason: "denied",
                feedback: "not this month",
            });
        });

        it("is withdrawn when the plugin aborts", async () => {
            const t = setup();
            const controller = new AbortController();
            const outcome = ask(t, { signal: controller.signal });
            await drain();
            controller.abort();
            const result = await outcome;
            assert.equal(result.allowed, false);
            assert.equal(result.allowed === false && result.reason, "withdrawn");
        });

        it("is not superseded as an orphan by a tool approval of the same event", async () => {
            const t = setup();
            const outcome = ask(t);
            await drain();
            const pluginId = t.channel.sent[0].id;
            pendingId(await t.request("r1", ARGS));
            await drain();
            assert.equal(t.store.rows.get(pluginId)?.status, "pending");
            await t.service.decide({
                id: pluginId,
                channelId: "telegram",
                decision: "allow",
                decidedBy: "telegram:1",
            });
            assert.deepEqual(await outcome, { allowed: true });
        });

        it("is unavailable without an origin event", async () => {
            const t = setup();
            const result = await t.service.requestForPlugin("browser", {
                originEventId: "404",
                title: "x",
                summary: "y",
                details: {},
            });
            assert.equal(result.allowed === false && result.reason, "unavailable");
        });
    });
});
