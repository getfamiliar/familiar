import {
    AgentRunBus,
    BannerBus,
    ChatMessageBus,
    createLogger,
    EventBus,
    FileReadBus,
    InferenceEventBus,
    jsonStdoutStream,
    type LogLevel,
    POSTGRES_DB,
    POSTGRES_HOST,
    POSTGRES_PORT,
    POSTGRES_USER,
    PostgresConnection,
    ScheduledSubagentBus,
    StepResultBus,
    ToolCallBus,
} from "@getfamiliar/shared";
import {
    AgentrunScheduler,
    subscribeAgentrunsChanges,
    subscribeApprovalDecisions,
} from "./AgentrunScheduler.js";
import { AgentRunner } from "./agent-runner/AgentRunner.js";
import { ChatManager } from "./chat/ChatManager.js";
import { EventWatcher } from "./EventWatcher.js";
import { HandlerFile, handlerSerialKey } from "./HandlerFile.js";
import { ApprovalClient } from "./host-tools/ApprovalClient.js";
import { HostToolsClient } from "./host-tools/HostToolsClient.js";
import { reportContainerToolCatalog } from "./host-tools/ToolCatalogClient.js";
import { McpClientPool } from "./mcp/McpClientPool.js";
import { RealClock } from "./testing/MockClock.js";
import { ToolsFactory } from "./tools/ToolsFactory.js";
import { AgentrunRecovery } from "./utils/AgentrunRecovery.js";
import { PassedConfig, resolveTimezone } from "./utils/PassedConfig.js";
import { refreshPassedConfig } from "./utils/PassedConfigRefresh.js";

/**
 * Process-wide handler-header defaults. A handler can override any of
 * these in its YAML frontmatter; values left undeclared fall through
 * to these defaults.
 *
 * `maxOutputTokens` is deliberately absent: when a handler declares no
 * cap it is derived per-run from the resolved model's metadata in
 * `AgentRunner` (see `deriveMaxOutputTokens`), so it must reach that
 * code as `undefined` rather than a hard-coded number.
 */
const HEADER_DEFAULTS = {};

/**
 * Container entry point. Owns the postgres connection, builds the
 * AgentrunScheduler with all its dependencies wired from the
 * environment, spawns the input-event watcher alongside it, and
 * closes everything on SIGTERM / SIGINT.
 */
