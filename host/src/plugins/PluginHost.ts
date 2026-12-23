import type {
    AnyCommandDef,
    ConfigService,
    EmittedEventDescriptor,
    HostContext,
    HostLanguageModel,
    Logger,
    ModelMetaData,
    ModelProviderDescriptor,
    PluginManifest,
    PluginTool,
    PostgresConnection,
} from "@getfamiliar/shared";
import {
    EventBus,
    isSecretNameAllowed,
    isValidSecretPattern,
    ModelNotSupported,
    type PluginSecrets,
    SecretAccessDeniedError,
    SecretNotFoundError,
    TOPIC_PATTERN,
    ToolWaitBus,
} from "@getfamiliar/shared";
import { defineCommand } from "citty";
import { ApprovalChannelRegistry } from "../approvals/ApprovalChannelRegistry.js";
import { ApprovalService, busAccessOf } from "../approvals/ApprovalService.js";
import { ApprovalStore } from "../approvals/ApprovalStore.js";
import { ApprovalToolResolver } from "../approvals/ApprovalTools.js";
import { type Bootstrap, isDevMode } from "../Bootstrap.js";
import { readBastionTokenFile } from "../bastion/BastionToken.js";
import { CalendarRegistry } from "../calendar/CalendarRegistry.js";
import { CalendarSafety } from "../calendar/CalendarSafety.js";
import { CalendarService } from "../calendar/CalendarService.js";
import { CalendarStore } from "../calendar/CalendarStore.js";
import { buildCalendarTools } from "../calendar/CalendarTools.js";
import { setPluginCommand } from "../commands/CommandTree.js";
import { inspectPidFile } from "../commands/pidfile.js";
import { ensurePluginImage } from "../container-bridge/PluginImages.js";
import { PostgresContainer } from "../db/PostgresContainer.js";
import { MailRegistry } from "../mail/MailRegistry.js";
import { MailSafety } from "../mail/MailSafety.js";
import { MailStyleStore } from "../mail/MailStyleStore.js";
import { buildMailStyleTools } from "../mail/MailStyleTools.js";
import { buildMailTools } from "../mail/MailTools.js";
import { McpRegistry } from "../mcp/McpRegistry.js";
import { PluginMcpService } from "../mcp/PluginMcpService.js";
import { buildHostLanguageModel } from "../models/HostLanguageModels.js";
import { inferenceKeyName, listInferenceProviderKeys } from "../models/InferenceKeys.js";
import { ModelMetadataService } from "../models/ModelMetadataService.js";
import { ProviderModelList } from "../models/ProviderModelList.js";
import type { ResolvedProvider } from "../models/ProviderResolution.js";
import { buildReflectionTools } from "../reflection/ReflectionTools.js";
import { isConfigKeyOverlapping } from "../reload/ConfigDiff.js";
import { requestDaemonReload } from "../reload/ReloadClient.js";
import { SecretInputChannelRegistry } from "../secret-input/SecretInputChannelRegistry.js";
import { SecretInputDaemonClient } from "../secret-input/SecretInputDaemonClient.js";
import { SecretInputService } from "../secret-input/SecretInputService.js";
import { SecretInputStore } from "../secret-input/SecretInputStore.js";
import { createSecretStore, hostSecrets, type SecretStore } from "../secrets/SecretStore.js";
import {
    type CliDatabase,
    ensureCliUnlocked,
    openCliDatabase,
} from "../secrets/SecretsCliSupport.js";
import { parseStorageSettings } from "../storage/StorageConfig.js";
import { StorageRegistry } from "../storage/StorageRegistry.js";
import { StorageService } from "../storage/StorageService.js";
import { buildStorageTools } from "../storage/StorageTools.js";
import { HostConfigService } from "../utils/ConfigService.js";
import { type DevEventDomain, isEventEmissionAllowed } from "../utils/DevEventGate.js";
import type { WorkspaceWatcher } from "../utils/WorkspaceWatcher.js";
import { TrustedProxyRegistry } from "../web/auth/TrustedProxyRegistry.js";
import { WebMenuRegistry } from "../web/WebMenuRegistry.js";
import { WebPluginRegistry } from "../web/WebPluginRegistry.js";
import { WebUiRegistry } from "../web/WebUiRegistry.js";
import { HostContextImpl } from "./HostContextImpl.js";
import type { PluginRestartReason } from "./PluginPackages.js";
import { PromptAppenderRegistry } from "./PromptAppenderRegistry.js";
import { PromptPlaceholderRegistry } from "./PromptPlaceholderRegistry.js";
import { namespaceRefusalForRun } from "./ToolNamespaceGuard.js";
import type { PluginToolsRegistry } from "./ToolsRegistry.js";

/**
 * Poll cadence for the daemon-pidfile watcher in CLI mode. Has to be
 * tight enough that a user pressing `familiar stop` in another
 * terminal sees their long-running CLI ({@link plugins/cli-chat})
 * exit cleanly within a beat, and slack enough that the
 * `inspectPidFile` syscall isn't a hot loop. 500 ms picks the middle.
 */
const DAEMON_PIDFILE_POLL_MS = 500;

/**
 * Fallback bastion loopback URL used by {@link PluginHost} when no
 * URL is set (e.g. one-shot CLI commands that hit MCPs without a
 * running daemon — connections still fail with `ECONNREFUSED` in
 * that case, which is the right behavior). Matches the bastion's
 * own default port; daemon mode overrides via
 * {@link PluginHost.setBastionEndpoint}.
 */
const DEFAULT_BASTION_BASE_URL = "http://127.0.0.1:8788";

/** An {@link EmittedEventDescriptor} tagged with the plugin that declared it. */
export interface PluginEmittedEvent extends EmittedEventDescriptor {
    /** Id of the declaring plugin. */
    readonly pluginId: string;
}

/** Lifecycle hook a plugin failed in; see {@link PluginHost.failedPlugins}. */
type PluginFailurePhase = "prepare" | "start" | "tools" | "webUi" | "webMenu" | "webPlugin";

/** Outcome of reloading the plugins after a config change. */
export interface PluginReloadReport {
    /** Plugins stopped and started again (successfully). */
    readonly restarted: readonly string[];
    /** Plugins whose restart failed in a hook; they are disabled now. */
    readonly failed: readonly { readonly pluginId: string; readonly message: string }[];
    /** Plugins affected by the change that can't be restarted in this process. */
    readonly needsDaemonRestart: readonly PluginRestartReason[];
}

/** Outcome of starting plugins added to the running daemon. */
export interface PluginStartReport {
    /** Plugins started successfully. */
    readonly started: readonly string[];
    /** Plugins disabled because one of their hooks threw. */
    readonly failed: PluginReloadReport["failed"];
}

/** Why a plugin was disabled: the hook that threw and what it threw. */
interface PluginFailure {
    readonly phase: PluginFailurePhase;
    readonly error: Error;
}

/**
 * Loader and lifecycle owner for plugins inside the host process.
 *
 * One instance per CLI invocation. Lazily opens a postgres connection
 * on the first plugin call that needs it (e.g. `ctx.events.emit`), so
 * `--help` and other introspective paths stay free of side effects.
 *
 * Plugin commands are wrapped at registration time with a try/finally
 * that closes the connection after `run()` returns. Without this, a
 * one-shot CLI command would hang on the still-open postgres pool.
 */
