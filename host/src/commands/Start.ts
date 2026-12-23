import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createInterface } from "node:readline";
import {
    BannerBus,
    type ConfigService,
    createLogger,
    DEFAULT_WRITABLE_PATHS,
    EventBus,
    ensureNetwork,
    FileReadBus,
    ISOLATED_NETWORK_NAME,
    jsonStdoutStream,
    type Logger,
    type LogStream,
    prettyStdoutStream,
    ScheduledSubagentBus,
    SHARED_NETWORK_NAME,
    ToolCallBus,
} from "@getfamiliar/shared";
import { defineCommand } from "citty";
import { ApprovalGateway } from "../approvals/ApprovalGateway.js";
import type { Bootstrap } from "../Bootstrap.js";
import { bootstrap, isDevMode } from "../Bootstrap.js";
import { Bastion } from "../bastion/Bastion.js";
import {
    generateBastionToken,
    removeBastionTokenFile,
    writeBastionTokenFile,
} from "../bastion/BastionToken.js";
import { ModelMetadataGateway } from "../bastion/ModelMetadataGateway.js";
import { PromptGateway } from "../bastion/PromptGateway.js";
import { buildProviders, ReverseProxy } from "../bastion/ReverseProxy.js";
import { ChatCompactor } from "../chat/ChatCompactor.js";
import { buildConfigTools } from "../config/ConfigTools.js";
import {
    AGENT_IMAGE_TAG,
    AgentContainer,
    DEFAULT_PYTHON_PACKAGES,
    ensureAgentImage,
    type LogSystemPromptMode,
} from "../container-bridge/AgentContainer.js";
import {
    BASTION_BRIDGE_HOST,
    BastionBridgeContainer,
    BRIDGE_IMAGE_TAG,
    ensureBridgeImage,
} from "../container-bridge/BastionBridgeContainer.js";
import {
    type AgentContainerComputedValues,
    buildAgentContainerConfig,
} from "../container-bridge/ContainerConfig.js";
import { ContainerConfigGateway } from "../container-bridge/ContainerConfigGateway.js";
import { ContainerToolsGateway } from "../container-bridge/ContainerToolsGateway.js";
import { ContainerToolsRegistry } from "../container-bridge/ContainerToolsRegistry.js";
import { ensurePluginImage } from "../container-bridge/PluginImages.js";
import { CronjobScheduler } from "../cron/CronjobScheduler.js";
import { DirectoryGc } from "../cron/DirectoryGc.js";
import { DEFAULT_FILE_READ_RETENTION_DAYS, FileReadsGc } from "../cron/FileReadsGc.js";
import { ModelMetadataRefresher } from "../cron/ModelMetadataRefresher.js";
import { ScheduledSubagentScheduler } from "../cron/ScheduledSubagentScheduler.js";
import {
    DEFAULT_SECRET_ACCESS_LOG_RETENTION_DAYS,
    SecretAccessLogGc,
} from "../cron/SecretAccessLogGc.js";
import { ToolCallsGc } from "../cron/ToolCallsGc.js";
import { PostgresContainer } from "../db/PostgresContainer.js";
import { McpCommandRunner } from "../mcp/McpCommandRunner.js";
import { McpGateway } from "../mcp/McpGateway.js";
import { McpRegistry } from "../mcp/McpRegistry.js";
import { listToolsFor } from "../mcp/McpToolListing.js";
import { defaultProviderError } from "../models/InferenceKeys.js";
import {
    type ResolvedProvider,
    validateConfiguredProviders,
} from "../models/ProviderResolution.js";
import { HostContextImpl } from "../plugins/HostContextImpl.js";
import { PluginHost } from "../plugins/PluginHost.js";
import { loadPlugins } from "../plugins/PluginLoader.js";
import { PluginPackages } from "../plugins/PluginPackages.js";
import { PluginToolsGateway } from "../plugins/ToolsGateway.js";
import { PluginToolsRegistry } from "../plugins/ToolsRegistry.js";
import { DaemonReloader, renderReloadReport } from "../reload/DaemonReloader.js";
import { ReloadGateway } from "../reload/ReloadGateway.js";
import { SecretInputGateway } from "../secret-input/SecretInputGateway.js";
import { buildSecretInputTools } from "../secret-input/SecretInputTools.js";
import { BUILTIN_SECRET_PROVIDER_ID } from "../secrets/BuiltinSecretProvider.js";
import { syncRecoveryKeyBanner } from "../secrets/RecoveryKeyBanner.js";
import { hostSecrets, readOptionalSecret, readProviderId } from "../secrets/SecretStore.js";
import {
    generateSecretsAdminToken,
    removeSecretsAdminTokenFile,
    SecretsGateway,
    writeSecretsAdminTokenFile,
} from "../secrets/SecretsGateway.js";
import type { SecretVault } from "../secrets/SecretVault.js";
import { lintStorageStatic } from "../storage/StorageConfig.js";
import { lintOrThrow } from "../utils/ConfigLinter.js";
import { HostConfigService } from "../utils/ConfigService.js";
import { rollingFileStream } from "../utils/LogRetentionTools.js";
import { WorkspaceWatcher } from "../utils/WorkspaceWatcher.js";
import { PostgresWebSessionStore } from "../web/auth/WebSessionStore.js";
import { WebServer } from "../web/WebServer.js";
import { buildWebTools } from "../web/WebTools.js";
import { WorkspaceGit } from "../workspace/WorkspaceGit.js";
import {
    logWorkspaceSync,
    WorkspaceMergeCoordinator,
} from "../workspace/WorkspaceMergeCoordinator.js";
import { WorkspaceMergeQueue } from "../workspace/WorkspaceMergeQueue.js";
import { buildTemplateSources } from "../workspace/WorkspaceReference.js";
import { WorkspaceUpdater } from "../workspace/WorkspaceUpdater.js";
import { buildWorkspaceUpdateTools } from "../workspace/WorkspaceUpdateTools.js";
import { acquirePidFile, removePidFile } from "./pidfile.js";

