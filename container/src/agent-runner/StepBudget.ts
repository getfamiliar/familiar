/**
 * The step budget of one agentrun and what the step-extension judge needs
 * to decide on a request for more steps.
 *
 * A run starts with `maxSteps` steps (frontmatter, default
 * {@link DEFAULT_MAX_STEPS_PER_RUN}). Near the end it may ask for more with
 * the `extend_step_budget` tool; an isolated judge run (topic
 * `system:step-extension`) reads the run's whole transcript and grants or
 * denies. The budget never grows past `maxStepsCeiling` (default
 * {@link DEFAULT_MAX_STEPS_CEILING}). The runner's `stopWhen`, the budget
 * notice and `StepLimitReachedError` all read {@link StepBudget.current},
 * so a grant takes effect from the next step on.
 */

/**
 * Default number of steps a run starts with when the handler declares no
 * `maxSteps`. Guards against runaway tool-call loops with
 * weak-tool-adherence models. The SDK's own default is 20.
 */
export const DEFAULT_MAX_STEPS_PER_RUN = 15;

/** Default hard ceiling of a run's budget when the handler declares no `maxStepsCeiling`. */
export const DEFAULT_MAX_STEPS_CEILING = 60;

/** One finished step, as the runner persists it (the judge's evidence). */
export interface RecordedStep {
    /** The model's reasoning text, if any. */
    readonly reasoningText: string | null;
    /** Text the model wrote in this step, if any. */
    readonly text: string | null;
    /** Raw AI SDK tool calls of the step. */
    readonly toolCalls: unknown;
    /** Tool results and errors of the step (`mergeToolErrorsIntoResults` shape). */
    readonly toolResults: unknown;
}

/** One decided extension request. */
export interface StepBudgetGrant {
    /** Steps the run asked for (after capping). */
    readonly requested: number;
    /** Steps the judge granted (0 = denied). */
    readonly granted: number;
    /** The run's reason. */
    readonly reason: string;
    /** The judge's explanation. */
    readonly judgement: string;
}

/** Live step budget of one agentrun. */
export class StepBudget {
    /** Steps the run started with. */
    readonly initial: number;
    /** Hard ceiling the budget never exceeds. */
    readonly ceiling: number;
    /** Every finished step, oldest first. */
    readonly steps: RecordedStep[] = [];
    /** Every decided extension request, oldest first. */
    readonly grants: StepBudgetGrant[] = [];
    /** The repeated-call notice of the latest step, or null when there was none. */
    lastRepeatedCallNotice: string | null = null;
    private limit: number;

    /**
     * @param initial Steps the run starts with (`maxSteps`).
     * @param ceiling Hard ceiling (`maxStepsCeiling`); raised to `initial` when lower.
     */
    constructor(initial: number, ceiling: number) {
        this.initial = initial;
        this.ceiling = Math.max(initial, ceiling);
        this.limit = initial;
    }

    /** @returns The current step limit (start budget plus grants). */
    get current(): number {
        return this.limit;
    }

    /** @returns Steps finished so far. */
    get stepsTaken(): number {
        return this.steps.length;
    }

    /** @returns Steps left before the run is stopped (the current one included). */
    get remaining(): number {
        return this.limit - this.steps.length;
    }

    /** @returns Whether the budget can still grow (the ceiling is not reached). */
    get hasRoomToExtend(): boolean {
        return this.limit < this.ceiling;
    }

    /**
     * The most a single request may get: what was asked, at most the start
     * budget and never past the ceiling.
     *
     * @param requested Steps asked for.
     * @returns The capped number (0 when the ceiling is reached).
     */
    maxGrant(requested: number): number {
        return Math.max(0, Math.min(requested, this.initial, this.ceiling - this.limit));
    }

    /**
     * Record a finished step.
     *
     * @param step The step.
     */
    recordStep(step: RecordedStep): void {
        this.steps.push(step);
    }

    /**
     * Record a decided request and raise the limit by what was granted
     * (capped by {@link maxGrant}).
     *
     * @param grant The decision.
     * @returns Steps actually added.
     */
    applyGrant(grant: StepBudgetGrant): number {
        const added = Math.min(grant.granted, this.maxGrant(grant.requested));
        this.limit += added;
        this.grants.push({ ...grant, granted: added });
        return added;
    }
}

/** The judge's decision, parsed from its answer. */
export type JudgeVerdict =
    | { readonly kind: "grant"; readonly steps: number; readonly judgement: string }
    | { readonly kind: "deny"; readonly judgement: string };

/**
 * Parse the judge's answer: the first non-empty line is `GRANT <n>` or
 * `DENY` (case-insensitive, markdown emphasis tolerated), the rest is the
 * explanation. Anything else — and `GRANT 0` — counts as a denial, so an
 * unclear judge never extends a run.
 *
 * @param text The judge run's result text.
 * @returns The verdict.
 */
export function parseJudgeVerdict(text: string): JudgeVerdict {
    const lines = text.split("\n");
    const firstIndex = lines.findIndex((line) => line.trim().length > 0);
    if (firstIndex === -1) {
        return { kind: "deny", judgement: "the judge gave no answer" };
    }
    const first = lines[firstIndex]?.replace(/[*_`]/g, "").trim() ?? "";
    const rest = lines
        .slice(firstIndex + 1)
        .join("\n")
        .trim();
    const grant = /^GRANT\s+(\d+)\b\s*[:.\-–—]?\s*(.*)$/i.exec(first);
    if (grant !== null) {
        const steps = Number(grant[1]);
        const judgement = [grant[2]?.trim() ?? "", rest]
            .filter((part) => part.length > 0)
            .join("\n");
        return steps > 0
            ? { kind: "grant", steps, judgement }
            : { kind: "deny", judgement: judgement || "the judge granted 0 steps" };
    }
    const deny = /^DENY\b\s*[:.\-–—]?\s*(.*)$/i.exec(first);
    if (deny !== null) {
        const judgement = [deny[1]?.trim() ?? "", rest]
            .filter((part) => part.length > 0)
            .join("\n");
        return { kind: "deny", judgement };
    }
    return {
        kind: "deny",
        judgement: `the judge's answer did not start with GRANT <n> or DENY: ${first.slice(0, 200)}`,
    };
}
