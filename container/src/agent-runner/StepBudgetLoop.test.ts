import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { jsonSchema, ToolLoopAgent, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { StepBudget } from "./StepBudget.js";

/**
 * A model that answers every step with a call to the tool `work`.
 *
 * @returns The mock model.
 */
function alwaysCallingModel(): MockLanguageModelV4 {
    let call = 0;
    return new MockLanguageModelV4({
        doGenerate: async () => {
            call++;
            return {
                content: [
                    { type: "tool-call", toolCallId: `c${call}`, toolName: "work", input: "{}" },
                ],
                finishReason: { unified: "tool-calls", raw: "tool_calls" },
                usage: {
                    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 1, text: 1, reasoning: 0 },
                },
                warnings: [],
            };
        },
    });
}

/**
 * Run a tool loop wired like `AgentRunner`: `stopWhen` on the live budget.
 *
 * @param budget The budget.
 * @param onWork Called on every `work` call with its 1-based number.
 * @returns Steps the loop took.
 */
async function runLoop(budget: StepBudget, onWork: (callNumber: number) => void): Promise<number> {
    let calls = 0;
    const agent = new ToolLoopAgent({
        model: alwaysCallingModel(),
        tools: {
            work: tool({
                inputSchema: jsonSchema<Record<string, never>>({ type: "object" }),
                execute: async () => {
                    calls++;
                    onWork(calls);
                    return "ok";
                },
            }),
        },
        maxRetries: 0,
        stopWhen: ({ steps }) => steps.length >= budget.current,
    });
    const result = await agent.generate({
        prompt: "go",
        onStepEnd: () =>
            budget.recordStep({ reasoningText: null, text: null, toolCalls: [], toolResults: [] }),
    });
    return result.steps.length;
}

describe("tool loop on a live step budget", () => {
    it("stops at the start budget without a grant", async () => {
        assert.equal(await runLoop(new StepBudget(3, 10), () => {}), 3);
    });

    it("runs on past the start budget once a grant raised the limit mid-run", async () => {
        const budget = new StepBudget(3, 10);
        const steps = await runLoop(budget, (callNumber) => {
            if (callNumber === 3) {
                budget.applyGrant({ requested: 2, granted: 2, reason: "r", judgement: "ok" });
            }
        });
        assert.equal(steps, 5);
        assert.equal(budget.stepsTaken, 5);
    });
});