/**
 * Hard upper bound on the SIGINT/SIGTERM drain. Combined with the
 * per-step belts (mcp child grace, file-sink close race), normal
 * shutdown is well under this; the deadline only fires when
 * something genuinely wedges. On expiry the daemon force-exits
 * with code 2 so the failure mode is visible to whoever invoked
 * `familiar stop`.
 */
const DRAINING_DEADLINE_MS = 15_000;

/** 24 hours in milliseconds — staleness window for the models.dev cache. */
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Retention of `tmp/scratch/` entries. Generous enough to inspect
 * post-mortem scratch contents (e.g. an email attachment that produced a
 * confusing handler outcome) without manual cleanup later.
 */
const SCRATCH_RETENTION_MS = ONE_DAY_MS;

/** Default for `inference.llmDebugRetentionDays` — days of `tmp/llm-debug/` captures kept. */
const LLM_DEBUG_RETENTION_DAYS = 10;

/**
 * `familiar start` — bring up the daemon: postgres, schema, agent container,
 * then idle waiting for SIGTERM/SIGINT to drain everything cleanly.
 *
 * Start order:   familiar-net + familiar-isolated → postgres → schema → bastion (LLM proxy + MCP gateway) → bastion bridge → agent
 * Stop order:    plugin host → agent → bastion bridge → bastion → postgres
 */
