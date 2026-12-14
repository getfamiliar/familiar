import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { actVariableProblem, literalValueHint, lookAlikeProblem } from "./FindRules.js";

const VALUES = { start_time: { value: "16:30" }, date: { value: "2026-12-17" } };

describe("actVariableProblem", () => {
    it("refuses a variable that could only pick the element", () => {
        const problem = actVariableProblem("click the course at %start_time%", [], VALUES);
        assert.match(problem ?? "", /%start_time%.*use find/i);
    });

    it("accepts a variable typed as an argument", () => {
        assert.equal(
            actVariableProblem("type %date% into the date field", ["%date%"], VALUES),
            undefined,
        );
        assert.equal(
            actVariableProblem("type %date% into the date field", ["2026-12-17"], VALUES),
            undefined,
        );
    });

    it("ignores instructions without variables and unknown names (secrets are left out)", () => {
        assert.equal(actVariableProblem("click Log in", [], VALUES), undefined);
        assert.equal(actVariableProblem("type %password%", [], VALUES), undefined);
    });
});

describe("literalValueHint", () => {
    it("names a value the query spells out", () => {
        assert.match(
            literalValueHint("the course tile starting at 16:30", VALUES) ?? "",
            /%start_time% instead of "16:30"/,
        );
    });

    it("is quiet when the query names the variable or no value", () => {
        assert.equal(
            literalValueHint("the course tile starting at %start_time%", VALUES),
            undefined,
        );
        assert.equal(literalValueHint("the song with the most plays", VALUES), undefined);
    });
});

describe("lookAlikeProblem", () => {
    const alikes = {
        shown: ["08:30"],
        count: 2,
        texts: ["BASE 08:30 - 09:30 Svenja P.", "BASE 08:30 - 09:30 Alex G."],
    };
    const values = { start_time: { value: "08:30" }, day_label: { value: "Mittwoch 23 Dez" } };

    it("refuses when the element shows every value the query names", () => {
        const problem = lookAlikeProblem("the course at %start_time%", values, alikes);
        assert.equal(problem?.refuse, true);
        assert.match(problem?.message ?? "", /2 other elements.*Svenja P\..*%start_time% alone/);
    });

    it("only notes when the choice rests on a value the element does not show", () => {
        const problem = lookAlikeProblem(
            "the course on %day_label% at %start_time%",
            values,
            alikes,
        );
        assert.equal(problem?.refuse, false);
        assert.match(problem?.message ?? "", /rests on %day_label%/);
    });

    it("is quiet for a unique element or a query without shown values", () => {
        assert.equal(
            lookAlikeProblem("the course at %start_time%", values, { ...alikes, count: 0 }),
            undefined,
        );
        assert.equal(lookAlikeProblem("the most played song", values, undefined), undefined);
    });
});
