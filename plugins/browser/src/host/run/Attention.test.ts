import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { accessGateLine, attentionOf } from "./Attention.js";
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
                failure: {
                    line: 3,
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
                failure: { line: 7, reason: "no download" },
            }),
        );
        assert.deepEqual([withStep?.kind, withStep?.reason], ["failed", "no download"]);
        assert.equal(attentionOf(run("failed"))?.reason, "the run failed somewhere");
    });
});

describe("accessGateLine", () => {
    it("finds the first call marked as gate, also inside branches", () => {
        const script = [
            'click("the cookie banner", { optional: true, expect: { absent: "Cookies" } });',
            'if (shows("Anmelden")) {',
            '    open("https://portal.example/home", { gate: true, expect: { text: "Willkommen" } });',
            "}",
            'return "ok";',
        ].join("\n");
        assert.equal(accessGateLine({ script, parameters: [] }), 3);
        assert.equal(accessGateLine({ script: 'return "ok";', parameters: [] }), undefined);
        assert.equal(accessGateLine({ script: "click(", parameters: [] }), undefined);
    });
});