export class PluginHost {
    private readonly boot: Bootstrap;
    private readonly log: Logger;
    /**
     * The active plugins. Every lifecycle / collection method iterates this
     * list in order. {@link addPlugins} and {@link removePlugin} replace the
     * array instead of changing it, so an iteration in progress stays valid.
     */
    private plugins: readonly PluginManifest[];
    private readonly config: ConfigService;
    private readonly mcpRegistry: McpRegistry;
    private readonly mcpService: PluginMcpService;
    private readonly calendarRegistry: CalendarRegistry;
    private readonly calendarService: CalendarService;
    private readonly calendarSafety: CalendarSafety;
    private readonly mailRegistry: MailRegistry;
    private readonly mailSafety: MailSafety;
    private readonly mailStyleStore: MailStyleStore;
    private readonly storageRegistry: StorageRegistry;
    private readonly approvalChannelRegistry: ApprovalChannelRegistry;
    private readonly approvalService: ApprovalService;
    private readonly secretInputChannelRegistry: SecretInputChannelRegistry;
    private readonly secretInputService: SecretInputService;
    private readonly secretInputDaemonClient: SecretInputDaemonClient;
    /**
     * Secrets this process changed. One-shot plugin commands report them
     * to a running daemon when they finish (see {@link commandLifecycle}).
     */
    private readonly changedSecrets = new Set<string>();
    /** Whether a one-shot plugin command runs (only then {@link changedSecrets} collects). */
    private isCollectingChangedSecrets = false;
    /** Postgres a one-shot plugin command opened for its secrets (see {@link openSecretsForCommand}). */
    private commandDatabase: CliDatabase | undefined;
    /** Built lazily on first use (reads `secrets.unlock`), see {@link secretStore}. */
    private secretStoreInstance: SecretStore | undefined;
    private readonly storageService: StorageService;
    private readonly promptAppenderRegistry: PromptAppenderRegistry;
    private readonly promptPlaceholderRegistry: PromptPlaceholderRegistry;
    private readonly trustedProxyRegistry: TrustedProxyRegistry;
    private readonly webUiRegistry: WebUiRegistry;
    private readonly webMenuRegistry: WebMenuRegistry;
    private readonly webPluginRegistry: WebPluginRegistry;
    private readonly modelMetadataService: ModelMetadataService;
    private toolsRegistry: PluginToolsRegistry | undefined;
    private workspaceWatcher: WorkspaceWatcher | undefined;
    private bastionBaseUrl: string = DEFAULT_BASTION_BASE_URL;
    /** Bastion token; the token file's value until {@link setBastionEndpoint}. */
    private bastionToken: string | undefined;
    private connection: PostgresConnection | undefined;
    /** Plugins whose `prepare` was attempted, see {@link prepareAll}. */
    private readonly preparedPlugins = new Set<string>();
    /**
     * Plugins the daemon activated (`start` and registrations attempted).
     * One in the list but not in here was added to the running daemon and
     * waits for {@link startAddedPlugins}; its `stop` must not run.
     */
    private readonly activatedPlugins = new Set<string>();
    /**
     * Plugins disabled because a lifecycle hook threw, keyed by plugin id.
     * A failing plugin must never take the host down: it is logged,
     * recorded here and skipped by the later lifecycle steps, while every
     * other plugin keeps running. Its tools stay registered but fail on
     * call with the recorded error (see {@link registerPluginTools}).
     */
    private readonly failedPlugins = new Map<string, PluginFailure>();
    /**
     * Where the plugin daemons are in their life: `booting` until
     * {@link startDaemons} finished, `running` afterwards, `closed` once
     * {@link close} stopped them. A config reload acts on it (see
     * {@link reloadPluginsForChanges}).
     */
    private daemonState: "booting" | "running" | "closed" = "booting";
    /**
     * Serializes {@link startDaemons}, {@link reloadPluginsForChanges} and
     * {@link close}. The bastion's reload gateway is live long before the
     * boot reaches `startDaemons` (image builds lie in between), so a
     * `familiar secrets set` during boot must neither start a plugin that
     * the boot starts again (two telegram bots, every message sent twice)
     * nor interleave with a running start or stop.
     */
    private lifecycleQueue: Promise<unknown> = Promise.resolve();
    /**
     * One controller shared by every plugin {@link HostContext} built
     * by this PluginHost. {@link commandLifecycle} arms it from the pidfile
     * watcher in CLI mode; daemon mode never fires it (the daemon owns
     * its own shutdown). Process-scoped: once aborted, stays aborted —
     * matches "daemon went down" semantics.
     */
    private readonly daemonDownController = new AbortController();

    constructor(
        boot: Bootstrap,
        log: Logger,
        plugins: readonly PluginManifest[],
        config?: ConfigService,
        mcpRegistry?: McpRegistry,
    ) {
        this.boot = boot;
        this.log = log;
        this.plugins = plugins;
        this.config = config ?? new HostConfigService(boot.configFile);
        this.mcpRegistry = mcpRegistry ?? new McpRegistry(boot.mcpConfigFile, log);
        this.mcpService = new PluginMcpService({
            registry: this.mcpRegistry,
            bastionBaseUrl: this.bastionBaseUrl,
            // One-shot CLI commands talk to a running daemon's bastion
            // with the token it left in `tmp/.bastion-token`; daemon mode
            // overrides via {@link setBastionEndpoint}.
            bastionToken: readBastionTokenFile(boot),
            log: log.child({ component: "plugin-mcp" }),
        });
        const calendarStore = new CalendarStore(() => this.ensureConnection());
        this.calendarRegistry = new CalendarRegistry();
        this.calendarService = new CalendarService({
            store: calendarStore,
            registry: this.calendarRegistry,
            events: async () => new EventBus(await this.ensureConnection()),
            config: this.config,
            log: log.child({ component: "calendar" }),
            devMode: isDevMode(),
        });
        this.calendarSafety = new CalendarSafety(this.config);
        this.mailRegistry = new MailRegistry();
        this.mailSafety = new MailSafety(this.config);
        this.mailStyleStore = new MailStyleStore(boot.dataDir, (msg) =>
            log.child({ component: "mail-style" }).warn(msg),
        );
        this.storageRegistry = new StorageRegistry();
        this.storageService = new StorageService({
            registry: this.storageRegistry,
            settings: () => parseStorageSettings(this.readStorageGroup()),
            scratchDir: boot.scratchDir,
            stagingDir: `${boot.tmpDir}/storage-staging`,
            log: log.child({ component: "storage" }),
        });
        this.approvalChannelRegistry = new ApprovalChannelRegistry();
        const approvalTools = new ApprovalToolResolver({
            toolsRegistry: () => this.toolsRegistry,
            mcpRegistry: this.mcpRegistry,
            mcp: this.mcpService,
        });
        this.approvalService = new ApprovalService({
            store: new ApprovalStore(() => this.ensureConnection()),
            bus: busAccessOf(() => this.ensureConnection(), log),
            config: this.config,
            channels: this.approvalChannelRegistry,
            resolveTool: (key) => approvalTools.resolve(key),
            namespaceRefusal: (toolKey, namespaces, agentrun) =>
                namespaceRefusalForRun(this.boot.workspaceDir, toolKey, namespaces, agentrun),
            emit: (event) => this.context("core").events.emit(event),
            log: log.child({ component: "approvals" }),
        });
        this.secretInputChannelRegistry = new SecretInputChannelRegistry();
        this.secretInputService = new SecretInputService({
            store: new SecretInputStore(() => this.ensureConnection()),
            channels: this.secretInputChannelRegistry,
            config: this.config,
            isRedirected: (channelId) => this.approvalChannelRegistry.isRedirected(channelId),
            secrets: () => hostSecrets(this.secretStore, "secret-input"),
            settleWait: async (waitId) =>
                new ToolWaitBus(await this.ensureConnection()).settle(waitId),
            connect: () => this.ensureConnection(),
            log: log.child({ component: "secret-input" }),
        });
        this.secretInputDaemonClient = new SecretInputDaemonClient(boot);
        this.promptAppenderRegistry = new PromptAppenderRegistry();
        this.promptPlaceholderRegistry = new PromptPlaceholderRegistry();
        this.trustedProxyRegistry = new TrustedProxyRegistry();
        this.webUiRegistry = new WebUiRegistry();
        this.webMenuRegistry = new WebMenuRegistry();
        this.webPluginRegistry = new WebPluginRegistry();
        const providerModelList = new ProviderModelList({
            resolveProvider: (key) => this.resolveProvider(key),
            log: log.child({ component: "model-metadata" }),
        });
        this.modelMetadataService = new ModelMetadataService({
            tmpDir: boot.tmpDir,
            lookupPluginMeta: (provider, model) => this.lookupModelMetaData(provider, model),
            listPluginProviders: () => this.listModelProviders(),
            lookupProviderList: (provider, model) => providerModelList.lookup(provider, model),
            log: log.child({ component: "model-metadata" }),
        });
    }

    /**
     * The shared {@link ModelMetadataService} (models.dev cache + plugin
     * fallback). Owned here so provider resolution works in both daemon
     * and one-shot CLI contexts; `Start.ts` reads it off this getter to
     * wire the bastion gateway + the daily refresh cron.
     */
    get modelMetadata(): ModelMetadataService {
        return this.modelMetadataService;
    }

