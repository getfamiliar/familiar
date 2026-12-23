import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { OutputLimitReachedError } from "./OutputLimitReachedError.js";

describe("OutputLimitReachedError", () => {
    it("names the limit and the last thought when no answer was written", () => {
        const err = new OutputLimitReachedError(
            { text: "", finishReason: "length", steps: [{ reasoningText: "one more script" }] },
            4096,
        );
        assert.match(err.message, /output limit of 4096 tokens/);
        assert.match(err.message, /No answer had been written.*one more script/);
    });

    it("keeps the end of an unfinished answer", () => {
        const text = `START${"x".repeat(5_000)}END`;
        const err = new OutputLimitReachedError(
            { text, finishReason: "length", steps: [{ text }] },
            undefined,
        );
        assert.match(err.message, /provider's default output limit/);
        assert.match(err.message, /The unfinished answer: …x+END$/);
        assert.ok(!err.message.includes("START"));
    });
});
