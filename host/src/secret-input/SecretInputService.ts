import { randomUUID } from "node:crypto";
import {
    type AgentRunRow,
    type ConfigService,
    EventBus,
    type EventRow,
    isSecretInputMatch,
    isValidSecretName,
    type Logger,
    type NotificationHandler,
    type OneTimeValueRequest,
    type PluginSecrets,
    type PostgresConnection,
    SECRET_INPUT_CHANGED_CHANNEL,
    SECRET_INPUT_MAX_PATTERN_CHARS,
    SECRET_INPUT_MAX_VALUE_BYTES,
    type SecretInputCancellation,
    type SecretInputResult,
    type SecretInputStatus,
    type SecretInputSubmission,
    type SecretInputView,
    ToolError,
} from "@getfamiliar/shared";
import { DEFAULT_APPROVAL_TTL } from "../approvals/ApprovalService.js";
import { resolveUserChannel } from "../approvals/UserChannelRoute.js";
import { parseDurationMs } from "../utils/Duration.js";
import type { SecretInputChannelRegistry } from "./SecretInputChannelRegistry.js";
import {
    type SecretInputRow,
    type SecretInputStore,
    toSecretInputView,
} from "./SecretInputStore.js";

/** Longest `name` accepted, in characters. */
const MAX_NAME_CHARS = 200;

/** Longest `title` accepted, in characters. */
const MAX_TITLE_CHARS = 200;

/** Longest `description` accepted, in characters. */
const MAX_DESCRIPTION_CHARS = 4000;

/** How often expired requests are swept. */
const SWEEP_INTERVAL_MS = 60_000;

/** Who settles a request when no user does. */
const SYSTEM_ACTOR = "system";

/** What `ask_secret` asks for, validated. */
export interface SecretInputRequest {
    readonly event: EventRow;
    readonly agentrun: AgentRunRow;
    /** The tool wait the parked call waits on. */
    readonly waitId: string;
    readonly secretName: string;
    readonly title: string;
    readonly description: string | null;
    readonly pattern: string | null;
}

/** Applies a stored secret to the running daemon; returns a markdown report. */
export type SecretApplier = (secretName: string) => Promise<string>;

/** Dependencies of {@link SecretInputService}. */
export interface SecretInputServiceDeps {
    readonly store: SecretInputStore;
    readonly channels: SecretInputChannelRegistry;
    readonly config: ConfigService;
    /** Whether a chat channel's questions go to `core.defaultChatChannel` (voice). */
    readonly isRedirected: (channelId: string) => boolean;
    /** The secret store, as actor `host:secret-input` (resolved per use: the vault opens late). */
    readonly secrets: () => PluginSecrets;
    /** Settles a tool wait (wakes the parked `ask_secret` call). */
    readonly settleWait: (waitId: string) => Promise<boolean>;
    /** The host's database connection (LISTEN for {@link SecretInputService.subscribe}). */
    readonly connect: () => Promise<PostgresConnection>;
    /** Event lookup for plugin requests; the bus by default. */
    readonly getEvent?: (eventId: string) => Promise<EventRow | undefined>;
    readonly log: Logger;
}

/**
 * Secret input: the core tool `ask_secret` asks the user to type a
 * secret into the chat UI of the run's channel, and the value goes
 * straight into the secret store.
 *
 * 1. {@link request} validates the call, routes it like an approval (a
 *    chat run asks on its channel, everything else on
 *    `core.defaultChatChannel`), refuses channels whose chat plugin
 *    registered no input, stores the request and shows it. The tool call
 *    is suspended meanwhile.
 * 2. The chat plugin hands the entered value to {@link submit} (or the
 *    user cancels, or the sweep expires it). A stored value is applied to
 *    the running daemon like `familiar secrets set` (reload with the
 *    changed name), then the tool wait is settled.
 * 3. The woken call reads the outcome ({@link outcomeOf}) — never the value.
 *
 * The value is only ever passed to the secret store: it is not logged,
 * not stored in the request row and never part of a message.
 */
