import {
    type Action,
    type Automation,
    allSteps,
    type BranchPath,
    type ExpectedOutcome,
    type FindTarget,
    type Step,
    type StepCondition,
} from "../store/Automation.js";
import { dismissConsentBanner } from "./Consent.js";
import type { BrowserDriver, CompletedDownload } from "./Driver.js";
import { itemIdentity, itemTexts, linkFieldNames, resolveInRow } from "./LoopRows.js";
import { checkOcclusion, waitForOutcome } from "./Outcome.js";
import { type PageSnapshot, snapshotPage, waitForStablePage } from "./PageChange.js";
import { repeatUntil, untilWithValues, waitForPageChange } from "./Repeat.js";
import { resolveShortSelector, withShortSelectors } from "./SelectorGenerator.js";
import {
    conditionWithValues,
    type RunVariables,
    substituteVariables,
    type TotpParameters,
    totpCode,
    withoutSecrets,
    withVisibleValues,
} from "./Variables.js";

/** Progress events (run log, live UI). */
export type RunEvent =
    | { readonly type: "step-start"; readonly stepId: string; readonly intent: string }
    | {
          readonly type: "step-done";
          readonly stepId: string;
          readonly ms: number;
          readonly healed: boolean;
      }
    | { readonly type: "step-skipped"; readonly stepId: string; readonly reason: string }
    | { readonly type: "step-failed"; readonly stepId: string; readonly reason: string }
    | {
          readonly type: "heal";
          readonly stepId: string;
          readonly stage: HealStage;
          readonly ok: boolean;
          readonly detail: string;
      }
    | {
          readonly type: "branch";
          readonly stepId: string;
          readonly pathId: string;
          /** The path's condition in words ("otherwise" for the last-resort path). */
          readonly condition: string;
      }
    | {
          readonly type: "intervention";
          readonly stepId: string;
          /** `asked` = the user was notified; `not-needed` = the state already held. */
          readonly status: "asked" | "not-needed" | "done";
          readonly notice: string;
      }
    | {
          /**
           * A native confirm / prompt was answered: by a dialog step as
           * recorded (`isExpected`), or cancelled because no step answers it.
           */
          readonly type: "dialog";
          readonly stepId: string;
          readonly dialogType: string;
          readonly message: string;
          readonly accepted: boolean;
          readonly isExpected: boolean;
      }
    | {
          /** A repeat step reached its target (or not) after this many actions. */
          readonly type: "repeat";
          readonly stepId: string;
          readonly rounds: number;
          readonly reached: boolean;
      }
    | {
          /** An extract returned an empty list and was read again after a pause. */
          readonly type: "extract-retry";
          readonly stepId: string;
          /** Still empty on the second read. */
          readonly isEmpty: boolean;
      }
    | {
          readonly type: "loop-item";
          readonly stepId: string;
          /** 1-based. */
          readonly index: number;
          /** The item's first texts. */
          readonly item: string;
      }
    | {
          /** A shrinking list was read again after an item. */
          readonly type: "loop-refresh";
          readonly stepId: string;
          readonly remaining: number;
      }
    | {
          /**
           * A find step chose its element: in the loop entry's row, or by a
           * search with its query (`candidates` = elements the search
           * offered, the first was taken). Attempt 2 = the retry with a
           * fresh search after the first one failed.
           */
          readonly type: "find";
          readonly stepId: string;
          readonly via: "row" | "search";
          /** The element chosen ("nothing" when the search found none). */
          readonly chose: string;
          readonly attempt: number;
          readonly candidates?: number;
          /** Why the entry's row did not give the element. */
          readonly rowProblem?: string;
      }
    | {
          /** A short selector matched no or several elements; the XPath was used. */
          readonly type: "selector-fallback";
          readonly stepId: string;
          readonly css: string;
      }
    | {
          readonly type: "consent";
          readonly stepId: string;
          readonly dismissed: boolean;
          readonly detail: string;
      };

/** Rungs of the heal ladder. */
/**
 * Heal rungs: `previous` = the step before had no check of its own and is
 * redone from its intent because this one could not be done.
 */
export type HealStage = "consent" | "selfHeal" | "intent" | "previous";

/** Decision of an approval request for a step. */
export type StepApproval =
    | { readonly allowed: true }
    | { readonly allowed: false; readonly feedback?: string };

/** Hooks into the platform (approval gate, user input). */
export interface RunHooks {
    /** Ask the user before a step marked `approval`. */
    readonly approve?: (step: Step) => Promise<StepApproval>;
    /** Ask the user for a one-time code (`userCode` steps). */
    readonly userCode?: (step: Step) => Promise<string>;
    /**
     * Tell the user to do something outside the browser (`intervention`
     * steps, e.g. approve a login in an app). Resolves when the user
     * answers (denied = stop the run) or when `signal` aborts because the
     * awaited state appeared; the notice is withdrawn then.
     */
    readonly intervene?: (step: Step, signal: AbortSignal) => Promise<StepApproval>;
    readonly onEvent?: (event: RunEvent) => void;
}

/** Input of {@link runAutomation}. */
export interface RunInput {
    readonly driver: BrowserDriver;
    readonly automation: Automation;
    /** Parameters and secrets (values stay local; Stagehand substitutes them). */
    readonly variables: RunVariables;
    /** TOTP generators per variable name; a fresh code is bound before each step. */
    readonly totp: Readonly<Record<string, TotpParameters>>;
    readonly hooks: RunHooks;
    readonly signal: AbortSignal;
    /** How long an expected outcome may take to appear. */
    readonly outcomeTimeoutMs?: number;
    /** How long a branch waits for one of its paths' states (default {@link BRANCH_WAIT_MS}). */
    readonly branchTimeoutMs?: number;
    /** How long an intervention waits for the user (default {@link INTERVENTION_TIMEOUT_MS}). */
    readonly interventionTimeoutMs?: number;
    /**
     * Test runs: end the run successfully once this step is done or
     * skipped (in a loop: on the first entry). A branch whose chosen path
     * cannot lead to it fails the run.
     */
    readonly stopAfter?: string;
    /** Test runs: run every loop for at most this many entries. */
    readonly loopItemLimit?: number;
}

/** Extra rounds a shrinking list may take beyond its first length (guards against endless loops). */
const REFRESH_EXTRA_ROUNDS = 5;

/** Pause before an extract that returned an empty list is read again. */
const EMPTY_LIST_RETRY_MS = 1000;

/** How long a branch waits for the state of one of its paths. */
export const BRANCH_WAIT_MS = 10_000;

/** How long an intervention step waits for the user. */
export const INTERVENTION_TIMEOUT_MS = 5 * 60_000;

