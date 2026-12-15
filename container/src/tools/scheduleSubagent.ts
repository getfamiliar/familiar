import { randomUUID } from "node:crypto";
import {
    type AgentRunBus,
    type AgentRunRow,
    parseInZone,
    renderInZone,
    runJsonTool,
    type ScheduledSubagentBus,
    ToolError,
    type ToolRunContext,
} from "@getfamiliar/shared";
import { jsonSchema, type Tool, tool } from "ai";
import { HandlerFile } from "../HandlerFile.js";
import { parseHandlerTopic } from "../utils/HandlerSpecParser.js";
import type { NoToolContext } from "./NoToolContext.js";

interface ScheduleSubagentInput {
    readonly topic: string;
    readonly prompt?: string;
    readonly payload?: Record<string, unknown>;
    readonly when?: string;
    readonly key?: string;
}

/** Whitelisted shape for scheduled-subagent keys. Predictable enough for the
 * agent to reuse (e.g. `briefing_<eventId>`) without colliding with
 * other agents' keys, but strict enough to avoid surprises in logs. */
const KEY_PATTERN = /^[A-Za-z0-9_:.-]{1,128}$/;

/**
 * Build the `schedule_subagent` tool — the one verb for spawning a
 * detached subagent, now or later.
 *
 * Two dispatch modes, chosen by the presence of `when`:
 *
 * - **Immediate** (`when` omitted, or `when` parses to a past instant):
 *   inserts a child `agentruns` row under the calling agentrun via
 *   {@link AgentRunBus.add} with `calltype='scheduled'`. Fire-and-forget;
 *   no result returned to the caller, child stays under the current
 *   `event_id`. Returns `{ agentrunId }`.
 *
 * - **Scheduled** (`when` parses to a future instant): upserts a row
 *   into `scheduled_subagents` via {@link ScheduledSubagentBus.upsert}.
 *   When the host fires it at `when`, the new agentrun runs under a
 *   fresh event (no `parent_agentrun_id`, new `event_id`). Re-using
 *   `key` overwrites the previous schedule. Returns `{ key, when }`.
 *
 * `priority` and `privileged` are inherited from the calling agentrun
 * in both modes — same trust-propagation rule as `start_subagent`. So is
 * the calling run's effective lineage origin (`originTopic`, tool
 * namespaces): the child row carries it, the scheduled row stores it and
 * the fired event hands it to its root agentrun.
 * `topic` names the target handler exactly in both modes — there is no
 * fallback up the topic chain, neither now nor when the wake-up fires.
 *
 * Failure modes (bad key, malformed `when`, unknown handler,
 * non-serializable payload) throw a {@link ToolError} so the agent
 * sees a `tool-error` block and can recover. A successfully-parsed
 * past `when` does *not* throw — it silently demotes to immediate.
 */