export class SecretInputService {
    private readonly deps: SecretInputServiceDeps;
    private applier: SecretApplier | undefined;
    private sweepTimer: NodeJS.Timeout | undefined;
    /** One-time requests whose caller waits in this process: id → hand-over. */
    private readonly oneTimeWaiters = new Map<string, (value: string | null) => void>();

    /** @param deps Store, channels, config, secret store, wait settler, logger. */
    constructor(deps: SecretInputServiceDeps) {
        this.deps = deps;
    }

    /**
     * Make this the daemon's service: values submitted here are written
     * and applied in this process. Without it (one-shot CLI processes),
     * submits go to the daemon through its secrets admin gateway.
     *
     * @param applier Applies a stored secret to the running daemon.
     */
    attachDaemon(applier: SecretApplier): void {
        this.applier = applier;
    }

    /** @returns Whether this process is the daemon (see {@link attachDaemon}). */
    get isDaemon(): boolean {
        return this.applier !== undefined;
    }

    /** Start the expiry sweep (daemon only). */
    start(): void {
        if (this.sweepTimer !== undefined) {
            return;
        }
        this.sweepTimer = setInterval(() => {
            void this.sweep();
        }, SWEEP_INTERVAL_MS);
        this.sweepTimer.unref();
        void this.sweep();
    }

    /** Stop the expiry sweep. */
    stop(): void {
        if (this.sweepTimer !== undefined) {
            clearInterval(this.sweepTimer);
            this.sweepTimer = undefined;
        }
    }

    /**
     * Create and show a request.
     *
     * @param input The validated call.
     * @returns The stored request.
     * @throws ToolError `SecretInputUnsupported` when the channel can't take
     *   secret input, `SecretInputUnavailable` when showing it failed.
     */
    async request(input: SecretInputRequest): Promise<SecretInputRow> {
        const route = resolveUserChannel(
            input.event,
            this.deps.config.getString("core.defaultChatChannel", null),
            this.deps.isRedirected,
        );
        const channelId = route.channel;
        const channel = channelId === null ? undefined : this.deps.channels.get(channelId);
        if (channelId === null || channel === undefined) {
            throw new ToolError(
                "SecretInputUnsupported",
                `${channelId === null ? "No chat channel is configured (core.defaultChatChannel)" : `Chat channel "${channelId}" cannot take secret input`}; ` +
                    `secrets can only be entered in ${this.describeSupportedChannels()}. ` +
                    `Ask the user to repeat the request there, or to run \`familiar secrets set ${input.secretName}\` in a terminal. Never ask for the value in the chat.`,
            );
        }
        for (const stale of await this.deps.store.listPendingForSecret(
            input.event.id,
            input.secretName,
        )) {
            await this.settleAsSystem(stale, "superseded");
        }
        const isOverwrite = (await this.deps.secrets().list(input.secretName)).some(
            (info) => info.name === input.secretName,
        );
        const row = await this.deps.store.create({
            id: randomUUID(),
            waitId: input.waitId,
            originEventId: input.event.id,
            agentrunId: input.agentrun.id,
            secretName: input.secretName,
            title: input.title,
            description: input.description,
            pattern: input.pattern,
            isOverwrite,
            channel: channelId,
            expiresAt: new Date(Date.now() + this.ttlMs()).toISOString(),
        });
        try {
            const messageRef = await channel.show(toSecretInputView(row));
            await this.deps.store.setMessageRef(row.id, messageRef);
        } catch (err) {
            await this.settleAsSystem(row, "cancelled");
            throw new ToolError(
                "SecretInputUnavailable",
                `Showing the secret input for "${input.secretName}" in chat channel "${channelId}" failed: ${errorText(err)}`,
            );
        }
        this.deps.log.info(
            `secret input ${row.id} for secret ${row.secretName} (agentrun ${row.agentrunId}, event ${row.originEventId}) shown in chat channel ${channelId}${isOverwrite ? "; it replaces the existing secret" : ""}`,
        );
        return row;
    }

