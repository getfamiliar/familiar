import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type {
    HostContext,
    Logger,
    ModelProviderDescriptor,
    PluginManifest,
} from "@getfamiliar/shared";
import type { McpGateway } from "../mcp/McpGateway.js";
import { type McpDiff, McpRegistry } from "../mcp/McpRegistry.js";
import type { PluginHost } from "../plugins/PluginHost.js";
import type { PluginSetChange } from "../plugins/PluginPackages.js";
import type { PluginToolsRegistry } from "../plugins/ToolsRegistry.js";
import { HostConfigService } from "../utils/ConfigService.js";
import { DaemonReloader, renderReloadReport } from "./DaemonReloader.js";

const silentLog = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child: () => silentLog,
} as unknown as Logger;

/** A config that passes the platform lint, with `extra` appended. */
function configYaml(extra = ""): string {
    return `core:
  postgresPassword: pw
  defaultChatChannel: cli
inference:
  defaultProvider: openai
  defaultModel: gpt-5
${extra}`;
}

let scratch: string;
let configFile: string;
let mcpConfigFile: string;

beforeEach(() => {
    scratch = mkdtempSync(path.join(tmpdir(), "familiar-reloader-"));
    configFile = path.join(scratch, "config.yml");
    mcpConfigFile = path.join(scratch, "mcp.yml");
});

afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
});

/** Build a reloader over real config files and recording fakes. */
function buildReloader(
    calls: string[],
    change: Partial<PluginSetChange> = {},
    providerKeys: readonly string[] = ["openai"],
) {
    const config = new HostConfigService(configFile);
    config.getString("core.postgresPassword");
    const mcpRegistry = new McpRegistry(mcpConfigFile, silentLog);
    const pluginHost = {
        listInferenceProviders: async () => providerKeys,
        modelMetadata: {
            lookupProvider: async (key: string, providers: readonly ModelProviderDescriptor[]) =>
                key === "openai"
                    ? { npmPackage: "@ai-sdk/openai" }
                    : providers.find((provider) => provider.key === key),
        },
        activePlugins: change.removed ?? [],
        listModelProviders: (plugins: readonly PluginManifest[]) =>
            plugins.flatMap((plugin) => plugin.host?.getModelProviders?.({} as HostContext) ?? []),
        removePlugin: async (id: string) => {
            calls.push(`remove:${id}`);
            return id === "legacy" ? { pluginId: id, reason: "it has no stop hook" } : null;
        },
        addPlugins: async (plugins: readonly PluginManifest[]) => {
            calls.push(`add:${plugins.map((plugin) => plugin.id).join(",")}`);
        },
        startAddedPlugins: async () => {
            calls.push("start-added");
            return { started: [], failed: [] };
        },
        reloadPluginsForChanges: async (
            keys: readonly string[],
            secrets: readonly string[] = [],
        ) => {
            calls.push(`plugins:${keys.join(",")}`);
            if (secrets.length > 0) {
                calls.push(`plugin-secrets:${secrets.join(",")}`);
            }
            return {
                restarted: keys.some((k) => k.startsWith("telegram")) ? ["telegram"] : [],
                failed: [],
                needsDaemonRestart: [],
            };
        },
        storage: { resetCaches: () => calls.push("storage-reset") },
        storageProviders: { pluginIds: () => [] },
        mcp: {
            invalidate: async (ids: readonly string[]) => calls.push(`invalidate:${ids.join(",")}`),
        },
    } as unknown as PluginHost;
    const mcpGateway = {
        applyDiff: async (diff: McpDiff) => {
            calls.push(`gateway:+${diff.added.join(",")}`);
            if (diff.changed.length > 0) {
                calls.push(`gateway:~${diff.changed.join(",")}`);
            }
        },
    } as unknown as McpGateway;
    const reloader = new DaemonReloader({
        configFile,
        mcpConfigFile,
        config,
        pluginHost,
        pluginPackages: {
            planChange: async () => ({
                added: [],
                removed: [],
                needsDaemonRestart: [],
                notLoaded: [],
                ...change,
            }),
        },
        syncPluginWorkspace: async (id) => {
            calls.push(`workspace:${id}`);
            return null;
        },
        toolsRegistry: {
            hasPlugin: (id: string) => id === "telegram",
        } as unknown as PluginToolsRegistry,
        mcpRegistry,
        mcpGateway,
        applyInference: async () => {
            calls.push("inference");
        },
        applyWebServer: async () => {
            calls.push("webserver");
        },
        publishContainerConfig: async () => {
            calls.push("container-config");
        },
        log: silentLog,
    });
    return { reloader, config };
}

