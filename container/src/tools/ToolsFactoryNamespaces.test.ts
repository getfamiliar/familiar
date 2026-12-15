import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { AgentRunRow } from "@getfamiliar/shared";
import { MockLogger } from "@getfamiliar/shared/testing";
import { jsonSchema, type Tool, type ToolSet, tool } from "ai";
import { ToolsFactory, type ToolsFactoryContext } from "./ToolsFactory.js";

/** A no-argument tool that answers with its own name. */
function stubTool(name: string): Tool {
    return tool({
        description: `stub ${name}`,
        inputSchema: jsonSchema<Record<string, never>>({
            type: "object",
            additionalProperties: false,
            properties: {},
        }),
        execute: async () => name,
    });
}

/** Invoke a tool's `execute` the way the AI SDK would (sync throws become rejections). */
async function invoke(tools: ToolSet, name: string, input: unknown = {}): Promise<unknown> {
    const execute = tools[name]?.execute as
        | ((input: unknown, options: unknown) => Promise<unknown>)
        | undefined;
    assert.ok(execute, `${name} missing or not executable`);
    return execute(input, { toolCallId: "t", messages: [] });
}

/**
 * A pool with one plugin tool restricted to `mail`, one MCP tool
 * restricted to `mail` and `research`, and one unrestricted plugin tool,
 * built for a run of `handlerPath` with the given inherited origin.
 */
function build(
    handlerPath: string,
    originTopic: string | null,
    extra: Partial<ToolsFactoryContext> = {},
): Promise<ToolSet> {
    return ToolsFactory.build({
        tools: ["all"],
        pluginTools: { mail_send: stubTool("mail_send"), notes_add: stubTool("notes_add") },
        pluginNamespacesByKey: new Map([["mail_send", ["mail"]]]),
        mcpTools: { gmail_search: stubTool("gmail_search") },
        mcpNamespacesByKey: new Map([["gmail_search", ["mail", "research"]]]),
        parent: { id: "1", topic: "x", privileged: false, originTopic } as unknown as AgentRunRow,
        handlerPath,
        ...extra,
    });
}

describe("ToolsFactory — tool namespaces", () => {
    it("loads namespaced tools for a handler inside the namespace", async () => {
        const tools = await build("mail/analyze.md", null);
        assert.ok(tools.mail_send);
        assert.ok(tools.gmail_search);
        assert.ok(tools.notes_add);
    });

    it("hides namespaced tools from a handler outside, everywhere but the refusal", async () => {
        const tools = await build("chat/web.md", null);
        assert.equal(tools.mail_send, undefined);
        assert.equal(tools.gmail_search, undefined);
        assert.ok(tools.notes_add, "unrestricted tools stay");
        const listing = String(await invoke(tools, "tool_list", {}));
        assert.doesNotMatch(listing, /mail_send|gmail_search/);
        assert.match(listing, /notes_add/);
    });

    it("refuses tool_call / tool_describe on a hidden tool with ToolNotInNamespace", async () => {
        const tools = await build("chat/web.md", null);
        await assert.rejects(invoke(tools, "tool_call", { name: "mail_send" }), (err: unknown) => {
            assert.equal((err as { code?: string }).code, "ToolNotInNamespace");
            assert.match(
                (err as Error).message,
                /mail_send is only available to handlers in namespace\(s\) mail; this run's handler is chat:web/,
            );
            return true;
        });
        await assert.rejects(
            invoke(tools, "tool_describe", { name: "gmail_search" }),
            (err: unknown) => (err as { code?: string }).code === "ToolNotInNamespace",
        );
    });

    it("hides namespaced tools from a subagent whose lineage originates outside", async () => {
        // A chat run spawned mail:send: handler inside, origin outside.
        const tools = await build("mail/send.md", "chat:web");
        assert.equal(tools.mail_send, undefined);
        assert.equal(tools.gmail_search, undefined);
        await assert.rejects(
            invoke(tools, "tool_call", { name: "mail_send" }),
            /its lineage originates at chat:web/,
        );
    });

    it("keeps namespaced tools for a subagent whose lineage stays inside", async () => {
        const tools = await build("mail/send.md", "mail");
        assert.ok(tools.mail_send);
        // Handler and origin may sit in different listed namespaces.
        const research = await build("research/run.md", "mail");
        assert.ok(research.gmail_search);
        assert.equal(research.mail_send, undefined);
    });

    it("fails closed when the handler path is unknown", async () => {
        const tools = await build("PROMPT.md", null);
        assert.equal(tools.mail_send, undefined);
        assert.ok(tools.notes_add);
    });

    it("warns when tools: names a hidden tool exactly", async () => {
        const log = new MockLogger();
        await build("chat/web.md", null, { tools: ["mail_send", "notes_add"], log });
        const warnings = log.entries.filter((entry) => entry.level === "warn");
        assert.equal(warnings.length, 1);
        assert.match(warnings[0].msg, /chat\/web\.md lists mail_send in tools:.*not loaded/);
    });
});
