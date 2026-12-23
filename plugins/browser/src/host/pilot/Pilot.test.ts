import { strict as assert } from "node:assert";
import path from "node:path";
import { describe, it } from "node:test";
import type { HostLanguageModel } from "@getfamiliar/shared";
import { MockLogger } from "@getfamiliar/shared/testing";
import { MockLanguageModelV4 } from "ai/test";
import { BrowserPrompts } from "../Prompts.js";
import type { Automation, AutomationParameter } from "../store/Automation.js";
import { normalizeParameterValue } from "../store/Automation.js";
import { bindParameters, InvalidParametersError } from "./Pilot.js";

/** The prompts as shipped. */
const PROMPTS = new BrowserPrompts(
    path.join(import.meta.dirname, "..", "..", "..", "workspace-template"),
    new MockLogger(),
);

/** A pilot that answers with the given JSON and records the prompt it got. */
function pilot(answer: Record<string, unknown>, seen: string[]): HostLanguageModel {
    const model = new MockLanguageModelV4({
        doGenerate: async (options) => {
            seen.push(JSON.stringify(options.prompt));
            return {
                content: [{ type: "text", text: JSON.stringify(answer) }],
                finishReason: { unified: "stop", raw: "stop" },
                usage: {
                    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 1, text: 1, reasoning: 0 },
                },
                warnings: [],
            };
        },
    });
    return { model, label: "mock/pilot", provider: "mock", modelId: "pilot" } as HostLanguageModel;
}

const MODE: AutomationParameter = {
    name: "mode",
    description: "which messages",
    type: "choice",
    options: ["unread", "newest"],
};
const COUNT: AutomationParameter = { name: "count", description: "how many", type: "number" };

/** An automation with the given parameters. */
function automation(parameters: AutomationParameter[]): Automation {
    return { id: "inbox", description: "downloads messages", parameters } as unknown as Automation;
}

describe("parameter values", () => {
    it("brings choices to their option's spelling and numbers to digits", () => {
        assert.deepEqual(normalizeParameterValue(MODE, " Newest "), { value: "newest" });
        assert.deepEqual(normalizeParameterValue(COUNT, "3,0"), { value: "3" });
        const wrong = normalizeParameterValue(MODE, "latest");
        assert.ok("problem" in wrong && /one of "unread", "newest"/.test(wrong.problem));
        assert.ok("problem" in normalizeParameterValue(COUNT, "drei"));
    });
});

describe("bindParameters", () => {
    it("offers choices as an enum and numbers as numbers", async () => {
        const seen: string[] = [];
        const values = await bindParameters(
            pilot({ mode: "newest", count: 1 }, seen),
            automation([MODE, COUNT]),
            "die neueste",
            "",
            PROMPTS,
        );
        assert.deepEqual(values, { mode: "newest", count: "1" });
        assert.match(seen[0] ?? "", /\\"enum\\":\[\\"unread\\",\\"newest\\",null\]/);
        assert.match(seen[0] ?? "", /\\"count\\":\{\\"type\\":\[\\"number\\",\\"null\\"\]/);
    });

    it("refuses a value that is none of the options", async () => {
        await assert.rejects(
            bindParameters(
                pilot({ mode: "latest", count: 1 }, []),
                automation([MODE, COUNT]),
                "x",
                "",
                PROMPTS,
            ),
            InvalidParametersError,
        );
    });
});
