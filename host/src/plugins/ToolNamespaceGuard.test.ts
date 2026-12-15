import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AgentRunRow, PluginTool } from "@getfamiliar/shared";
import { MockLogger } from "@getfamiliar/shared/testing";
import { McpRegistry } from "../mcp/McpRegistry.js";
import { namespaceRefusalForRun, resolveRunHandlerTopic } from "./ToolNamespaceGuard.js";
import { PluginToolsRegistry } from "./ToolsRegistry.js";

let workspace: string;

beforeEach(() => {
    workspace = mkdtempSync(path.join(tmpdir(), "familiar-ns-guard-"));
    for (const handler of ["mail/index.md", "mail/send.md", "chat/web.md", "research/index.md"]) {
        mkdirSync(path.join(workspace, path.dirname(handler)), { recursive: true });
        writeFileSync(path.join(workspace, handler), "# handler\n");
    }
});

afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
});

/** An agentrun row with only the fields the guard reads. */
function run(topic: string, isExactTopic: boolean, originTopic: string | null = null): AgentRunRow {
    return { id: "7", topic, isExactTopic, originTopic } as unknown as AgentRunRow;
}

describe("resolveRunHandlerTopic", () => {
    it("resolves exact topics and world-event fallbacks like the container", () => {
        assert.equal(resolveRunHandlerTopic(workspace, run("mail:send", true)), "mail:send");
        assert.equal(resolveRunHandlerTopic(workspace, run("mail:new:ms365", false)), "mail");
        assert.equal(resolveRunHandlerTopic(workspace, run("research:foo", false)), "research");
        assert.equal(resolveRunHandlerTopic(workspace, run("mail:nothere", true)), null);
    });
});

describe("namespaceRefusalForRun", () => {
    it("lets unrestricted tools through without resolving anything", () => {
        assert.equal(namespaceRefusalForRun(workspace, "x_y", [], run("nothing:here", true)), null);
    });

    it("allows a run inside the namespace", () => {
        assert.equal(
            namespaceRefusalForRun(workspace, "mail_send", ["mail"], run("mail:send", true)),
            null,
        );
    });

    it("refuses a run outside the namespace", () => {
        assert.match(
            namespaceRefusalForRun(workspace, "mail_send", ["mail"], run("chat:web", true)) ?? "",
            /mail_send is only available to handlers in namespace\(s\) mail; this run's handler is chat:web/,
        );
    });

    it("refuses a subagent inside the namespace whose lineage originates outside", () => {
        assert.match(
            namespaceRefusalForRun(
                workspace,
                "mail_send",
                ["mail"],
                run("mail:send", true, "chat:web"),
            ) ?? "",
            /handler is mail:send, its lineage originates at chat:web/,
        );
    });

    it("refuses when the handler cannot be resolved", () => {
        assert.match(
            namespaceRefusalForRun(workspace, "mail_send", ["mail"], run("mail:gone", true)) ?? "",
            /could not be resolved/,
        );
    });
});

describe("PluginToolsRegistry — namespaces", () => {
    /** A minimal tool with the given namespaces. */
    function toolWith(namespaces: readonly string[]): PluginTool {
        return {
            name: "send",
            description: "send",
            inputSchema: { type: "object" },
            namespaces,
            execute: async () => ({}),
        };
    }

    /** A registry over an empty mcp.yml. */
    function registry(): PluginToolsRegistry {
        const log = new MockLogger();
        return new PluginToolsRegistry(new McpRegistry(path.join(workspace, "mcp.yml"), log), log);
    }

    it("stores declared namespaces sorted and de-duplicated", () => {
        const reg = registry();
        reg.register("demo", {} as never, [toolWith(["research", "mail", "mail"])]);
        assert.deepEqual(reg.get("demo_send")?.namespaces, ["mail", "research"]);
    });

    it("defaults to no namespaces", () => {
        const reg = registry();
        reg.register("demo", {} as never, [{ ...toolWith([]), namespaces: undefined }]);
        assert.deepEqual(reg.get("demo_send")?.namespaces, []);
    });

    it("rejects an invalid namespace and registers nothing", () => {
        const reg = registry();
        assert.throws(
            () => reg.register("demo", {} as never, [toolWith(["mail/inbox"])]),
            /plugin "demo" tool "send": tool namespace "mail\/inbox" is not a valid topic prefix/,
        );
        assert.equal(reg.get("demo_send"), undefined);
    });
});
