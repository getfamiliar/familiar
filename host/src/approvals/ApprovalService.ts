import { randomUUID } from "node:crypto";
import {
    AgentRunBus,
    type AgentRunRow,
    type ApprovalChannel,
    type ApprovalDecisionRequest,
    type ApprovalDecisionResult,
    type ApprovalView,
    type ConfigService,
    type EmitHandle,
    EventBus,
    type EventRow,
    type Logger,
    type NewEvent,
    type PluginApprovalOutcome,
    type PluginApprovalRequest,
    type PostgresConnection,
    ToolError,
} from "@getfamiliar/shared";
import { parseDurationMs } from "../utils/Duration.js";
import type { ApprovalChannelRegistry } from "./ApprovalChannelRegistry.js";
import type { ApprovalRow, ApprovalStore } from "./ApprovalStore.js";
import {
    approvalHash,
    generateApprovalId,
    isApproveCommandAttempt,
    type ParsedAnswer,
    parseAnswer,
    parseApproveCommand,
    previewValue,
    renderApprovalText,
    toApprovalParameters,
} from "./ApprovalText.js";
import type { GatedTool } from "./ApprovalTools.js";
import { resolveUserChannel, type UserChannelRoute } from "./UserChannelRoute.js";

/** Exact topic of the summary run (`workspace/system/approval-summary.md`). */
export const APPROVAL_SUMMARY_TOPIC = "system:approval-summary";

/** Record-only event carrying an approval request in the chat history. */
export const APPROVAL_REQUEST_TOPIC = "approval:request";

/** Record-only event carrying the user's answer in the chat history. */
export const APPROVAL_ANSWER_TOPIC = "approval:answer";

/** Record-only event carrying a host notice (stale answer, usage) in the chat history. */
export const APPROVAL_NOTICE_TOPIC = "approval:notice";

/** Default of `approval.ttl`. */
export const DEFAULT_APPROVAL_TTL = "6h";

/** Default of `approval.maxPending`. */
export const DEFAULT_APPROVAL_MAX_PENDING = 20;

/** Default of `approval.summaryValueChars`. */
export const DEFAULT_APPROVAL_SUMMARY_VALUE_CHARS = 2000;

/** How often expired approvals are swept. */
const SWEEP_INTERVAL_MS = 60_000;

/** Longest summary kept; the handler is asked for two or three sentences. */
const MAX_SUMMARY_CHARS = 1000;

/** Who decided when no user did. */
const SYSTEM_DECIDER = "system";

/**
 * Outcome of a gated tool call, as the container's gate client receives
 * it. The agent only ever sees `executed` (the real result) or an error
 * (denial or tool failure) — `pending` parks the run.
 */
export type GateResponse =
    | { readonly status: "executed"; readonly result: unknown }
    | { readonly status: "pending"; readonly approvalId: string }
    | {
          readonly status: "denied";
          readonly code: "ApprovalDenied" | "ApprovalExpired" | "ApprovalUnavailable";
          readonly message: string;
      }
    | {
          readonly status: "failed";
          readonly code: string;
          readonly message: string;
          readonly httpStatus?: number;
      };

/** A tool call that reached the gate. */
export interface GateRequest {
    readonly agentrunId: string;
    /** The model's tool-call id; identifies the parked call in the wake-up NOTIFY. */
    readonly toolCallId: string;
    /** Agent-facing tool key. */
    readonly tool: string;
    readonly args: unknown;
    /** Inline result budget in tokens. */
    readonly limit: number;
}

/** A parked call asking for its outcome after the wake-up. */
export interface GateResume {
    readonly agentrunId: string;
    readonly approvalId: string;
    readonly limit: number;
}

/** A chat message the host checks for an approval answer before it becomes an event. */
export interface IncomingChatMessage {
    readonly channelId: string;
    readonly text: string;
    readonly replyToMessageRef?: string;
    /** Authenticated sender, e.g. `telegram:12345`. */
    readonly sender?: string;
}

/** Dependencies of {@link ApprovalService}. */
/** The bus rows the gate reads and writes besides its own table. */
export interface ApprovalBusAccess {
    /** @returns The agentrun, or undefined when unknown. */
    getAgentrun(agentrunId: string): Promise<AgentRunRow | undefined>;
    /** @returns The event, or undefined when unknown. */
    getEvent(eventId: string): Promise<EventRow | undefined>;
    /**
     * Insert an event without notifying waiters (record-only events are
     * inserted as `done`).
     *
     * @returns The new event's id.
     */
    addEvent(event: NewEvent): Promise<string>;
}