describe("DaemonReloader", () => {
    it("applies changes, pins restart-only keys and restarts affected plugins", async () => {
        writeFileSync(configFile, configYaml());
        const calls: string[] = [];
        const { reloader, config } = buildReloader(calls);
        writeFileSync(
            configFile,
            configYaml("telegram:\n  botToken: t\nmail:\n  allowSend: true\n").replace(
                "pw",
                "changed",
            ),
        );
        writeFileSync(
            mcpConfigFile,
            "fetch:\n  title: Fetch\n  description: fetch pages\n  source: external\n  url: http://x\n",
        );

        const report = await reloader.reload();

        assert.deepEqual(report.errors, []);
        assert.deepEqual(report.appliedKeys, ["mail.allowSend", "telegram.botToken"]);
        assert.deepEqual(report.restartRequiredKeys, ["core.postgresPassword"]);
        assert.deepEqual(report.plugins.restarted, ["telegram"]);
        assert.deepEqual(report.mcp, { added: ["fetch"], removed: [], changed: [] });
        assert.equal(config.getString("core.postgresPassword"), "pw", "pinned");
        assert.equal(config.getBool("mail.allowSend"), true);
        assert.deepEqual(calls, [
            "inference",
            "plugins:mail.allowSend,telegram.botToken",
            "gateway:+fetch",
            "invalidate:",
            "container-config",
        ]);
        assert.match(
            renderReloadReport(report),
            /Daemon restart required for:.*core\.postgresPassword/,
        );
    });

    it("aborts without applying anything when a file is invalid", async () => {
        writeFileSync(configFile, configYaml());
        const calls: string[] = [];
        const { reloader, config } = buildReloader(calls);
        writeFileSync(
            configFile,
            configYaml("mail:\n  allowSend: true\n").replace("  defaultChatChannel: cli\n", ""),
        );

        const report = await reloader.reload();

        assert.ok(report.errors.some((e) => e.includes("core.defaultChatChannel")));
        assert.deepEqual(calls, []);
        assert.equal(config.getBool("mail.allowSend", false), false);
        assert.match(renderReloadReport(report), /Nothing was applied/);
    });

    it("restarts the webserver only when a webserver key changed", async () => {
        const auth = "webserver:\n  auth:\n    users: [me@example.com]\n";
        writeFileSync(configFile, configYaml(auth));
        const calls: string[] = [];
        const { reloader } = buildReloader(calls);

        writeFileSync(configFile, configYaml(`mail:\n  allowSend: true\n${auth}`));
        await reloader.reload();
        assert.ok(!calls.includes("webserver"), "unrelated change leaves the webserver alone");

        writeFileSync(
            configFile,
            configYaml(
                "mail:\n  allowSend: true\nwebserver:\n  enabled: true\n  auth:\n    users: [me@example.com]\n",
            ),
        );
        const report = await reloader.reload();
        assert.deepEqual(report.appliedKeys, ["webserver.enabled"]);
        assert.ok(calls.includes("webserver"));
    });

    it("applies changed secrets: webserver, the MCP owning it, and plugins", async () => {
        writeFileSync(configFile, configYaml());
        writeFileSync(
            mcpConfigFile,
            'github:\n  title: G\n  description: g\n  source: external\n  url: http://x\n  env:\n    - name: GITHUB_TOKEN\n      value: ""\n',
        );
        const calls: string[] = [];
        const { reloader } = buildReloader(calls);
        await reloader.reload();
        calls.length = 0;

        await reloader.reload({
            changedSecrets: [
                "webserver/trusted-proxies/authelia",
                "mcp/github/GITHUB_TOKEN",
                "mcp/unknown/X",
            ],
        });
        assert.ok(calls.includes("webserver"));
        assert.ok(calls.includes("gateway:~github"), `calls: ${calls.join(" | ")}`);
        assert.ok(
            calls.includes(
                "plugin-secrets:webserver/trusted-proxies/authelia,mcp/github/GITHUB_TOKEN,mcp/unknown/X",
            ),
        );
    });

    it("refuses an MCP id that clashes with a plugin's tool group", async () => {
        writeFileSync(configFile, configYaml());
        const calls: string[] = [];
        const { reloader } = buildReloader(calls);
        writeFileSync(
            mcpConfigFile,
            "telegram:\n  title: T\n  description: t\n  source: external\n  url: http://x\n",
        );
        const report = await reloader.reload();
        assert.ok(report.errors.some((e) => e.includes('MCP id "telegram" collides')));
        assert.deepEqual(calls, []);
    });

    /** Plugin providing the inference provider `acme`. */
    const acme: PluginManifest = {
        id: "acme",
        host: {
            getModelProviders: () => [
                {
                    key: "acme",
                    npmPackage: "@ai-sdk/openai-compatible",
                    apiEndpoint: "https://api.example.com/v1",
                },
            ],
        },
    };

    it("adds a provider plugin whose key is already stored, before inference is rebuilt", async () => {
        writeFileSync(configFile, configYaml());
        const calls: string[] = [];
        const { reloader } = buildReloader(calls, { added: [acme] }, ["openai", "acme"]);
        const report = await reloader.reload();
        assert.deepEqual(report.errors, []);
        assert.deepEqual(report.plugins.added, ["acme"]);
        assert.deepEqual(calls.slice(0, 5), [
            "add:acme",
            "workspace:acme",
            "inference",
            "start-added",
            "plugins:",
        ]);
        assert.match(renderReloadReport(report), /Plugins added:.*acme/);
    });

    it("refuses to remove a plugin an inference key or a storage mount needs", async () => {
        writeFileSync(
            configFile,
            configYaml(
                "storage:\n  mounts:\n    docs:\n      plugin: acme\n      account: a\n      access: read\n",
            ),
        );
        const calls: string[] = [];
        const { reloader } = buildReloader(calls, { removed: [acme] }, ["openai", "acme"]);
        const report = await reloader.reload();
        assert.ok(report.errors.some((e) => e.includes("secrets delete inference/keys/acme")));
        assert.ok(report.errors.some((e) => e.includes('storage mount "docs"')));
        assert.deepEqual(calls, []);
    });

    it("reports what was removed and what needs a daemon restart", async () => {
        writeFileSync(configFile, configYaml());
        const { reloader } = buildReloader([], { removed: [{ id: "gone" }, { id: "legacy" }] });
        const report = await reloader.reload();
        assert.deepEqual(report.plugins.removed, ["gone"]);
        assert.match(
            renderReloadReport(report),
            /Daemon restart required for plugin `legacy`:\*\* it has no stop hook/,
        );
    });

    it("applies a changed core.plugins without asking for a restart", async () => {
        writeFileSync(configFile, configYaml());
        const { reloader } = buildReloader([]);
        writeFileSync(
            configFile,
            configYaml().replace("core:\n", "core:\n  plugins: [some-plugin]\n"),
        );
        const report = await reloader.reload();
        assert.deepEqual(report.errors, []);
        assert.deepEqual(report.restartRequiredKeys, []);
    });
});