    /**
     * Collect the event topics every plugin declares via
     * {@link import("@getfamiliar/shared").PluginHostManifest.getEmittedEvents},
     * in registration order. Prepares the plugins first (idempotent) so
     * hooks see their `prepare`-time state, and skips plugins disabled by
     * a failed hook. A throwing hook is logged and skipped; descriptors
     * whose topic doesn't match `TOPIC_PATTERN` are logged and dropped.
     * The same topic from two plugins is kept — each row names its plugin.
     *
     * @returns One entry per declared topic, tagged with the plugin id.
     */
    listEmittedEvents(): PluginEmittedEvent[] {
        this.prepareAll();
        const topicRe = new RegExp(TOPIC_PATTERN);
        const out: PluginEmittedEvent[] = [];
        for (const plugin of this.plugins) {
            const hook = plugin.host?.getEmittedEvents;
            if (!hook || this.failedPlugins.has(plugin.id)) {
                continue;
            }
            let descriptors: readonly EmittedEventDescriptor[];
            try {
                descriptors = hook(this.context(plugin.id));
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                this.log.warn(
                    { plugin: plugin.id, err: message },
                    `plugin "${plugin.id}" getEmittedEvents threw: ${message} — its topics are not listed`,
                );
                continue;
            }
            for (const descriptor of descriptors) {
                if (!topicRe.test(descriptor.topic)) {
                    this.log.warn(
                        { plugin: plugin.id, topic: descriptor.topic },
                        `plugin "${plugin.id}" declared invalid event topic "${descriptor.topic}" — ignored`,
                    );
                    continue;
                }
                out.push({ pluginId: plugin.id, ...descriptor });
            }
        }
        return out;
    }

    /**
     * Collect the inference-provider descriptors every plugin declares
     * via {@link import("@getfamiliar/shared").PluginHostManifest.getModelProviders},
     * in registration order. Duplicate keys are dropped (first plugin
     * wins, logged). Backs both provider-level metadata resolution and
     * the linter's known-provider check.
     *
     * @param plugins Plugins to ask; the active ones by default. A reload
     *   passes the set it is about to activate.
     * @returns The descriptors.
     */
    listModelProviders(
        plugins: readonly PluginManifest[] = this.plugins,
    ): ModelProviderDescriptor[] {
        const out: ModelProviderDescriptor[] = [];
        const seen = new Set<string>();
        for (const plugin of plugins) {
            const hook = plugin.host?.getModelProviders;
            if (!hook) {
                continue;
            }
            let descriptors: readonly ModelProviderDescriptor[];
            try {
                descriptors = hook(this.context(plugin.id));
            } catch (err) {
                this.log.warn(
                    { plugin: plugin.id, err: err instanceof Error ? err.message : String(err) },
                    `plugin "${plugin.id}" getModelProviders threw`,
                );
                continue;
            }
            for (const descriptor of descriptors) {
                if (seen.has(descriptor.key)) {
                    this.log.warn(
                        { plugin: plugin.id, key: descriptor.key },
                        `duplicate model provider key "${descriptor.key}" from plugin "${plugin.id}" — ignored`,
                    );
                    continue;
                }
                seen.add(descriptor.key);
                out.push(descriptor);
            }
        }
        return out;
    }

    /**
     * Resolve a configured provider key into the concrete
     * {@link ResolvedProvider} the reverse proxy and container need:
     * its api key (secret `inference/keys/<key>`) joined with the
     * provider-level metadata (`npmPackage` / `apiEndpoint`) from
     * models.dev or a plugin descriptor.
     *
     * Returns `undefined` when the key has no api key stored or
     * doesn't resolve to a known provider — callers (startup validation)
     * turn that into a clear error; `ctx.inference.resolveProvider`
     * forwards it to plugins as a soft miss.
     *
     * @param key Provider id, e.g. `featherless`.
     * @throws SecretsLockedError when the secret store is locked.
     */
    async resolveProvider(key: string): Promise<ResolvedProvider | undefined> {
        let apiKey: string;
        try {
            apiKey = (await this.inferenceSecrets().get(inferenceKeyName(key))).reveal();
        } catch (error) {
            if (error instanceof SecretNotFoundError || error instanceof SecretAccessDeniedError) {
                return undefined;
            }
            throw error;
        }
        if (apiKey.length === 0) {
            return undefined;
        }
        const meta = await this.modelMetadataService.lookupProvider(key);
        if (meta?.npmPackage === undefined) {
            return undefined;
        }
        return { key, apiKey, npmPackage: meta.npmPackage, apiEndpoint: meta.apiEndpoint };
    }

    /**
     * @returns The ids of the inference providers that have an API key in
     *   the secret store (`inference/keys/<id>`), sorted.
     */
    /**
     * Build a host-side language model (backing `ctx.inference.languageModel`).
     *
     * @param modelRef Alias, bare id or `<provider>/<id>`; default model when omitted.
     * @returns The model and its resolved label.
     * @throws If the provider isn't configured or unsupported, or no bastion token is known.
     */
    languageModel(modelRef?: string): Promise<HostLanguageModel> {
        return buildHostLanguageModel(modelRef, {
            config: this.config,
            listProviders: () => this.listInferenceProviders(),
            npmPackageOf: async (provider) => (await this.resolveProvider(provider))?.npmPackage,
            bastion: () => {
                const token = this.bastionToken ?? readBastionTokenFile(this.boot);
                if (token === undefined || token === null || token.length === 0) {
                    throw new Error(
                        "Host-side models need the bastion token, but the daemon has not published one.",
                    );
                }
                return { baseUrl: this.bastionBaseUrl, token };
            },
        });
    }

    async listInferenceProviders(): Promise<string[]> {
        return listInferenceProviderKeys(this.inferenceSecrets());
    }

    /** @returns The secret facade of the host's inference component. */
    private inferenceSecrets(): PluginSecrets {
        return hostSecrets(this.secretStore, "inference");
    }

    /**
     * The shared registry backing every plugin's
     * `ctx.prompt.registerPromptAppender`. Exposed so the bastion's
     * {@link import("../bastion/PromptGateway.js").PromptGateway} can
     * read the live list of registered appenders and fan calls out in
     * parallel.
     */
    get promptAppenders(): PromptAppenderRegistry {
        return this.promptAppenderRegistry;
    }

    /**
     * The shared registry backing every plugin's
     * `ctx.prompt.registerPlaceholder`. Read by the bastion's
     * {@link import("../bastion/PromptGateway.js").PromptGateway} and the
     * `familiar prompt placeholders` CLI.
     */
    get promptPlaceholders(): PromptPlaceholderRegistry {
        return this.promptPlaceholderRegistry;
    }

    /**
     * Shared registry behind `ctx.web.registerTrustedProxy`; the
     * webserver adds the `webserver.auth.trustedProxies` entries to it.
     */
    get trustedProxies(): TrustedProxyRegistry {
        return this.trustedProxyRegistry;
    }

    /**
     * Web UI root controllers returned by the plugins' `webUi(ctx)`
     * hooks; the webserver mounts the selected one at `/`.
     */
    get webUis(): WebUiRegistry {
        return this.webUiRegistry;
    }

    /** Menu items from the plugins' `webMenu(ctx)` hooks, behind `ctx.web.listMenuItems`. */
    get webMenu(): WebMenuRegistry {
        return this.webMenuRegistry;
    }

    /** Controllers and pages from the plugins' `webPlugin(ctx)` hooks, mounted by the webserver. */
    get webPlugins(): WebPluginRegistry {
        return this.webPluginRegistry;
    }

    /**
     * Ask every plugin that declares a
     * {@link import("@getfamiliar/shared").PluginHostManifest.getModelMetaData}
     * hook for metadata about a `(provider, model)` pair, in
     * registration order. Returns the first non-`undefined` result.
     *
     * A plugin throwing {@link ModelNotSupported} is authoritative: it
     * owns the provider and knows the model isn't supported there, so
     * the lookup stops and returns `undefined` without consulting the
     * remaining plugins. Any other thrown error is logged and the loop
     * continues, so a transient read failure in one plugin doesn't mask
     * an answer another could provide.
     *
     * Used by the host's
     * {@link import("../models/ModelMetadataService.js").ModelMetadataService}
     * as the fallback path when the built-in models.dev database doesn't
     * cover a model (e.g. featherless ids).
     *
     * @param provider Resolved provider id (e.g. `featherless`).
     * @param model Resolved model id (e.g. `zai-org/GLM-5.1`).
     * @returns The first plugin-supplied {@link ModelMetaData}, or
     *   `undefined` when no plugin knows the model.
     */
    async lookupModelMetaData(provider: string, model: string): Promise<ModelMetaData | undefined> {
        for (const plugin of this.plugins) {
            const hook = plugin.host?.getModelMetaData;
            if (!hook) {
                continue;
            }
            try {
                const meta = await hook(this.context(plugin.id), provider, model);
                if (meta !== undefined) {
                    return meta;
                }
            } catch (err) {
                if (err instanceof ModelNotSupported) {
                    return undefined;
                }
                this.log.warn(
                    {
                        plugin: plugin.id,
                        provider,
                        model,
                        err: err instanceof Error ? err.message : String(err),
                    },
                    `plugin "${plugin.id}" getModelMetaData threw for ${provider}/${model}`,
                );
            }
        }
        return undefined;
    }