/**
 * {@link ApprovalBusAccess} on the shared bus clients.
 *
 * @param ensureConnection The daemon's database connection.
 * @param log Logger for the agentrun bus.
 * @returns The access object.
 */
export function busAccessOf(
    ensureConnection: () => Promise<PostgresConnection>,
    log: Logger,
): ApprovalBusAccess {
    return {
        getAgentrun: async (id) => new AgentRunBus(await ensureConnection(), log).getById(id),
        getEvent: async (id) => new EventBus(await ensureConnection()).getById(id),
        addEvent: async (event) => (await new EventBus(await ensureConnection()).add(event)).id,
    };
}

export interface ApprovalServiceDeps {
    readonly store: ApprovalStore;
    readonly bus: ApprovalBusAccess;
    readonly config: ConfigService;
    readonly channels: ApprovalChannelRegistry;
    /** Resolves agent-facing tool keys (host and MCP tools). */
    readonly resolveTool: (key: string) => GatedTool | undefined;
    /**
     * Host-side tool-namespace check (`namespaceRefusalForRun`).
     *
     * @returns `null` when the run may call the tool, else the refusal message.
     */
    readonly namespaceRefusal: (
        toolKey: string,
        namespaces: readonly string[],
        agentrun: AgentRunRow,
    ) => string | null;
    /** Emits an event through the core context (summary runs). */
    readonly emit: (event: NewEvent) => Promise<EmitHandle>;
    readonly log: Logger;
}

/**
 * The approval gate. Every call of an `approval`-level tool comes here
 * (bastion `/approvals/`), never to the tool directly:
 *
 * 1. {@link request} binds the call to an approval by hash (origin event,
 *    tool, canonical args). A new approval gets a summary run, is
 *    delivered to the chat channel, and the call answers `pending` — the
 *    container parks the run without holding a slot.
 * 2. The user decides through a channel button, a reply, `/approve`, the
 *    next chat message, or the web UI ({@link decide},
 *    {@link interceptChatMessage}); the deadline sweep expires the rest.
 *    The status change NOTIFYs the parked run.
 * 3. The woken run calls {@link resume}: an allowed approval is consumed
 *    and the host executes exactly the stored arguments; a denial comes
 *    back as an error naming the reason and the user's feedback.
 *
 * Approvals survive restarts; a replayed run that makes the same call
 * attaches to its approval instead of asking again. Anything unclear —
 * no channel, failed delivery, unknown status — denies.
 */
export class ApprovalService {
    private readonly deps: ApprovalServiceDeps;
    private sweepTimer: NodeJS.Timeout | undefined;
    /** Serializes delivery passes so one chat approval per channel is shown at a time. */
    private deliveryChain: Promise<void> = Promise.resolve();
    /** Plugin approvals waiting in this process: approval id → outcome. */
    private readonly pluginWaiters = new Map<string, (outcome: PluginApprovalOutcome) => void>();

    /** @param deps Store, config, channels, tool resolver, emitter, logger. */
    constructor(deps: ApprovalServiceDeps) {
        this.deps = deps;
    }

    /** Start the expiry sweep and deliver anything a previous daemon left undelivered. */
    start(): void {
        if (this.sweepTimer !== undefined) {
            return;
        }
        this.sweepTimer = setInterval(() => {
            void this.sweep();
        }, SWEEP_INTERVAL_MS);
        this.sweepTimer.unref();
        void this.sweep();
        void this.pump();
    }

    /** Stop the expiry sweep. */
    stop(): void {
        if (this.sweepTimer !== undefined) {
            clearInterval(this.sweepTimer);
            this.sweepTimer = undefined;
        }
    }

