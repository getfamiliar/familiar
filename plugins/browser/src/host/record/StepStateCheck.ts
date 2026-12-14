import type { PageSnapshot } from "../run/PageChange.js";
import { conditionWithValues, type RunVariables } from "../run/Variables.js";
import { allSteps, normalizeUrlPattern, type Step } from "../store/Automation.js";

/** The page around one recorded step, as the recording saw it. */
export interface StepPageState {
    /** Page before the step ran (what `onlyIf` describes). */
    readonly before?: PageSnapshot;
    /** Page after the step ran (what `expected` describes). */
    readonly after?: PageSnapshot;
}

/** Condition or expectation fields that can be checked on a snapshot. */
interface PageCheck {
    readonly urlMatches?: string;
    readonly visibleText?: string;
    readonly absentText?: string;
}

/** Verdict of one check on a recorded snapshot. */
export interface SnapshotCheck {
    readonly failures: readonly string[];
    /** Page lines that contain `visibleText` (to spot unintended matches). */
    readonly matchedLines: readonly string[];
}

/** Result of checking the conditions and expectations an edit changed. */
export interface StepEditVerification {
    /** Changed checks that do not hold on the recorded page: the edit is refused. */
    readonly problems: readonly string[];
    /** Changed checks that hold, or could not be checked, for the pilot's report. */
    readonly report: readonly string[];
}

/**
 * Key of a branch path's page state in the recorded states: the page when
 * the path began (what its `when` describes).
 *
 * @param branchId Branch step id.
 * @param pathId Path id.
 * @returns Key.
 */
export function pathStateKey(branchId: string, pathId: string): string {
    return `${branchId}/${pathId}`;
}

/** How many matching lines a report lists. */
const MAX_MATCHED_LINES = 3;

/**
 * Check a condition or expectation on a recorded page snapshot, with the
 * same semantics as the runner: `urlMatches` is a regex searched anywhere
 * in the URL, the texts are case-sensitive substrings of the visible text.
 *
 * @param check Fields to check (`downloads` is ignored).
 * @param snapshot Recorded page.
 * @returns Failures and the lines `visibleText` was found in.
 */
export function checkOnSnapshot(check: PageCheck, snapshot: PageSnapshot): SnapshotCheck {
    const failures: string[] = [];
    if (check.urlMatches !== undefined) {
        try {
            if (!new RegExp(normalizeUrlPattern(check.urlMatches)).test(snapshot.url)) {
                failures.push(`URL ${snapshot.url} does not match /${check.urlMatches}/`);
            }
        } catch (error) {
            failures.push(`invalid regex /${check.urlMatches}/: ${String(error)}`);
        }
    }
    let matchedLines: string[] = [];
    if (check.visibleText !== undefined) {
        const wanted = check.visibleText.replace(/\s+/g, " ");
        if (snapshot.text.includes(wanted)) {
            matchedLines = snapshot.lines
                .filter((line) => line.includes(wanted))
                .slice(0, MAX_MATCHED_LINES);
        } else {
            failures.push(`text "${check.visibleText}" is not on the page`);
        }
    }
    if (check.absentText !== undefined) {
        const unwanted = check.absentText.replace(/\s+/g, " ");
        if (snapshot.text.includes(unwanted)) {
            failures.push(`text "${check.absentText}" is on the page`);
        }
    }
    return { failures, matchedLines };
}

/**
 * Check the conditions (`onlyIf`, against the page before the step; a
 * branch path's `when`, against the page its path began on) and
 * expectations (`expected`, against the page after it) that an edit adds
 * or changes, on the pages the recording saw. Unchanged checks are not
 * looked at again.
 *
 * @param previous Plan before the edit.
 * @param next Plan after the edit.
 * @param states Recorded pages per step id.
 * @param values The recording's non-secret values, for `%variables%` in checks.
 * @returns Problems (refuse the edit) and a report of what was checked.
 */
export function verifyStepEdits(
    previous: readonly Step[],
    next: readonly Step[],
    states: ReadonlyMap<string, StepPageState>,
    values: RunVariables = {},
): StepEditVerification {
    const old = new Map(allSteps(previous).map((step) => [step.id, step]));
    const problems: string[] = [];
    const report: string[] = [];
    for (const step of allSteps(next)) {
        const before = old.get(step.id);
        const state = states.get(step.id);
        const checks: [string, PageCheck | undefined, unknown, PageSnapshot | undefined, string][] =
            [["onlyIf", step.onlyIf, before?.onlyIf, state?.before, "before"]];
        // A branch built afterwards around recorded steps (edit_steps) has
        // no page of its own: its paths begin on the page before their
        // first step and end on the page after their last one.
        const pathEnds = (step.paths ?? []).flatMap((path) => {
            const last = path.steps.at(-1);
            const after = last === undefined ? undefined : states.get(last.id)?.after;
            return after === undefined ? [] : [{ pathId: path.id, after }];
        });
        if (state?.after === undefined && pathEnds.length > 0) {
            for (const end of pathEnds) {
                checks.push([
                    `expected (end of path ${end.pathId})`,
                    step.expected,
                    before?.expected,
                    end.after,
                    "after",
                ]);
            }
        } else {
            checks.push(["expected", step.expected, before?.expected, state?.after, "after"]);
        }
        for (const path of step.paths ?? []) {
            const oldPath = before?.paths?.find((candidate) => candidate.id === path.id);
            const first = path.steps[0];
            checks.push([
                `paths.${path.id}.when`,
                path.when,
                oldPath?.when,
                states.get(pathStateKey(step.id, path.id))?.before ??
                    (first === undefined ? undefined : states.get(first.id)?.before),
                "before",
            ]);
        }
        for (const [field, value, previousValue, snapshot, when] of checks) {
            if (value === undefined || JSON.stringify(value) === JSON.stringify(previousValue)) {
                continue;
            }
            const { downloads: _downloads, ...pageCheck } = value as PageCheck & {
                downloads?: number;
            };
            if (Object.keys(pageCheck).length === 0) {
                continue;
            }
            if (snapshot === undefined) {
                report.push(
                    `${step.id}.${field}: not checked (no page recorded ${when} this step)`,
                );
                continue;
            }
            let filled: PageCheck;
            try {
                filled = conditionWithValues(pageCheck, values) ?? pageCheck;
            } catch (error) {
                problems.push(
                    `${step.id}.${field}: ${error instanceof Error ? error.message : String(error)}`,
                );
                continue;
            }
            const result = checkOnSnapshot(filled, snapshot);
            if (result.failures.length > 0) {
                problems.push(
                    `${step.id}.${field} does not hold on the page recorded ${when} the step: ${result.failures.join("; ")}`,
                );
                continue;
            }
            const matches =
                result.matchedLines.length > 0
                    ? ` (text found in: ${result.matchedLines.map((line) => `"${line}"`).join(", ")})`
                    : "";
            report.push(
                `${step.id}.${field}: holds on the page recorded ${when} the step${matches}`,
            );
        }
    }
    return { problems, report };
}