    /**
     * Wire the plugin-tools registry that {@link startDaemons} will
     * populate from each plugin's `tools(ctx)` hook. Optional — when
     * unset (one-shot CLI commands that never run plugin daemons),
     * `tools(ctx)` hooks are skipped silently.
     */
    setToolsRegistry(registry: PluginToolsRegistry): void {
        this.toolsRegistry = registry;
    }

    /**
     * Wire the shared workspace watcher that backs `ctx.workspace` for
     * every plugin context this host builds. Daemon mode calls this after
     * `WorkspaceWatcher.start()` resolves and before `startDaemons()` so
     * plugins can call `ctx.workspace.onMarkdownFileUpdate(...)` (or
     * `listMarkdownFiles`) from inside `start(ctx)`. One-shot CLI
     * invocations leave it unset; calling either method from a CLI
     * command throws.
     */
    setWorkspaceWatcher(watcher: WorkspaceWatcher): void {
        this.workspaceWatcher = watcher;
    }

    /**
     * Override the loopback URL and token plugin MCP calls use. Daemon
     * mode calls this after {@link Bastion.start} resolves so plugin MCP
     * calls hit the live port with this run's token, even if the
     * operator configured a non-default bastion port. Calling before
     * any client connects keeps the indirection cost at zero.
     *
     * One-shot CLI commands that never touch `ctx.mcp` simply use
     * the defaults; if they do touch it without a running daemon,
     * the connect fails with `ECONNREFUSED` — the correct outcome.
     *
     * @param url Loopback base URL of the bastion.
     * @param token Shared bastion token.
     */
    setBastionEndpoint(url: string, token: string): void {
        this.bastionBaseUrl = url;
        this.bastionToken = token;
        this.mcpService.setBastionEndpoint(url, token);
    }

    /**
     * The shared MCP service backing every plugin's `ctx.mcp`. Exposed
     * so daemon-owned host services (cron scheduler, future approval
     * gate) can build their own {@link HostContextImpl} pointing at
     * the same singleton instead of opening a parallel client pool.
     */
    get mcp(): PluginMcpService {
        return this.mcpService;
    }

    /**
     * The shared calendar service backing every plugin's
     * `ctx.calendar`. Exposed so daemon-owned host services that build
     * their own {@link HostContextImpl} (cron scheduler, etc.) can
     * reach the same registry and DB layer the plugins already use.
     */
    get calendar(): CalendarService {
        return this.calendarService;
    }

    /**
     * The approval gate. Exposed so the daemon can serve it on the bastion,
     * run its expiry sweep and hand it to its own core contexts.
     */
    get approvals(): ApprovalService {
        return this.approvalService;
    }

    /** The plugins' approval channels, for core contexts built by the daemon. */
    get approvalChannels(): ApprovalChannelRegistry {
        return this.approvalChannelRegistry;
    }

    /**
     * Secret input (`ask_secret`, `ctx.secretInput`). The daemon attaches
     * it ({@link SecretInputService.attachDaemon}), serves it on the
     * bastion and registers its tool.
     */
    get secretInput(): SecretInputService {
        return this.secretInputService;
    }

    /** The chat plugins' secret inputs, for core contexts built by the daemon. */
    get secretInputChannels(): SecretInputChannelRegistry {
        return this.secretInputChannelRegistry;
    }

    /** Client CLI processes use to hand secret input to the daemon. */
    get secretInputDaemon(): SecretInputDaemonClient {
        return this.secretInputDaemonClient;
    }

    /**
     * The shared mail registry backing every plugin's `ctx.mail`.
     * Exposed for the same reason as {@link calendar} — daemon-owned
     * host services that build their own context can dispatch to the
     * already-registered providers without re-instantiating.
     */
    get mail(): MailRegistry {
        return this.mailRegistry;
    }

    /**
     * The shared storage service (mounts, policy, provider dispatch).
     * Exposed for the `familiar storage` CLI, which needs the providers
     * plugins registered during `prepare()`.
     */
    get storage(): StorageService {
        return this.storageService;
    }

    /**
     * The secret store (vault, broker, providers) backing every plugin's
     * `ctx.secrets`, on this host's shared postgres connection. Built on
     * first access; the daemon opens / unlocks its vault at boot.
     *
     * @throws Error on an invalid `secrets.unlock`.
     */
    get secretStore(): SecretStore {
        if (this.secretStoreInstance === undefined) {
            this.secretStoreInstance = createSecretStore({
                boot: this.boot,
                config: this.config,
                connect: () => this.ensureConnection(),
                log: this.log.child({ component: "secrets" }),
                onChanged: (name) => {
                    if (this.isCollectingChangedSecrets) {
                        this.changedSecrets.add(name);
                    }
                },
            });
        }
        return this.secretStoreInstance;
    }

    /** The storage provider registry backing every plugin's `ctx.storage`. */
    get storageProviders(): StorageRegistry {
        return this.storageRegistry;
    }

    /**
     * Raw `storage` config group, or `undefined`. Sub-tree access needs
     * the host-only `getValue`; an injected plain `ConfigService` (tests)
     * has no storage config.
     */
    private readStorageGroup(): unknown {
        return this.config instanceof HostConfigService
            ? this.config.getValue("storage")
            : undefined;
    }

    /**
     * The shared mail-style-template store. Backs `ctx.getMailStyleTemplate`
     * (plugin read path) and the core `mailstyle_*` agent tools (write path).
     * Exposed for the same reason as {@link mail}.
     */
    get mailStyle(): MailStyleStore {
        return this.mailStyleStore;
    }

    /**
     * Build the citty `subCommands` map contributed by all plugins.
     * Each plugin's commands are nested under `subCommands[plugin.id]`,
     * so users invoke them as `familiar <plugin-id> <subcommand>`.
     *
     * @throws If two plugins declare the same id, or if a plugin
     *   command is missing `meta.name`.
     */
    buildSubCommands(): Record<string, AnyCommandDef> {
        const map: Record<string, AnyCommandDef> = {};
        for (const plugin of this.plugins) {
            if (map[plugin.id]) {
                throw new Error(`Duplicate plugin id: ${plugin.id}`);
            }
            const command = this.buildPluginCommand(plugin);
            if (command !== undefined) {
                map[plugin.id] = command;
            }
        }
        return map;
    }

    /**
     * Build the root command of one plugin (`familiar <plugin-id> …`).
     *
     * @param plugin The plugin.
     * @returns The command, or `undefined` when the plugin contributes none.
     * @throws If a plugin command is missing `meta.name`.
     */
    private buildPluginCommand(plugin: PluginManifest): AnyCommandDef | undefined {
        const host = plugin.host;
        if (!host?.commands && !host?.main) {
            return undefined;
        }
        const ctx = this.context(plugin.id);
        return pluginRoot(
            plugin.id,
            host.commands?.(ctx) ?? [],
            this.commandLifecycle(plugin.id),
            host.main?.(ctx),
        );
    }

    /**
     * Run every plugin's synchronous `prepare(ctx)` hook once per
     * process. Idempotent — repeated calls only prepare plugins added
     * since, so individual command entry points can call this without
     * coordinating.
     *
     * Called automatically before any plugin one-shot command's
     * `run` (see {@link commandLifecycle}) and explicitly by the daemon
     * `start` command before {@link startDaemons}. Not invoked from
     * introspective paths (`--help`, `config lint`) so a broken
     * config still lets the user inspect / lint.
     *
     * A plugin whose `prepare` throws is logged and disabled (see
     * {@link failedPlugins}); the remaining plugins still prepare, so one
     * misconfigured plugin can't block the daemon or another plugin's
     * CLI commands. That plugin's own commands rethrow the error (see
     * {@link commandLifecycle}). Known gap: providers the plugin registered
     * before throwing (storage, mail, calendar) stay registered.
     */
    prepareAll(): void {
        for (const plugin of this.plugins) {
            if (this.preparedPlugins.has(plugin.id)) {
                continue;
            }
            this.preparedPlugins.add(plugin.id);
            const invalidPattern = findInvalidSecretPattern(plugin);
            if (invalidPattern !== undefined) {
                this.disablePlugin(
                    plugin.id,
                    "prepare",
                    new Error(`manifest declares the invalid secret pattern "${invalidPattern}"`),
                );
                continue;
            }
            if (!plugin.host?.prepare) {
                continue;
            }
            try {
                plugin.host.prepare(this.context(plugin.id));
            } catch (err) {
                this.disablePlugin(plugin.id, "prepare", err);
            }
        }
    }

