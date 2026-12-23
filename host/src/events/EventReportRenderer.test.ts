import assert from "node:assert";
import { describe, it } from "node:test";
import type { AgentRunRow, EventRow, InferenceEventRow, StepResultRow } from "@getfamiliar/shared";
import { renderAgentrunReport, renderEventReport } from "./EventReportRenderer.js";

function fakeEvent(over: Partial<EventRow> = {}): EventRow {
    return {
        id: "302",
        topic: "chat:cli",
        priority: 100,
        state: "done",
        payload: { abc: "def" },
        idempotencyKey: null,
        isChat: true,
        preferredChatChannelId: "cli",
        prompt: "hello there",
        isExactTopic: false,
        privileged: true,
        originTopic: null,
        outputChatOnFailure: false,
        createdAt: new Date(0),
        updatedAt: new Date(0),
        ...over,
    } as EventRow;
}

function fakeRun(over: Partial<AgentRunRow>): AgentRunRow {
    return {
        id: "3289",
        eventId: "302",
        parentAgentrunId: null,
        topic: "chat:cli",
        isExactTopic: false,
        handlerPath: null,
        model: "featherless/x",
        priority: 100,
        state: "done",
        prompt: null,
        systemPrompt: null,
        initialMessages: null,
        payload: null,
        result: null,
        resultText: null,
        error: null,
        privileged: true,
        originTopic: null,
        calltype: null,
        retryCount: 0,
        notBefore: null,
        createdAt: new Date(0),
        updatedAt: new Date(0),
        ...over,
    } as AgentRunRow;
}

function fakeStep(over: Partial<StepResultRow>): StepResultRow {
    return {
        id: "1",
        agentRunId: "3289",
        eventId: "302",
        stepNumber: 0,
        finishReason: "tool-calls",
        resultText: null,
        reasoningText: null,
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        inputTokensNoCache: null,
        inputTokensCacheRead: null,
        inputTokensCacheWrite: null,
        outputTokensText: null,
        outputTokensReasoning: null,
        toolCallCount: 0,
        toolCalls: [],
        toolResults: [],
        rawResult: null,
        createdAt: new Date(0),
        ...over,
    } as StepResultRow;
}

/**
 * Build a representative tree:
 *   root #3289 (done)
 *     step01: thinking + fs_read
 *     step02: start_subagent  -> child #3290 (started, done)
 *                                 step01: start_subagent -> grandchild #3293 (started, done)
 *     step03: schedule_subagent (immediate -> #3291 scheduled/pending),
 *             schedule_subagent (deferred -> placeholder)
 *     step04: stop
 *   orphan #3294 (started, done) — no matching tool call
 */
