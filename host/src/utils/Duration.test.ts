import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseDurationMs } from "./Duration.js";

describe("parseDurationMs", () => {
    it("parses unit suffixes and combinations", () => {
        assert.equal(parseDurationMs("6h"), 6 * 3600_000);
        assert.equal(parseDurationMs("30m"), 30 * 60_000);
        assert.equal(parseDurationMs("1d"), 86_400_000);
        assert.equal(parseDurationMs("1h30m"), 90 * 60_000);
        assert.equal(parseDurationMs(" 90S "), 90_000);
    });

    it("counts bare numbers as seconds", () => {
        assert.equal(parseDurationMs(120), 120_000);
        assert.equal(parseDurationMs("120"), 120_000);
    });

    it("refuses malformed or non-positive values", () => {
        for (const value of ["", "6x", "h", "0m", 0, -5, null, true]) {
            assert.throws(() => parseDurationMs(value), Error, String(value));
        }
    });
});