    /**
     * Handle a call of a gated tool.
     *
     * @param input The call.
     * @returns The outcome: executed, pending, denied, or failed.
     */
    async request(input: GateRequest): Promise<GateResponse> {
        const loaded = await this.loadRun(input.agentrunId);
        if ("status" in loaded) {
            return loaded;
        }
        const { agentrun, event } = loaded;
        const tool = this.deps.resolveTool(input.tool);
        if (tool === undefined) {
            return failed("UnknownTool", `Tool "${input.tool}" does not exist.`);
        }
        if (!isPlainObject(input.args)) {
            return failed("BadRequest", `The arguments of "${input.tool}" must be an object.`);
        }
        const args = input.args;
        const namespaceRefusal = this.deps.namespaceRefusal(tool.key, tool.namespaces, agentrun);
        if (namespaceRefusal !== null) {
            this.deps.log.warn(
                `approval gate refused tool ${tool.key} for agentrun ${agentrun.id} (event ${event.id}): ${namespaceRefusal}`,
            );
            return failed("ToolNotInNamespace", namespaceRefusal);
        }
        if (tool.level !== "approval") {
            // The container's level map is stale (e.g. mcp.yml changed);
            // the host's own classification decides.
            if (tool.level === "privileged" && !agentrun.privileged) {
                return failed(
                    "PrivilegeDenied",
                    `Tool "${input.tool}" is privileged and this run is not; the call was refused.`,
                );
            }
            return this.execute(tool, args, { event, agentrun, limit: input.limit });
        }
        if (event.topic === APPROVAL_SUMMARY_TOPIC) {
            return denied(
                "ApprovalUnavailable",
                `Tool "${input.tool}" needs the user's approval, which is not available while an approval request is summarized; the call was refused.`,
            );
        }

        const hash = approvalHash(event.id, input.tool, args);
        const existing = await this.deps.store.findLatestByHash(hash);
        switch (existing?.status) {
            case "pending":
                return this.attach(existing, agentrun, input);
            case "allowed":
                return this.executeApproved(existing, agentrun, event, input.limit);
            case "denied":
            case "expired":
                return denialOf(existing);
            default:
                return this.createApproval({ hash, tool, args, agentrun, event, input });
        }
    }

    /**
     * A plugin asks the user to allow an action (`ctx.approvals.request`).
     * Same table, routing, delivery and decisions as tool approvals, but
     * nothing is executed by the host and no container run is woken: the
     * outcome resolves the returned promise. The plugin's summary replaces
     * the summary handler.
     *
     * @param pluginId Asking plugin.
     * @param request What to allow.
     * @returns The decision.
     */
    async requestForPlugin(
        pluginId: string,
        request: PluginApprovalRequest,
    ): Promise<PluginApprovalOutcome> {
        const event = await this.deps.bus.getEvent(request.originEventId);
        if (event === undefined) {
            return {
                allowed: false,
                reason: "unavailable",
                feedback: `event ${request.originEventId} not found`,
            };
        }
        if (request.signal?.aborted) {
            return { allowed: false, reason: "withdrawn" };
        }
        const maxPending = this.deps.config.getNumber(
            "approval.maxPending",
            DEFAULT_APPROVAL_MAX_PENDING,
        );
        if ((await this.deps.store.countPending()) >= maxPending) {
            return {
                allowed: false,
                reason: "unavailable",
                feedback: `too many open approval requests (approval.maxPending = ${maxPending})`,
            };
        }
        const route = this.routeFor(event);
        if (route.channel === null) {
            return {
                allowed: false,
                reason: "unavailable",
                feedback: "no chat channel to ask on (core.defaultChatChannel)",
            };
        }
        const row = await this.deps.store.create({
            id: generateApprovalId(),
            hash: `plugin:${pluginId}:${randomUUID()}`,
            originType: route.originType,
            originId: event.id,
            originTopic: event.topic,
            tool: `${pluginId}: ${request.title}`.slice(0, 200),
            args: request.details,
            channel: route.channel,
            waitingAgentrunId: request.agentrunId ?? null,
            waitingToolCallId: null,
            expiresAt: new Date(Date.now() + this.ttlMs()).toISOString(),
        });
        const outcome = new Promise<PluginApprovalOutcome>((resolve) => {
            this.pluginWaiters.set(row.id, resolve);
        });
        request.signal?.addEventListener(
            "abort",
            () => {
                void this.deps.store
                    .decide(row.id, {
                        status: "superseded",
                        feedback: "withdrawn by the plugin",
                        decidedBy: SYSTEM_DECIDER,
                        decidedVia: pluginId,
                    })
                    .then((decided) => {
                        if (decided !== undefined) {
                            this.afterSettled(decided);
                        }
                    })
                    .catch((err: unknown) =>
                        this.deps.log.warn(
                            `approval ${row.id}: withdrawing failed: ${errorText(err)}`,
                        ),
                    );
            },
            { once: true },
        );
        this.deps.log.info(
            `approval ${row.id} created by plugin ${pluginId} ("${request.title}", ${row.originType} origin, event ${event.id} [${event.topic}]), channel ${row.channel}, expires ${row.expiresAt}`,
        );
        await this.deps.store.markPrepared(
            row.id,
            request.summary.trim().slice(0, MAX_SUMMARY_CHARS) || null,
        );
        void this.pump();
        return outcome;
    }