export const startCommand = defineCommand({
    meta: {
        name: "start",
        description: "Start the host daemon in the foreground.",
    },
    args: {
        verbose: {
            type: "boolean",
            alias: "v",
            description: "Enable debug-level logging.",
            default: false,
        },
    },
    async run({ args }) {
        // Undo steps for a boot that fails before the daemon is ready
        // (e.g. invalid provider config after Postgres already started),
        // run in reverse. Once the shutdown handler is installed it owns
        // the teardown.
        const bootCleanups: Array<() => Promise<void>> = [];
        try {
            const boot = bootstrap();
            const verbose = Boolean(args.verbose);
            const dev = isDevMode();
            // Dev mode raises the default log level so a `FAMILIAR_DEV=1
            // familiar start` produces debug output without also typing
            // `--verbose`. An explicit `--verbose` still wins (and in
            // production is the only way to get debug).
            const debugLogging = verbose || dev;

            // Lint first so a malformed config.yml fails with one clear
            // diagnostic instead of cascading per-call failures further
            // down the startup path. The bootstrap logger handles this
            // pre-config-load failure path; the daemon logger (with rolling
            // file sink) is built once we know logRetentionDays.
            const bootLog = createLogger({
                component: "host",
                level: debugLogging ? "debug" : "info",
                streams: [process.stdout.isTTY ? prettyStdoutStream() : jsonStdoutStream()],
            });
            lintOrThrow(boot.configFile, bootLog);

            // Single-instance enforcement: bail out *before* any
            // container is touched if a peer daemon already owns the
            // pidfile. Stale pidfiles (left over from a crash or a
            // `kill -9`) auto-recover. Done before the daemon logger
            // is built so the rolling file isn't opened in the bailing
            // process.
            acquirePidFile(boot.pidFile, bootLog);

            const config = new HostConfigService(boot.configFile);

            // Postgres password is needed host-side for the postgres container;
            // it also rides into the agent via the container config blob below.
            const postgresPassword = config.getString("core.postgresPassword");
            // Paths writable by non-privileged runs (and quoted in full by
            // the memory plugin). Accepts a bare string or a list; defaults
            // to the curated wiki plus the general-purpose files/ drop. These
            // are the *only* paths a non-privileged run may write. Resolved
            // host-side (with default) because the shell entrypoint reads it as
            // the discrete `CORE_WRITABLE_PATHS` env var; the same value also
            // rides in the container config blob for the container's fs gate.
            const writablePaths = config.getStringList(
                "core.writablePaths",
                DEFAULT_WRITABLE_PATHS,
            );
            // Touch the chat-channel default so a missing value fails the
            // daemon now rather than at first chat event.
            config.getString("core.defaultChatChannel");
            const log = await buildDaemonLogger(boot, config, debugLogging);

            ensureDirs(boot);

            // One parse of mcp.yml shared by the gateway (transports) and
            // the host-side PluginMcpService (plugin lookups). Fails fast
            // here if the file is malformed.
            const mcpRegistry = new McpRegistry(boot.mcpConfigFile, log);

            const loadedPlugins = await loadPlugins(boot, log);
            const pluginHost = new PluginHost(
                boot,
                log,
                loadedPlugins.map((loaded) => loaded.manifest),
                config,
                mcpRegistry,
            );
            const pluginPackages = new PluginPackages(boot, loadedPlugins, () =>
                pluginHost.activePlugins.map((plugin) => plugin.id),
            );

            // Postgres and the secret store come first. Everything else — the
            // workspace sync, plugins, inference, the agent container, the
            // webserver — waits until the store is unlocked: in mode `reboot`
            // that needs `familiar secrets unlock` after every system restart.
            await ensureNetwork(SHARED_NETWORK_NAME);
            log.info(`ensured network '${SHARED_NETWORK_NAME}'`);

            // Egress-less network the locked-down agent joins. Postgres is
            // dual-homed onto it and the bastion bridge straddles it, so the
            // agent reaches both by name but has no route to the internet.
            await ensureNetwork(ISOLATED_NETWORK_NAME, { internal: true });
            log.info(`ensured internal network '${ISOLATED_NETWORK_NAME}'`);

            const postgres = new PostgresContainer({
                dataPath: boot.dataDir,
                portFilePath: boot.postgresPortFile,
                password: postgresPassword,
            });
            const postgresPort = await postgres.start();
            log.info(`postgres ready on 127.0.0.1:${postgresPort}`);
            bootCleanups.push(async () => {
                await safeStop(log, "postgres", () => postgres.stop());
                removePidFile(boot.pidFile);
            });
            bootCleanups.push(() => pluginHost.closeConnection());

            const schemaConnection = postgres.getConnection();
            try {
                const bus = new EventBus(schemaConnection);
                await bus.installSchema();
                log.info("bus-state schema installed");
                // Orphan recovery (agentruns left in running/waiting,
                // events left in running) is owned by the container's
                // AgentrunScheduler — see container/src/recovery/AgentrunRecovery.ts.
                // It runs before the first scheduling pass, so the host
                // doesn't need to pre-clean.
            } finally {
                await schemaConnection.close();
            }

            const secretStore = pluginHost.secretStore;
            assertSupportedSecretProvider(config);

            // Shared secret every bastion caller must present. Written to
            // `tmp/.bastion-token` so host-side CLI commands can reach the
            // live bastion; the agent receives it via its passed config.
            const bastionToken = generateBastionToken();
            writeBastionTokenFile(boot, bastionToken);
            // Second token, only for the secrets gateway: never passed to the
            // agent container, so the agent can't reach the unlock endpoint.
            const secretsAdminToken = generateSecretsAdminToken();
            writeSecretsAdminTokenFile(boot.secretsAdminTokenFile, secretsAdminToken);

            // The bastion starts with only the secrets gateway, so a locked
            // store can be unlocked from the CLI; the other gateways join
            // once it is unlocked.
            const bastion = new Bastion({
                log: log.child({ component: "bastion" }),
                token: bastionToken,
                modules: [
                    new SecretsGateway({
                        vault: secretStore.vault,
                        adminToken: secretsAdminToken,
                        log: log.child({ component: "secrets-gateway" }),
                    }),
                ],
            });
            await bastion.start();
            log.info(`bastion server started on port ${bastion.listenPort}`);
            bootCleanups.push(async () => {
                await safeStop(log, "bastion", () => bastion.stop());
                removeBastionTokenFile(boot);
                removeSecretsAdminTokenFile(boot.secretsAdminTokenFile);
            });

            if (!(await secretStore.vault.open())) {
                log.warn(
                    `secret store locked (${secretStore.vault.lockedReason()}) — waiting before starting plugins, inference and the agent`,
                );
                await waitForUnlock(secretStore.vault, log, async () => {
                    await safeStop(log, "bastion", () => bastion.stop());
                    await safeStop(log, "postgres connection", () => pluginHost.closeConnection());
                    removeBastionTokenFile(boot);
                    removeSecretsAdminTokenFile(boot.secretsAdminTokenFile);
                    await safeStop(log, "postgres", () => postgres.stop());
                    removePidFile(boot.pidFile);
                });
            }
            const secretStatus = await secretStore.vault.status();
            log.info(
                `secret store unlocked (mode ${secretStatus.mode}, method ${secretStatus.method ?? "none"}, ${secretStatus.secretCount} secrets, ${secretStatus.recoveryKeyCount} recovery keys)`,
            );
            if (
                await syncRecoveryKeyBanner(
                    new BannerBus(await pluginHost.ensureConnection()),
                    secretStatus.recoveryKeyCount,
                )
            ) {
                log.warn(
                    'secret store has no recovery key — run "familiar secrets recovery-key add"',
                );
            }
            // Bring the workspace in step with the core and plugin templates:
            // seed new files, fast-forward files nobody customized, collect the
            // rest for one agent run per file / update note (the merge coordinator below,
            // once the bus is up). `core.autoUpdate: false` skips all of it —
            // for a machine whose workspace is maintained elsewhere (e.g.
            // synced in from another familiar via Syncthing).
            const workspaceGit = new WorkspaceGit(boot.workspaceDir);
            const workspaceUpdater = new WorkspaceUpdater({
                workspaceDir: boot.workspaceDir,
                baseDir: boot.workspaceBaseDir,
                sources: () => buildTemplateSources(boot, pluginHost.activePlugins),
                git: workspaceGit,
            });
            const isWorkspaceAutoUpdateEnabled = config.getBool("core.autoUpdate", true);
            const workspaceSyncReport = isWorkspaceAutoUpdateEnabled
                ? await workspaceUpdater.sync(boot.version)
                : null;
            // Settles what a sync left open, one agent run per file / note, in
            // the background; starts once events can be emitted (below).
            const workspaceMergeQueue = new WorkspaceMergeQueue();
            if (workspaceSyncReport === null) {
                log.info(
                    "workspace update: skipped because core.autoUpdate is false (no seeding, no template updates, no git commits)",
                );
            } else {
                logWorkspaceSync(log, workspaceSyncReport);
                workspaceMergeQueue.enqueue(workspaceSyncReport);
            }

            // Sync plugin init runs before any `start(ctx)` so cross-
            // plugin module state (e.g. transcribe-whisper's API key) is
            // visible to siblings the moment they begin serving.
            pluginHost.prepareAll();

            // Storage mounts: the schema checks already ran in `lintOrThrow`;
            // the plugin-aware ones (does `plugin:` name a registered storage
            // provider?) need the providers registered during `prepare`.
            // Online checks (logins, drives) deliberately don't run here so
            // one expired login can't block the daemon.
            const storageErrors = lintStorageStatic(config.getValue("storage"), {
                knownPlugins: pluginHost.storageProviders.pluginIds(),
            }).filter((f) => f.severity === "error");
            if (storageErrors.length > 0) {
                throw new Error(
                    `storage config invalid (run \`familiar storage lint\`):\n  - ${storageErrors.map((f) => (f.alias ? `${f.alias}: ${f.message}` : f.message)).join("\n  - ")}`,
                );
            }

            // Resolve every configured provider against the models.dev
            // catalogue + plugin descriptors. Refresh the catalogue first so
            // resolution sees a current copy (no-op when fresh). Validate up
            // front and fail fast with one clear diagnostic, then build the
            // reverse-proxy provider table and the container's provider→npm
            // map from the resolved set. A config reload re-runs the same
            // resolution (see `applyInference` below).
            await pluginHost.modelMetadata.refreshIfStale(ONE_DAY_MS);
            const providerKeys = await pluginHost.listInferenceProviders();
            const providerErrors = await validateConfiguredProviders(providerKeys, (key) =>
                pluginHost.modelMetadata.lookupProvider(key),
            );
            const defaultProviderProblem = defaultProviderError(
                config.getString("inference.defaultProvider"),
                providerKeys,
            );
            if (defaultProviderProblem !== null) {
                providerErrors.push(defaultProviderProblem);
            }
            if (providerErrors.length > 0) {
                throw new Error(
                    `inference provider config invalid:\n  - ${providerErrors.join("\n  - ")}`,
                );
            }
            let inference = await resolveInference(pluginHost);

            const reverseProxy = new ReverseProxy({
                providers: inference.providers,
                log: log.child({ component: "reverse-proxy" }),
                captureModelHttpRequestBodies: config.getBool(
                    "inference.captureModelHttpRequestBodies",
                    false,
                ),
                captureDir: boot.llmDebugDir,
            });
            const mcpGateway = new McpGateway({
                registry: mcpRegistry,
                mcpLogsDir: boot.mcpLogsDir,
                logRetentionDays: config.getNumber("core.logRetentionDays", 7),
                tmpDir: boot.tmpDir,
                scratchDir: boot.scratchDir,
                hostUid: boot.hostUid,
                hostGid: boot.hostGid,
                boot,
                log: log.child({ component: "mcp-gateway" }),
                readSecret: (name) => readOptionalSecret(hostSecrets(secretStore, "mcp"), name),
            });
            const pluginToolsRegistry = new PluginToolsRegistry(
                mcpRegistry,
                log.child({ component: "plugin-tools" }),
            );
            pluginHost.setToolsRegistry(pluginToolsRegistry);
            const pluginToolsGateway = new PluginToolsGateway({
                registry: pluginToolsRegistry,
                ensureConnection: () => pluginHost.ensureConnection(),
                log: log.child({ component: "plugin-tools-gateway" }),
                workspaceDir: boot.workspaceDir,
            });
            // The agent container reports its built-in tool catalog here on
            // startup; the registry backs the `tools list` CLI.
            const containerToolsRegistry = new ContainerToolsRegistry();
            const containerToolsGateway = new ContainerToolsGateway({
                registry: containerToolsRegistry,
                log: log.child({ component: "container-tools-gateway" }),
            });
            const promptGateway = new PromptGateway({
                appenders: pluginHost.promptAppenders,
                placeholders: pluginHost.promptPlaceholders,
                ensureConnection: () => pluginHost.ensureConnection(),
                log: log.child({ component: "prompt-gateway" }),
            });
            const modelMetadataGateway = new ModelMetadataGateway({
                service: pluginHost.modelMetadata,
                log: log.child({ component: "model-metadata-gateway" }),
            });
            // Set once the bridge sidecar is up (see below); the container
            // config is built only after that.
            let agentBastionUrl = "";
            // Python packages baked into the agent image's venv for the bash
            // tool (the container is offline; nothing can be added at runtime).
            // Resolved host-side (with default) because the SAME list is the
            // image build-arg; it also rides in the container config blob so the
            // bash tool's help section can name the installed packages.
            const pythonPackages = config.getStringList("python.packages", DEFAULT_PYTHON_PACKAGES);

            // Everything the container's Node code reads is collected into one
            // flat map (the container reads it back through `PassedConfig`): at
            // start via the FAMILIAR_CONTAINER_CONFIG env var, after a config
            // reload via the bastion's `/container-config/` endpoint, which the
            // container checks once per agentrun.
            const buildContainerConfigValues = (): Record<string, unknown> => {
                const computed: AgentContainerComputedValues = {
                    bastionUrl: agentBastionUrl,
                    bastionToken,
                    providerNpmPackages: inference.providerNpmPackages,
                    logLevel: debugLogging ? "debug" : "info",
                    logSystemPrompt: resolveLogSystemPromptMode(config, dev),
                    captureRawStepResultToDatabase:
                        config.getBool("inference.captureRawStepResultToDatabase", undefined) ??
                        dev,
                    writablePaths,
                    pythonPackages,
                };
                return buildAgentContainerConfig(config, computed).toValues();
            };
            const containerConfigGateway = new ContainerConfigGateway({
                log: log.child({ component: "container-config-gateway" }),
            });

            // User-facing web UI; started after the plugin daemons, applied
            // on reload when a `webserver.*` key changed.
            const webSessions = new PostgresWebSessionStore(() => pluginHost.ensureConnection());
            const webServer = new WebServer({
                config,
                log: log.child({ component: "webserver" }),
                trustedProxies: pluginHost.trustedProxies,
                sessions: webSessions,
                webUis: pluginHost.webUis,
                webPlugins: pluginHost.webPlugins,
                readSecret: (name) =>
                    readOptionalSecret(hostSecrets(secretStore, "webserver"), name),
            });

            // Applies config.yml / mcp.yml edits to the running daemon
            // (agent tool `config_reload`, `familiar config reload`).
            const reloader = new DaemonReloader({
                configFile: boot.configFile,
                mcpConfigFile: boot.mcpConfigFile,
                config,
                pluginHost,
                pluginPackages,
                syncPluginWorkspace: async (pluginId) => {
                    if (!isWorkspaceAutoUpdateEnabled) {
                        const warning = `workspace files of plugin "${pluginId}" were not added because core.autoUpdate is false`;
                        log.info(warning);
                        return warning;
                    }
                    const report = await workspaceUpdater.sync(boot.version, {
                        onlySource: pluginId,
                    });
                    logWorkspaceSync(log, report);
                    workspaceMergeQueue.enqueue(report);
                    return null;
                },
                toolsRegistry: pluginToolsRegistry,
                mcpRegistry,
                mcpGateway,
                applyInference: async () => {
                    inference = await resolveInference(pluginHost);
                    reverseProxy.applySettings({
                        providers: inference.providers,
                        captureModelHttpRequestBodies: config.getBool(
                            "inference.captureModelHttpRequestBodies",
                            false,
                        ),
                    });
                },
                applyWebServer: () => webServer.reload(),
                publishContainerConfig: async () => {
                    containerConfigGateway.publish(buildContainerConfigValues());
                },
                log: log.child({ component: "config-reload" }),
            });
            const reloadGateway = new ReloadGateway({
                reloader,
                log: log.child({ component: "reload-gateway" }),
            });

            const approvalGateway = new ApprovalGateway({
                service: pluginHost.approvals,
                log: log.child({ component: "approval-gateway" }),
            });

            // Secret input (`ask_secret`): values entered in this daemon's
            // chats (or handed in by `familiar cli-chat` through the admin-
            // token gateway) are written here and applied like
            // `familiar secrets set`.
            pluginHost.secretInput.attachDaemon(async (secretName) =>
                renderReloadReport(await reloader.reload({ changedSecrets: [secretName] })),
            );
            const secretInputGateway = new SecretInputGateway({
                service: pluginHost.secretInput,
                adminToken: secretsAdminToken,
                log: log.child({ component: "secret-input-gateway" }),
            });

            for (const module of [
                reverseProxy,
                mcpGateway,
                pluginToolsGateway,
                approvalGateway,
                secretInputGateway,
                containerToolsGateway,
                promptGateway,
                modelMetadataGateway,
                containerConfigGateway,
                reloadGateway,
            ]) {
                await bastion.addModule(module);
            }
            log.info(`bastion gateways started; the bridge sidecar forwards to ${bastion.url}`);

            // With the bastion live, point plugin MCP calls at the actual
            // loopback URL. Calling before `bastion.start()` would throw
            // (the port isn't bound yet); calling after — but before any
            // plugin daemon runs — guarantees first-call connects succeed.
            pluginHost.setBastionEndpoint(bastion.loopbackUrl, bastion.token);

            // The locked-down agent has no route to the host, so it can't
            // dial the bastion at `host.docker.internal` directly. Start the
            // socat bridge sidecar — on `familiar-net` it reaches the host
            // bastion, on `familiar-isolated` it serves the agent — and point
            // the agent's `BASTION_URL` at it.
            await ensureBridgeImage(boot, log);
            const bridge = new BastionBridgeContainer({
                imageName: BRIDGE_IMAGE_TAG,
                bastionPort: bastion.listenPort,
            });
            await bridge.start();
            agentBastionUrl = `http://${BASTION_BRIDGE_HOST}:${bastion.listenPort}`;
            log.info(`bastion bridge started; agent will dial ${agentBastionUrl}`);

            await ensureAgentImage(boot, log, pythonPackages);

            const containerConfigValues = buildContainerConfigValues();
            containerConfigGateway.publish(containerConfigValues);
            const container = new AgentContainer({
                imageName: AGENT_IMAGE_TAG,
                workspacePath: boot.workspaceDir,
                containerSrcPath: boot.containerSrcDir,
                sharedBuildPath: boot.sharedBuildDir,
                mountSource: boot.imageMode === "build",
                scratchPath: boot.scratchDir,
                containerConfigJson: JSON.stringify(containerConfigValues),
                writablePaths,
                hostUid: boot.hostUid,
                hostGid: boot.hostGid,
            });

            await container.start();
            log.info(
                { running: container.isRunning, container: "familiar-agent" },
                "agent container started",
            );

            const containerLogStream = streamContainerLogs(log, "familiar-agent");

            // The workspace watcher must exist before plugin daemons start
            // because plugins reach it via `ctx.workspace.onMarkdownFileUpdate(...)`
            // (or `listMarkdownFiles`) from inside their `start(ctx)` hook.
            // Starting the watcher first also means subscriptions land after the
            // initial scan settles, so they only fire on actual changes (no
            // initial-replay flood).
            const workspaceWatcher = new WorkspaceWatcher({
                workspaceDir: boot.workspaceDir,
                log: log.child({ component: "workspace-watcher" }),
            });
            await workspaceWatcher.start();
            pluginHost.setWorkspaceWatcher(workspaceWatcher);

            const mcpCommandRunner = new McpCommandRunner();
            await pluginHost.startDaemons([
                ...buildConfigTools({
                    configFile: boot.configFile,
                    mcpConfigFile: boot.mcpConfigFile,
                    config,
                    mcpRegistry,
                    listMcpTools: (id) => listToolsFor(pluginHost.mcp, id),
                    reloader,
                    isPluginToolGroup: (id) => pluginToolsRegistry.hasPlugin(id),
                    boot,
                    log: log.child({ component: "config-tools" }),
                    mcpCommandRunner,
                    readSecret: (name) => readOptionalSecret(hostSecrets(secretStore, "mcp"), name),
                }),
                ...buildWebTools({
                    config,
                    sessions: webSessions,
                    proxies: pluginHost.trustedProxies,
                }),
                ...buildSecretInputTools({ service: pluginHost.secretInput }),
                ...buildWorkspaceUpdateTools({
                    updater: workspaceUpdater,
                    isAutoUpdateEnabled: () => config.getBool("core.autoUpdate", true),
                }),
            ]);
            log.info("plugin daemons started");
            // Approval channels are registered now: expire what ran out
            // while the daemon was down and deliver what is still queued.
            pluginHost.approvals.start();
            pluginHost.secretInput.start();

            // Optional: a bind failure (port in use, privileged port) is
            // logged and the daemon keeps running; fix webserver.* and run
            // `familiar config reload` to retry.
            try {
                await webServer.start();
            } catch (err) {
                log.error(err instanceof Error ? err.message : String(err));
            }

            // Cron-fired events go through HostContextImpl, not raw
            // EventBus.add. The host-side ctx.events.emit path is where
            // core.defaultChatChannel is stamped onto preferredChatChannelId
            // for events that don't carry one. Without that stamping, any
            // chat message the agent produces in response (send_chat) ends
            // up on an empty channel and no chat plugin claims it.
            const cronCtx = new HostContextImpl({
                pluginId: "core",
                ensureConnection: () => pluginHost.ensureConnection(),
                config,
                log: log.child({ component: "cron-scheduler" }),
                dataDir: boot.dataDir,
                workspaceDir: boot.workspaceDir,
                tmpDir: boot.tmpDir,
                homeDir: boot.homeDir,
                scratchDir: boot.scratchDir,
                pidFile: boot.pidFile,
                mcp: pluginHost.mcp,
                calendar: pluginHost.calendar,
                mail: pluginHost.mail,
                storage: pluginHost.storageProviders,
                approvals: pluginHost.approvals,
                approvalChannels: pluginHost.approvalChannels,
                secretInput: pluginHost.secretInput,
                secretInputChannels: pluginHost.secretInputChannels,
                secretInputDaemon: pluginHost.secretInputDaemon,
                secretBroker: pluginHost.secretStore.broker,
                secretProviders: pluginHost.secretStore.providers,
                secretPatterns: [],
                devMode: dev,
                mailStyleStore: pluginHost.mailStyle,
                promptAppenderRegistry: pluginHost.promptAppenders,
                promptPlaceholderRegistry: pluginHost.promptPlaceholders,
                trustedProxyRegistry: pluginHost.trustedProxies,
                webMenuRegistry: pluginHost.webMenu,
                webPluginRegistry: pluginHost.webPlugins,
                resolveProvider: (key) => pluginHost.resolveProvider(key),
                languageModel: (modelRef) => pluginHost.languageModel(modelRef),
                ensureImage: (spec) =>
                    ensurePluginImage(boot, spec, log.child({ component: "cron-scheduler" })),
                workspaceWatcher,
                // Daemon-internal context: the daemon owns its own shutdown,
                // so there's no "other daemon" to watch. A fresh, never-
                // aborted signal keeps the {@link HostContext} contract
                // (signal always present) without spuriously firing.
                daemonDownSignal: new AbortController().signal,
            });
            // Settle what the sync left open, one agent run per file / note, in
            // the background: the daemon doesn't wait for the merges.
            const mergeBanners = new BannerBus(await pluginHost.ensureConnection());
            workspaceMergeQueue.start(
                (report) =>
                    new WorkspaceMergeCoordinator({
                        report,
                        updater: workspaceUpdater,
                        emit: (event) => cronCtx.events.emit(event),
                        banners: mergeBanners,
                        workspaceDir: boot.workspaceDir,
                        git: workspaceGit,
                        timezone: config.getString("core.timezone", "UTC"),
                        version: boot.version,
                        log: log.child({ component: "workspace-update" }),
                    }),
            );

            const cronScheduler = new CronjobScheduler({
                watcher: workspaceWatcher,
                emit: async (event) => {
                    const handle = await cronCtx.events.emit(event);
                    return { id: handle.id };
                },
                log: log.child({ component: "cron-scheduler" }),
                writablePathGlobs: writablePaths,
            });
            await cronScheduler.start();

            const chatCompactor = new ChatCompactor({
                connection: await pluginHost.ensureConnection(),
                host: cronCtx,
                workspaceDir: boot.workspaceDir,
                config,
                log: log.child({ component: "chat-compactor" }),
            });
            await chatCompactor.start();

            const scheduledSubagentConn = await pluginHost.ensureConnection();
            const scheduledSubagentBus = new ScheduledSubagentBus(
                scheduledSubagentConn,
                log.child({ component: "scheduled-subagent-bus" }),
            );
            const scheduledSubagentScheduler = new ScheduledSubagentScheduler({
                bus: scheduledSubagentBus,
                emit: async (event) => {
                    const handle = await cronCtx.events.emit(event);
                    return { id: handle.id };
                },
                log: log.child({ component: "scheduled-subagent-scheduler" }),
            });
            await scheduledSubagentScheduler.start();

            const scratchGc = new DirectoryGc({
                dir: boot.scratchDir,
                retentionMs: SCRATCH_RETENTION_MS,
                name: "scratch",
                log: log.child({ component: "scratch-gc" }),
            });
            scratchGc.start();

            // Runs whether or not capture is currently on, so dumps left over
            // from an earlier debug session age out too.
            const llmDebugGc = new DirectoryGc({
                dir: boot.llmDebugDir,
                retentionMs: () =>
                    config.getNumber("inference.llmDebugRetentionDays", LLM_DEBUG_RETENTION_DAYS) *
                    ONE_DAY_MS,
                name: "llm-debug",
                log: log.child({ component: "llm-debug-gc" }),
            });
            llmDebugGc.start();

            const toolCallsGc = new ToolCallsGc({
                toolCallBus: new ToolCallBus(await pluginHost.ensureConnection()),
                log: log.child({ component: "tool-calls-gc" }),
            });
            toolCallsGc.start();

            const fileReadsGc = new FileReadsGc({
                fileReadBus: new FileReadBus(await pluginHost.ensureConnection()),
                log: log.child({ component: "file-reads-gc" }),
                retentionDays: () =>
                    config.getNumber(
                        "core.fileReadRetentionDays",
                        DEFAULT_FILE_READ_RETENTION_DAYS,
                    ),
            });
            fileReadsGc.start();

            const secretAccessLogGc = new SecretAccessLogGc({
                db: secretStore.db,
                log: log.child({ component: "secret-access-log-gc" }),
                retentionDays: () =>
                    config.getNumber(
                        "secrets.accessLogRetentionDays",
                        DEFAULT_SECRET_ACCESS_LOG_RETENTION_DAYS,
                    ),
            });
            secretAccessLogGc.start();

            // The models.dev cache was already refreshed (refresh-if-stale)
            // before provider resolution above; keep it fresh daily from here.
            const modelMetadataRefresher = new ModelMetadataRefresher({
                service: pluginHost.modelMetadata,
                log: log.child({ component: "model-metadata-refresher" }),
            });
            modelMetadataRefresher.start();

            let shuttingDown = false;
            const shutdown = async (signal: string) => {
                if (shuttingDown) {
                    return;
                }
                shuttingDown = true;
                log.info(`draining (signal=${signal})`);

                const orderedSteps = async (): Promise<"done"> => {
                    // Remove the pidfile *first* so any long-running CLI
                    // (cli-chat, future REPLs) polling daemon liveness sees
                    // the daemon go away before postgres or the bastion are
                    // torn down. That lets the CLI react via
                    // `ctx.daemonDownSignal` and exit cleanly instead of
                    // hanging on a NOTIFY that will never come — or worse,
                    // flooding stderr with pg-pool reconnect errors as the
                    // postgres container disappears underneath it.
                    removePidFile(boot.pidFile);
                    scratchGc.stop();
                    llmDebugGc.stop();
                    toolCallsGc.stop();
                    fileReadsGc.stop();
                    secretAccessLogGc.stop();
                    modelMetadataRefresher.stop();
                    await safeStop(log, "scheduled-subagent scheduler", () =>
                        scheduledSubagentScheduler.stop(),
                    );
                    workspaceMergeQueue.stop();
                    pluginHost.approvals.stop();
                    pluginHost.secretInput.stop();
                    await safeStop(log, "chat compactor", () => chatCompactor.stop());
                    await safeStop(log, "cron scheduler", () => cronScheduler.stop());
                    await safeStop(log, "workspace watcher", () => workspaceWatcher.stop());
                    await safeStop(log, "mcp one-shot commands", () => mcpCommandRunner.stopAll());
                    await safeStop(log, "webserver", () => webServer.stop());
                    await safeStop(log, "plugin host", () => pluginHost.close());
                    await safeStop(log, "agent container", () => container.stop());
                    await safeStop(log, "bastion bridge", () => bridge.stop());
                    await safeStop(log, "bastion", () => bastion.stop());
                    removeBastionTokenFile(boot);
                    removeSecretsAdminTokenFile(boot.secretsAdminTokenFile);
                    await safeStop(log, "postgres", () => postgres.stop());
                    stopContainerLogStream(containerLogStream);
                    return "done";
                };

                // Last-resort shutdown deadline. Even with the per-
                // step belts inside each stop method, we never want a
                // future plugin or syscall to block the daemon
                // indefinitely on SIGINT — the operator's `familiar
                // stop` would silently wedge. After
                // {@link DRAINING_DEADLINE_MS} we force-exit with a
                // distinct code so the failure is visible.
                const deadline = new Promise<"timeout">((resolve) =>
                    setTimeout(() => resolve("timeout"), DRAINING_DEADLINE_MS),
                );
                const result = await Promise.race([orderedSteps(), deadline]);
                if (result === "timeout") {
                    log.error(
                        `draining timeout exceeded after ${DRAINING_DEADLINE_MS / 1000}s — forcing exit`,
                    );
                    process.exit(2);
                }
                // Terminal log line. If this isn't in the rolling file
                // after a `familiar stop`, the shutdown wedged somewhere
                // between SIGTERM and here — exactly the failure mode
                // the deadline above guards against, but the explicit
                // line makes it visible without having to count
                // upstream "stop error" entries.
                log.info("daemon stopped cleanly");
                process.exit(0);
            };

            process.on("SIGTERM", () => {
                void shutdown("SIGTERM");
            });
            process.on("SIGINT", () => {
                void shutdown("SIGINT");
            });

            // Defense in depth: if some future plugin or library code
            // throws an unhandled async rejection, log it and keep the
            // daemon alive. The HostContextImpl emit path also attaches
            // a per-call no-op `.catch`, but the safety net here covers
            // anything that slips past (e.g. a listener that throws
            // synchronously inside an async callback). uncaughtException
            // is treated as program-level corruption — log + initiate an
            // orderly shutdown so the operator's `familiar start` reports
            // the failure cleanly instead of dying mid-step.
            process.on("unhandledRejection", (reason) => {
                const err = reason instanceof Error ? reason : new Error(String(reason));
                log.error(
                    { err: err.message, stack: err.stack },
                    "unhandledRejection — keeping daemon alive",
                );
            });
            process.on("uncaughtException", (err) => {
                log.error(
                    { err: err.message, stack: err.stack },
                    "uncaughtException — initiating shutdown",
                );
                void shutdown("uncaughtException");
            });

            log.info(`daemon ready (pid=${process.pid})`);

            // Keep the event loop alive until a signal arrives. A no-op interval
            // is the simplest portable handle; signal handlers alone don't pin
            // the loop in Node.
            setInterval(() => {}, 60_000);

            await new Promise<void>(() => {});
        } catch (error) {
            for (const cleanup of bootCleanups.reverse()) {
                await cleanup().catch(() => {});
            }
            throw error;
        }
    },
});

