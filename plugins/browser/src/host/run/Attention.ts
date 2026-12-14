import type { Automation, Step } from "../store/Automation.js";
import { allSteps } from "../store/Automation.js";
import type { Attention } from "../web/Protocol.js";
import type { RunRow } from "./RunStore.js";

/**
 * Whether an automation needs attention, from its newest finished run: a
 * failed run does, a succeeded one (a run or a renewal check) clears it.
 *
 * @param latest The newest succeeded or failed run of the automation.
 * @returns The attention, or undefined when all is well.
 */
export function attentionOf(latest: RunRow | undefined): Attention | undefined {
    if (latest === undefined || latest.status !== "failed") {
        return undefined;
    }
    const failedStep = latest.result?.failedStep;
    return {
        kind: failedStep?.accessExpired ? "access-expired" : "failed",
        since: latest.createdAt.toISOString(),
        runId: latest.id,
        reason: failedStep?.reason ?? latest.error ?? "the run failed",
    };
}

/**
 * The access gate of an automation: the step that works only thanks to what
 * the user did by hand in direct control. A renewal checks the plan up to it.
 *
 * @param automation Automation.
 * @returns The first gate step, or undefined.
 */
export function accessGateOf(automation: Pick<Automation, "steps">): Step | undefined {
    return allSteps(automation.steps).find((step) => step.accessGate === true);
}
