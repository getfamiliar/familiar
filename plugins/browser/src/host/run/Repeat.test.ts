import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { untilWithValues } from "./Repeat.js";

describe("untilWithValues", () => {
    const variables = { day: { value: "Fr 12.12." }, week: { value: "2026-W50" } };

    it("inserts values as text and regex-escaped into the URL pattern", () => {
        assert.deepEqual(
            untilWithValues(
                { visibleText: "%day%", urlMatches: "week=%week%(&|$)", urlChanges: true },
                variables,
            ),
            { urlMatches: "week=2026-W50(&|$)", visibleText: "Fr 12.12." },
        );
        assert.equal(
            untilWithValues({ urlMatches: "day/%day%" }, variables).urlMatches,
            "day/Fr 12\\.12\\.",
        );
    });

    it("refuses a target without fields or with a variable without value", () => {
        assert.throws(() => untilWithValues({ urlChanges: true }, variables), /no target/);
        assert.throws(() => untilWithValues({ visibleText: "%month%" }, variables), /%month%/);
    });
});