/** Inference provider tables derived from the `inference/keys/*` secrets. */
interface ResolvedInference {
    /** Reverse-proxy table: provider id → upstream + auth. */
    readonly providers: ReturnType<typeof buildProviders>;
    /** Container table: provider id → npm package. */
    readonly providerNpmPackages: Readonly<Record<string, string>>;
}

/**
 * Resolve every provider with an `inference/keys/<id>` secret against the models.dev
 * catalogue + plugin descriptors and build the reverse-proxy and
 * container tables from it. Keys that don't resolve are skipped here;
 * the boot path and the reload validation report them up front.
 *
 * @param pluginHost Plugin host (provider resolution).
 * @returns Both provider tables.
 */
async function resolveInference(pluginHost: PluginHost): Promise<ResolvedInference> {
    const keys = await pluginHost.listInferenceProviders();
    const resolved = (await Promise.all(keys.map((key) => pluginHost.resolveProvider(key)))).filter(
        (p): p is ResolvedProvider => p !== undefined,
    );
    const providerNpmPackages: Record<string, string> = {};
    for (const provider of resolved) {
        providerNpmPackages[provider.key] = provider.npmPackage;
    }
    return { providers: buildProviders(resolved), providerNpmPackages };
}

/**
 * Build the daemon's root logger. Stdout is pretty-printed when
 * attached to a TTY, raw JSON otherwise. A second stream rolls
 * `data/logs/familiar.YYYYMMDD.<n>.log` daily; retention is read from
 * `core.logRetentionDays` and falls back to 7 when absent.
 */