function buildTree(): {
    event: EventRow;
    runs: AgentRunRow[];
    stepsByRun: Map<string, readonly StepResultRow[]>;
} {
    const event = fakeEvent();
    const root = fakeRun({
        id: "3289",
        resultText: "the final answer",
        systemPrompt: "SYSTEM PROMPT BODY",
        initialMessages: [{ role: "user", content: "hi" }],
    });
    const child = fakeRun({
        id: "3290",
        parentAgentrunId: "3289",
        topic: "chat:respond",
        isExactTopic: true,
        calltype: "started",
        resultText: "respond done",
    });
    const grandchild = fakeRun({
        id: "3293",
        parentAgentrunId: "3290",
        topic: "chat:summarize",
        isExactTopic: true,
        calltype: "started",
        resultText: "grandchild done",
    });
    const immediate = fakeRun({
        id: "3291",
        parentAgentrunId: "3289",
        topic: "chat:notify",
        isExactTopic: true,
        calltype: "scheduled",
        state: "pending",
    });
    const orphan = fakeRun({
        id: "3294",
        parentAgentrunId: "3289",
        topic: "chat:stray",
        isExactTopic: true,
        calltype: "started",
        resultText: "orphan done",
    });

    const stepsByRun = new Map<string, readonly StepResultRow[]>();
    stepsByRun.set("3289", [
        fakeStep({
            id: "s0",
            stepNumber: 0,
            reasoningText: "thinking one",
            totalTokens: 100,
            inputTokensCacheRead: 30,
            inputTokensNoCache: 20,
            outputTokensText: 10,
            outputTokensReasoning: 5,
            toolCalls: [{ toolCallId: "c1", toolName: "fs_read", input: { path: "a.md" } }],
            toolResults: [{ type: "tool-result", toolCallId: "c1", output: "file contents here" }],
        }),
        fakeStep({
            id: "s1",
            stepNumber: 1,
            toolCalls: [
                { toolCallId: "c2", toolName: "start_subagent", input: { topic: "chat:respond" } },
            ],
            toolResults: [{ type: "tool-result", toolCallId: "c2", output: "respond done" }],
        }),
        fakeStep({
            id: "s2",
            stepNumber: 2,
            toolCalls: [
                {
                    toolCallId: "c3",
                    toolName: "schedule_subagent",
                    input: { topic: "chat:notify" },
                },
                {
                    toolCallId: "c4",
                    toolName: "schedule_subagent",
                    input: { topic: "chat:digest" },
                },
            ],
            toolResults: [
                { type: "tool-result", toolCallId: "c3", output: { agentrunId: "3291" } },
                {
                    type: "tool-result",
                    toolCallId: "c4",
                    output: { key: "k1", when: "2026-05-30 11:30:00" },
                },
            ],
        }),
        fakeStep({ id: "s3", stepNumber: 3, finishReason: "stop" }),
    ]);
    stepsByRun.set("3290", [
        fakeStep({
            id: "s10",
            agentRunId: "3290",
            stepNumber: 0,
            toolCalls: [
                {
                    toolCallId: "g1",
                    toolName: "start_subagent",
                    input: { topic: "chat:summarize" },
                },
            ],
            toolResults: [{ type: "tool-result", toolCallId: "g1", output: "grandchild done" }],
        }),
    ]);
    stepsByRun.set("3293", [
        fakeStep({ id: "s20", agentRunId: "3293", stepNumber: 0, finishReason: "stop" }),
    ]);
    stepsByRun.set("3294", [
        fakeStep({ id: "s30", agentRunId: "3294", stepNumber: 0, finishReason: "stop" }),
    ]);

    return { event, runs: [root, child, grandchild, immediate, orphan], stepsByRun };
}