/** Outcome of a run. */
export interface RunOutcome {
    readonly ok: boolean;
    /** Extract results by key. */
    readonly extracts: Record<string, unknown>;
    readonly downloads: readonly CompletedDownload[];
    /** Step id → actions that replaced the recorded ones (heals). */
    readonly healed: ReadonlyMap<string, readonly Action[]>;
    readonly skipped: readonly string[];
    /** Set when the run ended at {@link RunInput.stopAfter}. */
    readonly stoppedAfter?: string;
    readonly failure?: {
        readonly stepId: string;
        readonly intent: string;
        readonly reason: string;
        /**
         * The failed step is an {@link Step.accessGate}: what the user did by
         * hand (captcha, login) no longer works; only the user can renew it.
         */
        readonly accessExpired?: boolean;
    };
}

/** Thrown inside the run when the step to stop after is done (not a failure). */
class StopReached extends Error {
    constructor(readonly stepId: string) {
        super(`stopped after ${stepId}`);
    }
}

/** Thrown inside the run to stop at a step. */
class StepFailure extends Error {
    constructor(
        readonly step: Step,
        reason: string,
    ) {
        super(reason);
    }
}

/**
 * Execute an automation's steps: deterministic replay of the recorded
 * actions, each step verified by its expected outcome (never by `act`'s
 * own success flag), and on failure the heal ladder — consent fallback,
 * Stagehand selfHeal, re-acting from the intent. Heals are collected, not
 * written: the caller persists them only when the whole run succeeds.
 *
 * @param input Driver, automation, variables, hooks.
 * @returns What the run produced, or where it failed.
 */
export async function runAutomation(input: RunInput): Promise<RunOutcome> {
    const state: RunState = {
        input,
        extracts: {},
        healed: new Map(),
        skipped: [],
        consentTried: false,
        dynamic: {},
        loopDepth: 0,
        loopRows: [],
    };
    try {
        if (
            allSteps(input.automation.steps).some(
                (step) => step.onlyIf !== undefined || step.type === "branch",
            )
        ) {
            // Conditions judge the page: let redirects (e.g. a kept login
            // forwarding past the login page) finish first.
            await waitForStablePage(input.driver).catch(() => undefined);
        }
        await runSteps(state, input.automation.steps, input.variables);
        return {
            ok: true,
            extracts: state.extracts,
            downloads: input.driver.completedDownloads(),
            healed: state.healed,
            skipped: state.skipped,
        };
    } catch (error) {
        if (error instanceof StopReached) {
            return {
                ok: true,
                extracts: state.extracts,
                downloads: input.driver.completedDownloads(),
                healed: state.healed,
                skipped: state.skipped,
                stoppedAfter: error.stepId,
            };
        }
        const step = error instanceof StepFailure ? error.step : undefined;
        const reason = error instanceof Error ? error.message : String(error);
        if (step) {
            input.hooks.onEvent?.({ type: "step-failed", stepId: step.id, reason });
        }
        return {
            ok: false,
            extracts: state.extracts,
            downloads: input.driver.completedDownloads(),
            healed: state.healed,
            skipped: state.skipped,
            failure: {
                stepId: step?.id ?? "-",
                intent: step?.intent ?? "-",
                reason,
                ...(error instanceof AccessExpired ? { accessExpired: true } : {}),
            },
        };
    }
}

/** Mutable run state. */
interface RunState {
    readonly input: RunInput;
    readonly extracts: Record<string, unknown>;
    readonly healed: Map<string, readonly Action[]>;
    readonly skipped: string[];
    /** The consent fallback runs at most once per run. */
    consentTried: boolean;
    /** Values that appear during the run (one-time codes from the user). */
    readonly dynamic: RunVariables;
    /** Nesting depth of forEach loops (extracts inside collect into lists). */
    loopDepth: number;
    /** Per open loop: its rows selector and the current item's texts. */
    readonly loopRows: { readonly row?: string; readonly texts: readonly string[] }[];
    /** Loop trial (end_loop): which items of that loop to leave out, how many to run. */
    readonly trial?: {
        readonly stepId: string;
        readonly done: ReadonlySet<string>;
        readonly limit?: number;
    };
}

/**
 * Run a list of steps with the given variables.
 *
 * @param state Run state.
 * @param steps Steps.
 * @param variables Variables in scope.
 */
async function runSteps(
    state: RunState,
    steps: readonly Step[],
    variables: RunVariables,
): Promise<void> {
    let previous: Step | undefined;
    for (const step of steps) {
        const before = previous;
        if (state.input.signal.aborted) {
            throw new StepFailure(
                step,
                `run aborted (${String(state.input.signal.reason ?? "timeout")})`,
            );
        }
        const scoped = { ...variables, ...state.dynamic, ...freshTotp(state.input.totp) };
        await cancelStrayDialog(state, step);
        const unmet = await unmetCondition(state, step, scoped);
        if (unmet !== undefined) {
            state.input.hooks.onEvent?.({
                type: "step-skipped",
                stepId: step.id,
                reason: `condition not met: ${unmet}`,
            });
            stopIfTarget(state, step);
            continue;
        }
        previous = step;
        const started = Date.now();
        state.input.hooks.onEvent?.({ type: "step-start", stepId: step.id, intent: step.intent });
        try {
            const healed = await runStep(state, step, scoped);
            state.input.hooks.onEvent?.({
                type: "step-done",
                stepId: step.id,
                ms: Date.now() - started,
                healed,
            });
        } catch (error) {
            if (error instanceof StopReached) {
                throw error;
            }
            if (step.accessGate && !(error instanceof ApprovalDenied)) {
                // Healing cannot solve a captcha or log in for the user.
                throw new AccessExpired(
                    step,
                    error instanceof Error ? error.message : String(error),
                );
            }
            if (!(error instanceof ApprovalDenied) && !step.approval && isUnverifiedStep(before)) {
                const recovered = await redoPreviousThenRetry(state, before, step, scoped);
                if (recovered) {
                    state.input.hooks.onEvent?.({
                        type: "step-done",
                        stepId: step.id,
                        ms: Date.now() - started,
                        healed: true,
                    });
                    stopIfTarget(state, step);
                    continue;
                }
            }
            if (step.optional && !(error instanceof ApprovalDenied)) {
                const reason = error instanceof Error ? error.message : String(error);
                state.skipped.push(step.id);
                state.input.hooks.onEvent?.({ type: "step-skipped", stepId: step.id, reason });
                stopIfTarget(state, step);
                continue;
            }
            throw error instanceof StepFailure
                ? error
                : new StepFailure(step, error instanceof Error ? error.message : String(error));
        }
        stopIfTarget(state, step);
    }
}

