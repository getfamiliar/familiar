import { type Dirent, promises as fs } from "node:fs";
import path from "node:path";
import {
    AgentRunBus,
    type AgentRunUnsubscribe,
    type ApprovalChannel,
    type ApprovalDecisionRequest,
    type ApprovalDecisionResult,
    type ApprovalsApi,
    type ApprovalView,
    ASSISTANT_AVATAR_CONFIG_KEY,
    ASSISTANT_NAME_CONFIG_KEY,
    type AvatarConfig,
    BannerBus,
    type BannerRow,
    type CalendarApi,
    type ChatFilter,
    type ChatHandler,
    type ChatHistoryQuery,
    type ChatMessage,
    ChatMessageBus,
    type ChatUnsubscribe,
    type ConfigService,
    DaemonStoppedError,
    type DatabaseApi,
    type DatabaseQuery,
    type EmitHandle,
    type EmitOptions,
    EVENTS_STATE_CHANNEL,
    EventBus,
    type EventFile,
    type EventRow,
    type FamiliarCliApi,
    FileReadBus,
    type FileReadSummary,
    type FileReadSummaryOptions,
    type HostContext,
    type HostLanguageModel,
    type Logger,
    MAX_CHAT_HISTORY_PAGE,
    type MailApi,
    type MailStyleTemplate,
    type McpClient,
    type McpInfo,
    type NewEvent,
    type NotificationHandler,
    normalizeAvatarConfig,
    type OneTimeValueRequest,
    type PluginApprovalOutcome,
    type PluginApprovalRequest,
    type PluginImageSpec,
    type PostgresConnection,
    type PromptAppender,
    type PromptPlaceholderRegistration,
    resolveAssistantName,
    type ScratchFile,
    type SecretInputApi,
    type SecretInputCancellation,
    type SecretInputChannel,
    type SecretInputResult,
    type SecretInputSubmission,
    type SecretInputView,
    type SecretProvider,
    type SecretsApi,
    StepResultBus,
    type StepResultUnsubscribe,
    type StorageApi,
    ToolWaitBus,
    type ToolWaitsApi,
    type TrustedProxyRegistration,
    type WebApi,
    type WebMenuEntry,
    type WebPageEntry,
    type WorkspaceFile,
    type WorkspaceFileFilter,
    type WorkspaceWatcherApi,
} from "@getfamiliar/shared";
import type { ApprovalChannelRegistry } from "../approvals/ApprovalChannelRegistry.js";
import type { ApprovalService } from "../approvals/ApprovalService.js";
import { describeRegisteredCommands } from "../commands/CommandTree.js";
import { inspectPidFile } from "../commands/pidfile.js";
import type { MailStyleStore } from "../mail/MailStyleStore.js";
import type { PluginMcpService } from "../mcp/PluginMcpService.js";
import type { ResolvedProvider } from "../models/ProviderResolution.js";
import type { SecretInputChannelRegistry } from "../secret-input/SecretInputChannelRegistry.js";
import type { SecretInputDaemonClient } from "../secret-input/SecretInputDaemonClient.js";
import type { SecretInputService } from "../secret-input/SecretInputService.js";
import type { SecretBroker } from "../secrets/SecretBroker.js";
import type { SecretProviderRegistry } from "../secrets/SecretProviderRegistry.js";
import { isEventEmissionAllowed } from "../utils/DevEventGate.js";
import { readFamiliarVersion } from "../utils/FamiliarVersion.js";
import type { WorkspaceWatcher } from "../utils/WorkspaceWatcher.js";
import type { TrustedProxyRegistry } from "../web/auth/TrustedProxyRegistry.js";
import type { WebMenuRegistry } from "../web/WebMenuRegistry.js";
import type { WebPluginRegistry } from "../web/WebPluginRegistry.js";
import { WorkspaceGit } from "../workspace/WorkspaceGit.js";
import type { PromptAppenderRegistry } from "./PromptAppenderRegistry.js";
import type { PromptPlaceholderRegistry } from "./PromptPlaceholderRegistry.js";

/**
 * Dependencies a {@link HostContextImpl} needs from its owner. The
 * owner (typically {@link PluginHost}) owns the postgres connection's
 * lifecycle; the context only borrows it.
 */