describe("renderEventReport — structure & correlation", () => {
    it("renders the event header and field table in the new order", () => {
        const { event, runs, stepsByRun } = buildTree();
        const md = renderEventReport(event, runs, stepsByRun, { verbosity: 0, truncate: false });
        assert.match(md, /# Event #302 \(created 1970-01-01 \d{2}:\d{2}:\d{2}\)/);
        assert.match(md, /\| Topic \| `chat:cli` \|/);
        assert.match(md, /\| Exact Topic \| no \(falls back up the chain\) \|/);
        assert.match(md, /\| Output is Chat Message \| yes \|/);
        assert.match(md, /\| Preferred Chat Channel \| cli \|/);
        assert.match(md, /\| Idempotency Key \| — \|/);
        assert.match(md, /\| State \| Done \|/);
        assert.match(md, /\*\*Prompt:\*\*\n\n> hello there/);
        assert.match(md, /\*\*Payload:\*\*\n\n```json/);
    });

    it("renders the root agentrun block and numbered step protocol", () => {
        const { event, runs, stepsByRun } = buildTree();
        const md = renderEventReport(event, runs, stepsByRun, { verbosity: 0, truncate: false });
        assert.match(md, /## Root agentrun #3289 \(started 1970-01-01/);
        assert.match(md, /Using handler topic `chat:cli` with model `featherless\/x`\./);
        assert.match(md, /### Step Protocol/);
        assert.match(md, /01\. Step/);
        assert.match(md, / {4}Thinking: __thinking one__/);
        assert.match(md, / {4}tool_call: fs_read/);
        assert.match(md, /02\. Step/);
        assert.match(md, /04\. Step/);
        assert.match(md, / {4}stop/);
    });

    it("nests a called subagent inline as a blockquote after its step", () => {
        const { event, runs, stepsByRun } = buildTree();
        const md = renderEventReport(event, runs, stepsByRun, { verbosity: 0, truncate: false });
        assert.match(md, /> ### Agentrun #3290 \(started 1970-01-01/);
        // Blank lines inside the quote are a bare ">" (not "> "), so the
        // blockquote survives the heading -> body boundary.
        assert.match(md, /> ### Agentrun #3290 \(started[^\n]*\n>\n/);
    });

    it("double-prefixes a grandchild (start_subagent within a started child)", () => {
        const { event, runs, stepsByRun } = buildTree();
        const md = renderEventReport(event, runs, stepsByRun, { verbosity: 0, truncate: false });
        assert.match(md, /> > ### Agentrun #3293 \(started 1970-01-01/);
    });

    it("matches an immediate schedule child by id and renders its pending stub", () => {
        const { event, runs, stepsByRun } = buildTree();
        const md = renderEventReport(event, runs, stepsByRun, { verbosity: 0, truncate: false });
        assert.match(md, /> ### Agentrun #3291 \(queued for execution\)/);
    });

    it("renders a deferred schedule as an inline placeholder, no child block", () => {
        const { event, runs, stepsByRun } = buildTree();
        const md = renderEventReport(event, runs, stepsByRun, { verbosity: 0, truncate: false });
        assert.match(md, /> ### Scheduled handler `chat:digest` — wakeup at 2026-05-30 11:30:00/);
    });

    it("renders an uncorrelated child as an orphan after the last step", () => {
        const { event, runs, stepsByRun } = buildTree();
        const md = renderEventReport(event, runs, stepsByRun, { verbosity: 0, truncate: false });
        assert.match(md, /> _\(could not correlate to a tool call\)_/);
        assert.match(md, /> ### Agentrun #3294 \(started 1970-01-01/);
    });

    it("renders the event-level final result", () => {
        const { event, runs, stepsByRun } = buildTree();
        const md = renderEventReport(event, runs, stepsByRun, { verbosity: 0, truncate: false });
        assert.match(md, /## Final Result\n\n> the final answer/);
    });

    it("closes a finished event with the token total across the whole tree", () => {
        const { event, runs, stepsByRun } = buildTree();
        const md = renderEventReport(event, runs, stepsByRun, { verbosity: 0, truncate: false });
        // Only the root's first step carries usage (total 100, breakdown 30/20/10/5).
        assert.match(
            md,
            /\*\*Tokens used across the event:\*\* 100 \(30 cached in \+ 20 in \+ 10 text out \+ 5 reasoning out\)/,
        );
        // It sits below the final result.
        assert.ok(md.indexOf("Tokens used across the event") > md.indexOf("## Final Result"));
    });

    it("escapes backticks in reasoning so a stray fence cannot collapse the lines", () => {
        const event = fakeEvent();
        const runs = [fakeRun({ id: "1", resultText: "ok" })];
        const stepsByRun = new Map<string, readonly StepResultRow[]>([
            [
                "1",
                [
                    fakeStep({
                        id: "s0",
                        agentRunId: "1",
                        reasoningText: "Looking at the prompt:\n```\n# Runtime\n```\ndone.",
                    }),
                ],
            ],
        ]);
        const md = renderEventReport(event, runs, stepsByRun, { verbosity: 0, truncate: false });
        // The model's triple backtick is emitted backslash-escaped, so the
        // markdown renderer treats it as literal text instead of opening a
        // code span that swallows the following lines.
        assert.ok(md.includes("\\`\\`\\`"), "backticks were not escaped");
        assert.ok(
            !/(?<!\\)```/.test(md.split("### Step Protocol")[1]),
            "an unescaped fence leaked",
        );
    });

    it("level 0 omits token suffix, system prompt, and message history", () => {
        const { event, runs, stepsByRun } = buildTree();
        const md = renderEventReport(event, runs, stepsByRun, { verbosity: 0, truncate: false });
        assert.ok(!md.includes("tokens total"));
        assert.ok(!md.includes("**System Prompt:**"));
        assert.ok(!md.includes("**Initial message history:**"));
        assert.ok(!md.includes("```javascript"));
    });
});