/**
 * End a test run once the step it should stop after is through.
 *
 * @param state Run state.
 * @param step The step just done or skipped.
 * @throws {StopReached} When it is the step to stop after.
 */
function stopIfTarget(state: RunState, step: Step): void {
    if (state.input.stopAfter === step.id) {
        throw new StopReached(step.id);
    }
}

/** How long a dialog step waits for its dialog when the run sets no outcome timeout. */
const DIALOG_TIMEOUT_MS = 10_000;

/**
 * Cancel a native confirm / prompt no step answers (the page opened one
 * the recording did not see): the page does nothing while it is open,
 * and Cancel is the answer that changes nothing.
 *
 * @param state Run state.
 * @param step The step about to run (a dialog step answers it itself).
 */
async function cancelStrayDialog(state: RunState, step: Step): Promise<void> {
    const { driver, hooks } = state.input;
    const dialog = driver.openDialog();
    if (dialog === undefined || step.type === "dialog") {
        return;
    }
    await driver.answerDialog(false);
    hooks.onEvent?.({
        type: "dialog",
        stepId: step.id,
        dialogType: dialog.type,
        message: dialog.message,
        accepted: false,
        isExpected: false,
    });
}

/** How long a step's condition may take to hold (the page may still load). */
const CONDITION_TIMEOUT_MS = 3000;

/**
 * Check a step's `onlyIf` condition.
 *
 * @param state Run state.
 * @param step Step.
 * @param variables Variables in scope (values for `%variables%` in the condition).
 * @returns Why it does not hold, or undefined when the step should run.
 */
async function unmetCondition(
    state: RunState,
    step: Step,
    variables: RunVariables,
): Promise<string | undefined> {
    if (step.onlyIf === undefined || Object.keys(step.onlyIf).length === 0) {
        return undefined;
    }
    const check = await waitForOutcome(
        state.input.driver,
        valuesIn(state, step, step.onlyIf, variables),
        state.input.driver.completedDownloads().length,
        Math.min(CONDITION_TIMEOUT_MS, state.input.outcomeTimeoutMs ?? CONDITION_TIMEOUT_MS),
    );
    return check.held ? undefined : check.failures.join("; ");
}

/**
 * Whether a step changed the page without a check of its own, so that
 * only the next step can tell whether it worked.
 *
 * @param step Step (undefined for the first one).
 * @returns Whether it is an unchecked navigation or action.
 */
function isUnverifiedStep(step: Step | undefined): step is Step {
    if (step === undefined || step.optional) {
        return false;
    }
    const hasCheck = step.expected !== undefined && Object.keys(step.expected).length > 0;
    return !hasCheck && (step.type === "act" || step.type === "find" || step.type === "goto");
}

/**
 * A step failed right after one without a check: maybe that one missed
 * (a swallowed click). Redo it from its intent, then try the failed step
 * once more. The redo is kept as a heal of the previous step only when
 * the failed step then works.
 *
 * @param state Run state.
 * @param previous The unchecked step before.
 * @param step The step that failed.
 * @param variables Variables in scope.
 * @returns Whether the failed step works now.
 */
async function redoPreviousThenRetry(
    state: RunState,
    previous: Step,
    step: Step,
    variables: RunVariables,
): Promise<boolean> {
    const { driver, hooks } = state.input;
    let performed: readonly Action[] = [];
    try {
        if (previous.type === "goto") {
            await driver.goto(substituteVariables(previous.url ?? "", variables));
        } else if (previous.type === "find" && previous.find !== undefined) {
            // A find is redone by searching again; there is nothing to store.
            const target = await locateFindTarget(state, previous, previous.find, variables, {
                isRowAllowed: false,
                attempt: 2,
            });
            if (typeof target === "string") {
                hooks.onEvent?.({
                    type: "heal",
                    stepId: previous.id,
                    stage: "previous",
                    ok: false,
                    detail: target,
                });
                return false;
            }
            await driver.replay(target, variables);
        } else {
            const result = await driver.act(intentInstruction(previous, variables), variables);
            if (!result.success || result.performed.length === 0) {
                hooks.onEvent?.({
                    type: "heal",
                    stepId: previous.id,
                    stage: "previous",
                    ok: false,
                    detail: result.message,
                });
                return false;
            }
            performed = result.performed;
        }
        await runStep(state, step, variables);
    } catch (error) {
        if (error instanceof StopReached) {
            // The retried step reached the stop point inside it: the redo worked.
            await recordHeal(state, previous, performed);
            throw error;
        }
        hooks.onEvent?.({
            type: "heal",
            stepId: previous.id,
            stage: "previous",
            ok: false,
            detail: error instanceof Error ? error.message : String(error),
        });
        return false;
    }
    hooks.onEvent?.({
        type: "heal",
        stepId: previous.id,
        stage: "previous",
        ok: true,
        detail: `redone from its intent so that ${step.id} could run`,
    });
    await recordHeal(state, previous, performed);
    return true;
}

/** The user denied a step. Never skipped as "optional". */
class ApprovalDenied extends StepFailure {}

/**
 * An {@link Step.accessGate} step failed: the access the user unlocked by
 * hand has expired. Never healed, retried or skipped as "optional".
 */
class AccessExpired extends StepFailure {
    constructor(step: Step, reason: string) {
        super(
            step,
            `the access unlocked by hand (captcha, login) seems to have expired — ${reason}`,
        );
    }
}

/**
 * Run one step.
 *
 * @param state Run state.
 * @param step Step.
 * @param variables Variables in scope.
 * @returns Whether the step had to be healed.
 */