    /**
     * Record a plugin as disabled and log why. The log line is
     * self-contained (plugin id, hook, error message) because the
     * structured context isn't shown to humans tailing the daemon.
     *
     * @param pluginId The plugin whose hook threw.
     * @param phase The lifecycle hook that threw.
     * @param err Whatever the hook threw.
     */
    private disablePlugin(pluginId: string, phase: PluginFailurePhase, err: unknown): void {
        const error = err instanceof Error ? err : new Error(String(err));
        this.failedPlugins.set(pluginId, { phase, error });
        this.log.error(
            { plugin: pluginId, phase, err: error.message },
            `plugin "${pluginId}" failed in ${phase}: ${error.message} — plugin disabled`,
        );
    }

    /**
     * On dev instances, announce once per domain that poller-driven bus
     * events are being dropped, so an empty `events list` after the
     * first sync isn't a mystery. Per-event suppressions log at debug.
     */
    private logSuppressedDevEvents(): void {
        const domains: readonly DevEventDomain[] = ["mail", "calendar"];
        for (const domain of domains) {
            if (isEventEmissionAllowed(this.config, domain, isDevMode())) {
                continue;
            }
            this.log.info(
                `dev mode: ${domain}:* bus events are suppressed ` +
                    `(set ${domain}.emitEventsInDev: true in config.yml to enable)`,
            );
        }
    }

    /**
     * Await each plugin's `start(ctx)` hook in registration order, then
     * register its tools. Used during daemon boot. A plugin whose
     * `prepare` or `start` threw is disabled but the daemon keeps
     * booting: its tools are still registered so the agent sees them,
     * and every call fails with the original error. A summary of all
     * disabled plugins is logged at the end.
     *
     * Callers must invoke {@link prepareAll} first; daemon `start`
     * does this explicitly so cross-plugin module state populated in
     * `prepare` is reliably visible by the time any `start` body
     * runs.
     *
     * @param daemonCoreTools Core tools the daemon builds itself (they
     *   need daemon-owned objects such as the config reloader); registered
     *   together with the host's own core tools.
     */
    startDaemons(daemonCoreTools: readonly PluginTool[] = []): Promise<void> {
        return this.withLifecycleLock(async () => {
            await this.startDaemonsNow(daemonCoreTools);
            this.daemonState = "running";
        });
    }

    /**
     * Run `body` once every earlier lifecycle step (boot start, reload,
     * close) finished; see {@link lifecycleQueue}.
     *
     * @param body The lifecycle step.
     * @returns What `body` returns.
     */
    private withLifecycleLock<T>(body: () => Promise<T>): Promise<T> {
        const run = this.lifecycleQueue.then(body);
        this.lifecycleQueue = run.catch(() => undefined);
        return run;
    }

    /**
     * Worker for {@link startDaemons}; runs with the lifecycle lock held.
     *
     * @param daemonCoreTools See {@link startDaemons}.
     */
    private async startDaemonsNow(daemonCoreTools: readonly PluginTool[]): Promise<void> {
        this.logSuppressedDevEvents();
        // Plugins a reload added while the daemon was booting.
        this.prepareAll();
        for (const plugin of this.plugins) {
            await this.activatePlugin(plugin, this.context(plugin.id));
        }
        // Core tools (`cal_*`, `mail_*`, future approval-gate prompts)
        // land after every plugin's `start` so any provider that
        // registered via `ctx.calendar.registerProvider` or
        // `ctx.mail.registerProvider` is reachable from the first tool
        // call. The reserved id `"core"` opts the registration into
        // the bare-key path (no plugin-id prefix) inside the registry.
        if (this.toolsRegistry) {
            const coreCtx = this.context("core");
            const coreTools = [
                ...buildCalendarTools(this.calendarService, {
                    scratchDir: this.boot.scratchDir,
                    safety: this.calendarSafety,
                }),
                ...buildMailTools({
                    registry: this.mailRegistry,
                    safety: this.mailSafety,
                    scratchDir: this.boot.scratchDir,
                }),
                ...buildMailStyleTools({ store: this.mailStyleStore }),
                ...buildStorageTools(this.storageService),
                // Reflection tools live alongside the other host-owned
                // core tools so they share the bare-key registration
                // path and join the `reflection` tool group with the
                // container-side `get_scheduled_subagents`.
                ...buildReflectionTools({
                    ensureConnection: () => this.ensureConnection(),
                    logsDir: this.boot.logsDir,
                    scratchDir: this.boot.scratchDir,
                    readSecretStoreStatus: () => this.secretStore.vault.status(),
                }),
                ...daemonCoreTools,
            ];
            this.toolsRegistry.register("core", coreCtx, coreTools);
            const registered = this.toolsRegistry.list();
            if (registered.length > 0) {
                this.log.info(
                    `plugin tool registry: ${registered.length} tool${registered.length === 1 ? "" : "s"} — ${registered.map((t) => t.key).join(", ")}`,
                );
            }
        }
        if (this.failedPlugins.size > 0) {
            const summary = [...this.failedPlugins]
                .map(([id, failure]) => `${id} (${failure.phase}: ${failure.error.message})`)
                .join(", ");
            this.log.warn(
                `${this.failedPlugins.size} plugin${this.failedPlugins.size === 1 ? "" : "s"} disabled: ${summary}`,
            );
        }
    }

    /**
     * Run a prepared plugin's `start` hook (unless `prepare` failed) and
     * register its tools, web UI, menu items and pages. A throwing hook
     * disables the plugin.
     *
     * @param plugin The plugin.
     * @param ctx Its host context.
     */
    private async activatePlugin(plugin: PluginManifest, ctx: HostContext): Promise<void> {
        this.activatedPlugins.add(plugin.id);
        const host = plugin.host;
        if (host?.start && !this.failedPlugins.has(plugin.id)) {
            try {
                await host.start(ctx);
            } catch (err) {
                this.disablePlugin(plugin.id, "start", err);
            }
        }
        // These hooks run after `start()` resolved, so closures over
        // start-time state are safe.
        this.registerPluginTools(plugin, ctx);
        this.registerPluginWebUi(plugin, ctx);
        this.registerPluginWebMenu(plugin, ctx);
        this.registerPluginWebPlugin(plugin, ctx);
    }

    /** The active plugins in load order; the array is replaced, never changed. */
    get activePlugins(): readonly PluginManifest[] {
        return this.plugins;
    }

    /**
     * Add plugins to the active list without running any hook yet, so
     * their model providers and workspace templates count. In a running
     * daemon {@link startAddedPlugins} starts them; during boot
     * {@link startDaemons} does.
     *
     * @param manifests Imported plugins.
     * @throws Error when a plugin id is already active.
     */
    addPlugins(manifests: readonly PluginManifest[]): Promise<void> {
        return this.withLifecycleLock(async () => {
            if (this.daemonState === "closed") {
                return;
            }
            for (const plugin of manifests) {
                if (this.plugins.some((active) => active.id === plugin.id)) {
                    throw new Error(`plugin id "${plugin.id}" is already active`);
                }
                this.plugins = [...this.plugins, plugin];
                this.publishPluginCommand(plugin);
            }
        });
    }

    /**
     * Prepare and start every plugin added since the daemon started. A
     * plugin whose hook throws is disabled, like at boot. Does nothing
     * while the daemon still boots or after {@link close}.
     *
     * @returns Which plugins started and which failed.
     */
    startAddedPlugins(): Promise<PluginStartReport> {
        return this.withLifecycleLock(async () => {
            const started: string[] = [];
            const failed: { pluginId: string; message: string }[] = [];
            if (this.daemonState !== "running") {
                return { started, failed };
            }
            this.prepareAll();
            for (const plugin of this.plugins) {
                if (this.activatedPlugins.has(plugin.id)) {
                    continue;
                }
                await this.activatePlugin(plugin, this.context(plugin.id));
                const failure = this.failedPlugins.get(plugin.id);
                if (failure === undefined) {
                    started.push(plugin.id);
                    this.log.info(`plugin "${plugin.id}" added to the running daemon`);
                } else {
                    failed.push({
                        pluginId: plugin.id,
                        message: `${failure.phase}: ${failure.error.message}`,
                    });
                }
            }
            return { started, failed };
        });
    }

