import type { StepCondition, WaitCondition } from "../store/Automation.js";
import type { BrowserDriver } from "./Driver.js";
import { waitForOutcome } from "./Outcome.js";
import { type PageSnapshot, snapshotPage, waitForStablePage } from "./PageChange.js";
import { conditionWithValues, type RunVariables } from "./Variables.js";

/**
 * How long the target state may take to show after an action (content
 * loading after the page first changed). Waiting a little here keeps a
 * slow page from being moved past its target.
 */
const TARGET_SETTLE_MS = 1000;

/** A `%name%` placeholder. */

/** Input of {@link repeatUntil}. */
export interface RepeatOptions {
    readonly driver: BrowserDriver;
    /** The target state, with values already inserted ({@link untilWithValues}). */
    readonly until: StepCondition;
    /** Most actions before giving up. */
    readonly maxRepeats: number;
    /**
     * Do the action once. Gets the page before it and returns the page
     * after it, which must differ ({@link waitForPageChange}); throws when
     * the action cannot be done or changes nothing.
     */
    readonly advance: (before: PageSnapshot, round: number) => Promise<PageSnapshot>;
    readonly signal?: AbortSignal;
}

/** Outcome of {@link repeatUntil}. */
export interface RepeatOutcome {
    readonly held: boolean;
    /** How often the action was done. */
    readonly rounds: number;
    /** Why the target was not reached. */
    readonly reason?: string;
}

/**
 * Do an action again and again until a page state holds: check the
 * target first (zero actions when the page already shows it), then act,
 * wait for the page to change and check again — at most `maxRepeats`
 * times. Used by runs and by the recorder's `repeat` tool, so a recording
 * tests exactly what runs do.
 *
 * @param options Driver, target, limit, the action.
 * @returns Whether the target was reached and after how many actions.
 */
export async function repeatUntil(options: RepeatOptions): Promise<RepeatOutcome> {
    const { driver, until, maxRepeats, advance, signal } = options;
    let page = await waitForStablePage(driver, 0).catch(() => snapshotPage(driver));
    for (let rounds = 0; ; rounds++) {
        const check = await waitForOutcome(driver, until, 0, rounds === 0 ? 0 : TARGET_SETTLE_MS);
        if (check.held) {
            return { held: true, rounds };
        }
        if (rounds >= maxRepeats) {
            return {
                held: false,
                rounds,
                reason: `after ${rounds} repeats the page still does not show the target (${check.failures.join("; ")})`,
            };
        }
        if (signal?.aborted) {
            return { held: false, rounds, reason: "aborted" };
        }
        try {
            page = await advance(page, rounds + 1);
        } catch (error) {
            return {
                held: false,
                rounds,
                reason: `repeat ${rounds + 1}: ${error instanceof Error ? error.message : String(error)}`,
            };
        }
    }
}

/**
 * Wait for the page to change after an action (content may load a moment
 * later), then until it settles.
 *
 * @param driver Browser.
 * @param before The page before the action.
 * @param timeoutMs How long the change may take to begin.
 * @returns The settled page after it, or undefined when URL and text stayed the same.
 */
export async function waitForPageChange(
    driver: BrowserDriver,
    before: PageSnapshot,
    timeoutMs = 5000,
): Promise<PageSnapshot | undefined> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        // Mid-navigation the page cannot be read; that is a change in progress.
        const current = await snapshotPage(driver).catch(() => undefined);
        const hasChanged =
            current === undefined || current.url !== before.url || current.text !== before.text;
        if (hasChanged) {
            const settled = await waitForStablePage(driver, 300);
            if (settled.url !== before.url || settled.text !== before.text) {
                return settled;
            }
        }
        if (Date.now() >= deadline) {
            return undefined;
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
}

/**
 * A `repeat` step's target with parameter values inserted
 * ({@link conditionWithValues}). Only the page state fields are kept
 * (`urlChanges` does not apply to a repeat).
 *
 * @param until The stored target (may name `%variables%`).
 * @param variables Values to insert (never secrets).
 * @returns The target to check.
 * @throws {Error} When the target is empty or names a variable without a value.
 */
export function untilWithValues(
    until: WaitCondition | undefined,
    variables: RunVariables,
): StepCondition {
    const filled = conditionWithValues(until, variables);
    const condition: StepCondition = {
        ...(filled?.urlMatches === undefined ? {} : { urlMatches: filled.urlMatches }),
        ...(filled?.visibleText === undefined ? {} : { visibleText: filled.visibleText }),
        ...(filled?.absentText === undefined ? {} : { absentText: filled.absentText }),
    };
    if (Object.keys(condition).length === 0) {
        throw new Error("the repeat has no target state (until)");
    }
    return condition;
}