async function buildDaemonLogger(
    boot: Bootstrap,
    config: ConfigService,
    verbose: boolean,
): Promise<Logger> {
    mkdirSync(boot.logsDir, { recursive: true });
    const retention = config.getNumber("core.logRetentionDays", 7);
    const streams: LogStream[] = [
        process.stdout.isTTY ? prettyStdoutStream() : jsonStdoutStream(),
        await rollingFileStream(boot.logsDir, "familiar", retention),
    ];
    return createLogger({
        component: "host",
        level: verbose ? "debug" : "info",
        streams,
    });
}

/**
 * Spawn `docker logs -f --tail 0` against the agent container and
 * funnel each stdout line back into the host logger. JSON lines (the
 * container's pino output) are reconstructed as structured records
 * with the `source: 'container'` tag so they merge naturally with
 * host records. Non-JSON lines (tsx-watch banner, runtime warnings)
 * pass through as plain `info` messages.
 */
function streamContainerLogs(log: Logger, container: string): ChildProcess {
    const proc = spawn("docker", ["logs", "-f", "--tail", "0", container], {
        stdio: ["ignore", "pipe", "pipe"],
    });
    const containerLog = log.child({ source: "container" });
    const handleLine = (line: string): void => {
        const trimmed = line.trim();
        if (trimmed.length === 0) {
            return;
        }
        if (trimmed.startsWith("{")) {
            try {
                forwardJson(containerLog, JSON.parse(trimmed));
                return;
            } catch {
                // Fall through to plain-text path on malformed JSON.
            }
        }
        containerLog.info(trimmed);
    };
    if (proc.stdout) {
        createInterface({ input: proc.stdout }).on("line", handleLine);
    }
    if (proc.stderr) {
        createInterface({ input: proc.stderr }).on("line", handleLine);
    }
    proc.on("error", (err) => {
        log.error(`docker logs stream error for ${container}: ${err.message}`);
    });
    return proc;
}