    /**
     * Ask the user for a one-time value for a plugin (`ctx.secretInput.requestValue`).
     * Shown like a secret request on the routed channel; the entered value
     * is handed to the waiting caller and never stored or logged.
     *
     * @param pluginId Asking plugin (labels the request).
     * @param input What to ask, origin event, optional abort.
     * @returns The value, or `null` when cancelled, expired or aborted.
     * @throws {Error} When no channel can take the input or showing it failed.
     */
    async requestValue(pluginId: string, input: OneTimeValueRequest): Promise<string | null> {
        const event = this.deps.getEvent
            ? await this.deps.getEvent(input.originEventId)
            : await new EventBus(await this.deps.connect()).getById(input.originEventId);
        if (event === undefined) {
            throw new Error(`event ${input.originEventId} not found`);
        }
        const route = resolveUserChannel(
            event,
            this.deps.config.getString("core.defaultChatChannel", null),
            this.deps.isRedirected,
        );
        const channelId = route.channel;
        const channel = channelId === null ? undefined : this.deps.channels.get(channelId);
        if (channelId === null || channel === undefined) {
            throw new Error(
                `${channelId === null ? "No chat channel is configured (core.defaultChatChannel)" : `Chat channel "${channelId}" cannot take protected input`}; one-time values can only be entered in ${this.describeSupportedChannels()}.`,
            );
        }
        if (input.signal?.aborted) {
            return null;
        }
        const row = await this.deps.store.create({
            id: randomUUID(),
            waitId: null,
            originEventId: event.id,
            agentrunId: input.agentrunId ?? null,
            secretName: `one-time/${pluginId}`,
            title: input.title,
            description: input.description ?? null,
            pattern: input.pattern ?? null,
            isOverwrite: false,
            isOneTime: true,
            channel: channelId,
            expiresAt: new Date(Date.now() + this.ttlMs()).toISOString(),
        });
        const value = new Promise<string | null>((resolve) => {
            this.oneTimeWaiters.set(row.id, resolve);
        });
        input.signal?.addEventListener("abort", () => void this.settleAsSystem(row, "cancelled"), {
            once: true,
        });
        try {
            const messageRef = await channel.show(toSecretInputView(row));
            await this.deps.store.setMessageRef(row.id, messageRef);
        } catch (err) {
            await this.settleAsSystem(row, "cancelled");
            throw new Error(
                `Showing the input "${input.title}" in chat channel "${channelId}" failed: ${errorText(err)}`,
            );
        }
        this.deps.log.info(
            `secret input ${row.id}: one-time value "${input.title}" for plugin ${pluginId} (event ${event.id}) shown in chat channel ${channelId}`,
        );
        return value;
    }

    /**
     * @param waitId The tool wait of a parked `ask_secret` call.
     * @returns The request it waits on, or `undefined`.
     */
    outcomeOf(waitId: string): Promise<SecretInputRow | undefined> {
        return this.deps.store.getByWaitId(waitId);
    }

    /**
     * @param channelId Chat channel id.
     * @returns Its open requests, oldest first.
     */
    async listPending(channelId: string): Promise<SecretInputView[]> {
        return (await this.deps.store.listPending(channelId)).map(toSecretInputView);
    }

    /**
     * Watch a channel's requests through the database (works in CLI
     * processes too).
     *
     * @param channelId Chat channel id.
     * @param onChange Called with the current view of an inserted or changed request.
     * @returns Unsubscribe.
     */
    async subscribe(
        channelId: string,
        onChange: (view: SecretInputView) => void,
    ): Promise<() => void> {
        const connection = await this.deps.connect();
        const handler: NotificationHandler = (payload) => {
            const separator = payload.lastIndexOf(":");
            if (separator <= 0 || payload.slice(0, separator) !== channelId) {
                return;
            }
            const id = payload.slice(separator + 1);
            void this.deps.store
                .get(id)
                .then((row) => {
                    if (row !== undefined) {
                        onChange(toSecretInputView(row));
                    }
                })
                .catch((err: unknown) => {
                    this.deps.log.warn(
                        `secret input ${id}: loading the changed request for channel ${channelId} failed: ${errorText(err)}`,
                    );
                });
        };
        await connection.listen(SECRET_INPUT_CHANGED_CHANNEL, handler);
        return () => {
            void connection.unlisten(SECRET_INPUT_CHANGED_CHANNEL, handler);
        };
    }

