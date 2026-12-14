import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { Step } from "../store/Automation.js";
import { findTurnedIntoReplay, resolveStepEdits } from "./StepEdits.js";

const CLICK = { selector: "xpath=/a", description: "a", method: "click", arguments: [] };

const PLAN: Step[] = [
    {
        id: "s1",
        intent: "open login",
        type: "act",
        actions: [CLICK],
        expected: { visibleText: "Login" },
    },
    { id: "s2", intent: "type name", type: "act", actions: [CLICK] },
    {
        id: "s3",
        intent: "for every invoice",
        type: "forEach",
        forEach: {
            source: "invoices",
            as: "invoice",
            steps: [{ id: "s4", intent: "download", type: "download", actions: [CLICK] }],
        },
    },
];

describe("resolveStepEdits", () => {
    it("lays partial entries over the existing steps, without repeating actions", () => {
        const plan = resolveStepEdits(PLAN, [
            { id: "s1", onlyIf: { visibleText: "Anmelden" } },
            { id: "s2" },
            { id: "s3" },
        ]) as Step[];
        assert.deepEqual(plan[0]?.actions, [CLICK]);
        assert.deepEqual(plan[0]?.onlyIf, { visibleText: "Anmelden" });
        assert.deepEqual(plan[0]?.expected, { visibleText: "Login" });
        assert.deepEqual(plan[2]?.forEach?.steps, PLAN[2]?.forEach?.steps);
    });

    it("reorders, removes left-out steps and adds complete new ones", () => {
        const plan = resolveStepEdits(PLAN, [
            { id: "s2" },
            { id: "new", intent: "tick box", type: "act", actions: [CLICK] },
            { id: "s1" },
        ]) as Step[];
        assert.deepEqual(
            plan.map((s) => s.id),
            ["s2", "new", "s1"],
        );
    });

    it("removes a field given as null", () => {
        const plan = resolveStepEdits(PLAN, [{ id: "s1", expected: null }]) as Step[];
        assert.equal(plan[0]?.expected, undefined);
        assert.ok(!("expected" in (plan[0] ?? {})));
    });

    it("edits loop bodies by id, keeping the loop's other fields", () => {
        const plan = resolveStepEdits(PLAN, [
            { id: "s3", forEach: { steps: [{ id: "s4", optional: true }] } },
        ]) as Step[];
        assert.equal(plan[0]?.forEach?.source, "invoices");
        assert.equal(plan[0]?.forEach?.steps[0]?.optional, true);
        assert.deepEqual(plan[0]?.forEach?.steps[0]?.actions, [CLICK]);
    });

    it("merges path entries by id and resolves their steps", () => {
        const branch: Step = {
            id: "b1",
            intent: "log in if needed",
            type: "branch",
            paths: [
                {
                    id: "p1",
                    when: { visibleText: "Anmelden" },
                    steps: [{ id: "s5", intent: "log in", type: "act", actions: [CLICK] }],
                },
            ],
            expected: { visibleText: "Übersicht" },
        };
        const plan = resolveStepEdits(
            [branch],
            [
                {
                    id: "b1",
                    paths: [
                        { id: "p1", when: { visibleText: "Login-Formular" } },
                        { id: "p2", when: { visibleText: "Abmelden" }, steps: [] },
                    ],
                },
            ],
        ) as Step[];
        assert.deepEqual(plan[0]?.paths?.[0]?.when, { visibleText: "Login-Formular" });
        assert.deepEqual(plan[0]?.paths?.[0]?.steps, branch.paths?.[0]?.steps);
        assert.equal(plan[0]?.paths?.length, 2);
        assert.deepEqual(plan[0]?.expected, { visibleText: "Übersicht" });
    });

    it("wraps existing steps into a new branch by their ids", () => {
        const plan = resolveStepEdits(PLAN, [
            {
                id: "b1",
                intent: "log in if needed",
                type: "branch",
                paths: [
                    {
                        id: "p1",
                        when: { visibleText: "Anmelden" },
                        steps: [{ id: "s1" }, { id: "s2" }],
                    },
                ],
            },
            { id: "s3" },
        ]) as Step[];
        assert.deepEqual(plan[0]?.paths?.[0]?.steps, [PLAN[0], PLAN[1]]);
    });
});

describe("resolveStepEdits with find steps", () => {
    it("drops the recorded actions when a step becomes a find", () => {
        const [step] = resolveStepEdits(PLAN, [
            {
                id: "s1",
                type: "find",
                find: { query: "the course at %start_time%", method: "click" },
            },
        ]) as Record<string, unknown>[];
        assert.equal(step?.type, "find");
        assert.equal("actions" in (step ?? {}), false);
        assert.deepEqual(step?.find, { query: "the course at %start_time%", method: "click" });
        assert.deepEqual(step?.expected, { visibleText: "Login" });
    });

    it("names a find that an edit turned into an act", () => {
        const plan: Step[] = [
            {
                id: "s1",
                intent: "open the course",
                type: "find",
                find: { query: "the course at %start_time%", method: "click" },
            },
        ];
        const next: Step[] = [{ id: "s1", intent: "open the course", type: "act" }];
        assert.deepEqual(findTurnedIntoReplay(plan, next), ["s1"]);
        assert.deepEqual(findTurnedIntoReplay(plan, plan), []);
    });
});
