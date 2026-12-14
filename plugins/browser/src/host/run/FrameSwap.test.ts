import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { isFrameSwapError } from "./Driver.js";

describe("isFrameSwapError", () => {
    it("recognizes errors from frames replaced during a call", () => {
        assert.ok(
            isFrameSwapError(
                'Stagehand extension world not ready for frame 5F02D746; checked contexts: 9; diagnostics: 9={"ready":false}',
            ),
        );
        assert.ok(
            isFrameSwapError(
                "Execution context was destroyed, most likely because of a navigation",
            ),
        );
        assert.ok(isFrameSwapError("Cannot find context with specified id"));
    });

    it("leaves other errors alone", () => {
        assert.ok(!isFrameSwapError("Could not find an element for the given xPath(s)"));
        assert.ok(!isFrameSwapError("nothing found"));
    });
});