    /**
     * Answer a woken run: execute an allowed approval, report a denial.
     *
     * @param input The parked call.
     * @returns The outcome; `pending` when the wake-up was spurious.
     */
    async resume(input: GateResume): Promise<GateResponse> {
        const loaded = await this.loadRun(input.agentrunId);
        if ("status" in loaded) {
            return loaded;
        }
        const { agentrun, event } = loaded;
        const row = await this.deps.store.getById(input.approvalId);
        if (row === undefined || row.originId !== event.id) {
            return failed("NotFound", `Approval ${input.approvalId} does not exist for this run.`);
        }
        switch (row.status) {
            case "pending":
                return { status: "pending", approvalId: row.id };
            case "allowed":
                return this.executeApproved(row, agentrun, event, input.limit);
            case "denied":
            case "expired":
                return denialOf(row);
            default:
                return denied(
                    "ApprovalUnavailable",
                    `Approval ${row.id} for "${row.tool}" is no longer valid (${row.status}); the tool was not executed. Call it again to ask anew.`,
                );
        }
    }

    /**
     * Record a user's decision (button, reply, web UI, `/approve`).
     *
     * @param request Which approval, the decision and who made it.
     * @param via The surface it came through (`telegram`, `web-ui`, …).
     * @returns Whether it was recorded and a short text for the user.
     */
    async decide(request: ApprovalDecisionRequest, via: string): Promise<ApprovalDecisionResult> {
        const row = await this.findForDecision(request);
        if (row === undefined) {
            const which = request.id ?? "for this message";
            return { isRecorded: false, message: `Approval ${which} does not exist.` };
        }
        if (row.status !== "pending") {
            return { isRecorded: false, message: staleText(row), view: this.toView(row) };
        }
        const feedback =
            request.decision === "deny" && request.feedback?.trim()
                ? request.feedback.trim()
                : null;
        const decided = await this.deps.store.decide(row.id, {
            status: request.decision === "allow" ? "allowed" : "denied",
            feedback,
            decidedBy: request.decidedBy,
            decidedVia: via,
        });
        if (decided === undefined) {
            const current = (await this.deps.store.getById(row.id)) ?? row;
            return { isRecorded: false, message: staleText(current), view: this.toView(current) };
        }
        this.afterSettled(decided);
        const verb = decided.status === "allowed" ? "allowed" : "denied";
        return {
            isRecorded: true,
            message: `Approval ${decided.id} ${verb}.`,
            view: this.toView(decided),
        };
    }

    /**
     * Check an incoming chat message for an approval answer before it
     * becomes a chat event: `/approve <id> allow|deny`, a reply to a
     * request message, or — when the channel shows a chat approval — any
     * message. An answer is recorded in the chat history (record-only
     * event) instead of starting an agent run.
     *
     * @param message The incoming message.
     * @returns A settled emit handle when the message was an answer, else `null`.
     */
    async interceptChatMessage(message: IncomingChatMessage): Promise<EmitHandle | null> {
        const decidedBy = message.sender ?? message.channelId;
        const decideWith = async (
            target: { readonly id: string },
            answer: ParsedAnswer,
        ): Promise<EmitHandle> => {
            const handle = await this.recordAnswer(message.channelId, message.text);
            const result = await this.decide(
                {
                    id: target.id,
                    channelId: message.channelId,
                    decision: answer.decision,
                    feedback: answer.feedback ?? undefined,
                    decidedBy,
                },
                message.channelId,
            );
            if (!result.isRecorded) {
                await this.notify(message.channelId, result.message);
            }
            return handle;
        };

        if (isApproveCommandAttempt(message.text)) {
            const command = parseApproveCommand(message.text);
            if (command === null) {
                const handle = await this.recordAnswer(message.channelId, message.text);
                await this.notify(message.channelId, "Usage: /approve <id> allow|deny [feedback]");
                return handle;
            }
            return decideWith(
                { id: command.id },
                { decision: command.decision, feedback: command.feedback },
            );
        }
        if (message.replyToMessageRef !== undefined && message.replyToMessageRef.length > 0) {
            const replied = await this.deps.store.findByMessageRef(
                message.channelId,
                message.replyToMessageRef,
            );
            if (replied !== undefined) {
                return decideWith(replied, parseAnswer(message.text));
            }
        }
        const visible = await this.deps.store.findVisibleChatApproval(message.channelId);
        if (visible !== undefined) {
            return decideWith(visible, parseAnswer(message.text));
        }
        return null;
    }

    /** @returns Every pending approval as a view, oldest first. */
    async listPending(): Promise<ApprovalView[]> {
        const rows = await this.deps.store.listPending();
        return rows.map((row) => this.toView(row));
    }

