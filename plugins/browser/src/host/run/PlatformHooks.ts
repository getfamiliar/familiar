import type { HostContext } from "@getfamiliar/shared";
import type { Automation, Step } from "../store/Automation.js";
import type { RunHookFactory } from "./BrowserRunService.js";
import type { RunHooks, StepApproval } from "./Runner.js";
import type { RunRow } from "./RunStore.js";

/**
 * Run hooks on the platform: steps the user ticked go through the
 * approval gate (`ctx.approvals.request`), one-time codes through the
 * protected inputs of web chat / cli-chat (`ctx.secretInput.requestValue`),
 * and things the user must do outside the browser (approve a login in an
 * app) as an approval request that is withdrawn once the page shows it is
 * done. All are routed by the run's origin event: a run started from a chat
 * asks in that chat, anything else on the default chat channel.
 *
 * @param ctx Host context.
 * @returns Hook factory for the run service.
 */
export function platformHooks(ctx: HostContext): RunHookFactory {
    return (
        run: RunRow,
        automation: Automation,
        signal: AbortSignal,
    ): Omit<RunHooks, "onEvent"> => {
        const origin = run.eventId;
        if (origin === null) {
            return {};
        }
        return {
            approve: async (step: Step): Promise<StepApproval> => {
                const outcome = await ctx.approvals.request({
                    originEventId: origin,
                    ...(run.agentrunId ? { agentrunId: run.agentrunId } : {}),
                    title: step.intent,
                    summary: `The browser automation "${automation.id}"${automation.description ? ` (${automation.description})` : ""} is about to: ${step.intent}. Allow this step?`,
                    details: {
                        automation: automation.id,
                        step: step.intent,
                        ...(step.actions && step.actions.length > 0
                            ? {
                                  actions: step.actions
                                      .map((a) => `${a.method ?? "act"}: ${a.description}`)
                                      .join("; "),
                              }
                            : {}),
                        ...(run.prompt ? { request: run.prompt } : {}),
                    },
                    signal,
                });
                if (outcome.allowed) {
                    return { allowed: true };
                }
                const reasons = {
                    denied: "denied",
                    expired: "not answered in time",
                    withdrawn: "withdrawn",
                    unavailable: "could not be asked",
                } as const;
                return {
                    allowed: false,
                    feedback: `${reasons[outcome.reason]}${outcome.feedback ? `: ${outcome.feedback}` : ""}`,
                };
            },
            intervene: async (step: Step, withdraw: AbortSignal): Promise<StepApproval> => {
                const notice = step.notice ?? step.intent;
                const outcome = await ctx.approvals.request({
                    originEventId: origin,
                    ...(run.agentrunId ? { agentrunId: run.agentrunId } : {}),
                    title: notice,
                    summary: `The browser automation "${automation.id}" waits for you: ${notice}. It continues by itself once that is done; deny to stop the run.`,
                    details: {
                        automation: automation.id,
                        step: step.intent,
                        ...(run.prompt ? { request: run.prompt } : {}),
                    },
                    signal: AbortSignal.any([signal, withdraw]),
                });
                if (outcome.allowed || outcome.reason === "withdrawn") {
                    // "Done" from the user: the run keeps waiting for the page.
                    return { allowed: true };
                }
                return {
                    allowed: false,
                    feedback: `${outcome.reason}${outcome.feedback ? `: ${outcome.feedback}` : ""}`,
                };
            },
            userCode: async (step: Step): Promise<string> => {
                const value = await ctx.secretInput.requestValue({
                    originEventId: origin,
                    ...(run.agentrunId ? { agentrunId: run.agentrunId } : {}),
                    title: step.intent,
                    description: `Needed by the browser automation "${automation.id}" right now.`,
                    signal,
                });
                if (value === null) {
                    throw new Error("the code was not entered (cancelled or expired)");
                }
                return value;
            },
        };
    };
}
