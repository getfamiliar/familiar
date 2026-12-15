import { LANGUAGE_API } from "../script/ScriptApi.js";
import { checkScript, ScriptSyntaxError } from "../script/ScriptLanguage.js";
import type { Automation } from "../store/Automation.js";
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
    const failure = latest.result?.failure;
    return {
        kind: failure?.accessExpired ? "access-expired" : "failed",
        since: latest.createdAt.toISOString(),
        runId: latest.id,
        reason: failure?.reason ?? latest.error ?? "the run failed",
    };
}

/**
 * The access gate of an automation: the first call marked `gate: true`,
 * which works only thanks to what the user did by hand in direct control.
 * A renewal runs the script up to it.
 *
 * @param automation Automation.
 * @returns The line of the first gate, or undefined (none, or the script does not parse).
 * @throws Errors other than a syntax error.
 */
export function accessGateLine(
    automation: Pick<Automation, "script" | "parameters">,
): number | undefined {
    try {
        const checked = checkScript(
            automation.script,
            LANGUAGE_API,
            automation.parameters.map((parameter) => parameter.name),
        );
        return checked.gateLines[0];
    } catch (error) {
        if (error instanceof ScriptSyntaxError) {
            return undefined;
        }
        throw error;
    }
}