    /**
     * Stop a plugin, drop everything it registered and take it off the
     * active list. A running plugin with a `start` but no `stop` hook stays
     * active, because its background work could not be ended.
     *
     * @param pluginId Id of the plugin.
     * @returns Why a daemon restart is needed instead, or `null` when the plugin is gone.
     */
    removePlugin(pluginId: string): Promise<PluginRestartReason | null> {
        return this.withLifecycleLock(async () => {
            const plugin = this.plugins.find((active) => active.id === pluginId);
            if (plugin === undefined || this.daemonState === "closed") {
                return null;
            }
            if (this.isPluginRunning(pluginId) && plugin.host?.start && !plugin.host.stop) {
                return {
                    pluginId,
                    reason: "it has no stop hook, so it keeps running until then",
                };
            }
            await this.stopPlugin(plugin, "removing it anyway");
            this.unregisterPlugin(pluginId);
            this.preparedPlugins.delete(pluginId);
            this.activatedPlugins.delete(pluginId);
            this.plugins = this.plugins.filter((active) => active !== plugin);
            setPluginCommand(pluginId, null);
            this.log.info(`plugin "${pluginId}" removed from the running daemon`);
            return null;
        });
    }

    /**
     * Put an added plugin's commands into the described command tree
     * (tab completion of the web console). A throw is only logged.
     *
     * @param plugin The added plugin.
     */
    private publishPluginCommand(plugin: PluginManifest): void {
        try {
            setPluginCommand(plugin.id, this.buildPluginCommand(plugin) ?? null);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            this.log.warn(`plugin "${plugin.id}" commands are not listed: ${message}`);
        }
    }

    /**
     * Restart every plugin a config reload affects: those whose own
     * `<plugin.id>.*` group or one of its declared
     * {@link import("@getfamiliar/shared").PluginHostManifest.restartOnConfigChange}
     * subtrees changed. A plugin added to the config for the first time
     * (e.g. `telegram.botToken` set via chat) starts here, without a
     * daemon restart. Also restarts plugins whose manifest `secrets`
     * patterns cover a secret the user changed (`familiar secrets
     * set|delete`). Plugins are restarted one after another in
     * registration order.
     *
     *
     * A reload arriving while the daemon still boots (before
     * {@link startDaemons}) only re-runs `prepare` of the affected
     * plugins — the boot starts them right after with the current config
     * and secrets; starting them here too would run them twice. After
     * {@link close} nothing is restarted.
     *
     * @param changedKeys Dotted config paths the reload changed.
     * @param changedSecrets Secret names the user changed.
     * @returns Which plugins restarted, failed, or need a daemon restart.
     */
    reloadPluginsForChanges(
        changedKeys: readonly string[],
        changedSecrets: readonly string[] = [],
    ): Promise<PluginReloadReport> {
        return this.withLifecycleLock(() =>
            this.reloadPluginsForChangesNow(changedKeys, changedSecrets),
        );
    }

    /**
     * Worker for {@link reloadPluginsForChanges}; runs with the lifecycle
     * lock held.
     *
     * @param changedKeys Dotted config paths the reload changed.
     * @param changedSecrets Secret names the user changed.
     * @returns Which plugins restarted, failed, or need a daemon restart.
     */
    private async reloadPluginsForChangesNow(
        changedKeys: readonly string[],
        changedSecrets: readonly string[],
    ): Promise<PluginReloadReport> {
        const restarted: string[] = [];
        const failed: { pluginId: string; message: string }[] = [];
        const needsDaemonRestart: PluginRestartReason[] = [];
        for (const plugin of this.plugins) {
            const watched = [plugin.id, ...(plugin.host?.restartOnConfigChange ?? [])];
            const isAffected =
                changedKeys.some((key) =>
                    watched.some((prefix) => isConfigKeyOverlapping(key, prefix)),
                ) ||
                changedSecrets.some((name) =>
                    isSecretNameAllowed(name, plugin.host?.secrets ?? []),
                );
            if (!isAffected || !plugin.host || this.daemonState === "closed") {
                continue;
            }
            if (this.daemonState === "running" && !this.activatedPlugins.has(plugin.id)) {
                continue; // just added; startAddedPlugins starts it with the current config
            }
            if (this.daemonState === "booting") {
                this.reprepareBeforeStart(plugin);
            } else if (this.isPluginRunning(plugin.id) && plugin.host.start && !plugin.host.stop) {
                needsDaemonRestart.push({ pluginId: plugin.id, reason: "it has no stop hook" });
                this.log.warn(
                    `plugin "${plugin.id}" config or secrets changed, but the plugin has no stop hook — restart the daemon to apply it`,
                );
                continue;
            } else {
                await this.restartPlugin(plugin);
            }
            const failure = this.failedPlugins.get(plugin.id);
            if (failure === undefined) {
                restarted.push(plugin.id);
            } else {
                failed.push({
                    pluginId: plugin.id,
                    message: `${failure.phase}: ${failure.error.message}`,
                });
            }
        }
        return { restarted, failed, needsDaemonRestart };
    }

    /**
     * Whether the plugin was activated and its `start` ran successfully (or
     * it has none) — i.e. it was not disabled in `prepare` or `start`.
     *
     * @param pluginId Plugin id.
     * @returns `true` when the plugin is live.
     */
    private isPluginRunning(pluginId: string): boolean {
        const phase = this.failedPlugins.get(pluginId)?.phase;
        return this.activatedPlugins.has(pluginId) && phase !== "prepare" && phase !== "start";
    }

    /**
     * Re-run `prepare` of a plugin the boot has not started yet (a reload
     * during boot, see {@link reloadPluginsForChanges}), so it picks up
     * the changed config; {@link startDaemons} starts it afterwards.
     *
     * @param plugin The plugin to prepare again.
     */
    private reprepareBeforeStart(plugin: PluginManifest): void {
        this.unregisterAndPrepare(plugin);
        if (!this.failedPlugins.has(plugin.id)) {
            this.log.info(
                `plugin "${plugin.id}" prepared again after a config change during boot; it starts with the daemon`,
            );
        }
    }

    /**
     * Drop everything a plugin registered with the host and clear its
     * recorded failure.
     *
     * @param pluginId Id of the plugin.
     */
    private unregisterPlugin(pluginId: string): void {
        this.toolsRegistry?.unregisterPlugin(pluginId);
        this.mailRegistry.unregisterPlugin(pluginId);
        this.calendarRegistry.unregisterPlugin(pluginId);
        this.storageRegistry.unregisterPlugin(pluginId);
        this.secretStoreInstance?.providers.unregisterPlugin(pluginId);
        this.promptAppenderRegistry.unregisterPlugin(pluginId);
        this.promptPlaceholderRegistry.unregisterPlugin(pluginId);
        this.trustedProxyRegistry.unregisterPlugin(pluginId);
        this.webUiRegistry.unregisterPlugin(pluginId);
        this.webMenuRegistry.unregisterPlugin(pluginId);
        this.webPluginRegistry.unregisterPlugin(pluginId);
        this.approvalChannelRegistry.unregisterPlugin(pluginId);
        this.secretInputChannelRegistry.unregisterPlugin(pluginId);
        this.storageService.resetCaches();
        this.failedPlugins.delete(pluginId);
    }

    /**
     * Drop a plugin's registrations and run its `prepare` hook again (a
     * throw disables it in phase `prepare`).
     *
     * @param plugin The plugin.
     * @returns The plugin's fresh host context.
     */
    private unregisterAndPrepare(plugin: PluginManifest): HostContext {
        this.unregisterPlugin(plugin.id);
        this.preparedPlugins.add(plugin.id);
        const ctx = this.context(plugin.id);
        if (plugin.host?.prepare) {
            try {
                plugin.host.prepare(ctx);
            } catch (err) {
                this.disablePlugin(plugin.id, "prepare", err);
            }
        }
        return ctx;
    }

    /**
     * Stop one plugin, drop everything it registered with the host, and
     * run `prepare` → `start` → `tools` again in this process. Hook
     * failures disable the plugin exactly like at boot (see
     * {@link failedPlugins}); a throwing `stop` is logged and the restart
     * continues. Tool calls arriving mid-restart fail as unknown tools.
     *
     * Subscriptions the plugin opened itself (chat, workspace watcher)
     * are its `stop` hook's job; the host only unregisters what it can
     * see: tools, mail / calendar / storage providers and prompt
     * appenders / placeholders.
     *
     * @param plugin The plugin to restart.
     */
    private async restartPlugin(plugin: PluginManifest): Promise<void> {
        await this.stopPlugin(plugin, "restarting anyway");
        await this.activatePlugin(plugin, this.unregisterAndPrepare(plugin));
        if (!this.failedPlugins.has(plugin.id)) {
            this.log.info(`plugin "${plugin.id}" restarted after config change`);
        }
    }

