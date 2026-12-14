import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
    allSteps,
    mapChildSteps,
    normalizeUrlPattern,
    type Step,
    StepSchema,
} from "./Automation.js";

const LEAF: Step = { id: "s2", intent: "log in", type: "act", actions: [] };

/** A branch with the given paths. */
function branch(paths: unknown[]): unknown {
    return { id: "b1", intent: "log in if needed", type: "branch", paths };
}

describe("branch steps in the schema", () => {
    it("accepts an otherwise path only as the last one", () => {
        const valid = StepSchema.safeParse(
            branch([
                { id: "p1", when: { visibleText: "Anmelden" }, steps: [LEAF] },
                { id: "p2", steps: [] },
            ]),
        );
        assert.equal(valid.success, true);
        const invalid = StepSchema.safeParse(
            branch([
                { id: "p1", steps: [] },
                { id: "p2", when: { visibleText: "Abmelden" }, steps: [] },
            ]),
        );
        assert.equal(invalid.success, false);
    });

    it("refuses duplicate path ids and an empty path list", () => {
        assert.equal(
            StepSchema.safeParse(
                branch([
                    { id: "p1", when: { visibleText: "a" }, steps: [] },
                    { id: "p1", when: { visibleText: "b" }, steps: [] },
                ]),
            ).success,
            false,
        );
        assert.equal(StepSchema.safeParse(branch([])).success, false);
    });

    it("walks into paths and loop bodies", () => {
        const step = StepSchema.parse(
            branch([{ id: "p1", when: { visibleText: "Anmelden" }, steps: [LEAF] }]),
        );
        assert.deepEqual(
            allSteps([step]).map((s) => s.id),
            ["b1", "s2"],
        );
        const renamed = mapChildSteps(step, (steps) =>
            steps.map((s) => ({ ...s, intent: "renamed" })),
        );
        assert.equal(renamed.paths?.[0]?.steps[0]?.intent, "renamed");
    });
});

describe("URL patterns", () => {
    it("unescapes slashes, also doubly escaped ones, and keeps other escapes", () => {
        assert.equal(normalizeUrlPattern("account\\/overview"), "account/overview");
        assert.equal(normalizeUrlPattern("account\\\\/overview"), "account/overview");
        assert.equal(normalizeUrlPattern("overview\\.html|start"), "overview\\.html|start");
        assert.ok(
            new RegExp(normalizeUrlPattern("account\\\\/overview")).test(
                "https://x/account/overview",
            ),
        );
    });
});

describe("StepSchema find steps", () => {
    const base = { id: "s1", intent: "Open the course", type: "find" } as const;

    it("accepts a query with or without variables", () => {
        for (const query of ["the course tile starting at %start_time%", "the most played song"]) {
            assert.equal(
                StepSchema.safeParse({ ...base, find: { query, method: "click" } }).success,
                true,
            );
        }
    });

    it("refuses a find step without its search, an unknown method or a wrong argument count", () => {
        assert.equal(StepSchema.safeParse(base).success, false);
        assert.equal(
            StepSchema.safeParse({ ...base, find: { query: "x", method: "hover" } }).success,
            false,
        );
        assert.equal(
            StepSchema.safeParse({ ...base, find: { query: "x", method: "fill" } }).success,
            false,
        );
        assert.equal(
            StepSchema.safeParse({
                ...base,
                find: { query: "x", method: "click", arguments: ["y"] },
            }).success,
            false,
        );
    });
});
