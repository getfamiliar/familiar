import { type PluginTool, runJsonTool, ToolError, type ToolSuspension } from "@getfamiliar/shared";
import { attentionOf } from "../run/Attention.js";
import type { BrowserRunService } from "../run/BrowserRunService.js";
import { PrivilegedAutomationError } from "../run/BrowserRunService.js";
import type { RunStore } from "../run/RunStore.js";
import { AUTOMATION_ID_PATTERN } from "../store/Automation.js";
import { AutomationNotFoundError, type AutomationStore } from "../store/AutomationStore.js";
import type { Attention } from "../web/Protocol.js";

/** Dependencies of {@link buildBrowserTools}. */
export interface BrowserToolsDeps {
    readonly store: AutomationStore;
    readonly runs: RunStore;
    /** The run service; throws while the plugin isn't running. */
    readonly service: () => BrowserRunService;
}

/** Arguments of `run_automation`. */
interface RunArgs {
    readonly id: string;
    readonly prompt?: string;
}

/**
 * The agent's browser tools. They never expose a browser: the agent picks
 * a recorded automation and gets text, data or files back.
 *
 * @param deps Store, runs, service.
 * @returns `list_automations`, `run_automation` (registered as `browser_…`).
 */
export function buildBrowserTools(deps: BrowserToolsDeps): readonly PluginTool[] {
    return [buildListTool(deps), buildRunTool(deps)];
}

/**
 * `list_automations` — what the user has recorded.
 *
 * @param deps Tool dependencies.
 * @returns The tool.
 */
function buildListTool(deps: BrowserToolsDeps): PluginTool<Record<string, never>, object> {
    return {
        name: "list_automations",
        level: "default",
        description:
            "List the browser automations the user recorded in the web UI (Browser page): id, description, and the parameters " +
            "a request must specify. Use browser_run_automation to run one. There is no free browsing: only these automations exist.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        execute: async (_args, callCtx) =>
            runJsonTool(async () => {
                const { automations, invalid } = await deps.store.list();
                const finished = await deps.runs.latestFinished();
                return {
                    automations: automations.map((automation) => ({
                        id: automation.id,
                        description: automation.description,
                        parameters: automation.parameters.map((p) => ({
                            name: p.name,
                            description: p.description,
                            ...(p.example ? { example: p.example } : {}),
                        })),
                        requiresPrivileged: automation.requiresPrivileged,
                        ...needsAttentionNote(
                            attentionOf(finished.find((run) => run.automationId === automation.id)),
                        ),
                    })),
                    ...(invalid.length > 0 ? { unusable: invalid } : {}),
                };
            }, callCtx.toolRunContext),
    };
}

/**
 * `run_automation` — run one; suspends until the browser is done.
 *
 * @param deps Tool dependencies.
 * @returns The tool.
 */