    /**
     * Load the calling run and its event.
     *
     * @param agentrunId The calling agentrun.
     * @returns Both rows, or a failure response.
     */
    private async loadRun(
        agentrunId: string,
    ): Promise<{ agentrun: AgentRunRow; event: EventRow } | GateResponse> {
        const agentrun = await this.deps.bus.getAgentrun(agentrunId);
        if (agentrun === undefined) {
            return failed("BadRequest", `agentrun ${agentrunId} not found`);
        }
        const event = await this.deps.bus.getEvent(agentrun.eventId);
        if (event === undefined) {
            return failed("BadRequest", `event ${agentrun.eventId} not found`);
        }
        return { agentrun, event };
    }

    /**
     * A replayed (or the same) run reaches a pending approval: wait for it
     * instead of asking again.
     */
    private async attach(
        row: ApprovalRow,
        agentrun: AgentRunRow,
        input: GateRequest,
    ): Promise<GateResponse> {
        if (row.waitingAgentrunId === agentrun.id && row.waitingToolCallId !== input.toolCallId) {
            return denied(
                "ApprovalUnavailable",
                `An identical call of "${input.tool}" in this run already waits for approval ${row.id}; this duplicate was not executed.`,
            );
        }
        const attached = await this.deps.store.attachWaiter(row.id, agentrun.id, input.toolCallId);
        if (attached === undefined) {
            // Decided between the lookup and the attach: answer from the new state.
            return this.request(input);
        }
        this.deps.log.info(
            `approval ${row.id} for tool ${row.tool}: agentrun ${agentrun.id} waits for the existing request`,
        );
        return { status: "pending", approvalId: row.id };
    }

    /** Create a new approval, start its summary and delivery, answer `pending`. */
    private async createApproval(args: {
        readonly hash: string;
        readonly tool: GatedTool;
        readonly args: Record<string, unknown>;
        readonly agentrun: AgentRunRow;
        readonly event: EventRow;
        readonly input: GateRequest;
    }): Promise<GateResponse> {
        const { event, agentrun, input } = args;
        const maxPending = this.deps.config.getNumber(
            "approval.maxPending",
            DEFAULT_APPROVAL_MAX_PENDING,
        );
        const pending = await this.deps.store.countPending();
        if (pending >= maxPending) {
            this.deps.log.warn(
                `approval refused for tool ${input.tool} of agentrun ${agentrun.id}: ${pending} approvals are already open (approval.maxPending = ${maxPending})`,
            );
            return denied(
                "ApprovalUnavailable",
                `Tool "${input.tool}" needs the user's approval, but ${pending} approval requests are already open (limit approval.maxPending = ${maxPending}); the call was refused. Try again after the user decided the open ones.`,
            );
        }
        const route = this.routeFor(event);
        if (route.channel === null) {
            return denied(
                "ApprovalUnavailable",
                `Tool "${input.tool}" needs the user's approval, but there is no chat channel to ask on (core.defaultChatChannel); the call was refused.`,
            );
        }
        const row = await this.deps.store.create({
            id: generateApprovalId(),
            hash: args.hash,
            originType: route.originType,
            originId: event.id,
            originTopic: event.topic,
            tool: input.tool,
            args: args.args,
            channel: route.channel,
            waitingAgentrunId: agentrun.id,
            waitingToolCallId: input.toolCallId,
            expiresAt: new Date(Date.now() + this.ttlMs()).toISOString(),
        });
        this.deps.log.info(
            `approval ${row.id} created for tool ${row.tool} (${row.originType} origin, event ${event.id} [${event.topic}], agentrun ${agentrun.id}), channel ${row.channel}, expires ${row.expiresAt}`,
        );
        void this.supersedeOrphans(row);
        void this.prepare(row, args.tool);
        return { status: "pending", approvalId: row.id };
    }

    /**
     * Where an approval goes: chat runs ask on their own channel (unless
     * it can't take decisions), handler runs on `core.defaultChatChannel`.
     */
    private routeFor(event: EventRow): UserChannelRoute {
        return resolveUserChannel(
            event,
            this.deps.config.getString("core.defaultChatChannel", null),
            (channelId) => this.deps.channels.isRedirected(channelId),
        );
    }

    /** The configured deadline, falling back to the default on a bad value. */
    private ttlMs(): number {
        const raw = this.deps.config.getValue("approval.ttl") ?? DEFAULT_APPROVAL_TTL;
        try {
            return parseDurationMs(raw);
        } catch (err) {
            this.deps.log.warn(
                `approval.ttl is invalid (${err instanceof Error ? err.message : String(err)}); using ${DEFAULT_APPROVAL_TTL}`,
            );
            return parseDurationMs(DEFAULT_APPROVAL_TTL);
        }
    }

