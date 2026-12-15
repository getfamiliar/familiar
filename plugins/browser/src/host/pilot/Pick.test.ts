import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { HostLanguageModel } from "@getfamiliar/shared";
import { MockLanguageModelV4 } from "ai/test";
import { modelPicker, pickDecision } from "./Pick.js";

describe("pickDecision", () => {
    it("sorts and deduplicates positions", () => {
        assert.deepEqual(pickDecision({ indices: [2, 0, 2], reason: "r" }, 3), {
            indices: [0, 2],
            reason: "r",
        });
        assert.deepEqual(pickDecision({ indices: [] }, 3).indices, []);
    });

    it("refuses an answer without positions or with a position outside the list", () => {
        assert.throws(() => pickDecision({ chosen: [0] }, 3), /list of entry numbers/);
        assert.throws(() => pickDecision({ indices: [3] }, 3), /not in the list/);
        assert.throws(() => pickDecision({ indices: [1.5] }, 3), /not in the list/);
    });
});

describe("modelPicker", () => {
    it("sends the numbered entries and the instruction, and reads positions back", async () => {
        const prompts: string[] = [];
        const model = new MockLanguageModelV4({
            doGenerate: async (options) => {
                prompts.push(JSON.stringify(options.prompt));
                return {
                    content: [{ type: "text", text: '{"indices": [1], "reason": "newest date"}' }],
                    finishReason: { unified: "stop", raw: "stop" },
                    usage: {
                        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                        outputTokens: { total: 1, text: 1, reasoning: 0 },
                    },
                    warnings: [],
                };
            },
        });
        const picker = modelPicker(
            { model, label: "mock/m", provider: "mock", modelId: "m" } as HostLanguageModel,
            () => "Now: 15 Dec 2026.",
        );
        const decision = await picker(
            [{ date: "01.11." }, { date: "01.12." }],
            "die neueste",
            new AbortController().signal,
        );
        assert.deepEqual(decision, { indices: [1], reason: "newest date" });
        assert.match(prompts[0] ?? "", /Instruction: die neueste/);
        assert.match(prompts[0] ?? "", /1: \{\\"date\\":\\"01\.12\.\\"\}/);
        assert.match(prompts[0] ?? "", /Now: 15 Dec 2026/);
    });
});