export interface HostContextImplDeps {
    /**
     * Id of the plugin this context belongs to. Captured at construction
     * time so register-style surfaces that don't take an explicit id on
     * the wire (e.g. `prompt.registerPromptAppender`) can stamp the
     * registering plugin onto the registry entry for logging and
     * fan-out attribution. `"core"` is reserved for daemon-internal
     * contexts (cron, future approval gate).
     */
    pluginId: string;
    /** Open (or return the already-open) shared postgres connection. */
    ensureConnection(): Promise<PostgresConnection>;
    /**
     * Shared host {@link ConfigService}, exposed to plugins as
     * `ctx.config`. Also used internally by `emit` to stamp the
     * default chat channel — kept on the same instance the plugins
     * see so a runtime `set()` from one consumer is observed by the
     * others.
     */
    config: ConfigService;
    /**
     * Per-plugin logger used by `ctx.log(...)`. The owner is expected
     * to scope this to the plugin (e.g. via `Logger.child`) before
     * handing it off so records carry a stable component tag.
     */
    log: Logger;
    /**
     * Absolute host path of the project's `data/` directory, surfaced
     * as `ctx.dataDir` to plugins. Sourced from the host {@link
     * Bootstrap} so there is one source of truth rather than a parallel
     * env var to drift out of sync.
     */
    dataDir: string;
    /**
     * Absolute host path of the project's `workspace/` directory,
     * surfaced as `ctx.workspaceDir` to plugins. Sourced from the host
     * {@link Bootstrap} (`boot.workspaceDir`) so there is one source of
     * truth.
     */
    workspaceDir: string;
    /**
     * Absolute host path of the project's `tmp/` directory, surfaced as
     * `ctx.tmpDir` to plugins. Sourced from the host {@link Bootstrap}
     * (`boot.tmpDir`) so there is one source of truth.
     */
    tmpDir: string;
    /**
     * The instance folder (`boot.homeDir`), surfaced as `ctx.cli.homeDir`
     * so plugins can run the `familiar` CLI against this instance.
     */
    homeDir: string;
    /**
     * Absolute host path of `tmp/scratch/`. Used internally by the
     * `events.emit` wrapper to stage `event.files` under
     * `<scratchDir>/<eventId>/` inside the INSERT transaction. Not
     * exposed on `HostContext`; plugins reach scratch only through
     * `emit({ files })`.
     */
    scratchDir: string;
    /**
     * Absolute path of the daemon's pidfile (`<tmpDir>/.daemon.pid`).
     * Used by `ctx.isDaemonRunning()` to decide whether the host
     * daemon is live without going through the bastion.
     */
    pidFile: string;
    /**
     * Shared singleton that backs `ctx.mcp`. One instance per host
     * process; each `HostContextImpl` just delegates. Owns the MCP
     * client cache and closes connections on host shutdown.
     */
    mcp: PluginMcpService;
    /**
     * Shared singleton that backs `ctx.calendar`. One instance per
     * host process — owns the provider registry and the postgres
     * accessors for the `calendars` + `calendar_events` tables.
     */
    calendar: CalendarApi;
    /**
     * Shared singleton that backs `ctx.mail.registerProvider`. One
     * instance per host process — owns the `pluginId → MailProvider`
     * registry consumed by the core `mail_*` tools. No DB layer (no
     * mail cache). `ctx.mail.emitMailEvent` is implemented per context.
     */
    mail: Pick<MailApi, "registerProvider">;
    /**
     * Shared singleton that backs `ctx.storage.registerProvider`. One
     * instance per host process — owns the `pluginId → StorageProvider`
     * registry consumed by the `StorageService`, the core `storage_*`
     * tools and the `familiar storage` CLI.
     */
    storage: StorageApi;
    /** Shared approval gate backing `ctx.approvals` and the chat-answer interception in `emit`. */
    approvals: ApprovalService;
    /** Shared registry backing `ctx.approvals.registerChannel` / `redirectChannel`. */
    approvalChannels: ApprovalChannelRegistry;
    /** Shared secret input service backing `ctx.secretInput` (local writes in the daemon). */
    secretInput: SecretInputService;
    /** Shared registry backing `ctx.secretInput.registerChannel`. */
    secretInputChannels: SecretInputChannelRegistry;
    /** Hands secret input to a running daemon from a one-shot CLI process. */
    secretInputDaemon: Pick<SecretInputDaemonClient, "submit" | "cancel">;
    /**
     * Shared secret broker backing `ctx.secrets`. The context scopes it to
     * {@link secretPatterns} under the plugin id as actor.
     */
    secretBroker: SecretBroker;
    /** Shared registry backing `ctx.secrets.registerProvider`. */
    secretProviders: SecretProviderRegistry;
    /** The plugin's manifest `host.secrets` patterns (empty: no access). */
    secretPatterns: readonly string[];
    /**
     * Whether the daemon runs in dev mode (`isDevMode()`). Gates
     * `ctx.mail.emitMailEvent` via {@link isEventEmissionAllowed}.
     */
    devMode: boolean;
    /**
     * Shared per-mailbox style-template store. One instance per host
     * process. Backs both `ctx.getMailStyleTemplate` (plugin read path)
     * and the core `mailstyle_*` agent tools (write path).
     */
    mailStyleStore: MailStyleStore;
    /**
     * Shared registry backing `ctx.prompt.registerPromptAppender`. One
     * instance per host process — owns the per-plugin function list
     * the bastion's `/prompt-appenders/` route fans out on every prompt
     * assembly.
     */
    promptAppenderRegistry: PromptAppenderRegistry;
    /**
     * Shared registry backing `ctx.prompt.registerPlaceholder`, read by
     * the bastion's `/prompt-placeholders/` route and the
     * `familiar prompt` CLI.
     */
    promptPlaceholderRegistry: PromptPlaceholderRegistry;
    /**
     * Shared registry backing `ctx.web.registerTrustedProxy`, read by the
     * webserver's auth middleware on every request.
     */
    trustedProxyRegistry: TrustedProxyRegistry;
    /**
     * Shared registry of the plugins' `webMenu` contributions, read by
     * `ctx.web.listMenuItems`.
     */
    webMenuRegistry: WebMenuRegistry;
    /**
     * Shared registry of the plugins' `webPlugin` controllers and pages,
     * read by `ctx.web.listPages`.
     */
    webPluginRegistry: WebPluginRegistry;
    /**
     * Resolve a configured provider key into `{ apiKey, npmPackage,
     * apiEndpoint }`, backing `ctx.inference.resolveProvider`. Wired to
     * `PluginHost.resolveProvider`.
     */
    resolveProvider: (key: string) => Promise<ResolvedProvider | undefined>;
    /**
     * Build a host-side language model through the bastion, backing
     * `ctx.inference.languageModel`. Wired to `PluginHost.languageModel`.
     */
    languageModel: (modelRef?: string) => Promise<HostLanguageModel>;
    /** Pull or build a plugin image, backing `ctx.images.ensure`. */
    ensureImage: (spec: PluginImageSpec) => Promise<string>;
    /**
     * Shared workspace watcher backing `ctx.workspace`. Optional because
     * one-shot CLI invocations (`familiar <plugin> …`) do not spin one
     * up; daemon contexts always pass it. When absent, every
     * `ctx.workspace.*` call throws synchronously.
     */
    workspaceWatcher?: WorkspaceWatcher;
    /**
     * Signal exposed to plugins as `ctx.daemonDownSignal`. CLI
     * invocations wire it to a pidfile watcher that aborts when the
     * daemon disappears; daemon-internal contexts pass a never-firing
     * signal. The context just forwards it — the watcher lives on
     * whoever constructs the context (typically
     * {@link import("./PluginHost.js").PluginHost.commandLifecycle}).
     */
    daemonDownSignal: AbortSignal;
}