function buildRunTool(deps: BrowserToolsDeps): PluginTool<RunArgs, object | ToolSuspension> {
    return {
        name: "run_automation",
        level: "default",
        description:
            "Run a recorded browser automation (see browser_list_automations) and wait for its result. `prompt` is your request " +
            'in plain words: it fills the automation\'s parameters (e.g. "invoices for October 2026") and the result answers it. ' +
            "The result is a markdown answer, plus the raw extracted data when the automation reads something, the files it " +
            "downloaded (saved to this event's scratch folder) and the outcome of its control check when it has one. Runs take seconds to minutes. If the automation needs " +
            "the user (a step they marked for approval, a 2FA code), the run waits for them. Never pass secrets in the prompt: " +
            "logins come from the secret store.",
        inputSchema: {
            type: "object",
            properties: {
                id: { type: "string", description: "Automation id from browser_list_automations." },
                prompt: {
                    type: "string",
                    description:
                        "Your request: which values to use (dates, names, …) and what you want to know.",
                },
            },
            required: ["id"],
            additionalProperties: false,
        },
        execute: async (args, callCtx) => {
            const id = typeof args.id === "string" ? args.id.trim() : "";
            if (!AUTOMATION_ID_PATTERN.test(id)) {
                throw new ToolError(
                    "InvalidArgument",
                    `"${String(args.id)}" is not an automation id (a-z, 0-9, _ and -).`,
                );
            }
            const prompt = typeof args.prompt === "string" ? args.prompt : "";
            // Validate before suspending so mistakes come back at once.
            try {
                const automation = await deps.store.get(id);
                if (automation.requiresPrivileged && !callCtx.agentrun.privileged) {
                    throw new PrivilegedAutomationError(id);
                }
            } catch (error) {
                throw toToolError(error);
            }
            const service = deps.service();
            const suspension = await callCtx.suspend();
            try {
                await service.requestFromAgent({
                    automationId: id,
                    prompt,
                    waitId: suspension.waitId,
                    event: callCtx.event,
                    agentrun: callCtx.agentrun,
                });
            } catch (error) {
                throw toToolError(error);
            }
            return suspension;
        },
        resume: async (waitId, _args, callCtx) => {
            const run = await deps.runs.byWaitId(waitId);
            if (!run) {
                throw new ToolError(
                    "RunNotFound",
                    "The browser run for this call is gone. Start it again.",
                );
            }
            if (run.status === "superseded") {
                throw new ToolError(
                    "RunSuperseded",
                    "This browser run was replaced by a newer call of the same automation.",
                );
            }
            if (run.status === "failed") {
                const step = run.result?.failedStep;
                if (step?.accessExpired) {
                    throw new ToolError(
                        "BrowserAccessExpired",
                        `The automation "${run.automationId}" no longer gets past "${step.intent}": the access the user once unlocked by hand (captcha or login in the browser) has expired. Do not run it again until the user renewed it — tell the user to open the Browser page of the web UI, choose "${run.automationId}" and click "Renew access".`,
                    );
                }
                throw new ToolError(
                    "BrowserAutomationFailed",
                    `${run.error ?? "The run failed."}${step ? ` (step ${step.stepId}: ${step.intent})` : ""} The user can inspect the run on the Browser page of the web UI.`,
                );
            }
            if (run.status !== "succeeded" || !run.result) {
                throw new ToolError("RunNotFinished", `The browser run is still ${run.status}.`);
            }
            const result = run.result;
            return runJsonTool(
                async () => ({
                    automation: run.automationId,
                    answer: result.summary,
                    ...(result.data ? { data: result.data } : {}),
                    ...(result.files
                        ? {
                              files: result.files.map((file) => ({
                                  name: file.name,
                                  bytes: file.bytes,
                                  path: file.path,
                              })),
                          }
                        : {}),
                    ...(result.check ? { controlCheck: result.check } : {}),
                    ...(result.healedSteps
                        ? {
                              note: "Some steps had changed on the site and were repaired automatically.",
                          }
                        : {}),
                }),
                callCtx.toolRunContext,
            );
        },
    };
}

/**
 * Map known errors to tool errors with self-contained messages.
 *
 * @param error Thrown value.
 * @returns A ToolError.
 */
function toToolError(error: unknown): ToolError {
    if (error instanceof ToolError) {
        return error;
    }
    if (error instanceof AutomationNotFoundError) {
        return new ToolError(
            "AutomationNotFound",
            `${error.message} Use browser_list_automations to see what exists.`,
        );
    }
    if (error instanceof PrivilegedAutomationError) {
        return new ToolError("PrivilegedOnly", error.message);
    }
    return new ToolError(
        "BrowserUnavailable",
        error instanceof Error ? error.message : String(error),
    );
}

/**
 * What the agent learns about an automation that needs the user.
 *
 * @param attention The automation's attention, if any.
 * @returns Fields for the list entry (empty when all is well).
 */
function needsAttentionNote(attention: Attention | undefined): { needsAttention?: string } {
    if (attention === undefined) {
        return {};
    }
    return {
        needsAttention:
            attention.kind === "access-expired"
                ? 'The access the user unlocked by hand (captcha, login) has expired: runs fail until the user clicks "Renew access" on its Browser page.'
                : `The last run failed (${attention.reason}); it may fail again until the user fixes it on the Browser page.`,
    };
}