    /**
     * Supersede pending approvals of the same origin no run waits for any
     * more (a replay made a different call).
     */
    private async supersedeOrphans(row: ApprovalRow): Promise<void> {
        try {
            for (const orphan of await this.deps.store.listOrphans(row.originId, row.id)) {
                const superseded = await this.deps.store.decide(orphan.id, {
                    status: "superseded",
                    feedback: `replaced by approval ${row.id}`,
                    decidedBy: SYSTEM_DECIDER,
                    decidedVia: "replay",
                });
                if (superseded !== undefined) {
                    this.afterSettled(superseded);
                }
            }
        } catch (err) {
            this.deps.log.error(
                `approval ${row.id}: superseding orphaned approvals of event ${row.originId} failed: ${errorText(err)}`,
            );
        }
    }

    /**
     * Run the summary handler, store the summary (or none when it fails)
     * and deliver.
     */
    private async prepare(row: ApprovalRow, tool: GatedTool): Promise<void> {
        let summary: string | null = null;
        try {
            const definition = await tool.describe().catch(() => ({
                description: "",
                inputSchema: {},
            }));
            const valueChars = this.deps.config.getNumber(
                "approval.summaryValueChars",
                DEFAULT_APPROVAL_SUMMARY_VALUE_CHARS,
            );
            const handle = await this.deps.emit({
                topic: APPROVAL_SUMMARY_TOPIC,
                isExactTopic: true,
                prompt: `Summarize the tool call of approval request ${row.id} (see the payload) for the user.`,
                payload: {
                    approvalId: row.id,
                    tool: {
                        name: row.tool,
                        description: definition.description,
                        inputSchema: definition.inputSchema,
                    },
                    parameters: Object.fromEntries(
                        toApprovalParameters(row.args).map((parameter) => [
                            parameter.name,
                            previewValue(parameter.value, valueChars),
                        ]),
                    ),
                    origin: { type: row.originType, topic: row.originTopic },
                },
                idempotencyKey: `approval-summary:${row.id}`,
                priority: 90,
            });
            const text = (await handle.settled).trim();
            summary = text.length > 0 ? text.slice(0, MAX_SUMMARY_CHARS) : null;
        } catch (err) {
            this.deps.log.warn(
                `approval ${row.id}: summary run failed, the request goes out with the parameters only: ${errorText(err)}`,
            );
        }
        try {
            await this.deps.store.markPrepared(row.id, summary);
        } catch (err) {
            this.deps.log.error(
                `approval ${row.id}: storing the summary failed: ${errorText(err)}`,
            );
        }
        await this.pump();
    }

    /** Queue a delivery pass behind the running one. */
    private pump(): Promise<void> {
        this.deliveryChain = this.deliveryChain
            .then(() => this.deliverReady())
            .catch((err) => {
                this.deps.log.error(`approval delivery pass failed: ${errorText(err)}`);
            });
        return this.deliveryChain;
    }

    /**
     * Deliver every prepared, undelivered approval. Chat approvals are
     * answered by the next message, so a channel shows one at a time;
     * handler approvals name their id and go out at once.
     */
    private async deliverReady(): Promise<void> {
        const busyChannels = new Set<string>();
        for (const row of await this.deps.store.listUndelivered()) {
            if (row.originType === "chat" && row.channel !== null) {
                if (busyChannels.has(row.channel)) {
                    continue;
                }
                busyChannels.add(row.channel);
                if ((await this.deps.store.findVisibleChatApproval(row.channel)) !== undefined) {
                    continue;
                }
            }
            await this.deliver(row);
        }
    }

    /** Deliver one request; a failure denies the approval (default deny). */
    private async deliver(row: ApprovalRow): Promise<void> {
        if (row.channel === null) {
            await this.decideAsSystem(row, "denied", "no chat channel to ask the user on");
            return;
        }
        const view = this.toView(row);
        const channel = this.deps.channels.get(row.channel);
        let messageRef: string | null = null;
        if (channel !== undefined) {
            try {
                messageRef = await channel.send(view);
            } catch (err) {
                this.deps.log.error(
                    `approval ${row.id}: delivery to channel ${row.channel} failed, denying: ${errorText(err)}`,
                );
                await this.decideAsSystem(
                    row,
                    "denied",
                    `the approval request could not be delivered to ${row.channel}: ${errorText(err)}`,
                );
                return;
            }
        }
        await this.recordInChat(
            row.channel,
            APPROVAL_REQUEST_TOPIC,
            view.text,
            "assistant",
            channel !== undefined,
        );
        await this.deps.store.markDelivered(row.id, messageRef);
        this.deps.log.info(
            `approval ${row.id} for tool ${row.tool} delivered to channel ${row.channel}${channel === undefined ? " as a chat message" : ""}`,
        );
    }

