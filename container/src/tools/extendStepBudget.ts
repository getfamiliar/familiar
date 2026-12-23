import {
    type AgentRunBus,
    type AgentRunRow,
    type Logger,
    runTextTool,
    ToolError,
    type ToolRunContext,
} from "@getfamiliar/shared";
import type { Tool } from "ai";
import { jsonSchema, tool } from "ai";
import { parseJudgeVerdict, type StepBudget } from "../agent-runner/StepBudget.js";
import { renderJudgeTranscript } from "../agent-runner/StepTranscript.js";
import { STEP_BUDGET_WARNING_THRESHOLD } from "../agent-runner/stepBudgetNotice.js";
import { HandlerFile } from "../HandlerFile.js";
import type { NoToolContext } from "./NoToolContext.js";
import type { WaitForSubagent } from "./startSubagent.js";

/** Topic of the judge handler (`system/step-extension.md`). */
export const STEP_EXTENSION_JUDGE_TOPIC = "system:step-extension";

/** Longest excerpt of the run's own prompt shown to the judge. */
const TASK_EXCERPT_CHARS = 3000;

interface ExtendStepBudgetInput {
    readonly reason: string;
    readonly steps: number;
}

/** What {@link buildExtendStepBudgetTool} needs from the run. */
export interface ExtendStepBudgetDeps {
    readonly bus: AgentRunBus;
    /** The running agentrun (parent of the judge run). */
    readonly parent: AgentRunRow;
    readonly waitForSubagent: WaitForSubagent;
    readonly budget: StepBudget;
    readonly ctx: ToolRunContext;
    /** Lineage origin handed to the judge run (tool namespaces). */
    readonly lineageOrigin: string;
    readonly log?: Logger;
}

/**
 * Build the `extend_step_budget` tool: near the end of its step budget, a
 * run asks for more steps with a reason. An isolated judge run
 * (`system:step-extension`) reads the run's whole transcript — reasoning,
 * text and tool calls of every step, written to a hidden scratch file —
 * and answers `GRANT <n>` or `DENY`. The run is parked meanwhile like
 * with `start_subagent`. Refused without a judge when more than
 * {@link STEP_BUDGET_WARNING_THRESHOLD} steps are left or the ceiling is
 * reached.
 *
 * @param deps The run's bus, row, wait hook, budget and tool context.
 * @returns The tool.
 */
export function buildExtendStepBudgetTool(
    deps: ExtendStepBudgetDeps,
): Tool<ExtendStepBudgetInput, string> {
    return tool<ExtendStepBudgetInput, string, NoToolContext>({
        description:
            "Ask for more steps when this run is about to hit its step limit and the task " +
            "genuinely needs more work. Call it only when the step-budget notice says few steps " +
            "are left. An independent judge reads everything this run did so far (your reasoning, " +
            "texts and tool calls) and grants or denies: it grants when the run makes visible " +
            "progress and the rest is concrete, and denies when it goes in circles. Give a concrete " +
            "reason: what is done, what exactly is left and why it needs the steps. Denied or not, " +
            "the tool answers with the decision; after a denial, finish with what you have.",
        inputSchema: jsonSchema<ExtendStepBudgetInput>({
            type: "object",
            additionalProperties: false,
            required: ["reason", "steps"],
            properties: {
                reason: {
                    type: "string",
                    description:
                        "What is done, what exactly is left, and why that needs more steps.",
                },
                steps: {
                    type: "integer",
                    minimum: 1,
                    description: "How many more steps the rest needs (ask for no more than that).",
                },
            },
        }),
        execute: ({ reason, steps }) =>
            runTextTool(() => requestExtension(deps, reason, steps), deps.ctx),
    });
}

/**
 * Check the request, run the judge and apply its verdict.
 *
 * @param deps Tool deps.
 * @param reason The run's reason.
 * @param steps Steps asked for.
 * @returns The answer for the model.
 * @throws {ToolError} On an invalid or premature request, a missing judge handler or a failed judge run.
 */