async function main(): Promise<void> {
    const log = createLogger({
        component: "container",
        level: parseLevel(PassedConfig.get<string>("core.logLevel")),
        streams: [jsonStdoutStream()],
    });

    const postgresPassword = PassedConfig.get<string>("core.postgresPassword");
    if (!postgresPassword) {
        throw new Error(
            "core.postgresPassword is not set in the passed container config. " +
                "The host daemon should have included it in FAMILIAR_CONTAINER_CONFIG.",
        );
    }
    const bastionUrl = PassedConfig.get<string>("bastionUrl");
    if (!bastionUrl) {
        throw new Error(
            "bastionUrl is not set in the passed container config. " +
                "The host daemon should have included it in FAMILIAR_CONTAINER_CONFIG.",
        );
    }

    const bastionToken = PassedConfig.get<string>("bastionToken");
    if (!bastionToken) {
        throw new Error(
            "bastionToken is not set in the passed container config. " +
                "The host daemon should have included it in FAMILIAR_CONTAINER_CONFIG.",
        );
    }

    HandlerFile.setHeaderDefaults(HEADER_DEFAULTS);

    const connection = new PostgresConnection({
        host: POSTGRES_HOST,
        port: POSTGRES_PORT,
        user: POSTGRES_USER,
        password: postgresPassword,
        database: POSTGRES_DB,
    });

    const mcpPool = new McpClientPool({
        bastionUrl,
        bastionToken,
        log: log.child({ component: "mcp-client-pool" }),
    });
    await mcpPool.start();

    // Report our built-in tool catalog to the host so the `tools list`
    // CLI can show built-ins. Best-effort — a failed report only leaves
    // the host's built-in listing stale.
    await reportContainerToolCatalog(
        bastionUrl,
        bastionToken,
        await ToolsFactory.catalog(),
        log.child({ component: "tool-catalog-report" }),
    );

    const hostToolsClient = new HostToolsClient({
        bastionUrl,
        bastionToken,
        log: log.child({ component: "host-tools-client" }),
    });

    const eventWatcher = new EventWatcher(connection, log);

    const agentRunBus = new AgentRunBus(connection, log.child({ component: "agentrun-bus" }));
    const eventBus = new EventBus(connection, log.child({ component: "event-bus" }));
    const stepBus = new StepResultBus(connection, log.child({ component: "step-bus" }));
    const inferenceEventBus = new InferenceEventBus(connection);
    const toolCallBus = new ToolCallBus(connection);
    const fileReadBus = new FileReadBus(connection);
    const scheduledSubagentBus = new ScheduledSubagentBus(
        connection,
        log.child({ component: "scheduled-subagent-bus" }),
    );
    const bannerBus = new BannerBus(connection);
    const chat = new ChatManager(new ChatMessageBus(connection));
    const recovery = new AgentrunRecovery(connection, log.child({ component: "recovery" }));
    const passedConfigLog = log.child({ component: "passed-config" });

    const scheduler = new AgentrunScheduler({
        agentRunBus,
        eventBus,
        stepBus,
        inferenceEventBus,
        toolCallBus,
        fileReadBus,
        scheduledSubagentBus,
        bannerBus,
        log: log.child({ component: "agentrun-scheduler" }),
        clock: RealClock,
        runnerFactory: () => new AgentRunner(),
        mcpPool,
        hostToolsClient,
        chat,
        recovery,
        // Read per run so a host config reload applies from the next run on.
        settings: () => ({
            timezone: resolveTimezone(),
            stepTimeoutMs: (PassedConfig.get<number>("core.agentStepTimeout") ?? 150) * 1000,
            retryCap: PassedConfig.get<number>("inference.maxRetries") ?? 10,
            maxToolDescriptionChars: PassedConfig.get<number>("core.maxToolDescriptionChars"),
            toolDefinitionsContextFraction: PassedConfig.get<number>(
                "core.toolDefinitionsContextFraction",
            ),
            toolHeuristicRunWindow: PassedConfig.get<number>("core.toolHeuristicRunWindow"),
            maxConcurrentAgentruns: PassedConfig.get<number>("core.maxConcurrentAgentruns"),
        }),
        refreshPassedConfig: () => refreshPassedConfig(bastionUrl, bastionToken, passedConfigLog),
        serialKeyFor: (row) => {
            const handler = HandlerFile.load(row.topic, { isExactTopic: row.isExactTopic });
            return handlerSerialKey(handler);
        },
        subscribeChanges: (handler) => subscribeAgentrunsChanges(connection, handler),
        approvalClient: new ApprovalClient({ bastionUrl, bastionToken }),
        subscribeApprovalDecisions: (handler) => subscribeApprovalDecisions(connection, handler),
    });

    const abortController = new AbortController();
    const shutdown = (signal: string) => {
        log.info(`draining (signal=${signal})`);
        abortController.abort();
    };
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));

    try {
        await Promise.all([
            eventWatcher.run(abortController.signal),
            scheduler.start(abortController.signal),
        ]);
    } finally {
        await mcpPool.close();
        await connection.close();
        log.info("agent container exiting cleanly");
    }
}

/** Coerce the passed `core.logLevel` to a {@link LogLevel}, defaulting to `info`. */
function parseLevel(raw: string | undefined): LogLevel {
    if (raw === "debug" || raw === "info" || raw === "warn" || raw === "error") {
        return raw;
    }
    return "info";
}

main().catch((err) => {
    // Fall back to stderr for the very first crash since the logger
    // itself may not have been built yet.
    console.error("Fatal:", err);
    process.exit(1);
});