    /**
     * Take the value the user entered: check it, write it into the secret
     * store, apply it to the daemon (in the background) and wake the call.
     *
     * @param submission The value and where it came from.
     * @returns Whether it was taken; on a pattern mismatch the request stays open.
     */
    async submit(submission: SecretInputSubmission): Promise<SecretInputResult> {
        const row = await this.deps.store.get(submission.id);
        const refusal = this.checkOpen(row, submission.channelId);
        if (refusal !== undefined || row === undefined) {
            return refusal ?? rejected("This secret request does not exist.");
        }
        const problem = valueProblem(row, submission.value);
        if (problem !== undefined) {
            this.deps.log.info(
                `secret input ${row.id} for secret ${row.secretName}: rejected an entry from ${submission.submittedBy} (${problem})`,
            );
            return rejected(problem);
        }
        if (row.isOneTime) {
            return this.handOver(row, submission);
        }
        try {
            await this.deps.secrets().set(row.secretName, submission.value, { label: row.title });
        } catch (err) {
            this.deps.log.error(
                `secret input ${row.id}: writing secret ${row.secretName} failed: ${errorText(err)}`,
            );
            return rejected(`Storing the secret failed: ${errorText(err)}`);
        }
        const settled = await this.deps.store.settle(row.id, "stored", submission.submittedBy);
        this.deps.log.info(
            `secret input ${row.id}: secret ${row.secretName} stored, entered by ${submission.submittedBy} in chat channel ${row.channel}`,
        );
        void this.afterStored(settled ?? row);
        return { isAccepted: true, message: `Secret \`${row.secretName}\` stored.` };
    }

    /**
     * The user declined to enter the value.
     *
     * @param cancellation Which request, from where, by whom.
     * @returns Whether the request was open and is now cancelled.
     */
    async cancel(cancellation: SecretInputCancellation): Promise<SecretInputResult> {
        const row = await this.deps.store.get(cancellation.id);
        const refusal = this.checkOpen(row, cancellation.channelId);
        if (refusal !== undefined || row === undefined) {
            return refusal ?? rejected("This secret request does not exist.");
        }
        const settled = await this.deps.store.settle(row.id, "cancelled", cancellation.cancelledBy);
        if (settled === undefined) {
            return rejected("This secret request is no longer open.");
        }
        this.deps.log.info(
            `secret input ${row.id} for secret ${row.secretName} cancelled by ${cancellation.cancelledBy}`,
        );
        this.closeInChannel(settled);
        this.releaseOneTime(settled);
        await this.wake(settled);
        return { isAccepted: true, message: "Cancelled; nothing was stored." };
    }

    /**
     * Give a one-time value to its waiting caller; nothing is stored.
     *
     * @param row The open one-time request.
     * @param submission The entry.
     * @returns The result for the channel.
     */
    private async handOver(
        row: SecretInputRow,
        submission: SecretInputSubmission,
    ): Promise<SecretInputResult> {
        const waiter = this.oneTimeWaiters.get(row.id);
        if (waiter === undefined) {
            await this.settleAsSystem(row, "expired");
            return rejected(
                "Nobody waits for this value any more (the run ended or the daemon restarted).",
            );
        }
        const settled = await this.deps.store.settle(row.id, "stored", submission.submittedBy);
        if (settled === undefined) {
            return rejected("This request is no longer open.");
        }
        this.oneTimeWaiters.delete(row.id);
        this.deps.log.info(
            `secret input ${row.id}: one-time value handed over, entered by ${submission.submittedBy} in chat channel ${row.channel}`,
        );
        this.closeInChannel(settled);
        waiter(submission.value);
        return { isAccepted: true, message: "Sent; it is used once and not stored." };
    }