/**
 * Re-emit a parsed pino record from the container through the host
 * logger. Strips fields the host adds itself (`time`, `pid`,
 * `hostname`) and maps the numeric pino level back to a method name.
 */
function forwardJson(log: Logger, record: Record<string, unknown>): void {
    const { level, msg, time, pid, hostname, ...rest } = record;
    const methodName = pinoLevelToMethod(typeof level === "number" ? level : 30);
    void time;
    void pid;
    void hostname;
    const message = typeof msg === "string" ? msg : "";
    log[methodName](rest, message);
}

/** Convert a pino numeric level (10/20/30/40/50) to our Logger method. */
function pinoLevelToMethod(level: number): "debug" | "info" | "warn" | "error" {
    if (level >= 50) {
        return "error";
    }
    if (level >= 40) {
        return "warn";
    }
    if (level >= 30) {
        return "info";
    }
    return "debug";
}

/** Best-effort kill of the docker-logs follower during shutdown. */
function stopContainerLogStream(proc: ChildProcess): void {
    if (proc.exitCode === null && !proc.killed) {
        proc.kill("SIGTERM");
    }
}

/**
 * Run a stop step and log any error without aborting the rest of the
 * shutdown sequence. We want every component to get a chance to clean up.
 */
async function safeStop(log: Logger, label: string, stop: () => Promise<void>): Promise<void> {
    try {
        await stop();
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.error(`stop error in ${label}: ${message}`);
    }
}