/**
 * Concrete {@link HostContext} used by the host process.
 *
 * Lives in its own class so {@link PluginHost} stays focused on
 * plugin-lifecycle concerns and so the contract — what plugins are
 * allowed to do — has a single, easily-testable home. New ctx
 * capabilities (scheduling, approval, completion-waits beyond emit)
 * land on this class as they are designed.
 *
 * Plugins must reach host capabilities only through `HostContext`;
 * see `feedback_plugin_ctx_only` in memory.
 */
export class HostContextImpl implements HostContext {
    private readonly deps: HostContextImplDeps;

    constructor(deps: HostContextImplDeps) {
        this.deps = deps;
    }

    readonly events = {
        emit: (event: NewEvent, options?: EmitOptions): Promise<EmitHandle> =>
            this.emitAndAwait(event, options),
        hasIdempotencyKey: async (idempotencyKey: string): Promise<boolean> => {
            const conn = await this.deps.ensureConnection();
            return new EventBus(conn).hasIdempotencyKey(idempotencyKey);
        },
    };

    readonly approvals: ApprovalsApi = {
        registerChannel: (channelId: string, channel: ApprovalChannel): void => {
            this.deps.approvalChannels.register(this.deps.pluginId, channelId, channel);
        },
        redirectChannel: (channelId: string): void => {
            this.deps.approvalChannels.redirect(this.deps.pluginId, channelId);
        },
        decide: (request: ApprovalDecisionRequest): Promise<ApprovalDecisionResult> =>
            this.deps.approvals.decide(request, this.deps.pluginId),
        listPending: (): Promise<readonly ApprovalView[]> => this.deps.approvals.listPending(),
        request: (request: PluginApprovalRequest): Promise<PluginApprovalOutcome> =>
            this.deps.approvals.requestForPlugin(this.deps.pluginId, request),
    };

    readonly secretInput: SecretInputApi = {
        registerChannel: (channelId: string, channel: SecretInputChannel): void => {
            this.deps.secretInputChannels.register(this.deps.pluginId, channelId, channel);
        },
        listPending: (channelId: string): Promise<readonly SecretInputView[]> =>
            this.deps.secretInput.listPending(channelId),
        subscribe: (
            channelId: string,
            onChange: (view: SecretInputView) => void,
        ): Promise<() => void> => this.deps.secretInput.subscribe(channelId, onChange),
        // In the daemon the value is written here; a one-shot CLI process
        // (cli-chat) hands it to the daemon's admin-token gateway instead.
        submit: (submission: SecretInputSubmission): Promise<SecretInputResult> =>
            this.deps.secretInput.isDaemon
                ? this.deps.secretInput.submit(submission)
                : this.deps.secretInputDaemon.submit(submission),
        cancel: (cancellation: SecretInputCancellation): Promise<SecretInputResult> =>
            this.deps.secretInput.isDaemon
                ? this.deps.secretInput.cancel(cancellation)
                : this.deps.secretInputDaemon.cancel(cancellation),
        requestValue: (request: OneTimeValueRequest): Promise<string | null> => {
            if (!this.deps.secretInput.isDaemon) {
                return Promise.reject(
                    new Error("ctx.secretInput.requestValue works in the daemon only."),
                );
            }
            return this.deps.secretInput.requestValue(this.deps.pluginId, request);
        },
    };

    readonly toolWaits: ToolWaitsApi = {
        settle: async (waitId: string): Promise<boolean> =>
            new ToolWaitBus(await this.deps.ensureConnection()).settle(waitId),
    };

    readonly prompt = {
        registerPromptAppender: (fn: PromptAppender): void => {
            this.deps.promptAppenderRegistry.register(this.deps.pluginId, fn);
        },
        registerPlaceholder: (registration: PromptPlaceholderRegistration): void => {
            this.deps.promptPlaceholderRegistry.register(this.deps.pluginId, registration);
        },
    };