    /**
     * Run a running plugin's `stop` hook; a throw is only logged.
     *
     * @param plugin The plugin.
     * @param consequence What happens after a throw, for the log line.
     */
    private async stopPlugin(plugin: PluginManifest, consequence: string): Promise<void> {
        if (!this.isPluginRunning(plugin.id) || !plugin.host?.stop) {
            return;
        }
        try {
            await plugin.host.stop(this.context(plugin.id));
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            this.log.error(
                { plugin: plugin.id, err: message },
                `plugin "${plugin.id}" stop hook threw: ${message} — ${consequence}`,
            );
        }
    }

    /**
     * Register a plugin's `tools(ctx)` with the tools registry. Skipped
     * when the plugin declares no tools or no registry is wired (one-shot
     * CLI paths). For a disabled plugin every tool's `execute` is
     * replaced by one that throws the recorded failure, so the agent gets
     * an explicit error instead of an unknown tool. A throw from
     * `tools(ctx)` or from registration is logged; for a healthy plugin it
     * marks the plugin failed in phase `tools` (its daemon keeps running).
     *
     * @param plugin The plugin whose tools to register.
     * @param ctx The plugin's host context.
     */
    private registerPluginTools(plugin: PluginManifest, ctx: HostContext): void {
        const host = plugin.host;
        if (!host?.tools || !this.toolsRegistry) {
            return;
        }
        const failure = this.failedPlugins.get(plugin.id);
        try {
            const tools = host.tools(ctx);
            const registered =
                failure === undefined
                    ? tools
                    : tools.map((tool) => disabledPluginTool(plugin.id, tool, failure));
            this.toolsRegistry.register(plugin.id, ctx, registered);
        } catch (err) {
            if (failure === undefined) {
                this.disablePlugin(plugin.id, "tools", err);
                return;
            }
            const message = err instanceof Error ? err.message : String(err);
            this.log.error(
                { plugin: plugin.id, err: message },
                `plugin "${plugin.id}" (already disabled in ${failure.phase}) could not register its tools either: ${message}`,
            );
        }
    }

    /**
     * Register a plugin's `webUi(ctx)` root controller with the web UI
     * registry. Skipped for plugins without the hook and for disabled
     * plugins (a UI whose daemon failed would serve a broken page; the
     * webserver's fallback page shows instead). A throw from the hook
     * disables the plugin in phase `webUi`.
     *
     * @param plugin The plugin whose web UI to register.
     * @param ctx The plugin's host context.
     */
    private registerPluginWebUi(plugin: PluginManifest, ctx: HostContext): void {
        const hook = plugin.host?.webUi;
        if (!hook || this.failedPlugins.has(plugin.id)) {
            return;
        }
        try {
            this.webUiRegistry.set(plugin.id, hook(ctx));
        } catch (err) {
            this.disablePlugin(plugin.id, "webUi", err);
        }
    }

    /**
     * Register a plugin's `webMenu(ctx)` items. Skipped for plugins without
     * the hook and for disabled plugins. A throw from the hook or a
     * malformed item disables the plugin in phase `webMenu`.
     *
     * @param plugin The plugin whose menu items to register.
     * @param ctx The plugin's host context.
     */
    private registerPluginWebMenu(plugin: PluginManifest, ctx: HostContext): void {
        const hook = plugin.host?.webMenu;
        if (!hook || this.failedPlugins.has(plugin.id)) {
            return;
        }
        try {
            this.webMenuRegistry.set(plugin.id, hook(ctx));
        } catch (err) {
            this.disablePlugin(plugin.id, "webMenu", err);
        }
    }

    /**
     * Register a plugin's `webPlugin(ctx)` controller and page. Skipped for
     * plugins without the hook and for disabled plugins. A throw from the
     * hook or an invalid page module path disables the plugin in phase
     * `webPlugin`.
     *
     * @param plugin The plugin whose controller to register.
     * @param ctx The plugin's host context.
     */
    private registerPluginWebPlugin(plugin: PluginManifest, ctx: HostContext): void {
        const hook = plugin.host?.webPlugin;
        if (!hook || this.failedPlugins.has(plugin.id)) {
            return;
        }
        try {
            this.webPluginRegistry.set(plugin.id, hook(ctx));
        } catch (err) {
            this.disablePlugin(plugin.id, "webPlugin", err);
        }
    }

    /**
     * Tear down host-side resources held by plugins:
     *  1. Each plugin's `stop(ctx)` hook, in reverse registration order
     *     (LIFO of `start`). Failures are logged and the drain
     *     continues — one bad plugin must not strand another's flush.
     *  2. Every cached MCP client.
     *  3. The shared postgres connection (if it was opened).
     *
     * MCP is closed after plugin stops because plugin `stop` hooks may
     * still want to log lifecycle lines, and the postgres-backed log
     * sink relays through host services that are alive at this point.
     */
    async close(): Promise<void> {
        await this.withLifecycleLock(() => this.stopPluginsNow());
        await this.mcpService.close();
        await this.closeConnection();
    }

    /**
     * Step 1 of {@link close}, with the lifecycle lock held: run every
     * running plugin's `stop` hook and mark the daemons closed, so a
     * later reload starts nothing.
     */
    private async stopPluginsNow(): Promise<void> {
        this.daemonState = "closed";
        // A plugin whose prepare/start threw never initialized, so there is
        // nothing to drain. A `tools` failure leaves the started daemon
        // running — that one still gets stopped.
        for (const plugin of [...this.plugins].reverse()) {
            await this.stopPlugin(plugin, "continuing the shutdown");
        }
    }

    /**
     * Close the shared postgres connection, if it was opened. Used on its
     * own when the daemon stops before any plugin started (e.g. while the
     * secret store is still locked), where {@link close} would run stop
     * hooks of plugins that never started.
     */
    async closeConnection(): Promise<void> {
        if (this.connection) {
            const conn = this.connection;
            this.connection = undefined;
            await conn.close();
        }
        const database = this.commandDatabase;
        this.commandDatabase = undefined;
        await database?.close();
    }

    /**
     * Build the {@link HostContext} that every plugin lifecycle
     * method receives. The contract — what plugins are allowed to do
     * — lives in {@link HostContextImpl}, not in this class.
     */
    private context(pluginId: string): HostContext {
        return new HostContextImpl({
            pluginId,
            ensureConnection: () => this.ensureConnection(),
            config: this.config,
            log: this.log.child({ component: `plugin:${pluginId}` }),
            dataDir: this.boot.dataDir,
            workspaceDir: this.boot.workspaceDir,
            tmpDir: this.boot.tmpDir,
            homeDir: this.boot.homeDir,
            scratchDir: this.boot.scratchDir,
            pidFile: this.boot.pidFile,
            mcp: this.mcpService,
            calendar: this.calendarService,
            mail: this.mailRegistry,
            storage: this.storageRegistry,
            approvals: this.approvalService,
            approvalChannels: this.approvalChannelRegistry,
            secretInput: this.secretInputService,
            secretInputChannels: this.secretInputChannelRegistry,
            secretInputDaemon: this.secretInputDaemonClient,
            secretBroker: this.secretStore.broker,
            secretProviders: this.secretStore.providers,
            secretPatterns:
                this.plugins.find((plugin) => plugin.id === pluginId)?.host?.secrets ?? [],
            devMode: isDevMode(),
            mailStyleStore: this.mailStyleStore,
            promptAppenderRegistry: this.promptAppenderRegistry,
            promptPlaceholderRegistry: this.promptPlaceholderRegistry,
            trustedProxyRegistry: this.trustedProxyRegistry,
            webMenuRegistry: this.webMenuRegistry,
            webPluginRegistry: this.webPluginRegistry,
            resolveProvider: (key) => this.resolveProvider(key),
            languageModel: (modelRef) => this.languageModel(modelRef),
            ensureImage: (spec) =>
                ensurePluginImage(
                    this.boot,
                    spec,
                    this.log.child({ component: `plugin:${pluginId}` }),
                ),
            workspaceWatcher: this.workspaceWatcher,
            daemonDownSignal: this.daemonDownController.signal,
        });
    }

    /**
     * Open the postgres connection on demand. Reads
     * `core.postgresPassword` from the config service only when first
     * called, so commands that don't touch the bus don't trigger
     * config validation. Public so daemon-owned host services
     * (cron scheduler, future approval gate, etc.) can share the same
     * pool plugins already use.
     */
    async ensureConnection(): Promise<PostgresConnection> {
        if (this.connection) {
            return this.connection;
        }
        const password = this.config.getString("core.postgresPassword");
        const postgres = new PostgresContainer({
            dataPath: this.boot.dataDir,
            portFilePath: this.boot.postgresPortFile,
            password,
        });
        this.connection = postgres.getConnection();
        return this.connection;
    }