async function runStep(state: RunState, step: Step, variables: RunVariables): Promise<boolean> {
    const { driver, hooks } = state.input;
    if (step.approval) {
        if (!hooks.approve) {
            throw new StepFailure(
                step,
                "this step needs the user's approval, but no approval channel is available",
            );
        }
        const decision = await hooks.approve(step);
        if (!decision.allowed) {
            throw new ApprovalDenied(
                step,
                `the user denied the step${decision.feedback ? `: ${decision.feedback}` : ""}`,
            );
        }
    }
    const downloadsBefore = driver.completedDownloads().length;
    switch (step.type) {
        case "goto": {
            await driver.goto(substituteVariables(step.url ?? "", variables));
            await requireOutcome(state, step, downloadsBefore, variables);
            return false;
        }
        case "wait": {
            await new Promise((resolve) => setTimeout(resolve, step.waitMs ?? 1000));
            return false;
        }
        case "userCode": {
            if (!hooks.userCode || !step.codeVariable) {
                throw new StepFailure(
                    step,
                    "this step needs a code from the user, but no input channel is available",
                );
            }
            // Available to every following step of this run.
            state.dynamic[step.codeVariable] = {
                value: await hooks.userCode(step),
                description: step.intent,
            };
            return false;
        }
        case "extract": {
            if (!step.extract) {
                throw new StepFailure(step, "extract step without instruction");
            }
            const instruction = substituteVariables(
                step.extract.instruction,
                withoutSecrets(
                    variables,
                    state.input.automation.secrets.map((s) => s.variable),
                ),
            );
            const extractOptions = step.extract.screenshot ? { screenshot: true } : undefined;
            let data = await driver.extract(instruction, step.extract.schema, extractOptions);
            if (isEmptyList(data)) {
                // Pages often load their lists after the URL changed (the
                // step before is checked by URL only): read once more.
                await new Promise((resolve) => setTimeout(resolve, EMPTY_LIST_RETRY_MS));
                data = await driver.extract(instruction, step.extract.schema, extractOptions);
                hooks.onEvent?.({
                    type: "extract-retry",
                    stepId: step.id,
                    isEmpty: isEmptyList(data),
                });
            }
            if (state.loopDepth > 0) {
                // Inside a forEach every iteration adds one entry.
                const existing = state.extracts[step.extract.key];
                state.extracts[step.extract.key] = [
                    ...(Array.isArray(existing) ? existing : []),
                    data,
                ];
            } else {
                state.extracts[step.extract.key] = data;
            }
            await requireOutcome(state, step, downloadsBefore, variables);
            return false;
        }
        case "forEach":
            await runForEach(state, step, variables);
            return false;
        case "branch": {
            const path = await choosePath(state, step, variables);
            hooks.onEvent?.({
                type: "branch",
                stepId: step.id,
                pathId: path.id,
                condition: describeCondition(path.when),
            });
            const target = state.input.stopAfter;
            const targetPath = (step.paths ?? []).find((candidate) =>
                allSteps(candidate.steps).some((inner) => inner.id === target),
            );
            if (targetPath !== undefined && targetPath.id !== path.id) {
                throw new StepFailure(
                    step,
                    `the page showed the state of path ${path.id} (${describeCondition(path.when)}), but the step to stop after, ${target}, is in path ${targetPath.id} (${describeCondition(targetPath.when)}): it cannot be reached from this state`,
                );
            }
            await runSteps(state, path.steps, variables);
            await requireOutcome(state, step, downloadsBefore, variables);
            return false;
        }
        case "intervention":
            await runIntervention(state, step);
            await requireOutcome(state, step, downloadsBefore, variables);
            return false;
        case "repeat": {
            const healed = await runRepeat(state, step, variables);
            await requireOutcome(state, step, downloadsBefore, variables);
            return healed;
        }
        case "dialog": {
            const dialog = await driver.waitForDialog(
                state.input.outcomeTimeoutMs ?? DIALOG_TIMEOUT_MS,
            );
            if (dialog === undefined) {
                throw new StepFailure(step, "no dialog opened to answer");
            }
            const accept = step.dialog?.accept ?? false;
            const promptText =
                step.dialog?.promptText === undefined
                    ? undefined
                    : substituteVariables(step.dialog.promptText, variables);
            await driver.answerDialog(accept, promptText);
            hooks.onEvent?.({
                type: "dialog",
                stepId: step.id,
                dialogType: dialog.type,
                message: dialog.message,
                accepted: accept,
                isExpected: true,
            });
            await requireOutcome(state, step, downloadsBefore, variables);
            return false;
        }
        case "act":
        case "download":
            return runActionStep(state, step, variables, downloadsBefore);
        case "find":
            return runFindStep(state, step, variables, downloadsBefore);
        default:
            throw new StepFailure(step, `unknown step type ${String(step.type)}`);
    }
}

/**
 * Run a loop: the body once per item. A shrinking list (`refresh`, e.g.
 * only unread messages are listed) is read again after every item, and
 * the next item not done yet comes next.
 *
 * @param state Run state.
 * @param step forEach step.
 * @param variables Variables in scope.
 * @throws {StepFailure} When a body step fails or a shrinking list does not shrink.
 */
async function runForEach(state: RunState, step: Step, variables: RunVariables): Promise<void> {
    const loop = step.forEach;
    if (!loop) {
        throw new StepFailure(step, "forEach step without body");
    }
    const { driver, hooks } = state.input;
    const source = allSteps(state.input.automation.steps).find(
        (candidate) => candidate.type === "extract" && candidate.extract?.key === loop.source,
    )?.extract;
    const linkFields = linkFieldNames(source?.schema);
    const trial = state.trial?.stepId === step.id ? state.trial : undefined;
    const done = new Set(trial?.done ?? []);
    let items = toArray(state.extracts[loop.source]);
    const limit = items.length + REFRESH_EXTRA_ROUNDS;
    let ran = 0;
    const runItem = async (item: unknown): Promise<void> => {
        ran++;
        const texts = itemTexts(item, linkFields);
        hooks.onEvent?.({
            type: "loop-item",
            stepId: step.id,
            index: ran,
            item: texts.slice(0, 2).join(" · "),
        });
        state.loopRows.push({ ...(loop.row ? { row: loop.row } : {}), texts });
        try {
            await runSteps(state, loop.steps, { ...variables, ...itemVariables(loop.as, item) });
        } finally {
            state.loopRows.pop();
        }
    };
    const itemLimit = trial?.limit ?? state.input.loopItemLimit;
    const isAtLimit = () => itemLimit !== undefined && ran >= itemLimit;
    state.loopDepth++;
    try {
        if (!loop.refresh || source === undefined) {
            for (const item of items) {
                if (isAtLimit()) {
                    break;
                }
                if (!done.has(itemIdentity(item, linkFields))) {
                    await runItem(item);
                }
            }
            return;
        }
        for (;;) {
            const item = items.find((candidate) => !done.has(itemIdentity(candidate, linkFields)));
            if (item === undefined || isAtLimit()) {
                return;
            }
            if (ran >= limit) {
                throw new StepFailure(
                    step,
                    `the list still shows items that are not done after ${ran} rounds; stopped to avoid an endless loop`,
                );
            }
            done.add(itemIdentity(item, linkFields));
            await runItem(item);
            const data = await driver.extract(
                substituteVariables(
                    source.instruction,
                    withoutSecrets(
                        variables,
                        state.input.automation.secrets.map((secret) => secret.variable),
                    ),
                ),
                source.schema,
                source.screenshot ? { screenshot: true } : undefined,
            );
            state.extracts[loop.source] = data;
            items = toArray(data);
            hooks.onEvent?.({
                type: "loop-refresh",
                stepId: step.id,
                remaining: items.filter(
                    (candidate) => !done.has(itemIdentity(candidate, linkFields)),
                ).length,
            });
        }
    } finally {
        state.loopDepth--;
    }
}