    readonly chat = {
        subscribe: (filter: ChatFilter, handler: ChatHandler): Promise<ChatUnsubscribe> =>
            this.subscribeChat(filter, handler),
        appendAssistantMessage: (eventId: string, text: string): Promise<void> =>
            this.appendChatMessage(eventId, "assistant", text),
        appendMessage: (eventId: string, role: "user" | "assistant", text: string): Promise<void> =>
            this.appendChatMessage(eventId, role, text),
        listMessages: (query: ChatHistoryQuery): Promise<readonly ChatMessage[]> =>
            this.listChatMessages(query),
    };

    readonly banners = {
        listActive: async (): Promise<readonly BannerRow[]> =>
            new BannerBus(await this.deps.ensureConnection()).listActive(),
    };

    readonly workspaceReads = {
        summarize: async (options: FileReadSummaryOptions): Promise<readonly FileReadSummary[]> =>
            new FileReadBus(await this.deps.ensureConnection()).summarize(options),
    };

    readonly database: DatabaseApi = {
        query: async <Row extends Record<string, unknown>>(
            sql: string,
            values?: readonly unknown[],
        ): Promise<readonly Row[]> => {
            const conn = await this.deps.ensureConnection();
            const result = await conn.getPool().query<Row>(sql, values ? [...values] : undefined);
            return result.rows;
        },
        transaction: async <T>(work: (query: DatabaseQuery) => Promise<T>): Promise<T> => {
            const conn = await this.deps.ensureConnection();
            const client = await conn.getPool().connect();
            const query: DatabaseQuery = async <Row extends Record<string, unknown>>(
                sql: string,
                values?: readonly unknown[],
            ): Promise<readonly Row[]> =>
                (await client.query<Row>(sql, values ? [...values] : undefined)).rows;
            try {
                await client.query("BEGIN");
                const result = await work(query);
                await client.query("COMMIT");
                return result;
            } catch (err) {
                await client.query("ROLLBACK").catch((rollbackErr: unknown) => {
                    this.deps.log.warn(
                        {
                            err:
                                rollbackErr instanceof Error
                                    ? rollbackErr.message
                                    : String(rollbackErr),
                        },
                        `database: rollback failed after a failed transaction of plugin ${this.deps.pluginId}`,
                    );
                });
                throw err;
            } finally {
                client.release();
            }
        },
    };

    readonly mcp = {
        getList: (): readonly McpInfo[] => this.deps.mcp.getList(),
        getByKey: (key: string): McpClient => this.deps.mcp.getByKey(key),
        getByPackage: (pkg: string, source?: string): McpClient =>
            this.deps.mcp.getByPackage(pkg, source),
    };

    get calendar(): CalendarApi {
        return this.deps.calendar;
    }

    readonly mail: MailApi = {
        registerProvider: (provider) => this.deps.mail.registerProvider(provider),
        emitMailEvent: (event) => this.emitMailEvent(event),
    };

    readonly storage: StorageApi = {
        registerProvider: (provider) => this.deps.storage.registerProvider(provider),
    };

    get secrets(): SecretsApi {
        const scoped = this.deps.secretBroker.forActor(
            this.deps.pluginId,
            this.deps.secretPatterns,
        );
        return {
            ...scoped,
            registerProvider: (provider: SecretProvider): void => {
                this.deps.secretProviders.registerPluginProvider(this.deps.pluginId, provider);
            },
        };
    }

    readonly web: WebApi = {
        registerTrustedProxy: (registration: TrustedProxyRegistration): void => {
            this.deps.trustedProxyRegistry.registerPluginProxy(this.deps.pluginId, registration);
        },
        listMenuItems: (): readonly WebMenuEntry[] => this.deps.webMenuRegistry.list(),
        listPages: (): readonly WebPageEntry[] => this.deps.webPluginRegistry.listPages(),
    };

    getMailStyleTemplate = (
        mailbox: string,
        name?: string,
    ): Promise<MailStyleTemplate | undefined> => this.deps.mailStyleStore.get(mailbox, name);

    readonly scratch = {
        addFiles: (eventId: string, files: readonly EventFile[]): Promise<readonly string[]> =>
            this.addScratchFiles(eventId, files),
        listFiles: (eventId: string): Promise<readonly ScratchFile[]> =>
            this.listScratchFiles(eventId),
        resolveFile: (eventId: string, name: string): string =>
            path.join(this.scratchDirOf(eventId), validateEventFileName(name)),
    };

    readonly workspace: WorkspaceWatcherApi = {
        listMarkdownFiles: (filter: WorkspaceFileFilter): Promise<readonly WorkspaceFile[]> => {
            const watcher = this.deps.workspaceWatcher;
            if (!watcher) {
                throw new Error(
                    "ctx.workspace.listMarkdownFiles is only available inside the daemon (no workspace watcher in CLI mode)",
                );
            }
            return watcher.listMarkdownFiles(filter);
        },
        onMarkdownFileUpdate: (
            filter: WorkspaceFileFilter,
            callback: (file: WorkspaceFile) => void,
        ): (() => void) => {
            const watcher = this.deps.workspaceWatcher;
            if (!watcher) {
                throw new Error(
                    "ctx.workspace.onMarkdownFileUpdate is only available inside the daemon (no workspace watcher in CLI mode)",
                );
            }
            return watcher.onMarkdownFileUpdate(filter, callback);
        },
    };