    /**
     * The `setup` / `cleanup` hooks of a plugin's root command. citty runs
     * them around whatever the invocation reaches below the root — a
     * top-level command, its `main` or a nested subcommand such as
     * `familiar ms365 mail probe-sent` — so every plugin command gets:
     *  - every plugin's `prepare(ctx)` once before the command body
     *    (matches the daemon-start invariant: any plugin can call into any
     *    other plugin's library without depending on `start` order);
     *  - a failure with the recorded error when its own plugin's
     *    `prepare` threw (other plugins' failures don't affect it);
     *  - an open secret store when the plugin declares secrets;
     *  - the changed secrets reported to a running daemon, and the
     *    postgres connection closed afterwards. Without the close, the
     *    pool keeps the event loop alive and the CLI process hangs.
     *
     * @param pluginId The plugin that contributes the commands.
     * @returns The hooks for {@link pluginRoot}.
     */
    private commandLifecycle(pluginId: string): PluginCommandLifecycle {
        let stopWatcher: (() => void) | undefined;
        return {
            setup: async () => {
                this.prepareAll();
                // prepareAll() isolates plugin failures; this plugin's own
                // commands must still fail loudly when its prepare threw.
                const failure = this.failedPlugins.get(pluginId);
                if (failure !== undefined) {
                    await this.close();
                    throw failure.error;
                }
                this.isCollectingChangedSecrets = true;
                await this.openSecretsForCommand(pluginId);
                stopWatcher = this.startDaemonPidfileWatcher();
            },
            cleanup: async () => {
                stopWatcher?.();
                stopWatcher = undefined;
                await this.reportChangedSecrets();
                await this.close();
            },
        };
    }

    /**
     * Give a plugin's one-shot CLI command a usable `ctx.secrets` when the
     * plugin declares secrets (see {@link openSecretsForCli}). A failure is
     * logged; `ctx.secrets` then throws `SecretsLockedError` at the first
     * access, which names the fix.
     *
     * @param pluginId The plugin whose command runs.
     */
    private async openSecretsForCommand(pluginId: string): Promise<void> {
        const plugin = this.plugins.find((candidate) => candidate.id === pluginId);
        if ((plugin?.host?.secrets ?? []).length === 0) {
            return;
        }
        try {
            await this.openSecretsForCli();
        } catch (error) {
            this.log.warn(
                `secret store not available for "${pluginId}" commands: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    /**
     * Open this CLI process's secret store, for a core command that calls
     * plugin code reading secrets (e.g. `familiar storage list` asking the
     * storage providers): reach postgres (the daemon's, or one this command
     * starts and stops itself, see {@link openCliDatabase}) and unlock the
     * vault the way the CLI does — on a terminal asking for the passphrase
     * when no non-interactive method works. Released by
     * {@link closeConnection} / {@link close}.
     *
     * @throws Error when the store stays locked or postgres can't be reached.
     */
    async openSecretsForCli(): Promise<void> {
        if (this.commandDatabase === undefined) {
            this.commandDatabase = await openCliDatabase(
                this.boot,
                this.config.getString("core.postgresPassword"),
            );
        }
        await ensureCliUnlocked(this.secretStore);
    }

    /**
     * Tell a running daemon about secrets this command changed (e.g. a
     * `login` that stored a token), so it restarts the plugins declaring
     * them — the same path as `familiar secrets set`. Failures are logged.
     */
    private async reportChangedSecrets(): Promise<void> {
        const names = [...this.changedSecrets];
        this.changedSecrets.clear();
        if (names.length === 0 || inspectPidFile(this.boot.pidFile).kind !== "alive") {
            return;
        }
        try {
            const report = await requestDaemonReload(this.boot, names);
            if (report !== null && report.errors.length > 0) {
                this.log.warn(
                    `the running daemon did not apply the changed secrets (${names.join(", ")}): ${report.errors.join("; ")}`,
                );
            }
        } catch (error) {
            this.log.warn(
                `could not tell the running daemon about the changed secrets (${names.join(", ")}): ${error instanceof Error ? error.message : String(error)} — run "familiar config reload"`,
            );
        }
    }

    /**
     * Start a poller that aborts {@link daemonDownController} the
     * moment the daemon's pidfile becomes vacant/stale/malformed.
     * Returns a stop function the caller must invoke from `finally`.
     *
     * Used by {@link commandLifecycle} so every plugin one-shot CLI command
     * gets `ctx.daemonDownSignal` wired to actual daemon liveness for
     * the duration of the invocation. Pure-CLI scenario: the daemon
     * isn't running at all when the command starts, so the very first
     * check aborts the signal — which is the correct behavior for
     * commands that needed the daemon (they observe `aborted`
     * synchronously on `ctx.daemonDownSignal`); commands that don't
     * care simply ignore the signal.
     *
     * The interval is `unref()`'d so it can't keep the event loop
     * alive past `original.run` returning — non-waiting one-shots
     * still exit promptly.
     */
    private startDaemonPidfileWatcher(): () => void {
        const check = () => {
            if (this.daemonDownController.signal.aborted) {
                return;
            }
            if (inspectPidFile(this.boot.pidFile).kind !== "alive") {
                this.daemonDownController.abort("daemon-stopped");
            }
        };
        check();
        const handle = setInterval(check, DAEMON_PIDFILE_POLL_MS);
        handle.unref();
        return () => {
            clearInterval(handle);
        };
    }
}

/** Hooks run around every invocation of a plugin's commands, see `PluginHost.commandLifecycle`. */
interface PluginCommandLifecycle {
    readonly setup: () => Promise<void>;
    readonly cleanup: () => Promise<void>;
}

/**
 * Wrap a plugin's commands in a parent command keyed by the plugin's
 * id, so they appear under `familiar <plugin-id> ...` in the CLI tree.
 * The root's `setup` / `cleanup` carry the lifecycle, so it covers
 * nested subcommands at any depth.
 *
 * When `main` is provided, its `args` and `run` are lifted onto the
 * root so `familiar <plugin-id>` (no subcommand) executes that command
 * directly. Subcommands continue to work alongside it.
 *
 * @param id The plugin id.
 * @param cmds The plugin's commands.
 * @param lifecycle Hooks around every invocation.
 * @param main The plugin's root command, if any.
 * @returns The root command.
 * @throws Error on a command without static `meta.name` or a duplicate name.
 */
function pluginRoot(
    id: string,
    cmds: readonly AnyCommandDef[],
    lifecycle: PluginCommandLifecycle,
    main?: AnyCommandDef,
): AnyCommandDef {
    const subCommands: Record<string, AnyCommandDef> = {};
    for (const cmd of cmds) {
        const meta = cmd.meta;
        if (!meta || typeof meta !== "object") {
            throw new Error(`Plugin "${id}" contributed a command with non-static meta`);
        }
        const name = (meta as { name?: string }).name;
        if (!name) {
            throw new Error(`Plugin "${id}" contributed a command without meta.name`);
        }
        if (subCommands[name]) {
            throw new Error(`Plugin "${id}" contributed two commands named "${name}"`);
        }
        subCommands[name] = cmd;
    }
    return defineCommand({
        meta: { name: id, description: `Commands provided by the ${id} plugin` },
        args: main?.args,
        run: main?.run,
        subCommands,
        setup: lifecycle.setup,
        cleanup: lifecycle.cleanup,
    });
}

/**
 * Wrap a disabled plugin's tool so it stays visible to the agent but
 * every call fails with the reason the plugin was disabled.
 *
 * @param pluginId The disabled plugin's id (named in the error).
 * @param tool The tool as the plugin declared it.
 * @param failure The recorded lifecycle failure.
 * @returns A tool with the same name, schema, groups and level whose
 *   `execute` always rejects.
 */
function disabledPluginTool(
    pluginId: string,
    tool: PluginTool,
    failure: PluginFailure,
): PluginTool {
    return {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        groups: tool.groups,
        level: tool.level,
        execute: async () => {
            throw new Error(
                `plugin "${pluginId}" failed in ${failure.phase} (${failure.error.message}); ` +
                    "fix the cause, then reload the config (config_reload) or restart the daemon",
            );
        },
    };
}

/**
 * @param plugin A loaded plugin.
 * @returns The first malformed `host.secrets` pattern, or `undefined`.
 */
function findInvalidSecretPattern(plugin: PluginManifest): string | undefined {
    return plugin.host?.secrets?.find((pattern) => !isValidSecretPattern(pattern));
}