/** Input of {@link runLoopTrial}. */
export interface LoopTrialInput extends RunInput {
    /** The loop, as it will be recorded. */
    readonly step: Step;
    /** Extract results so far (the loop's list included); copied, not changed. */
    readonly extracts: Readonly<Record<string, unknown>>;
    /** Identities of items already done (the first one, during recording). */
    readonly done: readonly string[];
    /** Run at most this many items. */
    readonly limit?: number;
}

/** Outcome of {@link runLoopTrial}. */
export interface LoopTrialOutcome {
    readonly ok: boolean;
    /** Items started (the failing one included). */
    readonly items: number;
    readonly extracts: Record<string, unknown>;
    readonly healed: ReadonlyMap<string, readonly Action[]>;
    readonly failure?: {
        readonly stepId: string;
        readonly intent: string;
        readonly reason: string;
    };
}

/**
 * Run a loop that is being recorded for the items after the first one,
 * with the run semantics (rows, per-item instructions, shrinking lists,
 * the heal ladder), so the recording sees whether the body works for
 * every item. Stops at the first failing item.
 *
 * @param input Run input plus the loop, the extracts and the items done.
 * @returns What happened.
 */
export async function runLoopTrial(input: LoopTrialInput): Promise<LoopTrialOutcome> {
    let items = 0;
    const state: RunState = {
        input: {
            ...input,
            hooks: {
                ...input.hooks,
                onEvent: (event) => {
                    if (event.type === "loop-item" && event.stepId === input.step.id) {
                        items = event.index;
                    }
                    input.hooks.onEvent?.(event);
                },
            },
        },
        extracts: structuredClone({ ...input.extracts }),
        healed: new Map(),
        skipped: [],
        consentTried: false,
        dynamic: {},
        loopDepth: 0,
        loopRows: [],
        trial: {
            stepId: input.step.id,
            done: new Set(input.done),
            ...(input.limit === undefined ? {} : { limit: input.limit }),
        },
    };
    try {
        await runForEach(state, input.step, input.variables);
        return { ok: true, items, extracts: state.extracts, healed: state.healed };
    } catch (error) {
        const step = error instanceof StepFailure ? error.step : input.step;
        return {
            ok: false,
            items,
            extracts: state.extracts,
            healed: state.healed,
            failure: {
                stepId: step.id,
                intent: step.intent,
                reason: error instanceof Error ? error.message : String(error),
            },
        };
    }
}

/**
 * Pick a branch's path: wait until one of the paths' states shows (pages
 * load and redirect), then take the first path in order whose condition
 * holds. Without any after the wait, the "otherwise" path runs, if there
 * is one.
 *
 * @param state Run state.
 * @param step Branch step.
 * @param variables Variables in scope (values for `%variables%` in the paths' `when`).
 * @returns The path to run.
 * @throws {StepFailure} When no known state shows.
 */