    /** Expire every approval past its deadline. */
    private async sweep(): Promise<void> {
        try {
            for (const row of await this.deps.store.listDue()) {
                await this.decideAsSystem(row, "expired", null);
            }
        } catch (err) {
            this.deps.log.error(`approval expiry sweep failed: ${errorText(err)}`);
        }
    }

    /** Settle an approval without a user (expiry, failed delivery). */
    private async decideAsSystem(
        row: ApprovalRow,
        status: "denied" | "expired",
        feedback: string | null,
    ): Promise<void> {
        const decided = await this.deps.store.decide(row.id, {
            status,
            feedback,
            decidedBy: SYSTEM_DECIDER,
            decidedVia: SYSTEM_DECIDER,
        });
        if (decided !== undefined) {
            this.afterSettled(decided);
        }
    }

    /**
     * Log the decision, mark the request settled in its channel and let
     * the next queued chat approval out.
     */
    private afterSettled(row: ApprovalRow): void {
        this.settlePluginWaiter(row);
        this.deps.log.info(
            `approval ${row.id} for tool ${row.tool} (event ${row.originId} [${row.originTopic}]) ${row.status} by ${row.decidedBy ?? "?"} via ${row.decidedVia ?? "?"}${row.feedback ? ` — feedback: ${row.feedback}` : ""}`,
        );
        const channel: ApprovalChannel | undefined =
            row.channel === null ? undefined : this.deps.channels.get(row.channel);
        if (channel !== undefined && row.messageRef !== null) {
            const messageRef = row.messageRef;
            void channel.markResolved(messageRef, this.toView(row)).catch((err: unknown) => {
                this.deps.log.warn(
                    `approval ${row.id}: marking the request in channel ${row.channel} as ${row.status} failed: ${errorText(err)}`,
                );
            });
        }
        void this.pump();
    }

    /**
     * Resolve a plugin approval's waiter; an allowed one is consumed at once
     * (the plugin acts on it, nothing is executed here).
     *
     * @param row The settled approval.
     */
    private settlePluginWaiter(row: ApprovalRow): void {
        const waiter = this.pluginWaiters.get(row.id);
        if (waiter === undefined) {
            return;
        }
        this.pluginWaiters.delete(row.id);
        if (row.status === "allowed") {
            void this.deps.store.consume(row.id).catch((err: unknown) => {
                this.deps.log.warn(
                    `approval ${row.id}: marking it consumed failed: ${errorText(err)}`,
                );
            });
            waiter({ allowed: true });
            return;
        }
        const reason =
            row.status === "expired"
                ? "expired"
                : row.status === "superseded"
                  ? "withdrawn"
                  : "denied";
        waiter({ allowed: false, reason, ...(row.feedback ? { feedback: row.feedback } : {}) });
    }

    /** Consume an allowed approval and execute exactly its stored arguments. */
    private async executeApproved(
        row: ApprovalRow,
        agentrun: AgentRunRow,
        event: EventRow,
        limit: number,
    ): Promise<GateResponse> {
        if (row.originId !== event.id || approvalHash(event.id, row.tool, row.args) !== row.hash) {
            this.deps.log.error(
                `approval ${row.id}: binding check failed for agentrun ${agentrun.id} (event ${event.id}); refusing to execute`,
            );
            return denied(
                "ApprovalUnavailable",
                `Approval ${row.id} does not match this call; the tool was not executed.`,
            );
        }
        const consumed = await this.deps.store.consume(row.id);
        if (consumed === undefined) {
            return denied(
                "ApprovalUnavailable",
                `Approval ${row.id} was already used; the tool was not executed again. Call it again to ask anew.`,
            );
        }
        const tool = this.deps.resolveTool(row.tool);
        if (tool === undefined) {
            return failed("UnknownTool", `Tool "${row.tool}" no longer exists.`);
        }
        this.deps.log.info(
            `approval ${row.id}: executing tool ${row.tool} for agentrun ${agentrun.id} (event ${event.id})`,
        );
        return this.execute(tool, row.args, { event, agentrun, limit });
    }