/** Ensure all directories the daemon and agent container expect are present. */
function ensureDirs(boot: ReturnType<typeof bootstrap>): void {
    mkdirSync(boot.workspaceDir, { recursive: true });
    mkdirSync(boot.logsDir, { recursive: true });
    mkdirSync(boot.mcpLogsDir, { recursive: true });
    mkdirSync(boot.scratchDir, { recursive: true });
}

/**
 * Resolve `core.logSystemPrompt` (which may be a boolean or the
 * strings `"full"` / `"non-static"`) into the {@link LogSystemPromptMode}
 * the agent container actually consumes. When unset, defaults to
 * `"full"` in dev and `"off"` in prod. Malformed values would already
 * have been flagged by the lint pass, but the helper still falls back
 * to the default in that case rather than throwing — the daemon would
 * otherwise refuse to boot over an audit-only knob.
 */
function resolveLogSystemPromptMode(config: ConfigService, dev: boolean): LogSystemPromptMode {
    const asBool = config.getBool("core.logSystemPrompt", undefined);
    if (typeof asBool === "boolean") {
        return asBool ? "full" : "off";
    }
    const asStr = config.getString("core.logSystemPrompt", undefined);
    if (asStr === "full" || asStr === "non-static") {
        return asStr;
    }
    return dev ? "full" : "off";
}

