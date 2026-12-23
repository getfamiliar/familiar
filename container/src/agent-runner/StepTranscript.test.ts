import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { RecordedStep } from "./StepBudget.js";
import { renderJudgeTranscript } from "./StepTranscript.js";

/**
 * A step with one tool call and its result.
 *
 * @param index Distinguishes the steps.
 * @param reasoning Reasoning text.
 * @returns The step.
 */
function step(index: number, reasoning: string): RecordedStep {
    return {
        reasoningText: reasoning,
        text: index === 1 ? "Looking it up." : null,
        toolCalls: [
            {
                toolCallId: `c${index}`,
                toolName: "tool_call",
                input: { name: "mail_search", arguments: { query: `q${index}` } },
            },
        ],
        toolResults: [
            index === 2
                ? { toolCallId: `c${index}`, type: "tool-error", error: "timeout" }
                : { toolCallId: `c${index}`, type: "tool-result", output: { hits: index } },
        ],
    };
}

describe("renderJudgeTranscript", () => {
    it("renders every step with reasoning, text and the unwrapped tool calls", () => {
        const text = renderJudgeTranscript([step(1, "plan A"), step(2, "plan B")]);
        assert.match(text, /## Step 1\n\*\*Reasoning:\*\* plan A\n\*\*Text:\*\* Looking it up\./);
        assert.match(text, /- `mail_search` \{"query":"q1"\} → result: \{"hits":1\}/);
        assert.match(text, /## Step 2[\s\S]*→ ERROR: timeout/);
    });

    it("cuts long texts and marks the cut", () => {
        const text = renderJudgeTranscript([step(1, "x".repeat(50))], {
            reasoningChars: 10,
            textChars: 100,
            toolChars: 100,
            totalChars: 100_000,
        });
        assert.match(text, /\*\*Reasoning:\*\* x{10}… \[50 chars\]/);
    });

    it("shortens the oldest reasoning first when over the total, keeping every step", () => {
        const steps = [1, 3, 4, 5].map((index) => step(index, `${index}`.repeat(1000)));
        const text = renderJudgeTranscript(steps, {
            reasoningChars: 1000,
            textChars: 100,
            toolChars: 100,
            totalChars: 2600,
        });
        assert.ok(text.length <= 2600, `length ${text.length}`);
        assert.match(text, /## Step 1\n\*\*Reasoning:\*\* 1{200}…/);
        assert.match(text, /## Step 4\n\*\*Reasoning:\*\* 5{1000}\n/);
        for (const index of [1, 2, 3, 4]) {
            assert.match(text, new RegExp(`## Step ${index}\\n`));
        }
    });

    it("says so when nothing ran yet", () => {
        assert.equal(renderJudgeTranscript([]), "(no finished steps yet)");
    });
});