async function choosePath(
    state: RunState,
    step: Step,
    variables: RunVariables,
): Promise<BranchPath> {
    const { driver } = state.input;
    const paths = step.paths ?? [];
    const conditional = paths.filter((path) => hasCondition(path.when));
    const otherwise = paths.find((path) => !hasCondition(path.when));
    await waitForStablePage(driver).catch(() => undefined);
    const deadline = Date.now() + (state.input.branchTimeoutMs ?? BRANCH_WAIT_MS);
    const failures: string[] = [];
    while (conditional.length > 0) {
        failures.length = 0;
        for (const path of conditional) {
            const check = await waitForOutcome(
                driver,
                valuesIn(state, step, path.when, variables),
                0,
                0,
            );
            if (check.held) {
                return path;
            }
            failures.push(`${path.id}: ${check.failures.join("; ")}`);
        }
        if (Date.now() >= deadline || state.input.signal.aborted) {
            break;
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
    }
    if (otherwise !== undefined) {
        return otherwise;
    }
    throw new StepFailure(
        step,
        `the page shows none of the known states (${failures.join(" | ") || "no paths"})`,
    );
}

/**
 * Wait for the user to do something outside the browser: notify them
 * (unless the awaited state is already there), then poll `until`; the
 * notice is withdrawn as soon as it holds.
 *
 * @param state Run state.
 * @param step Intervention step.
 * @throws {StepFailure} Without a channel, on denial or timeout.
 */
async function runIntervention(state: RunState, step: Step): Promise<void> {
    const { driver, hooks } = state.input;
    const until = step.until ?? {};
    const notice = step.notice ?? step.intent;
    await waitForStablePage(driver).catch(() => undefined);
    const referenceUrl = await driver.url();
    if (!until.urlChanges && (await waitForOutcome(driver, until, 0, 0)).held) {
        hooks.onEvent?.({ type: "intervention", stepId: step.id, status: "not-needed", notice });
        return;
    }
    if (!hooks.intervene) {
        throw new StepFailure(
            step,
            "this step needs the user to do something, but no channel to tell them is available",
        );
    }
    const withdraw = new AbortController();
    const onAbort = () => withdraw.abort();
    state.input.signal.addEventListener("abort", onAbort, { once: true });
    let denial: string | undefined;
    hooks.onEvent?.({ type: "intervention", stepId: step.id, status: "asked", notice });
    void hooks
        .intervene(step, withdraw.signal)
        .then((decision) => {
            if (!decision.allowed && !withdraw.signal.aborted) {
                denial = decision.feedback ?? "denied";
            }
        })
        .catch(() => undefined);
    try {
        const check = await waitForOutcome(
            driver,
            until,
            0,
            state.input.interventionTimeoutMs ?? INTERVENTION_TIMEOUT_MS,
            {
                referenceUrl,
                shouldStop: () => denial !== undefined || state.input.signal.aborted,
            },
        );
        if (denial !== undefined) {
            throw new ApprovalDenied(step, `the user stopped the run: ${denial}`);
        }
        if (!check.held) {
            throw new StepFailure(
                step,
                `the user did not finish in time (${check.failures.join("; ")})`,
            );
        }
        hooks.onEvent?.({ type: "intervention", stepId: step.id, status: "done", notice });
    } finally {
        withdraw.abort();
        state.input.signal.removeEventListener("abort", onAbort);
    }
}

/**
 * Run a `repeat` step: do its action until the target state shows.
 *
 * @param state Run state.
 * @param step Repeat step.
 * @param variables Variables in scope (values go into the target, secrets never).
 * @returns Whether the action had to be healed.
 * @throws {StepFailure} Without target, when an action fails or the target is not reached in time.
 */
async function runRepeat(state: RunState, step: Step, variables: RunVariables): Promise<boolean> {
    const { driver, hooks, automation } = state.input;
    const settings = step.repeat;
    if (settings === undefined) {
        throw new StepFailure(step, "repeat step without its settings (repeat.maxRepeats)");
    }
    let until: StepCondition;
    try {
        until = untilWithValues(
            step.until,
            withoutSecrets(
                variables,
                automation.secrets.map((secret) => secret.variable),
            ),
        );
    } catch (error) {
        throw new StepFailure(step, error instanceof Error ? error.message : String(error));
    }
    let isHealed = false;
    const outcome = await repeatUntil({
        driver,
        until,
        maxRepeats: settings.maxRepeats,
        signal: state.input.signal,
        advance: async (before) => {
            const result = await advanceRepeat(state, step, variables, before);
            isHealed ||= result.isHealed;
            return result.page;
        },
    });
    hooks.onEvent?.({
        type: "repeat",
        stepId: step.id,
        rounds: outcome.rounds,
        reached: outcome.held,
    });
    if (!outcome.held) {
        throw new StepFailure(step, outcome.reason ?? "the target was not reached");
    }
    return isHealed;
}

/**
 * Do a repeat step's action once: replay it, and when that fails or
 * leaves the page unchanged, climb the heal ladder (consent fallback,
 * selfHeal, the action's instruction). A heal is kept for the following
 * repeats and stored like any other.
 *
 * @param state Run state.
 * @param step Repeat step.
 * @param variables Variables in scope.
 * @param before The page before the action.
 * @returns The changed page and whether it took a heal.
 * @throws {Error} When no rung changes the page.
 */
async function advanceRepeat(
    state: RunState,
    step: Step,
    variables: RunVariables,
    before: PageSnapshot,
): Promise<{ readonly page: PageSnapshot; readonly isHealed: boolean }> {
    const { driver, hooks } = state.input;
    const actions = state.healed.get(step.id) ?? step.actions ?? [];
    const replay = async (from: PageSnapshot): Promise<PageSnapshot | string> => {
        if (actions.length === 0) {
            return "no recorded actions";
        }
        try {
            for (const recorded of actions) {
                const action = await resolveAction(state, step, recorded);
                const occlusion = await checkOcclusion(driver, action.selector, action.method);
                if (occlusion.occluded) {
                    return `target is covered by ${occlusion.coveredBy ?? "another element"}`;
                }
                await driver.replay(action, variables);
            }
        } catch (error) {
            return error instanceof Error ? error.message : String(error);
        }
        return (
            (await waitForPageChange(driver, from, state.input.outcomeTimeoutMs)) ??
            "the page did not change"
        );
    };
    const first = await replay(before);
    if (typeof first !== "string") {
        return { page: first, isHealed: false };
    }
    const problem = first;

    if (!state.consentTried) {
        state.consentTried = true;
        const dismissal = await dismissConsentBanner(driver);
        hooks.onEvent?.({
            type: "consent",
            stepId: step.id,
            dismissed: dismissal.dismissed,
            detail: dismissal.reason,
        });
        if (dismissal.dismissed) {
            const retry = await replay(await snapshotPage(driver));
            hooks.onEvent?.({
                type: "heal",
                stepId: step.id,
                stage: "consent",
                ok: typeof retry !== "string",
                detail: typeof retry === "string" ? retry : "ok",
            });
            if (typeof retry !== "string") {
                return { page: retry, isHealed: false };
            }
        }
    }

    try {
        const from = await snapshotPage(driver);
        const performed: Action[] = [];
        for (const recorded of actions) {
            const action = await resolveAction(state, step, recorded);
            performed.push(...(await driver.replayHealing(action, variables)).performed);
        }
        const page = await waitForPageChange(driver, from, state.input.outcomeTimeoutMs);
        hooks.onEvent?.({
            type: "heal",
            stepId: step.id,
            stage: "selfHeal",
            ok: page !== undefined,
            detail: page === undefined ? "the page did not change" : "ok",
        });
        if (page !== undefined) {
            await recordHeal(state, step, performed);
            return { page, isHealed: true };
        }
    } catch (error) {
        hooks.onEvent?.({
            type: "heal",
            stepId: step.id,
            stage: "selfHeal",
            ok: false,
            detail: error instanceof Error ? error.message : String(error),
        });
    }

    const from = await snapshotPage(driver);
    const result = await driver
        .act(
            withVisibleValues(
                step.repeat?.instruction ?? step.intent,
                variables,
                state.input.automation.secrets.map((secret) => secret.variable),
            ),
            variables,
        )
        .catch((error: unknown) => ({
            success: false,
            performed: [] as readonly Action[],
            message: error instanceof Error ? error.message : String(error),
        }));
    const page =
        result.performed.length > 0
            ? await waitForPageChange(driver, from, state.input.outcomeTimeoutMs)
            : undefined;
    hooks.onEvent?.({
        type: "heal",
        stepId: step.id,
        stage: "intent",
        ok: page !== undefined,
        detail: page === undefined ? `the page did not change (${result.message})` : "ok",
    });
    if (page !== undefined) {
        await recordHeal(state, step, result.performed);
        return { page, isHealed: true };
    }
    throw new Error(`${problem}; healing failed`);
}

/**
 * Whether a condition has at least one field.
 *
 * @param condition Condition.
 * @returns True when it checks something.
 */
function hasCondition(condition: StepCondition | undefined): condition is StepCondition {
    return condition !== undefined && Object.keys(condition).length > 0;
}

/**
 * A condition in words, for logs.
 *
 * @param condition Condition (undefined = the "otherwise" path).
 * @returns Description.
 */
export function describeCondition(condition: StepCondition | undefined): string {
    if (!hasCondition(condition)) {
        return "otherwise";
    }
    return [
        condition.urlMatches !== undefined && `URL matches /${condition.urlMatches}/`,
        condition.visibleText !== undefined && `"${condition.visibleText}" is shown`,
        condition.absentText !== undefined && `"${condition.absentText}" is not shown`,
    ]
        .filter(Boolean)
        .join(" and ");
}

/**
 * Replay a step's actions, verify, and climb the heal ladder on failure.
 *
 * @param state Run state.
 * @param step Step (`act` / `download`).
 * @param variables Variables.
 * @param downloadsBefore Downloads before the step.
 * @returns Whether the step was healed.
 */
async function runActionStep(
    state: RunState,
    step: Step,
    variables: RunVariables,
    downloadsBefore: number,
): Promise<boolean> {
    const { driver, hooks } = state.input;
    const expected = valuesIn(
        state,
        step,
        step.type === "download" ? { downloads: 1, ...step.expected } : step.expected,
        variables,
    );
    const actions = state.healed.get(step.id) ?? step.actions ?? [];

    const attemptReplay = async (): Promise<string | null> => {
        try {
            for (const recorded of actions) {
                const action = await resolveAction(state, step, recorded);
                const occlusion = await checkOcclusion(driver, action.selector, action.method);
                if (occlusion.occluded) {
                    return `target is covered by ${occlusion.coveredBy ?? "another element"}`;
                }
                await driver.replay(action, variables);
            }
        } catch (error) {
            return error instanceof Error ? error.message : String(error);
        }
        const check = await waitForOutcome(
            driver,
            expected,
            downloadsBefore,
            state.input.outcomeTimeoutMs,
        );
        return check.held ? null : check.failures.join("; ");
    };

    let problem = actions.length === 0 ? "no recorded actions" : await attemptReplay();
    if (problem === null) {
        return false;
    }
    if (step.accessGate) {
        // No heal ladder: the page needs the user (captcha, login by hand).
        throw new StepFailure(step, problem);
    }

    if (!state.consentTried) {
        state.consentTried = true;
        const dismissal = await dismissConsentBanner(driver);
        hooks.onEvent?.({
            type: "consent",
            stepId: step.id,
            dismissed: dismissal.dismissed,
            detail: dismissal.reason,
        });
        if (dismissal.dismissed) {
            problem = await attemptReplay();
            hooks.onEvent?.({
                type: "heal",
                stepId: step.id,
                stage: "consent",
                ok: problem === null,
                detail: problem ?? "ok",
            });
            if (problem === null) {
                return false;
            }
        }
    }

    // Rung 2: Stagehand selfHeal re-infers a failing selector once.
    try {
        const performed: Action[] = [];
        for (const recorded of actions) {
            const action = await resolveAction(state, step, recorded);
            performed.push(...(await driver.replayHealing(action, variables)).performed);
        }
        const check = await waitForOutcome(
            driver,
            expected,
            downloadsBefore,
            state.input.outcomeTimeoutMs,
        );
        hooks.onEvent?.({
            type: "heal",
            stepId: step.id,
            stage: "selfHeal",
            ok: check.held,
            detail: check.failures.join("; ") || "ok",
        });
        if (check.held) {
            await recordHeal(state, step, performed);
            return true;
        }
    } catch (error) {
        hooks.onEvent?.({
            type: "heal",
            stepId: step.id,
            stage: "selfHeal",
            ok: false,
            detail: error instanceof Error ? error.message : String(error),
        });
    }

    // Rung 3: act again from the user's intent.
    const result = await driver
        .act(intentInstruction(step, variables), variables)
        .catch((error: unknown) => ({
            success: false,
            performed: [] as readonly Action[],
            message: error instanceof Error ? error.message : String(error),
        }));
    const check = await waitForOutcome(
        driver,
        expected,
        downloadsBefore,
        state.input.outcomeTimeoutMs,
    );
    hooks.onEvent?.({
        type: "heal",
        stepId: step.id,
        stage: "intent",
        ok: check.held && result.performed.length > 0,
        detail: check.failures.join("; ") || result.message,
    });
    if (check.held && result.performed.length > 0) {
        await recordHeal(state, step, result.performed);
        return true;
    }
    throw new StepFailure(
        step,
        `${problem}; healing failed (${check.failures.join("; ") || result.message})`,
    );
}

/**
 * Run a `find` step: look for its element — in the loop entry's row first
 * (`find.inRow`), else by a search with the query and the run's values —
 * do the step's method on it and check the expectation. A miss gets the
 * consent fallback and one more try with a fresh search; nothing is
 * stored, the next run looks again.
 *
 * @param state Run state.
 * @param step Find step.
 * @param variables Variables in scope.
 * @param downloadsBefore Downloads before the step.
 * @returns Always false: a find is never healed.
 * @throws {StepFailure} When both tries fail.
 */
async function runFindStep(
    state: RunState,
    step: Step,
    variables: RunVariables,
    downloadsBefore: number,
): Promise<boolean> {
    const { driver, hooks } = state.input;
    const find = step.find;
    if (find === undefined) {
        throw new StepFailure(step, "find step without its search (find.query)");
    }
    const expected = valuesIn(state, step, step.expected, variables);
    const attempt = async (options: {
        readonly isRowAllowed: boolean;
        readonly attempt: number;
    }): Promise<string | null> => {
        try {
            const target = await locateFindTarget(state, step, find, variables, options);
            if (typeof target === "string") {
                return target;
            }
            const occlusion = await checkOcclusion(driver, target.selector, target.method);
            if (occlusion.occluded) {
                return `the element found is covered by ${occlusion.coveredBy ?? "another element"}`;
            }
            await driver.replay(target, variables);
        } catch (error) {
            return error instanceof Error ? error.message : String(error);
        }
        const check = await waitForOutcome(
            driver,
            expected,
            downloadsBefore,
            state.input.outcomeTimeoutMs,
        );
        return check.held ? null : check.failures.join("; ");
    };

    const problem = await attempt({ isRowAllowed: true, attempt: 1 });
    if (problem === null) {
        return false;
    }
    if (step.accessGate) {
        // No retry: the page needs the user (captcha, login by hand).
        throw new StepFailure(step, problem);
    }
    if (!state.consentTried) {
        state.consentTried = true;
        const dismissal = await dismissConsentBanner(driver);
        hooks.onEvent?.({
            type: "consent",
            stepId: step.id,
            dismissed: dismissal.dismissed,
            detail: dismissal.reason,
        });
        if (dismissal.dismissed) {
            const afterConsent = await attempt({ isRowAllowed: true, attempt: 1 });
            hooks.onEvent?.({
                type: "heal",
                stepId: step.id,
                stage: "consent",
                ok: afterConsent === null,
                detail: afterConsent ?? "ok",
            });
            if (afterConsent === null) {
                return false;
            }
        }
    }
    // A fresh search: the first one may have picked a wrong element, or
    // the page was not complete yet.
    const retry = await attempt({ isRowAllowed: false, attempt: 2 });
    if (retry === null) {
        return false;
    }
    throw new StepFailure(step, `${problem}; a second search failed too (${retry})`);
}

/**
 * The element a find step acts on, as an action with the step's method
 * and arguments: in a loop with rows, the element at `find.inRow` in the
 * current entry's row; else (or when the row gives none) the first
 * element a search with the query offers. Reports the choice as a `find`
 * event.
 *
 * @param state Run state.
 * @param step Find step (for the log).
 * @param find Its search.
 * @param variables Variables in scope (non-secret values go into the query).
 * @param options Whether the entry's row may be used; the attempt number.
 * @returns The action, or why no element was found.
 */
async function locateFindTarget(
    state: RunState,
    step: Step,
    find: FindTarget,
    variables: RunVariables,
    options: { readonly isRowAllowed: boolean; readonly attempt: number },
): Promise<Action | string> {
    const { driver, hooks, automation } = state.input;
    const toAction = (selector: string, description: string): Action => ({
        selector,
        description,
        method: find.method,
        arguments: [...(find.arguments ?? [])],
    });
    const loop = state.loopRows.at(-1);
    let rowProblem: string | undefined;
    if (options.isRowAllowed && loop?.row !== undefined && find.inRow !== undefined) {
        const found = await resolveInRow(driver, loop.row, find.inRow, loop.texts);
        if (found.selector !== undefined) {
            hooks.onEvent?.({
                type: "find",
                stepId: step.id,
                via: "row",
                chose: `${find.inRow} in the row of ${loop.texts.slice(0, 2).join(" · ")}`,
                attempt: options.attempt,
            });
            return toAction(found.selector, `${find.query} (in the entry's row)`);
        }
        rowProblem = found.reason ?? "not found in the entry's row";
    }
    const query = withVisibleValues(
        find.query,
        variables,
        automation.secrets.map((secret) => secret.variable),
    );
    const candidates = await driver.observe(query);
    const first = candidates[0];
    hooks.onEvent?.({
        type: "find",
        stepId: step.id,
        via: "search",
        chose: first?.description ?? "nothing",
        attempt: options.attempt,
        candidates: candidates.length,
        ...(rowProblem === undefined ? {} : { rowProblem }),
    });
    if (first === undefined) {
        return `nothing on the page matches the search "${query}"`;
    }
    return toAction(first.selector, first.description);
}

/**
 * A step's check or condition with the run's non-secret values inserted
 * for its `%variables%`.
 *
 * @param state Run state.
 * @param step The step (for the failure).
 * @param check Expectation or condition.
 * @param variables Variables in scope.
 * @returns The check to evaluate.
 * @throws {StepFailure} When it names a variable without a value.
 */
function valuesIn<T extends ExpectedOutcome>(
    state: RunState,
    step: Step,
    check: T | undefined,
    variables: RunVariables,
): T | undefined {
    try {
        return conditionWithValues(
            check,
            withoutSecrets(
                variables,
                state.input.automation.secrets.map((secret) => secret.variable),
            ),
        );
    } catch (error) {
        throw new StepFailure(step, error instanceof Error ? error.message : String(error));
    }
}

/**
 * Remember healed actions (persisted by the caller only on full success),
 * with short selectors generated on the page they just ran on. Never for a
 * find step: it searches again in every run.
 *
 * @param state Run state.
 * @param step Healed step.
 * @param performed New actions.
 */
async function recordHeal(
    state: RunState,
    step: Step,
    performed: readonly Action[],
): Promise<void> {
    if (performed.length > 0 && step.type !== "find") {
        state.healed.set(step.id, await withShortSelectors(state.input.driver, performed));
    }
}

/**
 * The action to replay: the short selector resolved to the element's
 * current XPath when it matches exactly one element, else the action as
 * recorded.
 *
 * @param state Run state.
 * @param step Step (for the log).
 * @param action Recorded action.
 * @returns Action with the selector to use.
 */
async function resolveAction(state: RunState, step: Step, action: Action): Promise<Action> {
    if (action.css === undefined) {
        return action;
    }
    const selector = await resolveShortSelector(state.input.driver, action.css);
    if (selector === undefined) {
        state.input.hooks.onEvent?.({
            type: "selector-fallback",
            stepId: step.id,
            css: action.css,
        });
        return action;
    }
    return { ...action, selector };
}

/**
 * The step's intent as an instruction, naming the variables it may use.
 *
 * @param step Step.
 * @param variables Variables in scope.
 * @returns Instruction text.
 */
function intentInstruction(step: Step, variables: RunVariables): string {
    const names = Object.keys(variables);
    return names.length === 0
        ? step.intent
        : `${step.intent} (use the variables ${names.map((n) => `%${n}%`).join(", ")} where values are needed)`;
}

/**
 * Throw when a step's expected outcome does not hold.
 *
 * @param state Run state.
 * @param step Step.
 * @param downloadsBefore Downloads before the step.
 * @param variables Variables in scope (values for `%variables%` in the expectation).
 */
async function requireOutcome(
    state: RunState,
    step: Step,
    downloadsBefore: number,
    variables: RunVariables,
): Promise<void> {
    const check = await waitForOutcome(
        state.input.driver,
        valuesIn(state, step, step.expected, variables),
        downloadsBefore,
        state.input.outcomeTimeoutMs,
    );
    if (!check.held) {
        throw new StepFailure(step, check.failures.join("; "));
    }
}

/**
 * Current TOTP codes as variables.
 *
 * @param totp Generators.
 * @returns Variables.
 */
function freshTotp(totp: Readonly<Record<string, TotpParameters>>): RunVariables {
    const variables: RunVariables = {};
    for (const [name, params] of Object.entries(totp)) {
        variables[name] = { value: totpCode(params), description: "current one-time code" };
    }
    return variables;
}

/**
 * Whether an extract result is an empty list: an empty array, or an object
 * whose array fields are all empty (`{ messages: [] }`).
 *
 * @param value Extract result.
 * @returns True when it holds lists and all of them are empty.
 */
export function isEmptyList(value: unknown): boolean {
    if (Array.isArray(value)) {
        return value.length === 0;
    }
    if (value === null || typeof value !== "object") {
        return false;
    }
    const arrays = Object.values(value).filter(Array.isArray);
    return arrays.length > 0 && arrays.every((array) => array.length === 0);
}

/**
 * Normalise an extract result to the list a forEach iterates.
 *
 * @param value Extract result.
 * @returns Items (an object's only array property counts as the list).
 */
export function toArray(value: unknown): unknown[] {
    if (Array.isArray(value)) {
        return value;
    }
    if (value !== null && typeof value === "object") {
        const arrays = Object.values(value).filter(Array.isArray);
        if (arrays.length === 1) {
            return arrays[0] as unknown[];
        }
    }
    return [];
}

/**
 * Variables for one forEach item: `%as%` = the item (JSON for objects),
 * `%as_field%` for each primitive field.
 *
 * @param as Loop variable name.
 * @param item Item.
 * @returns Variables.
 */
export function itemVariables(as: string, item: unknown): RunVariables {
    const variables: RunVariables = {};
    if (item !== null && typeof item === "object") {
        variables[as] = { value: JSON.stringify(item) };
        for (const [field, value] of Object.entries(item)) {
            if (["string", "number", "boolean"].includes(typeof value)) {
                variables[`${as}_${field}`] = { value: String(value) };
            }
        }
    } else {
        variables[as] = { value: String(item) };
    }
    return variables;
}
