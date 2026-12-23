import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { LanguageModelV4, LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { modelRefLabel, splitReasoningSuffix, withReasoningLevel } from "./ModelRef.js";

describe("splitReasoningSuffix", () => {
    it("splits a known level off and normalizes its case", () => {
        assert.deepEqual(splitReasoningSuffix("hetzner/zai-org/GLM-5.3-Flash@High"), {
            ref: "hetzner/zai-org/GLM-5.3-Flash",
            reasoning: "high",
        });
        assert.deepEqual(splitReasoningSuffix("smart@none"), { ref: "smart", reasoning: "none" });
    });

    it("keeps @-parts of model ids that are not levels", () => {
        for (const ref of [
            "requesty/gpt-5.4@eu",
            "google-vertex/claude-opus-4-5@20251101",
            "google-vertex/claude-sonnet-5@default",
            "cloudflare-workers-ai/@cf/meta/llama-3.3-70b-instruct-fp8-fast",
            "fast@hihg",
            "@high",
            "zai-org/GLM-5.1",
        ]) {
            assert.deepEqual(splitReasoningSuffix(ref), { ref });
        }
    });

    it("splits only the last @", () => {
        assert.deepEqual(splitReasoningSuffix("requesty/gpt-5.4@eu@xhigh"), {
            ref: "requesty/gpt-5.4@eu",
            reasoning: "xhigh",
        });
    });
});

describe("modelRefLabel", () => {
    it("appends the level only when one is set", () => {
        assert.equal(modelRefLabel({ provider: "hetzner", modelId: "a/b" }), "hetzner/a/b");
        assert.equal(
            modelRefLabel({ provider: "hetzner", modelId: "a/b", reasoning: "low" }),
            "hetzner/a/b@low",
        );
    });
});

/**
 * A fake model that records the call options it receives.
 *
 * @param seen Receives the options of every call.
 * @returns The fake model.
 */
function recordingModel(seen: LanguageModelV4CallOptions[]): LanguageModelV4 {
    return {
        specificationVersion: "v4",
        provider: "fake",
        modelId: "fake-model",
        supportedUrls: {},
        doGenerate: async (options) => {
            seen.push(options);
            return {} as Awaited<ReturnType<LanguageModelV4["doGenerate"]>>;
        },
        doStream: async (options) => {
            seen.push(options);
            return {} as Awaited<ReturnType<LanguageModelV4["doStream"]>>;
        },
    };
}

describe("withReasoningLevel", () => {
    it("adds the level to generate and stream calls", async () => {
        const seen: LanguageModelV4CallOptions[] = [];
        const model = withReasoningLevel(recordingModel(seen), "high");
        await model.doGenerate({ prompt: [] });
        await model.doStream({ prompt: [] });
        assert.deepEqual(
            seen.map((options) => options.reasoning),
            ["high", "high"],
        );
        assert.equal(model.provider, "fake");
        assert.equal(model.modelId, "fake-model");
    });

    it("keeps a level the caller set explicitly", async () => {
        const seen: LanguageModelV4CallOptions[] = [];
        const model = withReasoningLevel(recordingModel(seen), "high");
        await model.doGenerate({ prompt: [], reasoning: "provider-default" });
        assert.equal(seen[0]?.reasoning, "provider-default");
    });
});