    readonly workspaceHistory = {
        commitFiles: async (
            relativePaths: readonly string[],
            message: string,
        ): Promise<string | null> => {
            if (!this.deps.config.getBool("core.autoUpdate", true)) {
                return null;
            }
            const workspaceGit = new WorkspaceGit(this.deps.workspaceDir);
            await workspaceGit.ensureRepository();
            return workspaceGit.commitPaths(relativePaths, message);
        },
        commitDirectory: async (relativeDir: string, message: string): Promise<string | null> => {
            if (!this.deps.config.getBool("core.autoUpdate", true)) {
                return null;
            }
            const workspaceGit = new WorkspaceGit(this.deps.workspaceDir);
            await workspaceGit.ensureRepository();
            return workspaceGit.commitDirectory(relativeDir, message);
        },
    };

    get logger(): Logger {
        return this.deps.log;
    }

    get isDevMode(): boolean {
        return this.deps.devMode;
    }

    get familiarVersion(): string {
        return readFamiliarVersion();
    }

    get cli(): FamiliarCliApi {
        return {
            command: process.execPath,
            args: [...process.execArgv, ...process.argv.slice(1, 2)],
            homeDir: this.deps.homeDir,
            describeCommands: () => describeRegisteredCommands(),
        };
    }

    get assistantName(): string {
        return resolveAssistantName(this.deps.config.getString(ASSISTANT_NAME_CONFIG_KEY, null));
    }

    get assistantAvatar(): AvatarConfig {
        return normalizeAvatarConfig(this.deps.config.getValue(ASSISTANT_AVATAR_CONFIG_KEY));
    }

    get dataDir(): string {
        return this.deps.dataDir;
    }

    get workspaceDir(): string {
        return this.deps.workspaceDir;
    }

    get tmpDir(): string {
        return this.deps.tmpDir;
    }

    /**
     * Daemon-liveness probe. Used by CLI commands that go through the
     * bastion (`ctx.mcp.*`) so they can fail fast with a clear
     * "daemon not running" message instead of a misleading network
     * error from the bastion's port being closed.
     */
    isDaemonRunning(): boolean {
        return inspectPidFile(this.deps.pidFile).kind === "alive";
    }

    get config(): ConfigService {
        return this.deps.config;
    }

    readonly inference = {
        resolveProvider: (
            key: string,
        ): Promise<{ apiKey: string; npmPackage: string; apiEndpoint?: string } | undefined> =>
            this.deps.resolveProvider(key),
        languageModel: (modelRef?: string): Promise<HostLanguageModel> =>
            this.deps.languageModel(modelRef),
    };

    readonly images = {
        ensure: (spec: PluginImageSpec): Promise<string> => this.deps.ensureImage(spec),
    };

    get daemonDownSignal(): AbortSignal {
        return this.deps.daemonDownSignal;
    }

    /**
     * Open a {@link ChatMessageBus} subscription for the shared host
     * connection and return its unsubscribe disposer. The bus replays
     * undelivered matching messages on registration, so a plugin that
     * comes online after an assistant message was produced still sees
     * the message and can mark it delivered.
     */
    private async subscribeChat(
        filter: ChatFilter,
        handler: ChatHandler,
    ): Promise<ChatUnsubscribe> {
        const conn = await this.deps.ensureConnection();
        const bus = new ChatMessageBus(conn);
        return bus.subscribe(filter, handler);
    }

    /**
     * Insert a chatmessage attached to `eventId`. Backs
     * `ctx.chat.appendMessage` and `appendAssistantMessage`. Thin wrapper over
     * {@link ChatMessageBus.insert} so plugin code never reaches into
     * the bus directly.
     */
    private async appendChatMessage(
        eventId: string,
        role: "user" | "assistant",
        text: string,
    ): Promise<void> {
        const conn = await this.deps.ensureConnection();
        const bus = new ChatMessageBus(conn);
        await bus.insert({ eventId, role, textContent: text });
    }

    /**
     * Backs `ctx.chat.listMessages`: one page of a channel's history.
     *
     * @param query Channel, cursor, page size.
     * @returns The page, oldest first.
     * @throws {Error} When the limit is outside 1 … {@link MAX_CHAT_HISTORY_PAGE}
     *   or the cursor is not a numeric message id.
     */
    private async listChatMessages(query: ChatHistoryQuery): Promise<readonly ChatMessage[]> {
        if (
            !Number.isInteger(query.limit) ||
            query.limit < 1 ||
            query.limit > MAX_CHAT_HISTORY_PAGE
        ) {
            throw new Error(
                `ctx.chat.listMessages: limit must be an integer between 1 and ${MAX_CHAT_HISTORY_PAGE}, got ${query.limit}`,
            );
        }
        if (query.beforeId !== undefined && !/^\d+$/.test(query.beforeId)) {
            throw new Error(
                `ctx.chat.listMessages: beforeId must be a message id, got "${query.beforeId}"`,
            );
        }
        const conn = await this.deps.ensureConnection();
        return new ChatMessageBus(conn).listByChannel(query);
    }

