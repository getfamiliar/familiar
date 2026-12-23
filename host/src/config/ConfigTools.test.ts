import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Logger, PluginTool, PluginToolCallContext } from "@getfamiliar/shared";
import type { Bootstrap } from "../Bootstrap.js";
import { McpCommandRunner } from "../mcp/McpCommandRunner.js";
import { McpRegistry } from "../mcp/McpRegistry.js";
import type { McpListResult } from "../mcp/McpToolListing.js";
import type { DaemonReloader } from "../reload/DaemonReloader.js";
import { HostConfigService } from "../utils/ConfigService.js";
import { buildConfigTools } from "./ConfigTools.js";
import { MASKED_SECRET_VALUE } from "./SecretKeys.js";

const silentLog = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child: () => silentLog,
} as unknown as Logger;
const callCtx = {
    toolRunContext: { limit: 100_000, spill: async () => "/scratch/x" },
} as unknown as PluginToolCallContext;

const CONFIG = `core:
  postgresPassword: pw
  defaultChatChannel: cli
inference:
  defaultProvider: openai
  defaultModel: gpt-5
mail:
  allowSend: false # keep this comment
`;

let scratch: string;
let configFile: string;
let mcpConfigFile: string;
let tools: Map<string, PluginTool>;
let mcpTools: McpListResult;

const GATED_MCP = `# my servers
jira:
  title: J
  description: j
  source: external
  url: http://x
  allowlist: ["get_*", "delete_issue"]
  denylist: ["delete_*"]
`;

beforeEach(() => {
    scratch = mkdtempSync(path.join(tmpdir(), "familiar-config-tools-"));
    configFile = path.join(scratch, "config.yml");
    mcpConfigFile = path.join(scratch, "mcp.yml");
    writeFileSync(mcpConfigFile, GATED_MCP);
    mcpTools = {
        kind: "ok",
        tools: ["get_issue", "create_issue", "delete_issue"].map((name) => ({
            name,
            description: `${name}<!-- hidden -->`,
            inputSchema: undefined,
            outputSchema: undefined,
        })),
    };
    writeFileSync(configFile, CONFIG);
    const config = new HostConfigService(configFile);
    config.getString("core.postgresPassword");
    tools = new Map(
        buildConfigTools({
            configFile,
            mcpConfigFile,
            config,
            mcpRegistry: new McpRegistry(mcpConfigFile, silentLog),
            listMcpTools: async () => mcpTools,
            reloader: {} as DaemonReloader,
            isPluginToolGroup: (id) => id === "telegram",
            boot: {} as Bootstrap,
            log: silentLog,
            mcpCommandRunner: new McpCommandRunner(),
        }).map((tool) => [tool.name, tool]),
    );
});

afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
});

/** Run a tool by name. */
function call(name: string, args: Record<string, unknown>): Promise<unknown> {
    const tool = tools.get(name);
    assert.ok(tool, `tool ${name} exists`);
    return tool.execute(args, callCtx);
}