/**
 * Fail fast on a `secrets.provider` other than the built-in store:
 * external providers come from plugins, which only start after the store
 * is unlocked — that bootstrap order isn't implemented yet.
 *
 * @throws Error when `secrets.provider` isn't `builtin`.
 */
function assertSupportedSecretProvider(config: ConfigService): void {
    const providerId = readProviderId(config);
    if (providerId !== BUILTIN_SECRET_PROVIDER_ID) {
        throw new Error(
            `secrets.provider "${providerId}" is not supported yet — only "${BUILTIN_SECRET_PROVIDER_ID}" works for now.`,
        );
    }
}

/**
 * Block the boot until the secret store is unlocked (through the secrets
 * gateway, i.e. `familiar secrets unlock`). SIGINT / SIGTERM while
 * waiting run `cleanup` and exit, since the regular shutdown handler
 * isn't installed yet.
 *
 * @param vault The daemon's vault.
 * @param log Logger.
 * @param cleanup Stops what already runs (bastion, postgres, files).
 */
async function waitForUnlock(
    vault: SecretVault,
    log: Logger,
    cleanup: () => Promise<void>,
): Promise<void> {
    const onSignal = (signal: string): void => {
        log.info(`stopping while the secret store is locked (signal=${signal})`);
        void cleanup().finally(() => {
            log.info("daemon stopped cleanly");
            process.exit(0);
        });
    };
    const onTerm = (): void => onSignal("SIGTERM");
    const onInt = (): void => onSignal("SIGINT");
    process.on("SIGTERM", onTerm);
    process.on("SIGINT", onInt);
    try {
        await vault.whenUnlocked();
    } finally {
        process.off("SIGTERM", onTerm);
        process.off("SIGINT", onInt);
    }
}
