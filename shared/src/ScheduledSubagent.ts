/**
 * A persisted row in `scheduled_subagents` — one future one-off wake-up
 * the agent has asked the host to fire. Only produced when the agent
 * called `schedule_subagent` with a future `when`; without `when`, the
 * tool inserts a child agentrun directly instead and never touches
 * this table. Lifecycle:
 *
 * 1. Container's `schedule_subagent` tool upserts (on `key`) a row with
 *    `fireAt` in UTC, copying the calling agentrun's `priority` and
 *    `privileged` flag.
 * 2. Host's `ScheduledSubagentScheduler` reacts to the
 *    `scheduled_subagents_changed` NOTIFY and installs a Croner job for
 *    `fireAt` with `maxRuns: 1`.
 * 3. When the job fires, the host atomically claims-and-deletes the
 *    row, then emits a fresh exact-topic event with the row's topic /
 *    prompt / payload / priority / privileged.
 *
 * `prompt` is optional at the table level so the agent can schedule
 * "the handler knows what to do" wake-ups; the firing path supplies
 * a generic default (`Scheduled subagent fired`) before calling
 * `EventBus.add`, which requires a non-empty prompt.
 */
export interface ScheduledSubagentRow {
    /** Agent-supplied unique id. UPSERT target. */
    readonly key: string;
    /** UTC ISO-8601 firing time (e.g. `2026-05-21T13:00:00Z`). */
    readonly fireAt: string;
    /** Handler address; must resolve exactly (no fallback up the topic chain). */
    readonly topic: string;
    readonly prompt: string | null;
    readonly payload: unknown;
    readonly priority: number;
    readonly privileged: boolean;
    /** Effective origin topic of the scheduling run (tool namespaces). */
    readonly originTopic: string | null;
    readonly createdAt: Date;
}

/**
 * Insert shape for {@link ScheduledSubagentBus.upsert}. Mirrors
 * {@link ScheduledSubagentRow} minus `createdAt` (filled by the DB).
 */
export interface NewScheduledSubagent {
    readonly key: string;
    readonly fireAt: string;
    readonly topic: string;
    readonly prompt?: string | null;
    readonly payload?: unknown;
    readonly priority?: number;
    readonly privileged?: boolean;
    readonly originTopic?: string | null;
}
