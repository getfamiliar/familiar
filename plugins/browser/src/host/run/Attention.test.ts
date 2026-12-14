import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { accessGateOf, attentionOf } from "./Attention.js";
import type { RunResult, RunRow } from "./RunStore.js";

/**
 * A finished run.
 *
 * @param status Outcome.
 * @param result Result.
 * @returns Row.
 */
function run(status: RunRow["status"], result: RunResult | null = null): RunRow {
    return {
        id: "run1",
        automationId: "portal",
        origin: "agent",
        waitId: null,
        eventId: null,
        agentrunId: null,
        status,
        prompt: "",
        result,
        error: status === "failed" ? "the run failed somewhere" : null,
        versionUsed: 1,
        healed: false,
        createdAt: new Date("2026-12-01T08:00:00Z"),
        startedAt: null,
        finishedAt: null,
    };
}

describe("attentionOf", () => {
    it("needs nothing without runs or after a success", () => {
        assert.equal(attentionOf(undefined), undefined);
        assert.equal(attentionOf(run("succeeded", { summary: "ok" })), undefined);
    });

    it("reports expired access from a failed access gate", () => {
        const attention = attentionOf(
            run("failed", {
                summary: "",
                failedStep: {
                    stepId: "s1",
                    intent: "open the account",
                    reason: "the access unlocked by hand seems to have expired",
                    accessExpired: true,
                },
            }),
        );
        assert.equal(attention?.kind, "access-expired");
        assert.equal(attention?.since, "2026-12-01T08:00:00.000Z");
    });

    it("reports other failures with their reason", () => {
        const withStep = attentionOf(
            run("failed", {
                summary: "",
                failedStep: { stepId: "s2", intent: "download", reason: "no download" },
            }),
        );
        assert.deepEqual([withStep?.kind, withStep?.reason], ["failed", "no download"]);
        assert.equal(attentionOf(run("failed"))?.reason, "the run failed somewhere");
    });
});

describe("accessGateOf", () => {
    it("finds the gate step, also inside paths", () => {
        const gate = accessGateOf({
            steps: [
                { id: "s1", intent: "banner", type: "act", optional: true },
                {
                    id: "s2",
                    intent: "login",
                    type: "branch",
                    paths: [
                        {
                            id: "p1",
                            steps: [
                                {
                                    id: "s3",
                                    intent: "reached by hand",
                                    type: "goto",
                                    accessGate: true,
                                },
                            ],
                        },
                    ],
                },
            ],
        });
        assert.equal(gate?.id, "s3");
        assert.equal(accessGateOf({ steps: [] }), undefined);
    });
});
