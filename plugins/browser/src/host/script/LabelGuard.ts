import { runInNewContext } from "node:vm";
import { z } from "zod";

/** Longest time a script's label pattern may take (guards against backtracking). */
const PATTERN_TIMEOUT_MS = 200;

/** A counter in parentheses at the end of a label: "Filter (1)", "Inbox (1,204)", "News (99+)". */
const TRAILING_COUNTER = /\s*\(\d[\d.,]*\+?\)$/;

/** What an element's label must show, when a script says so itself. */
export const LabelRuleSchema = z.union(
    [
        z.object({ contains: z.string().trim().min(1) }).strict(),
        z
            .object({
                matches: z.string().min(1).refine(isValidPattern, "not a valid regular expression"),
            })
            .strict(),
    ],
    'needs either { contains: "text" } or { matches: "valid regular expression" }',
);
export type LabelRule = z.infer<typeof LabelRuleSchema>;

/**
 * Why an element's label does not fit. A rule of the script decides alone;
 * without one, the label must equal the one stored with the element, apart
 * from case, whitespace and a trailing counter in parentheses.
 *
 * @param now Label the element shows now.
 * @param stored Label it showed when it was found, if known.
 * @param rule The script's own rule, if any.
 * @returns The problem ("instead of …"), or undefined when the label fits.
 */
export function labelMismatch(
    now: string,
    stored: string | undefined,
    rule: LabelRule | undefined,
): string | undefined {
    if (rule === undefined) {
        return stored === undefined || comparableLabel(now) === comparableLabel(stored)
            ? undefined
            : `instead of "${stored}"`;
    }
    if ("contains" in rule) {
        return collapse(now).toLowerCase().includes(collapse(rule.contains).toLowerCase())
            ? undefined
            : `instead of a label containing "${rule.contains}"`;
    }
    return hasPatternMatch(rule.matches, collapse(now))
        ? undefined
        : `instead of a label matching /${rule.matches}/i`;
}

/**
 * A label for comparison: whitespace collapsed, case ignored, a trailing
 * counter in parentheses dropped unless the label is nothing else.
 *
 * @param label Label.
 * @returns Comparable label.
 */
function comparableLabel(label: string): string {
    const text = collapse(label).toLowerCase();
    return text.replace(TRAILING_COUNTER, "") || text;
}

/**
 * Collapse whitespace.
 *
 * @param text Text.
 * @returns Text with single spaces, trimmed.
 */
function collapse(text: string): string {
    return text.replace(/\s+/g, " ").trim();
}

/**
 * Whether a text compiles as a regular expression.
 *
 * @param pattern Regex source.
 * @returns True when valid.
 */
function isValidPattern(pattern: string): boolean {
    try {
        new RegExp(pattern, "i");
        return true;
    } catch {
        return false;
    }
}

/**
 * Whether a pattern matches somewhere in a text (case ignored). It runs
 * under a time limit: the pattern comes from a model, and heavy
 * backtracking would block the whole daemon.
 *
 * @param pattern Regex source.
 * @param text Text.
 * @returns True on a match.
 * @throws When the pattern takes too long.
 */
function hasPatternMatch(pattern: string, text: string): boolean {
    try {
        return (
            runInNewContext(
                'new RegExp(pattern, "i").test(text)',
                { pattern, text },
                { timeout: PATTERN_TIMEOUT_MS },
            ) === true
        );
    } catch (error) {
        throw new Error(`the label pattern /${pattern}/i could not be checked — simplify it`, {
            cause: error,
        });
    }
}