    /**
     * Backs `ctx.mail.emitMailEvent`: drop the event on dev instances
     * unless `mail.emitEventsInDev` is set, otherwise delegate to
     * {@link emitAndAwait} so `files` staging and idempotency behave
     * exactly like `ctx.events.emit`.
     *
     * @param event - New-mail event; topic `mail` or `mail:<…>`.
     * @returns The emit handle, or `null` when suppressed.
     * @throws If the topic is not a mail topic, or whatever
     *   {@link emitAndAwait} throws.
     */
    private async emitMailEvent(event: NewEvent): Promise<EmitHandle | null> {
        if (event.topic !== "mail" && !event.topic.startsWith("mail:")) {
            throw new Error(
                `ctx.mail.emitMailEvent: topic "${event.topic}" is not a mail topic ` +
                    `(expected "mail" or "mail:<…>"); use ctx.events.emit for other events`,
            );
        }
        if (!isEventEmissionAllowed(this.deps.config, "mail", this.deps.devMode)) {
            this.deps.log.debug(
                `mail: dev mode — suppressed ${event.topic} event ` +
                    `(idempotency key "${event.idempotencyKey}"; mail.emitEventsInDev is not set)`,
            );
            return null;
        }
        return this.emitAndAwait(event);
    }

    /**
     * Insert the event and return an {@link EmitHandle} as soon as the
     * row id is known. The handle's `settled` promise resolves on
     * `done` (with the final agentrun's `result_text`) or rejects on
     * `failed`.
     *
     * The state listener is installed *before* the INSERT to close the
     * race where the agent could process the event between the insert
     * returning and us subscribing. After insert, a one-shot SELECT
     * covers the (rarer) race where the event terminated before we
     * even saw the NOTIFY.
     *
     * When `options.onStep` is provided, a second LISTEN on
     * `stepresults_new` is installed (also before the INSERT) and the
     * callback is invoked for every step row whose `event_id` matches.
     * Errors thrown inside the callback are caught and logged so a
     * buggy subscriber can't break the emit.
     *
     * When `options.onAgentRun` is provided, an additional LISTEN on
     * `agentruns_changed` is installed (also before the INSERT) and the
     * callback is invoked for every agentrun row insert or state
     * transition whose `event_id` matches. Same error-swallowing
     * contract as `onStep`.
     *
     * If the INSERT itself fails, every installed listener is torn down
     * and the outer promise rejects. Once the handle is returned, the
     * caller owns awaiting `settled` (or attaching a `.catch`); listener
     * teardown is anchored on `settled` resolving or rejecting.
     */
    private async emitAndAwait(event: NewEvent, options?: EmitOptions): Promise<EmitHandle> {
        if (event.isChat === true && isUsableChannelId(event.preferredChatChannelId)) {
            // An answer to an approval request is taken here, before it
            // becomes a chat event the agent would see.
            const answered = await this.deps.approvals.interceptChatMessage({
                channelId: event.preferredChatChannelId,
                text: event.userChatMessage ?? event.prompt,
                replyToMessageRef: event.replyToMessageRef,
                sender: event.chatSender,
            });
            if (answered !== null) {
                return answered;
            }
        }
        const conn = await this.deps.ensureConnection();
        const bus = new EventBus(conn);

        let waitedFor: string | undefined;
        let terminalState: "done" | "failed" | undefined;
        const wakers: Array<() => void> = [];
        const handler: NotificationHandler = (payload) => {
            const colon = payload.indexOf(":");
            if (colon < 0) {
                return;
            }
            const id = payload.slice(0, colon);
            const state = payload.slice(colon + 1);
            if (id !== waitedFor) {
                return;
            }
            if (state !== "done" && state !== "failed") {
                return;
            }
            terminalState = state;
            for (const wake of wakers.splice(0)) {
                wake();
            }
        };

        await conn.listen(EVENTS_STATE_CHANNEL, handler);
        let stepUnsubscribe: StepResultUnsubscribe | undefined;
        const onStep = options?.onStep;
        if (onStep) {
            const stepBus = new StepResultBus(conn);
            stepUnsubscribe = await stepBus.listen(async (step) => {
                if (step.eventId !== waitedFor) {
                    return;
                }
                try {
                    await onStep(step);
                } catch (err) {
                    this.deps.log.error(
                        {
                            stepId: step.id,
                            err: err instanceof Error ? err.message : String(err),
                        },
                        "events.emit onStep callback error",
                    );
                }
            });
        }

        let agentRunUnsubscribe: AgentRunUnsubscribe | undefined;
        const onAgentRun = options?.onAgentRun;
        if (onAgentRun) {
            const agentRunBus = new AgentRunBus(conn);
            agentRunUnsubscribe = await agentRunBus.listen(async (row) => {
                if (row.eventId !== waitedFor) {
                    return;
                }
                try {
                    await onAgentRun(row);
                } catch (err) {
                    this.deps.log.error(
                        {
                            agentRunId: row.id,
                            err: err instanceof Error ? err.message : String(err),
                        },
                        "events.emit onAgentRun callback error",
                    );
                }
            });
        }

        let row: Awaited<ReturnType<EventBus["add"]>>;
        let stagedScratchDir: string | undefined;
        try {
            // The only valid channel id is a non-empty string. Anything
            // else — `null`, `undefined`, `false`, `0`, `""`, an object
            // — is treated as "no preference" and triggers a fall back
            // to `core.defaultChatChannel`. Defensive against plugins
            // that hand in something the TypeScript shape forbids but
            // that slips through at runtime (untyped import, escape
            // cast, etc.); without this every such miss orphans any
            // `send_chat` reply produced while processing the event.
            const stamped: NewEvent = isUsableChannelId(event.preferredChatChannelId)
                ? event
                : {
                      ...event,
                      preferredChatChannelId: this.deps.config.getString("core.defaultChatChannel"),
                  };
            const files = event.files;
            row = await bus.add(stamped, async (insertedRow: EventRow) => {
                if (!files || files.length === 0) {
                    return;
                }
                // Staging happens inside the INSERT transaction, so
                // NOTIFY events_new (post-COMMIT) only fires once files
                // are on disk. If staging throws, the outer catch tears
                // down whatever partial dir we created — the EventBus
                // ROLLBACK keeps the database side clean.
                const targetDir = path.join(this.deps.scratchDir, insertedRow.id);
                stagedScratchDir = targetDir;
                await stageEventFiles(targetDir, files);
            });
            waitedFor = row.id;
        } catch (err) {
            if (stagedScratchDir) {
                await fs.rm(stagedScratchDir, { recursive: true, force: true });
            }
            // INSERT failed before we got an id — tear down listeners
            // and propagate.
            if (stepUnsubscribe) {
                await stepUnsubscribe();
            }
            if (agentRunUnsubscribe) {
                await agentRunUnsubscribe();
            }
            await conn.unlisten(EVENTS_STATE_CHANNEL, handler);
            throw err;
        }

        const daemonDownSignal = this.deps.daemonDownSignal;
        const onDaemonDown = () => {
            // Wake the `settled` loop so it can observe `signal.aborted`
            // and throw DaemonStoppedError instead of hanging on a
            // NOTIFY from a dying postgres.
            for (const wake of wakers.splice(0)) {
                wake();
            }
        };
        if (!daemonDownSignal.aborted) {
            daemonDownSignal.addEventListener("abort", onDaemonDown, { once: true });
        }

        const settled: Promise<string> = (async () => {
            try {
                if (daemonDownSignal.aborted) {
                    throw new DaemonStoppedError();
                }
                // Close the early-settle race: NOTIFY may have fired
                // between the INSERT and our setting `waitedFor`.
                const current = await fetchEventState(conn, row.id);
                if (current === "done" || current === "failed") {
                    terminalState = current;
                }

                while (!terminalState) {
                    if (daemonDownSignal.aborted) {
                        throw new DaemonStoppedError();
                    }
                    await new Promise<void>((resolve) => {
                        wakers.push(resolve);
                    });
                }

                if (terminalState === "failed") {
                    const err = await fetchFailureError(conn, row.id);
                    if (event.outputChatOnFailure === true) {
                        // Surface the failure through the same chat
                        // subscription path that delivers normal
                        // assistant replies. Await the INSERT so the
                        // NOTIFY fires (and the subscriber renders)
                        // before this promise rejects to the caller.
                        const bus = new ChatMessageBus(conn);
                        await bus
                            .insert({
                                eventId: row.id,
                                role: "assistant",
                                textContent: `Something went wrong processing the chat message: ${err ?? "(no error message)"}`,
                            })
                            .catch(() => {
                                // Best-effort: a write failure here
                                // shouldn't mask the original event
                                // failure that the caller actually needs.
                            });
                    }
                    throw new Error(
                        `Event ${row.id} (${event.topic}) failed: ${err ?? "(no error message)"}`,
                    );
                }
                return (await fetchFinalResultText(conn, row.id)) ?? "";
            } finally {
                daemonDownSignal.removeEventListener("abort", onDaemonDown);
                if (stepUnsubscribe) {
                    await stepUnsubscribe().catch(() => {});
                }
                if (agentRunUnsubscribe) {
                    await agentRunUnsubscribe().catch(() => {});
                }
                await conn.unlisten(EVENTS_STATE_CHANNEL, handler).catch(() => {});
            }
        })();

        // Suppress Node's unhandledRejection warning for callers that
        // never await `settled`. The subscribed no-op handler "marks"
        // the promise as handled at the V8 level without consuming
        // the rejection — callers that DO await still get the original
        // rejection because `await` reads the same resolved/rejected
        // state. Without this a plugin that emits-and-forgets crashes
        // the entire daemon as soon as any agentrun fails.
        void settled.catch(() => {});

        return { id: row.id, settled };
    }