describe("renderEventReport — verbosity levels", () => {
    it("level 1 adds the token suffix and the system prompt", () => {
        const { event, runs, stepsByRun } = buildTree();
        const md = renderEventReport(event, runs, stepsByRun, { verbosity: 1, truncate: false });
        assert.match(
            md,
            /\*\*01\. Step:\*\* __\(100 tokens total: 30 cached in \+ 20 in \+ 10 text out \+ 5 reasoning out\)__/,
        );
        assert.match(md, /\*\*System Prompt:\*\*\n\n> SYSTEM PROMPT BODY/);
        assert.ok(!md.includes("**Initial message history:**"));
    });

    it("level 2 adds tool I/O blocks and the initial message history", () => {
        const { event, runs, stepsByRun } = buildTree();
        const md = renderEventReport(event, runs, stepsByRun, { verbosity: 2, truncate: false });
        assert.match(md, /\*\*Initial message history:\*\*/);
        assert.match(md, /\* `\[user\]`: hi/);
        assert.match(md, /```javascript/);
        // String tool output renders as a backtick template, preserving text.
        assert.match(md, /fs_read\(\{[\s\S]*?\}\) => `\nfile contents here\n`/);
        // Object tool output renders as JSON.
        assert.match(md, /schedule_subagent\([\s\S]*?\) => \{\n\s+"agentrunId": "3291"\n\}/);
    });

    it("level 2 shows the not-recorded note when initial_messages is null", () => {
        const { event, runs, stepsByRun } = buildTree();
        const md = renderEventReport(event, runs, stepsByRun, { verbosity: 2, truncate: false });
        // The child #3290 has no captured initial messages.
        assert.match(
            md,
            /_Not recorded\. Set inference\.captureInitialMessageHistory to true in the config to enable recording\._/,
        );
    });
});

describe("renderEventReport — truncation & pending", () => {
    it("truncate:true caps long prose; truncate:false keeps it", () => {
        const longPrompt = "x".repeat(400);
        const event = fakeEvent({ prompt: longPrompt });
        const runs = [fakeRun({ id: "1", resultText: "ok" })];
        const stepsByRun = new Map<string, readonly StepResultRow[]>([["1", []]]);

        const truncated = renderEventReport(event, runs, stepsByRun, {
            verbosity: 0,
            truncate: true,
        });
        const full = renderEventReport(event, runs, stepsByRun, { verbosity: 0, truncate: false });
        assert.ok(truncated.includes("…"));
        assert.ok(!truncated.includes(longPrompt));
        assert.ok(full.includes(longPrompt));
    });

    it("a still-running root shows a pending final result", () => {
        const event = fakeEvent({ state: "running" });
        const runs = [fakeRun({ id: "1", state: "running", resultText: null })];
        const stepsByRun = new Map<string, readonly StepResultRow[]>([["1", []]]);
        const md = renderEventReport(event, runs, stepsByRun, { verbosity: 0, truncate: false });
        assert.match(md, /## Final Result\n\n> __still pending__/);
        assert.match(md, /_\(no steps recorded\)_/);
        // No event-wide token total until the event settles.
        assert.ok(!md.includes("Tokens used across the event"));
    });
});

describe("handler line", () => {
    it("names the handler file that ran, when known", () => {
        const { event, runs, stepsByRun } = buildTree();
        const opts = { verbosity: 0, truncate: true } as const;
        const stamped = runs.map((run) => ({ ...run, handlerPath: "chat/index.md" }));
        assert.match(
            renderEventReport(event, stamped, stepsByRun, opts),
            /Using handler topic `[^`]+` \(`chat\/index\.md`\) with model/,
        );
        assert.match(
            renderEventReport(event, runs, stepsByRun, opts),
            /Using handler topic `[^`]+` with model/,
        );
    });
});

describe("aborted model calls", () => {
    const call: InferenceEventRow = {
        id: "1",
        provider: "p",
        model: "m",
        agentRunId: "3289",
        outcome: "retryable",
        statusCode: null,
        errorExcerpt: "the model stopped sending",
        durationMs: 341_000,
        partialOutput: `START${"x".repeat(400)}END`,
        occurredAt: new Date(0),
    };

    it("shows the reason, the runtime and the end of the output", () => {
        const { event, runs, stepsByRun } = buildTree();
        const calls = new Map([["3289", [call, { ...call, id: "2", partialOutput: "" }]]]);
        const md = renderEventReport(
            event,
            runs,
            stepsByRun,
            { verbosity: 0, truncate: true },
            calls,
        );
        assert.match(md, /### Aborted model calls/);
        assert.match(md, /`p\/m` after 341 s: the model stopped sending/);
        assert.match(md, /> …x+END/);
        assert.ok(!md.includes("START"));
        assert.match(md, /no output had arrived/);
    });

    it("adds no section when there are none", () => {
        const { event, runs, stepsByRun } = buildTree();
        const md = renderEventReport(event, runs, stepsByRun, { verbosity: 0, truncate: true });
        assert.ok(!md.includes("Aborted model calls"));
    });
});

describe("renderAgentrunReport", () => {
    it("renders a single agentrun subtree without the event header", () => {
        const { runs, stepsByRun } = buildTree();
        const root = runs[0];
        const md = renderAgentrunReport(root, runs, stepsByRun, { verbosity: 0, truncate: false });
        assert.ok(!md.includes("# Event #"));
        assert.match(md, /## Agentrun #3289 \(started 1970-01-01/);
        // Descendants still nest inline.
        assert.match(md, /> ### Agentrun #3290 \(started 1970-01-01/);
        assert.match(md, /## Final Result\n\n> the final answer/);
    });
});
