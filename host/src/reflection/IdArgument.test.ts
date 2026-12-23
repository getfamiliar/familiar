import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { ToolError } from "@getfamiliar/shared";
import { requireId } from "./IdArgument.js";

describe("requireId", () => {
    it("accepts an id as a string and as a number", () => {
        assert.equal(requireId("16917", "event"), "16917");
        assert.equal(requireId(16917, "event"), "16917");
    });

    it("refuses everything else with InvalidArgument", () => {
        for (const value of [undefined, null, "", "abc", "1-3", -1, 1.5, Number.NaN, true, [1]]) {
            assert.throws(
                () => requireId(value, "event"),
                (err: unknown) => err instanceof ToolError && err.code === "InvalidArgument",
                String(value),
            );
        }
    });
});