async function requestExtension(
    deps: ExtendStepBudgetDeps,
    reason: string,
    steps: number,
): Promise<string> {
    const { budget } = deps;
    if (reason.trim().length === 0) {
        throw new ToolError("InvalidInput", "reason must not be empty");
    }
    if (!Number.isInteger(steps) || steps < 1) {
        throw new ToolError("InvalidInput", "steps must be a positive integer");
    }
    if (!budget.hasRoomToExtend) {
        throw new ToolError(
            "CeilingReached",
            `this run is at its ceiling of ${budget.ceiling} steps (maxStepsCeiling); finish with what you have`,
        );
    }
    if (budget.remaining > STEP_BUDGET_WARNING_THRESHOLD) {
        throw new ToolError(
            "TooEarly",
            `${budget.remaining} steps are still left; ask when ${STEP_BUDGET_WARNING_THRESHOLD} or fewer remain`,
        );
    }
    try {
        HandlerFile.load(STEP_EXTENSION_JUDGE_TOPIC, { isExactTopic: true });
    } catch (err) {
        throw new ToolError(
            "JudgeMissing",
            `the step-extension judge (${STEP_EXTENSION_JUDGE_TOPIC}) is not available: ${err instanceof Error ? err.message : String(err)}`,
        );
    }
    const requested = budget.maxGrant(steps);
    const transcriptPath = await deps.ctx.spill(
        "step-extension-transcript.md",
        Buffer.from(renderJudgeTranscript(budget.steps), "utf8"),
    );
    let judge: AgentRunRow;
    try {
        judge = await deps.bus.add({
            eventId: deps.parent.eventId,
            parentAgentrunId: deps.parent.id,
            topic: STEP_EXTENSION_JUDGE_TOPIC,
            isExactTopic: true,
            priority: deps.parent.priority,
            prompt: judgePrompt(deps, reason, requested, transcriptPath),
            payload: {},
            privileged: deps.parent.privileged,
            originTopic: deps.lineageOrigin,
            calltype: "started",
        });
    } catch (err) {
        throw new ToolError(
            "JudgeSpawnFailed",
            `failed to start the step-extension judge: ${err instanceof Error ? err.message : String(err)}`,
        );
    }
    const settled = await deps.waitForSubagent(judge.id);
    if (settled.state !== "done") {
        throw new ToolError(
            "JudgeFailed",
            `the step-extension judge failed (${settled.error ?? "no error message"}); no steps were added — finish with what you have`,
        );
    }
    const verdict = parseJudgeVerdict(settled.resultText ?? "");
    const added = budget.applyGrant({
        requested,
        granted: verdict.kind === "grant" ? verdict.steps : 0,
        reason,
        judgement: verdict.judgement,
    });
    deps.log?.info(
        { requested, added, limit: budget.current, ceiling: budget.ceiling, judgeRun: judge.id },
        `step extension for agentrun #${deps.parent.id} (${deps.parent.topic}): asked for ${requested}, judge #${judge.id} granted ${added} — limit now ${budget.current} of ${budget.ceiling}; reason: ${reason}`,
    );
    if (added === 0) {
        return `Denied — no steps added (limit stays ${budget.current}). Judge: ${verdict.judgement || "no explanation"}\nFinish now with what you have.`;
    }
    return `Granted ${added} more steps — the limit is now ${budget.current} (ceiling ${budget.ceiling}). Judge: ${verdict.judgement || "no explanation"}`;
}

/**
 * The judge run's prompt: the request and the budget inline, the
 * transcript in a scratch file (it can be far longer than a prompt).
 *
 * @param deps Tool deps.
 * @param reason The run's reason.
 * @param requested Steps asked for (capped).
 * @param transcriptPath Scratch path of the transcript.
 * @returns Markdown.
 */
function judgePrompt(
    deps: ExtendStepBudgetDeps,
    reason: string,
    requested: number,
    transcriptPath: string,
): string {
    const { budget, parent } = deps;
    const task = parent.prompt?.trim() ?? "";
    const earlier =
        budget.grants.length === 0
            ? "none"
            : budget.grants
                  .map(
                      (grant, index) =>
                          `${index + 1}. asked for ${grant.requested}, granted ${grant.granted}: "${grant.reason}" — judge: ${grant.judgement}`,
                  )
                  .join("\n");
    return [
        "# Step extension request",
        `Run: agentrun #${parent.id}, handler topic \`${parent.topic}\`.`,
        `Task of the run (its prompt): ${task.length === 0 ? "(none — the handler file is the task)" : task.length > TASK_EXCERPT_CHARS ? `${task.slice(0, TASK_EXCERPT_CHARS)}…` : task}`,
        `Requested: ${requested} more steps. Grant at most that.`,
        `Reason given by the run: ${reason}`,
        `Budget: ${budget.stepsTaken} steps taken, current limit ${budget.current}, start budget ${budget.initial}, ceiling ${budget.ceiling}.`,
        `Earlier extension requests:\n${earlier}`,
        `Repeated-call notice of the latest step: ${budget.lastRepeatedCallNotice ?? "none"}`,
        `The run's whole transcript (every step with its reasoning, text and tool calls) is in \`${transcriptPath}\`. Read it completely with fs_read (follow the offsets until the end) before you decide.`,
    ].join("\n\n");
}
