import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, it } from "node:test";
import type { AgentRunRow, ToolRunContext } from "@getfamiliar/shared";
import { MockAgentRunBus, MockBusStore } from "@getfamiliar/shared/testing";
import { StepBudget } from "../agent-runner/StepBudget.js";
import { HandlerFile } from "../HandlerFile.js";
import { buildExtendStepBudgetTool, STEP_EXTENSION_JUDGE_TOPIC } from "./extendStepBudget.js";

/** A parent agentrun row. */
const PARENT: AgentRunRow = {
    id: "100",
    eventId: "7",
    parentAgentrunId: null,
    topic: "mail:digest",
    isExactTopic: true,
    priority: 50,
    state: "running",
    prompt: "Summarize the week",
    payload: {},
    result: null,
    resultText: null,
    error: null,
    privileged: true,
    originTopic: null,
    calltype: null,
    retryCount: 0,
    notBefore: null,
    model: null,
    systemPrompt: null,
    initialMessages: null,
    createdAt: new Date(),
    updatedAt: new Date(),
};

/** What the fake tool context spilled. */
let spills: { name: string; contents: string }[];

const TOOL_CTX: ToolRunContext = {
    limit: 10000,
    spill: async (name, contents) => {
        spills.push({ name, contents: contents.toString("utf8") });
        return `/scratch/7/.${name}`;
    },
};

beforeEach(() => {
    spills = [];
    const root = mkdtempSync(path.join(tmpdir(), "extend-step-budget-test-"));
    mkdirSync(path.join(root, "system"), { recursive: true });
    writeFileSync(path.join(root, "system", "step-extension.md"), "# judge\n");
    HandlerFile.setWorkspaceRoot(root);
});

/**
 * A budget of 5 steps (ceiling 20) with `taken` finished steps.
 *
 * @param taken Steps already taken.
 * @returns The budget.
 */
function budgetAfter(taken: number): StepBudget {
    const budget = new StepBudget(5, 20);
    for (let index = 0; index < taken; index++) {
        budget.recordStep({
            reasoningText: `thinking ${index}`,
            text: null,
            toolCalls: [{ toolCallId: `c${index}`, toolName: "fs_read", input: { path: "a" } }],
            toolResults: [{ toolCallId: `c${index}`, type: "tool-result", output: "ok" }],
        });
    }
    return budget;
}

/**
 * Run the tool with a judge that answers `judgeAnswer`.
 *
 * @param budget The run's budget.
 * @param input Tool input.
 * @param judgeAnswer The judge run's result text, or null for a failed judge.
 * @returns The tool answer and the judge run the tool started.
 */
async function callTool(
    budget: StepBudget,
    input: Record<string, unknown>,
    judgeAnswer: string | null,
): Promise<{ answer: unknown; judge: AgentRunRow | undefined }> {
    const store = new MockBusStore();
    const bus = new MockAgentRunBus(store);
    const tool = buildExtendStepBudgetTool({
        bus: bus as unknown as Parameters<typeof buildExtendStepBudgetTool>[0]["bus"],
        parent: PARENT,
        waitForSubagent: async (childId) => {
            const child = store.agentruns.get(childId);
            assert.ok(child);
            return judgeAnswer === null
                ? { ...child, state: "failed", error: "model exploded" }
                : { ...child, state: "done", resultText: judgeAnswer };
        },
        budget,
        ctx: TOOL_CTX,
        lineageOrigin: "mail:digest",
    }) as unknown as {
        execute: (input: Record<string, unknown>, opts: unknown) => Promise<unknown>;
    };
    const answer = await tool.execute(input, { toolCallId: "t1", messages: [] });
    return { answer, judge: store.childrenOf(PARENT.id)[0] };
}

describe("extend_step_budget", () => {
    it("starts the judge with the request and the whole transcript, then applies its grant", async () => {
        const budget = budgetAfter(3);
        const { answer, judge } = await callTool(
            budget,
            { reason: "two of three mails summarized", steps: 4 },
            "GRANT 3\nSteady progress.",
        );

        assert.equal(judge?.topic, STEP_EXTENSION_JUDGE_TOPIC);
        assert.equal(judge?.calltype, "started");
        assert.equal(judge?.privileged, true);
        assert.match(judge?.prompt ?? "", /Requested: 4 more steps/);
        assert.match(judge?.prompt ?? "", /two of three mails summarized/);
        assert.match(judge?.prompt ?? "", /\/scratch\/7\/\.step-extension-transcript\.md/);
        assert.equal(spills.length, 1);
        assert.match(spills[0]?.contents ?? "", /## Step 3\n\*\*Reasoning:\*\* thinking 2/);
        assert.equal(budget.current, 8);
        assert.match(String(answer), /Granted 3 more steps — the limit is now 8/);
    });

    it("keeps the limit on a denial and tells the run to finish", async () => {
        const budget = budgetAfter(4);
        const { answer } = await callTool(
            budget,
            { reason: "almost done", steps: 5 },
            "DENY\nLoops.",
        );
        assert.equal(budget.current, 5);
        assert.match(String(answer), /Denied — no steps added[\s\S]*Loops\./);
    });

    it("refuses without a judge while many steps are left or at the ceiling", async () => {
        await assert.rejects(
            callTool(budgetAfter(0), { reason: "r", steps: 3 }, "GRANT 3"),
            /TooEarly|steps are still left/,
        );
        const full = new StepBudget(5, 5);
        await assert.rejects(callTool(full, { reason: "r", steps: 3 }, "GRANT 3"), /ceiling of 5/);
        assert.equal(spills.length, 0);
    });

    it("adds nothing when the judge run fails", async () => {
        const budget = budgetAfter(4);
        await assert.rejects(
            callTool(budget, { reason: "r", steps: 3 }, null),
            /judge failed \(model exploded\)/,
        );
        assert.equal(budget.current, 5);
    });
});
