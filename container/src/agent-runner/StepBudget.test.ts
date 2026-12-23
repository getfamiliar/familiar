import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { parseJudgeVerdict, StepBudget } from "./StepBudget.js";

/** A step without content. */
const EMPTY_STEP = { reasoningText: null, text: null, toolCalls: [], toolResults: [] };

describe("StepBudget", () => {
    it("caps a grant at the request, the start budget and the ceiling", () => {
        const budget = new StepBudget(10, 25);
        assert.equal(budget.maxGrant(4), 4);
        assert.equal(budget.maxGrant(30), 10);
        assert.equal(
            budget.applyGrant({ requested: 10, granted: 10, reason: "r", judgement: "ok" }),
            10,
        );
        assert.equal(budget.current, 20);
        assert.equal(budget.maxGrant(10), 5);
        assert.equal(
            budget.applyGrant({ requested: 5, granted: 9, reason: "r", judgement: "ok" }),
            5,
        );
        assert.equal(budget.current, 25);
        assert.equal(budget.hasRoomToExtend, false);
        assert.equal(budget.maxGrant(3), 0);
        assert.deepEqual(
            budget.grants.map((grant) => grant.granted),
            [10, 5],
        );
    });

    it("counts finished steps against the current limit", () => {
        const budget = new StepBudget(3, 6);
        budget.recordStep(EMPTY_STEP);
        budget.recordStep(EMPTY_STEP);
        assert.equal(budget.stepsTaken, 2);
        assert.equal(budget.remaining, 1);
    });

    it("never lets the ceiling fall below the start budget", () => {
        const budget = new StepBudget(20, 5);
        assert.equal(budget.ceiling, 20);
        assert.equal(budget.hasRoomToExtend, false);
    });

    it("records a denial without raising the limit", () => {
        const budget = new StepBudget(5, 20);
        assert.equal(
            budget.applyGrant({ requested: 5, granted: 0, reason: "r", judgement: "loop" }),
            0,
        );
        assert.equal(budget.current, 5);
        assert.equal(budget.grants.length, 1);
    });
});

describe("parseJudgeVerdict", () => {
    it("reads GRANT with the explanation on the same or the following lines", () => {
        assert.deepEqual(parseJudgeVerdict("GRANT 6\nThe run fetched three new pages."), {
            kind: "grant",
            steps: 6,
            judgement: "The run fetched three new pages.",
        });
        assert.deepEqual(parseJudgeVerdict("\n**grant 4**: steady progress"), {
            kind: "grant",
            steps: 4,
            judgement: "steady progress",
        });
    });

    it("reads DENY", () => {
        assert.deepEqual(parseJudgeVerdict("DENY\nSame search five times."), {
            kind: "deny",
            judgement: "Same search five times.",
        });
    });

    it("denies GRANT 0, an empty answer and anything else", () => {
        assert.equal(parseJudgeVerdict("GRANT 0").kind, "deny");
        assert.equal(parseJudgeVerdict("   ").kind, "deny");
        const unclear = parseJudgeVerdict("I think it should get 5 more steps.");
        assert.equal(unclear.kind, "deny");
        assert.match(unclear.judgement, /did not start with GRANT/);
    });
});
