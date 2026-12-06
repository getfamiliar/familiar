/**
 * Suspending host tools. A host-side tool (core or plugin) that has to
 * wait for something outside the agent's control — typically the user —
 * must not block its HTTP call: the container's step timer runs while a
 * call is in flight. Instead its `execute` returns the suspension from
 * `callCtx.suspend()`. The container then parks the run (slot freed, step
 * timer off) until the host settles the wait (`ctx.toolWaits.settle`),
 * which NOTIFYs {@link TOOL_WAITS_SETTLED_CHANNEL}; the woken run asks the
 * tool for its result through `PluginTool.resume`.
 */

/**
 * NOTIFY channel fired when a tool wait is settled. Payload
 * `<agentrunId>:<toolCallId>` of the parked call, the same format as
 * `approvals_decided`.
 */
export const TOOL_WAITS_SETTLED_CHANNEL = "tool_waits_settled";

/** Brand that marks a {@link ToolSuspension}. */
const SUSPENSION_BRAND = "familiar.toolSuspension";

/**
 * What a suspending tool returns from `execute` (or `resume`): the id of
 * the wait the host settles once the tool can answer.
 */
export interface ToolSuspension {
    readonly brand: typeof SUSPENSION_BRAND;
    /** Id of the `tool_waits` row. */
    readonly waitId: string;
}

/**
 * Build a {@link ToolSuspension}. Tools get theirs from
 * `callCtx.suspend()`, which also persists the wait; this helper is for
 * that implementation and tests.
 *
 * @param waitId Id of the persisted wait.
 * @returns The suspension marker.
 */
export function toolSuspension(waitId: string): ToolSuspension {
    return { brand: SUSPENSION_BRAND, waitId };
}

/**
 * @param value Any tool result.
 * @returns Whether `value` is a {@link ToolSuspension}.
 */
export function isToolSuspension(value: unknown): value is ToolSuspension {
    return (
        value !== null &&
        typeof value === "object" &&
        (value as { brand?: unknown }).brand === SUSPENSION_BRAND &&
        typeof (value as { waitId?: unknown }).waitId === "string"
    );
}

/** Wire body of a suspended host tool call (`/plugin-tools/<key>` and `…/resume`). */
export interface SuspendedToolBody {
    readonly suspended: { readonly waitId: string };
}

/**
 * @param body A parsed `/plugin-tools/` response body.
 * @returns Whether the call was suspended instead of answered.
 */
export function isSuspendedToolBody(body: unknown): body is SuspendedToolBody {
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
        return false;
    }
    const keys = Object.keys(body);
    const suspended = (body as { suspended?: unknown }).suspended;
    return (
        keys.length === 1 &&
        suspended !== null &&
        typeof suspended === "object" &&
        typeof (suspended as { waitId?: unknown }).waitId === "string"
    );
}

/** Host-side API to wake parked tool calls (`ctx.toolWaits`). */
export interface ToolWaitsApi {
    /**
     * Settle a wait: the parked call wakes and asks its tool's `resume`
     * for the result. Settling an already settled or unknown wait is a
     * no-op.
     *
     * @param waitId The wait from the tool's suspension.
     * @returns Whether the wait was pending and is now settled.
     */
    settle(waitId: string): Promise<boolean>;
}
