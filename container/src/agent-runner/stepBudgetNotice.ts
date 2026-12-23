/**
 * Per-step "how many steps do you have left" notice injected into the
 * agent's message history as it nears the hard step budget
 * (the handler's `maxSteps`, default 15). Without this the agent has no idea the cap
 * exists — it plans as if it had unlimited turns and gets cut off
 * mid-work with no chance to produce a final answer.
 *
 * The notice is built fresh every step (in `buildStepMessages`, called
 * from {@link AgentRunner}'s `prepareStep` hook) so the remaining-step
 * count is always live, and it is ephemeral — each step's messages are
 * rebuilt from the SDK's untouched history, so nothing is persisted into
 * the conversation.
 */

/** Remaining-step threshold at or below which the countdown notice is injected. */
export const STEP_BUDGET_WARNING_THRESHOLD = 3;

/**
 * Notice injected on the agent's final permitted step, replacing the
 * countdown. Forces a final answer instead of another tool call.
 */
export const LAST_TURN_NOTICE =
    "This is your last turn, you MUST produce the final output in this turn! If the work is not finished, say plainly what is done and what is missing.";

/** Hint on asking for more steps, appended to the countdown while the budget can grow. */
const EXTEND_HINT =
    "If the task genuinely needs more steps, call extend_step_budget now with a concrete reason (what is done, what exactly is left) — an independent judge decides.";

/**
 * Last-step notice while the budget can still grow: produce the final
 * output, or ask for more steps in this very step.
 */
export const LAST_TURN_EXTENDABLE_NOTICE =
    "This is your last step. Produce the final output now — or, only if the task genuinely needs more steps, call extend_step_budget in this step with a concrete reason.";

/**
 * Build the per-step budget notice, or `null` when the agent still has
 * comfortable runway.
 *
 * `stepNumber` is the SDK's 0-indexed completed-step count for the step
 * about to run; `stepsRemaining = maxSteps - stepNumber` (e.g. `15` on
 * the first step of a 15-step cap, `1` on the last).
 *
 * When the budget can still grow (`canExtend`), the notices name the
 * `extend_step_budget` tool as the alternative to wrapping up.
 *
 * @param stepNumber 0-indexed number of the step about to execute.
 * @param maxSteps The run's current step limit.
 * @param canExtend Whether the run may still ask for more steps.
 * @returns The last-step notice on the last step, a countdown string
 *   when {@link STEP_BUDGET_WARNING_THRESHOLD} or fewer steps remain,
 *   otherwise `null`.
 */
export function buildStepBudgetNotice(
    stepNumber: number,
    maxSteps: number,
    canExtend = false,
): string | null {
    const remaining = maxSteps - stepNumber;
    if (remaining <= 1) {
        return canExtend ? LAST_TURN_EXTENDABLE_NOTICE : LAST_TURN_NOTICE;
    }
    if (remaining <= STEP_BUDGET_WARNING_THRESHOLD) {
        const countdown = `You have only ${remaining} steps left before you will be stopped. Save your intermediate results to a file now and prepare your final output. Do not squeeze the remaining work into one huge step: an honest partial result that names what is missing is better.`;
        return canExtend ? `${countdown} ${EXTEND_HINT}` : countdown;
    }
    return null;
}
