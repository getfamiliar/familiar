import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { snapshotFromText } from "../run/PageChange.js";
import type { Step } from "../store/Automation.js";
import {
    checkOnSnapshot,
    pathStateKey,
    type StepPageState,
    verifyStepEdits,
} from "./StepStateCheck.js";

const LOGIN_PAGE = snapshotFromText(
    "https://bank.example/home.html",
    "Anmelden\nMelden Sie sich an\nAnmeldename\nWeiter",
);
const OVERVIEW = snapshotFromText(
    "https://bank.example/onlinebanking/overview.html",
    "Finanzübersicht\nNachrichten",
);

const PLAN: Step[] = [
    { id: "s1", intent: "type name", type: "act", actions: [] },
    {
        id: "s2",
        intent: "log in",
        type: "act",
        actions: [],
        expected: { urlMatches: "device-saved" },
    },
];

const STATES = new Map<string, StepPageState>([
    ["s1", { before: LOGIN_PAGE, after: LOGIN_PAGE }],
    ["s2", { before: LOGIN_PAGE, after: OVERVIEW }],
]);

describe("checkOnSnapshot", () => {
    it("names the lines a text was found in, so unintended matches show", () => {
        const result = checkOnSnapshot({ visibleText: "Anmelden" }, LOGIN_PAGE);
        assert.deepEqual(result.failures, []);
        assert.deepEqual(result.matchedLines, ["Anmelden", "Anmeldename"]);
    });

    it("reports a missing text, a present absent text and a non-matching URL", () => {
        const result = checkOnSnapshot(
            { urlMatches: "/login", visibleText: "Postfach", absentText: "Weiter" },
            LOGIN_PAGE,
        );
        assert.equal(result.failures.length, 3);
    });
});

describe("verifyStepEdits", () => {
    it("checks an expectation with %variables% using the recording's values", () => {
        const next: Step[] = [
            PLAN[0] as Step,
            { ...(PLAN[1] as Step), expected: { visibleText: "%section%übersicht" } },
        ];
        const values = { section: { value: "Finanz" } };
        assert.deepEqual(verifyStepEdits(PLAN, next, STATES, values).problems, []);
        const wrong = verifyStepEdits(PLAN, next, STATES, { section: { value: "Depot" } });
        assert.equal(wrong.problems.length, 1);
        const unknown = verifyStepEdits(PLAN, next, STATES);
        assert.match(unknown.problems[0] ?? "", /%section%/);
    });

    it("checks a new condition against the page before and a new expectation after", () => {
        const next: Step[] = [
            { ...(PLAN[0] as Step), onlyIf: { visibleText: "Anmeldename" } },
            { ...(PLAN[1] as Step), expected: { urlMatches: "device-saved|overview" } },
        ];
        const result = verifyStepEdits(PLAN, next, STATES);
        assert.deepEqual(result.problems, []);
        assert.equal(result.report.length, 2);
    });

    it("refuses a condition the page before the step did not show", () => {
        const next: Step[] = [
            { ...(PLAN[0] as Step), onlyIf: { visibleText: "Finanzübersicht" } },
            PLAN[1] as Step,
        ];
        const result = verifyStepEdits(PLAN, next, STATES);
        assert.equal(result.problems.length, 1);
        assert.match(result.problems[0] ?? "", /^s1\.onlyIf/);
    });

    it("leaves unchanged checks alone and reports steps without a recorded page", () => {
        const next: Step[] = [
            ...PLAN,
            {
                id: "new",
                intent: "tick box",
                type: "act",
                actions: [],
                onlyIf: { visibleText: "x" },
            },
        ];
        const result = verifyStepEdits(PLAN, next, STATES);
        assert.deepEqual(result.problems, []);
        assert.deepEqual(result.report, [
            "new.onlyIf: not checked (no page recorded before this step)",
        ]);
    });

    it("checks a changed path condition against the page that path began on", () => {
        const branch = (when: string): Step => ({
            id: "b1",
            intent: "log in if needed",
            type: "branch",
            paths: [{ id: "p1", when: { visibleText: when }, steps: [] }],
        });
        const states = new Map<string, StepPageState>([
            [pathStateKey("b1", "p1"), { before: LOGIN_PAGE }],
        ]);
        const fine = verifyStepEdits([branch("Anmelden")], [branch("Anmeldename")], states);
        assert.deepEqual(fine.problems, []);
        const wrong = verifyStepEdits([branch("Anmelden")], [branch("Finanzübersicht")], states);
        assert.match(wrong.problems[0] ?? "", /^b1\.paths\.p1\.when/);
    });

    it("checks a branch built around recorded steps on the pages of those steps", () => {
        const wrapped = (when: string, expected: string): Step => ({
            id: "b1",
            intent: "log in if needed",
            type: "branch",
            paths: [{ id: "p1", when: { visibleText: when }, steps: PLAN }],
            expected: { visibleText: expected },
        });
        const fine = verifyStepEdits(PLAN, [wrapped("Anmeldename", "Finanzübersicht")], STATES);
        assert.deepEqual(fine.problems, []);
        assert.ok(fine.report.some((line) => /b1\.paths\.p1\.when: holds/.test(line)));
        assert.ok(fine.report.some((line) => /end of path p1\): holds/.test(line)));
        const wrong = verifyStepEdits(PLAN, [wrapped("Finanzübersicht", "Anmeldename")], STATES);
        assert.equal(wrong.problems.length, 2);
    });
});