    /**
     * End the wait of a one-time request without a value.
     *
     * @param row The request.
     */
    private releaseOneTime(row: SecretInputRow): void {
        const waiter = this.oneTimeWaiters.get(row.id);
        if (waiter !== undefined) {
            this.oneTimeWaiters.delete(row.id);
            waiter(null);
        }
    }

    /**
     * @returns A refusal when the request can't take an answer from `channelId`, else `undefined`.
     */
    private checkOpen(
        row: SecretInputRow | undefined,
        channelId: string,
    ): SecretInputResult | undefined {
        if (row === undefined) {
            return rejected("This secret request does not exist.");
        }
        if (row.channel !== channelId) {
            return rejected(`This secret request belongs to chat channel "${row.channel}".`);
        }
        if (row.status !== "pending") {
            return rejected(`This secret request is no longer open (${row.status}).`);
        }
        if (Date.parse(row.expiresAt) <= Date.now()) {
            return rejected("This secret request has expired.");
        }
        return undefined;
    }

    /** Take the input away, apply the stored secret, then wake the call. */
    private async afterStored(row: SecretInputRow): Promise<void> {
        this.closeInChannel(row);
        let report: string;
        if (this.applier === undefined) {
            report = "Not applied: no daemon is attached to this process.";
        } else {
            try {
                report = await this.applier(row.secretName);
            } catch (err) {
                report = `Applying the secret to the running daemon failed: ${errorText(err)}. The secret is stored; \`familiar config reload\` applies it.`;
                this.deps.log.error(`secret input ${row.id}: ${report}`);
            }
        }
        try {
            await this.deps.store.setApplyReport(row.id, report);
        } catch (err) {
            this.deps.log.error(
                `secret input ${row.id}: storing the apply report failed: ${errorText(err)}`,
            );
        }
        await this.wake(row);
    }

    /** Expire every request past its deadline. */
    private async sweep(): Promise<void> {
        try {
            for (const row of await this.deps.store.listDue()) {
                await this.settleAsSystem(row, "expired");
            }
        } catch (err) {
            this.deps.log.error(`secret input expiry sweep failed: ${errorText(err)}`);
        }
    }

    /** Settle a request without a user (expiry, replay, failed delivery). */
    private async settleAsSystem(
        row: SecretInputRow,
        status: Exclude<SecretInputStatus, "pending" | "stored">,
    ): Promise<void> {
        const settled = await this.deps.store.settle(row.id, status, SYSTEM_ACTOR);
        if (settled === undefined) {
            return;
        }
        this.deps.log.info(`secret input ${row.id} for secret ${row.secretName} ${status}`);
        this.closeInChannel(settled);
        this.releaseOneTime(settled);
        await this.wake(settled);
    }

    /** Tell the channel the request is settled (best effort). */
    private closeInChannel(row: SecretInputRow): void {
        const channel = this.deps.channels.get(row.channel);
        if (channel === undefined) {
            return;
        }
        void channel.close(row.messageRef, toSecretInputView(row)).catch((err: unknown) => {
            this.deps.log.warn(
                `secret input ${row.id}: closing the input in chat channel ${row.channel} failed: ${errorText(err)}`,
            );
        });
    }

    /** Settle the tool wait so the parked call resumes. */
    private async wake(row: SecretInputRow): Promise<void> {
        if (row.waitId === null) {
            return;
        }
        try {
            await this.deps.settleWait(row.waitId);
        } catch (err) {
            this.deps.log.error(
                `secret input ${row.id}: waking agentrun ${row.agentrunId} (wait ${row.waitId}) failed: ${errorText(err)}`,
            );
        }
    }