    /** Execute a tool and wrap its outcome. */
    private async execute(
        tool: GatedTool,
        args: Record<string, unknown>,
        run: { event: EventRow; agentrun: AgentRunRow; limit: number },
    ): Promise<GateResponse> {
        try {
            return { status: "executed", result: (await tool.execute(args, run)) ?? {} };
        } catch (err) {
            if (err instanceof ToolError) {
                return failed(err.code, err.message, err.status);
            }
            this.deps.log.error(
                `tool ${tool.key} threw for agentrun ${run.agentrun.id}: ${errorText(err)}`,
            );
            return failed("ToolError", errorText(err));
        }
    }

    /** Find the approval a decision names (id or message reference). */
    private async findForDecision(
        request: ApprovalDecisionRequest,
    ): Promise<ApprovalRow | undefined> {
        if (request.id !== undefined) {
            return this.deps.store.getById(request.id.toLowerCase());
        }
        if (request.messageRef !== undefined) {
            return this.deps.store.findByMessageRef(request.channelId, request.messageRef);
        }
        return undefined;
    }

    /** Record the user's answer as a chat message instead of a chat event. */
    private async recordAnswer(channelId: string, text: string): Promise<EmitHandle> {
        const id = await this.deps.bus.addEvent({
            topic: APPROVAL_ANSWER_TOPIC,
            prompt: text.trim().length > 0 ? text : "(empty)",
            isChat: true,
            isExactTopic: true,
            state: "done",
            preferredChatChannelId: channelId,
        });
        return { id, settled: Promise.resolve("") };
    }

    /** Tell the user something on a channel (stale answer, usage). */
    private async notify(channelId: string, text: string): Promise<void> {
        await this.recordInChat(channelId, APPROVAL_NOTICE_TOPIC, text, "assistant", false);
    }

    /**
     * Add a message to a channel's chat history under a record-only event.
     * Undelivered assistant messages reach the user through the channel's
     * normal chat subscription.
     */
    private async recordInChat(
        channelId: string,
        topic: string,
        text: string,
        role: "assistant" | "user",
        isDelivered: boolean,
    ): Promise<void> {
        const eventId = await this.deps.bus.addEvent({
            topic,
            prompt: text,
            isExactTopic: true,
            state: "done",
            preferredChatChannelId: channelId,
        });
        await this.deps.store.insertChatMessage(eventId, role, text, isDelivered);
    }

    /** Project a row onto the plugin-facing view. */
    private toView(row: ApprovalRow): ApprovalView {
        const parameters = toApprovalParameters(row.args);
        return {
            id: row.id,
            status: row.status,
            tool: row.tool,
            originType: row.originType,
            originTopic: row.originTopic,
            originEventId: row.originId,
            summary: row.summary,
            parameters,
            text: renderApprovalText({
                id: row.id,
                summary: row.summary,
                parameters,
                tool: row.tool,
                originType: row.originType,
                originTopic: row.originTopic,
                expiresAt: row.expiresAt,
                timezone: this.deps.config.getString("core.timezone", "UTC"),
                isNextMessageAnswer: row.originType === "chat",
            }),
            channel: row.channel,
            createdAt: row.createdAt,
            expiresAt: row.expiresAt,
            decidedAt: row.decidedAt,
            decidedBy: row.decidedBy,
            feedback: row.feedback,
        };
    }
}

/** @returns The agent-facing denial for a denied or expired approval. */
function denialOf(row: ApprovalRow): GateResponse {
    if (row.status === "expired") {
        return denied(
            "ApprovalExpired",
            `The approval request for "${row.tool}" expired without a decision by the user; the tool was not executed.`,
        );
    }
    if (row.decidedBy === SYSTEM_DECIDER) {
        return denied(
            "ApprovalDenied",
            `The call of "${row.tool}" was refused: ${row.feedback ?? "the approval request could not be completed"}. The tool was not executed.`,
        );
    }
    const feedback = row.feedback ? ` The user's feedback: "${row.feedback}"` : "";
    return denied(
        "ApprovalDenied",
        `The user denied the call of "${row.tool}"; the tool was not executed.${feedback}`,
    );
}

/** @returns The text for an answer to an approval that is no longer open. */
function staleText(row: ApprovalRow): string {
    return `Approval ${row.id} is no longer open (${row.status}); your answer was not applied.`;
}

/** @returns A denial response. */
function denied(
    code: "ApprovalDenied" | "ApprovalExpired" | "ApprovalUnavailable",
    message: string,
): GateResponse {
    return { status: "denied", code, message };
}

/** @returns A failure response. */
function failed(code: string, message: string, httpStatus?: number): GateResponse {
    return httpStatus === undefined
        ? { status: "failed", code, message }
        : { status: "failed", code, message, httpStatus };
}

/** @returns Whether the value is a plain JSON object. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @returns The error's message. */
function errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}