    /**
     * Stage additional files into `/scratch/<eventId>/` for an event
     * that already exists. Mirrors the per-emit staging path used
     * inside {@link emitAndAwait}, but is callable later — typically
     * from a plugin tool that wants to drop fetched bytes (mail
     * attachments, downloaded reports) into the running agentrun's
     * scratch dir without round-tripping through `NewEvent.files`.
     *
     * The host's scratch dir is created if missing. Per-file basename
     * validation matches the emit path. Same-name collisions overwrite
     * — callers must pick unique names.
     */
    /**
     * Host directory of an event's scratch folder.
     *
     * @param eventId Event id.
     * @returns `<scratchDir>/<eventId>`.
     * @throws {Error} When the id is not numeric (no path tricks via ids).
     */
    private scratchDirOf(eventId: string): string {
        if (!/^\d+$/.test(eventId)) {
            throw new Error(`scratch: eventId must be a numeric event id, got "${eventId}"`);
        }
        return path.join(this.deps.scratchDir, eventId);
    }

    /**
     * Backs `ctx.scratch.listFiles`: the regular files directly in the
     * event's scratch folder, sorted by name.
     *
     * @param eventId Event id.
     * @returns The files (empty when the folder is missing).
     * @throws {Error} For a non-numeric id or I/O errors other than a missing folder.
     */
    private async listScratchFiles(eventId: string): Promise<readonly ScratchFile[]> {
        const dir = this.scratchDirOf(eventId);
        let entries: Dirent[];
        try {
            entries = await fs.readdir(dir, { withFileTypes: true });
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") {
                return [];
            }
            throw err;
        }
        const files: ScratchFile[] = [];
        for (const entry of entries) {
            if (!entry.isFile()) {
                continue;
            }
            try {
                const stat = await fs.stat(path.join(dir, entry.name));
                files.push({ name: entry.name, size: stat.size, modifiedAt: stat.mtime });
            } catch (err) {
                // Removed between readdir and stat: not there any more.
                if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
                    throw err;
                }
            }
        }
        return files.sort((a, b) => a.name.localeCompare(b.name));
    }

    private async addScratchFiles(
        eventId: string,
        files: readonly EventFile[],
    ): Promise<readonly string[]> {
        if (typeof eventId !== "string" || eventId.length === 0) {
            throw new Error("scratch.addFiles: eventId must be a non-empty string");
        }
        const targetDir = path.join(this.deps.scratchDir, eventId);
        await stageEventFiles(targetDir, files);
        return files.map((f) => `/scratch/${eventId}/${validateEventFileName(f.name)}`);
    }
}

