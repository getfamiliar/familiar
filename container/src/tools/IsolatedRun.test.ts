import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { AgentRunRow, ToolRunContext } from "@getfamiliar/shared";
import { jsonSchema, type Tool, type ToolSet, tool } from "ai";
import { HandlerFile } from "../HandlerFile.js";
import { buildIsolatedFsReadTool } from "./fs.js";
import { ToolsFactory } from "./ToolsFactory.js";

/** A tool context that never spills. */
const CTX: ToolRunContext = {
    limit: 1_000_000,
    spill: async () => {
        throw new Error("unexpected spill");
    },
};

/** A no-argument stub tool. */
function stubTool(name: string): Tool {
    return tool({
        description: `stub ${name}`,
        inputSchema: jsonSchema<Record<string, never>>({ type: "object", properties: {} }),
        execute: async () => name,
    });
}

/** Call a tool's `execute` and turn sync throws into rejections. */
async function invoke(target: Tool | undefined, input: unknown): Promise<unknown> {
    const execute = target?.execute as ((input: unknown, options: unknown) => unknown) | undefined;
    assert.ok(execute, "tool missing");
    return execute(input, { toolCallId: "t", messages: [] });
}

describe("isolated handlers — frontmatter", () => {
    let root: string;

    before(() => {
        root = mkdtempSync(path.join(tmpdir(), "isolated-handler-"));
        HandlerFile.setWorkspaceRoot(root);
    });

    after(() => {
        rmSync(root, { recursive: true, force: true });
    });

    /** Write `research/<name>.md` with the given frontmatter lines. */
    function writeHandler(name: string, frontmatter: string): void {
        mkdirSync(path.join(root, "research"), { recursive: true });
        writeFileSync(
            path.join(root, "research", `${name}.md`),
            `---\n${frontmatter}\n---\nBody\n`,
        );
    }

    it("loads an isolated handler with tools and systemPrompt none", () => {
        writeHandler("ok", "isolated: true\nsystemPrompt: none\ntools: research_search");
        const handler = HandlerFile.load("research:ok", { isExactTopic: true });
        assert.equal(handler.header.isolated, true);
    });

    it("refuses an isolated handler without explicit tools", () => {
        writeHandler("notools", "isolated: true\nsystemPrompt: none");
        assert.throws(
            () => HandlerFile.load("research:notools", { isExactTopic: true }),
            /must list its tools explicitly/,
        );
    });

    it("refuses an isolated handler on the default template", () => {
        writeHandler("default", "isolated: true\ntools: research_search");
        assert.throws(
            () => HandlerFile.load("research:default", { isExactTopic: true }),
            /needs "systemPrompt: none"/,
        );
    });
});

describe("isolated handlers — toolset", () => {
    /** Build the toolset of an isolated run on event 42. */
    function build(tools: readonly string[]): Promise<ToolSet> {
        return ToolsFactory.build({
            isolated: true,
            tools,
            parent: {
                id: "1",
                eventId: "42",
                topic: "system:research:run",
                privileged: false,
                originTopic: null,
            } as unknown as AgentRunRow,
            handlerPath: "system/research/run.md",
            pluginTools: {
                research_search: stubTool("research_search"),
                memory_search: stubTool("memory_search"),
            },
            pluginGroupKeys: new Map([["core", new Set(["memory_search"])]]),
            eventId: "42",
            chat: { fetchHistory: async () => [], appendAssistantMessage: async () => {} } as never,
        });
    }

    it("gets exactly the listed tools — no meta-tools, no chat, no other fs tools", async () => {
        const tools = await build(["research_search", "fs_read"]);
        assert.deepEqual(Object.keys(tools).sort(), ["fs_read", "research_search"]);
    });

    it("has no send_chat or workspace fs tools even when listed", async () => {
        const tools = await build(["research_search", "send_chat", "fs_write", "fs_ls"]);
        assert.deepEqual(Object.keys(tools), ["research_search"]);
    });
});

describe("isolated fs_read", () => {
    const read = buildIsolatedFsReadTool("42", CTX);

    it("refuses workspace paths", async () => {
        await assert.rejects(
            invoke(read as Tool, { path: "people/someone.md" }),
            /PermissionDenied|own scratch/,
        );
    });

    it("refuses another event's scratch", async () => {
        await assert.rejects(
            invoke(read as Tool, { path: "/scratch/43/page.md" }),
            /own scratch directory \/scratch\/42\//,
        );
        await assert.rejects(invoke(read as Tool, { path: "/scratch/420/page.md" }), /own scratch/);
    });

    it("lets a path in its own scratch through to the file lookup", async () => {
        await assert.rejects(
            invoke(read as Tool, { path: "/scratch/42/missing.md" }),
            /file not found/,
        );
    });
});