    /** @returns The channels that take secret input, for error messages. */
    private describeSupportedChannels(): string {
        const ids = this.deps.channels.listChannelIds();
        return ids.length === 0
            ? "a chat that supports it (the web chat or `familiar cli-chat`; none is active right now)"
            : `these chat channels: ${ids.map((id) => `"${id}"`).join(", ")} (the web chat or \`familiar cli-chat\`)`;
    }

    /** The configured deadline (`approval.ttl`), falling back to the default on a bad value. */
    private ttlMs(): number {
        const raw = this.deps.config.getValue("approval.ttl") ?? DEFAULT_APPROVAL_TTL;
        try {
            return parseDurationMs(raw);
        } catch (err) {
            this.deps.log.warn(
                `approval.ttl is invalid (${errorText(err)}); secret input uses ${DEFAULT_APPROVAL_TTL}`,
            );
            return parseDurationMs(DEFAULT_APPROVAL_TTL);
        }
    }
}

/**
 * Validate the arguments of an `ask_secret` call.
 *
 * @param args The model's arguments.
 * @returns The normalized fields.
 * @throws ToolError `BadArgs` naming the problem.
 */
export function parseSecretInputArgs(args: unknown): {
    readonly secretName: string;
    readonly title: string;
    readonly description: string | null;
    readonly pattern: string | null;
} {
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
        throw new ToolError("BadArgs", "The arguments must be an object.");
    }
    const raw = args as Record<string, unknown>;
    const name = raw.name;
    if (typeof name !== "string" || name.length === 0 || name.length > MAX_NAME_CHARS) {
        throw new ToolError(
            "BadArgs",
            `"name" must be a secret name of at most ${MAX_NAME_CHARS} characters.`,
        );
    }
    if (!isValidSecretName(name)) {
        throw new ToolError(
            "BadArgs",
            `"${name}" is not a valid secret name: use slash-separated segments of letters, digits and . _ @ + - (e.g. "mcp/github/GITHUB_TOKEN").`,
        );
    }
    const title = typeof raw.title === "string" ? raw.title.trim() : "";
    if (title.length === 0 || title.length > MAX_TITLE_CHARS) {
        throw new ToolError(
            "BadArgs",
            `"title" is required: a short label of at most ${MAX_TITLE_CHARS} characters.`,
        );
    }
    const description = optionalString(raw.description, "description", MAX_DESCRIPTION_CHARS);
    const pattern = optionalString(raw.pattern, "pattern", SECRET_INPUT_MAX_PATTERN_CHARS);
    if (pattern !== null) {
        try {
            new RegExp(pattern, "u");
        } catch (err) {
            throw new ToolError(
                "BadArgs",
                `"pattern" is not a valid regular expression: ${errorText(err)}`,
            );
        }
    }
    return { secretName: name, title, description, pattern };
}

/** @returns A trimmed optional string field, or `null` when absent / empty. */
function optionalString(value: unknown, field: string, maxChars: number): string | null {
    if (value === undefined || value === null) {
        return null;
    }
    if (typeof value !== "string" || value.length > maxChars) {
        throw new ToolError(
            "BadArgs",
            `"${field}" must be a string of at most ${maxChars} characters.`,
        );
    }
    const trimmed = value.trim();
    return trimmed.length === 0 ? null : trimmed;
}

/**
 * @returns Why `value` can't be taken, or `undefined`. Never quotes the value.
 */
function valueProblem(row: SecretInputRow, value: string): string | undefined {
    if (typeof value !== "string" || value.length === 0) {
        return "The value is empty.";
    }
    if (Buffer.byteLength(value, "utf8") > SECRET_INPUT_MAX_VALUE_BYTES) {
        return `The value is longer than ${SECRET_INPUT_MAX_VALUE_BYTES} bytes.`;
    }
    if (!isSecretInputMatch(row.pattern, value)) {
        return `The value does not have the expected format (${row.pattern}).`;
    }
    return undefined;
}

/** A refused submit / cancel. */
function rejected(message: string): SecretInputResult {
    return { isAccepted: false, message };
}

/** @returns The message of an error-like value. */
function errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}