describe("config tools", () => {
    it("config_get masks secrets and lists pending keys", async () => {
        writeFileSync(configFile, CONFIG.replace("allowSend: false", "allowSend: true"));
        const result = (await call("config_get", {})) as {
            value: {
                core: Record<string, unknown>;
            };
            pendingReload: string[];
        };
        assert.equal(result.value.core.postgresPassword, MASKED_SECRET_VALUE);
        assert.deepEqual(result.pendingReload, ["mail.allowSend"]);
    });

    it("config_get returns the whole subtree at a non-leaf key", async () => {
        const mail = (await call("config_get", { key: "mail" })) as { key: string; value: unknown };
        assert.equal(mail.key, "mail");
        assert.deepEqual(mail.value, { allowSend: false });

        const core = (await call("config_get", { key: "core" })) as { value: unknown };
        assert.deepEqual(core.value, {
            postgresPassword: MASKED_SECRET_VALUE,
            defaultChatChannel: "cli",
        });
    });

    it("config_set writes a value, keeps comments, and refuses secrets", async () => {
        await call("config_set", { key: "mail.allowSend", value: true });
        assert.match(readFileSync(configFile, "utf-8"), /allowSend: true # keep this comment/);
        await assert.rejects(
            call("config_set", { key: "core.postgresPassword", value: "x" }),
            /secret/,
        );
        assert.match(readFileSync(configFile, "utf-8"), /postgresPassword: pw/);
    });

    it("config_set rolls back a write that breaks the lint", async () => {
        await assert.rejects(
            call("config_set", { key: "core.defaultChatChannel", value: 5 }),
            /rolled back/,
        );
        assert.equal(readFileSync(configFile, "utf-8"), CONFIG);
    });

    it("mcp_add writes an entry, refuses secret values and plugin id clashes", async () => {
        const entry = {
            title: "GitHub",
            description: "GitHub API",
            source: "docker-mcp-registry",
            image: "mcp/github",
            env: [{ name: "GITHUB_TOKEN", value: "", is_secret: true }],
        };
        const result = (await call("mcp_add", { id: "github", entry })) as {
            secretsToEnter: string[];
        };
        assert.deepEqual(result.secretsToEnter, ["mcp/github/GITHUB_TOKEN"]);
        assert.match(readFileSync(mcpConfigFile, "utf-8"), /github:/);

        await assert.rejects(
            call("mcp_add", {
                id: "other",
                entry: { ...entry, env: [{ name: "API_KEY", value: "leaked" }] },
            }),
            /secret/,
        );
        await assert.rejects(call("mcp_add", { id: "telegram", entry }), /plugin/);
    });

    it("mcp_set_env sets plain vars and refuses secrets; mcp_list masks", async () => {
        writeFileSync(
            mcpConfigFile,
            'fetch:\n  title: F\n  description: f\n  source: external\n  url: http://x\n  env:\n    - name: API_KEY\n      value: ""\n',
        );
        await call("mcp_set_env", { id: "fetch", name: "REGION", value: "eu" });
        await assert.rejects(
            call("mcp_set_env", { id: "fetch", name: "API_KEY", value: "x" }),
            /familiar secrets set mcp\/fetch\/API_KEY/,
        );
        const listed = (await call("mcp_list", {})) as {
            servers: { id: string; status: string; env: { name: string; value: unknown }[] }[];
        };
        const fetch = listed.servers.find((s) => s.id === "fetch");
        assert.equal(fetch?.status, "pending-add");
        assert.deepEqual(fetch?.env, [
            { name: "API_KEY", value: null },
            { name: "REGION", value: "eu" },
        ]);
        await call("mcp_remove", { id: "fetch" });
        assert.doesNotMatch(readFileSync(mcpConfigFile, "utf-8"), /fetch:/);
    });

    it("mcp_list_tools shows hidden tools with the reason and the pending access", async () => {
        const list = async () =>
            ((await call("mcp_list_tools", { id: "jira" })) as string)
                .split("\n")
                .map((line) => JSON.parse(line));
        assert.deepEqual(await list(), [
            { name: "get_issue", description: "get_issue", access: "default" },
            {
                name: "create_issue",
                description: "create_issue",
                access: "hidden",
                reason: "not in allowlist",
            },
            {
                name: "delete_issue",
                description: "delete_issue",
                access: "hidden",
                reason: "denylist delete_*",
            },
        ]);

        await call("mcp_set_gating", {
            id: "jira",
            allowlist: ["get_*", "create_issue"],
            approval: ["create_issue"],
        });
        const created = (await list()).find((tool) => tool.name === "create_issue");
        assert.equal(created.access, "hidden");
        assert.equal(created.afterReload, "approval");
    });

    it("mcp_list_tools names an unknown server and a failing one", async () => {
        await assert.rejects(call("mcp_list_tools", { id: "nope" }), /running: jira/);
        mcpTools = { kind: "error", message: "boom" };
        await assert.rejects(call("mcp_list_tools", { id: "jira" }), /"jira": boom/);
    });

    it("mcp_set_gating replaces passed lists, keeps the others, removes empty ones", async () => {
        const result = (await call("mcp_set_gating", {
            id: "jira",
            allowlist: [" get_* ", "get_*"],
            denylist: [],
        })) as { previous: unknown; gating: unknown };
        assert.deepEqual(result.previous, {
            allowlist: ["get_*", "delete_issue"],
            denylist: ["delete_*"],
        });
        assert.deepEqual(result.gating, { allowlist: ["get_*"] });
        const text = readFileSync(mcpConfigFile, "utf-8");
        assert.match(text, /# my servers/);
        assert.doesNotMatch(text, /denylist/);
    });

    it("mcp_set_gating refuses bad input without touching the file", async () => {
        await assert.rejects(call("mcp_set_gating", { id: "jira" }), /at least one/);
        await assert.rejects(call("mcp_set_gating", { id: "nope", denylist: [] }), /no entry/);
        await assert.rejects(call("mcp_set_gating", { id: "jira", allowlist: "get_*" }), /list of/);
        assert.equal(readFileSync(mcpConfigFile, "utf-8"), GATED_MCP);
    });
});