/**
 * Read the current `state` of an `events` row by id. Returns
 * `"unknown"` if the row vanished (shouldn't happen in normal flow).
 */
async function fetchEventState(conn: PostgresConnection, id: string): Promise<string> {
    const result = await conn
        .getPool()
        .query<{ state: string }>(`SELECT state FROM events WHERE id = $1`, [id]);
    return result.rows[0]?.state ?? "unknown";
}

/**
 * Fetch the most-recently-updated agentrun's `result_text` for an
 * event. Defines "the final agentrun" as whichever row's terminal
 * write triggered the event terminal recompute — i.e. the latest
 * `updated_at`. Returns `null` if the agentrun left it unset.
 */
async function fetchFinalResultText(
    conn: PostgresConnection,
    eventId: string,
): Promise<string | null> {
    const result = await conn.getPool().query<{ result_text: string | null }>(
        `SELECT result_text FROM agentruns
         WHERE event_id = $1
         ORDER BY updated_at DESC
         LIMIT 1`,
        [eventId],
    );
    return result.rows[0]?.result_text ?? null;
}

/**
 * Predicate guarding the chat-channel default-stamp in
 * `events.emit`. Returns `true` only when the value is a non-empty
 * string — every other shape (`null`, `undefined`, `false`, `0`,
 * empty string, object, array, …) gets stamped with
 * `core.defaultChatChannel` instead of being persisted as-is.
 *
 * Exported for unit testing; the production caller is the predicate
 * inside `events.emit`.
 */
export function isUsableChannelId(value: unknown): value is string {
    return typeof value === "string" && value.length > 0;
}

/**
 * Validate a basename submitted as `EventFile.name`. Rejects empty,
 * path separators, `..` segments, and absolute-style leading slashes.
 * The check is intentionally strict — `name` is the literal basename
 * the file will land under inside `/scratch/<event-id>/`, no
 * subdirectories allowed.
 */
function validateEventFileName(name: unknown): string {
    if (typeof name !== "string" || name.length === 0) {
        throw new Error("EventFile.name must be a non-empty string");
    }
    if (name.includes("/") || name.includes("\\")) {
        throw new Error(`EventFile.name must be a basename without path separators: ${name}`);
    }
    if (name === "." || name === "..") {
        throw new Error(`EventFile.name must not be "." or "..": ${name}`);
    }
    return name;
}

/**
 * Stage each {@link EventFile} into `targetDir`. Creates the directory,
 * then for each file either writes the `contents` Buffer or moves the
 * file at `sourcePath` (falling back to copy+unlink across filesystems).
 * Caller is responsible for `rm -rf`-ing `targetDir` on failure.
 */
async function stageEventFiles(targetDir: string, files: readonly EventFile[]): Promise<void> {
    await fs.mkdir(targetDir, { recursive: true });
    for (const file of files) {
        const name = validateEventFileName(file.name);
        const targetPath = path.join(targetDir, name);
        if ("contents" in file) {
            await fs.writeFile(targetPath, file.contents);
            continue;
        }
        try {
            await fs.rename(file.sourcePath, targetPath);
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "EXDEV") {
                throw err;
            }
            // Cross-device rename: fall back to copy + unlink so the
            // plugin still gives up ownership of the source file.
            await fs.copyFile(file.sourcePath, targetPath);
            await fs.unlink(file.sourcePath);
        }
    }
}

/**
 * Fetch the error message of the most-recently-updated `failed`
 * agentrun for an event. Returns `null` if no failed agentrun is
 * found (shouldn't happen if the event is in `failed`).
 */
async function fetchFailureError(
    conn: PostgresConnection,
    eventId: string,
): Promise<string | null> {
    const result = await conn.getPool().query<{ error: string | null }>(
        `SELECT error FROM agentruns
         WHERE event_id = $1 AND state = 'failed'
         ORDER BY updated_at DESC
         LIMIT 1`,
        [eventId],
    );
    return result.rows[0]?.error ?? null;
}