export function buildScheduleSubagentTool(
    agentruns: AgentRunBus,
    scheduled: ScheduledSubagentBus,
    parent: AgentRunRow,
    timezone: string,
    ctx: ToolRunContext,
    lineageOrigin: string,
): Tool<ScheduleSubagentInput, object> {
    return tool<ScheduleSubagentInput, object, NoToolContext>({
        description:
            "Schedule a subagent to run later, or spawn one now fire-and-forget. Provide a future " +
            "`when` (ISO-8601 wall-clock in the user's local timezone, e.g. `2026-05-22T13:55:00`) " +
            "to defer it as a fresh event at that time — an alarm; pass a stable `key` to make " +
            "rescheduling idempotent (reusing a key overwrites the previous schedule). Omit `when` " +
            "to run it immediately as a fire-and-forget child of this agentrun under the same event " +
            "(you do NOT see its result). A `when` in the past is silently treated as immediate. " +
            "`topic` is the target handler's address and must match a handler file exactly: " +
            '`topic: "mail:whatsapp:send"` runs `mail/whatsapp/send.md` (or ' +
            "`mail/whatsapp/send/index.md`); the path form `mail/whatsapp/send.md` is accepted too. " +
            "Inherits priority and trust level from this run. Use `unschedule_subagent` to cancel a " +
            "scheduled wake-up.",
        inputSchema: jsonSchema<ScheduleSubagentInput>({
            type: "object",
            additionalProperties: false,
            required: ["topic"],
            properties: {
                topic: {
                    type: "string",
                    description:
                        "Topic of the handler to run, e.g. `mail:digest` for `mail/digest.md`. " +
                        "Must match a handler file exactly.",
                },
                prompt: {
                    type: "string",
                    description:
                        "Optional short instruction for the spawned run, surfaced as the " +
                        "trailing user message in its prompt.",
                },
                payload: {
                    type: "object",
                    additionalProperties: true,
                    description:
                        "Optional JSON object passed to the spawned run as structured input.",
                },
                when: {
                    type: "string",
                    description:
                        "Optional ISO-8601 wall-clock time in the user's local timezone (e.g. " +
                        "`2026-05-22T13:55:00`). Omit to spawn immediately. A `when` in the past " +
                        "is silently treated as immediate. Strings with explicit offset " +
                        "(`…+02:00`, `…Z`) are honored verbatim.",
                },
                key: {
                    type: "string",
                    description:
                        "Optional unique id for the scheduled row (only meaningful with `when`). " +
                        "Re-using a key overwrites the previous schedule. Auto-generated when " +
                        "omitted. Allowed characters: letters, digits, and `_:.-`, max 128.",
                },
            },
        }),
        execute: ({ topic, prompt, payload, when, key }) =>
            runJsonTool(async () => {
                const resolvedTopic = parseHandlerTopic(topic);

                if (payload !== undefined) {
                    let serialized: string | undefined;
                    try {
                        serialized = JSON.stringify(payload);
                    } catch (err) {
                        throw new ToolError(
                            "InvalidPayload",
                            `payload must be JSON-serializable: ${err instanceof Error ? err.message : String(err)}`,
                        );
                    }
                    if (serialized === undefined) {
                        throw new ToolError(
                            "InvalidPayload",
                            "payload must be JSON-serializable (must not contain functions, symbols, or undefined at the root)",
                        );
                    }
                }

                try {
                    HandlerFile.load(resolvedTopic, { isExactTopic: true });
                } catch (err) {
                    throw new ToolError(
                        "HandlerNotFound",
                        err instanceof Error ? err.message : String(err),
                    );
                }

                if (key !== undefined && when === undefined) {
                    throw new ToolError(
                        "BadKey",
                        "`key` is only meaningful when scheduling with `when`. Either pass " +
                            "`when` too, or drop `key`.",
                    );
                }
                if (key !== undefined && !KEY_PATTERN.test(key)) {
                    throw new ToolError(
                        "BadKey",
                        `key must match ${KEY_PATTERN.source} (letters, digits, _:.-, max 128 chars)`,
                    );
                }

                let fireAtUtc: string | undefined;
                if (when !== undefined) {
                    const parsed = parseInZone(when, timezone);
                    if (!parsed.ok) {
                        throw new ToolError("BadWhen", parsed.error);
                    }
                    if (Date.parse(parsed.utcIso) > Date.now()) {
                        fireAtUtc = parsed.utcIso;
                    }
                    // else: past `when` — fall through to immediate path.
                }

                if (fireAtUtc === undefined) {
                    const row = await agentruns.add({
                        eventId: parent.eventId,
                        parentAgentrunId: parent.id,
                        topic: resolvedTopic,
                        isExactTopic: true,
                        priority: parent.priority,
                        prompt: prompt ?? null,
                        payload: payload ?? {},
                        privileged: parent.privileged,
                        originTopic: lineageOrigin,
                        calltype: "scheduled",
                    });
                    return { agentrunId: row.id };
                }

                const row = await scheduled.upsert({
                    key: key ?? randomUUID(),
                    fireAt: fireAtUtc,
                    topic: resolvedTopic,
                    prompt: prompt ?? null,
                    payload: payload ?? {},
                    priority: parent.priority,
                    privileged: parent.privileged,
                    originTopic: lineageOrigin,
                });
                return {
                    key: row.key,
                    when: renderInZone(row.fireAt, timezone),
                };
            }, ctx),
    });
}
