import { allSteps, type Step } from "../store/Automation.js";

/**
 * Turn the pilot's `edit_steps` entries into a complete plan (not yet
 * validated): the given list is the new plan, in its order; steps left out
 * are removed.
 *
 * - An entry whose `id` names a current step is laid over that step: the
 *   given fields replace the old ones, `null` removes a field, everything
 *   else is kept. `{ "id": "s3" }` alone keeps the step as it is, so a list
 *   of ids reorders. In a `forEach` entry, `forEach` is merged the same way
 *   and its `steps` follow these rules recursively. In a `branch` entry,
 *   `paths` is the new list of paths: an entry naming a current path id is
 *   laid over that path the same way, and its `steps` follow these rules.
 * - Any other entry is taken as a complete new step.
 * - A step turned into a `find` loses its recorded `actions` (a find
 *   searches anew in every run); a `find` turned into anything else loses
 *   its `find` ({@link findTurnedIntoReplay} refuses act / download).
 *
 * @param current Current plan (top level; loop bodies inside).
 * @param entries The pilot's entries.
 * @returns The resolved plan, to be checked against `StepSchema`.
 */
export function resolveStepEdits(current: readonly Step[], entries: readonly unknown[]): unknown[] {
    const byId = new Map(allSteps(current).map((step) => [step.id, step]));
    const resolve = (list: readonly unknown[]): unknown[] =>
        list.map((entry) => {
            if (!isRecord(entry)) {
                return entry;
            }
            const existing = typeof entry.id === "string" ? byId.get(entry.id) : undefined;
            if (existing === undefined) {
                return resolveNested(entry, undefined, resolve);
            }
            return resolveNested(
                withoutStaleTypeFields(
                    withoutNulls({ ...(existing as unknown as Record<string, unknown>), ...entry }),
                    existing,
                ),
                existing,
                resolve,
            );
        });
    return resolve(entries);
}

/**
 * Merge a `forEach` / `branch` entry with the existing loop or paths and
 * resolve the nested step lists.
 *
 * @param step Merged step.
 * @param existing The step it was merged onto, if any.
 * @param resolve Resolver for a body list.
 * @returns The step with its body resolved.
 */
function resolveNested(
    step: Record<string, unknown>,
    existing: Step | undefined,
    resolve: (list: readonly unknown[]) => unknown[],
): Record<string, unknown> {
    let resolved = step;
    if (isRecord(step.forEach)) {
        const given = step.forEach;
        const base = existing?.forEach as unknown as Record<string, unknown> | undefined;
        const merged = withoutNulls({ ...(base ?? {}), ...given });
        if (Array.isArray(given.steps)) {
            merged.steps = resolve(given.steps);
        }
        resolved = { ...resolved, forEach: merged };
    }
    if (Array.isArray(step.paths)) {
        const oldPaths = new Map((existing?.paths ?? []).map((path) => [path.id, path]));
        const paths = step.paths.map((entry) => {
            if (!isRecord(entry)) {
                return entry;
            }
            const base = typeof entry.id === "string" ? oldPaths.get(entry.id) : undefined;
            const merged = withoutNulls({
                ...((base ?? {}) as unknown as Record<string, unknown>),
                ...entry,
            });
            if (Array.isArray(entry.steps)) {
                merged.steps = resolve(entry.steps);
            }
            return merged;
        });
        resolved = { ...resolved, paths };
    }
    return resolved;
}

/**
 * Drop the fields of a step's former type when the edit changed its type
 * between `find` and a replayed step.
 *
 * @param merged The merged step.
 * @param existing The step before the edit.
 * @returns The step without the fields that no longer apply.
 */
function withoutStaleTypeFields(
    merged: Record<string, unknown>,
    existing: Step,
): Record<string, unknown> {
    if (merged.type === existing.type) {
        return merged;
    }
    const { actions: _actions, healedAt: _healedAt, find: _find, ...rest } = merged;
    if (merged.type === "find") {
        return { ...rest, ...(merged.find === undefined ? {} : { find: merged.find }) };
    }
    return existing.type === "find"
        ? { ...rest, ...(merged.actions ? { actions: merged.actions } : {}) }
        : merged;
}

/**
 * Steps an edit turned from `find` into a replayed step (act, download,
 * repeat): those replay recorded actions, which a find never had — and
 * actions are recorded, never written.
 *
 * @param previous Plan before the edit.
 * @param next Plan after the edit.
 * @returns The ids of such steps.
 */
export function findTurnedIntoReplay(previous: readonly Step[], next: readonly Step[]): string[] {
    const before = new Map(allSteps(previous).map((step) => [step.id, step.type]));
    return allSteps(next)
        .filter(
            (step) =>
                before.get(step.id) === "find" && ["act", "download", "repeat"].includes(step.type),
        )
        .map((step) => step.id);
}

/**
 * Drop fields set to `null` (the pilot's way to remove a field).
 *
 * @param record Object.
 * @returns Copy without null fields.
 */
function withoutNulls(record: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== null));
}

/**
 * Whether a value is a plain object.
 *
 * @param value Value.
 * @returns True for non-null, non-array objects.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
