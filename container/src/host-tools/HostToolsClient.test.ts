import { strict as assert } from "node:assert";
import { afterEach, describe, it } from "node:test";
import { BASTION_TOKEN_HEADER, type Logger } from "@getfamiliar/shared";
import { HostToolsClient } from "./HostToolsClient.js";

/**
 * A minimal catalog entry as the bastion's `GET /plugin-tools/`
 * serves it. The four host-owned tools carry the reserved `core`
 * sentinel `pluginId`; `whatsapp_mark_read` is a real plugin tool.
 */
const CATALOG = [
    {
        key: "cal_get_events",
        pluginId: "core",
        description: "list events",
        inputSchema: { type: "object" },
        groups: ["cal"],
    },
    {
        key: "mail_search",
        pluginId: "core",
        description: "search mail",
        inputSchema: { type: "object" },
        groups: ["mail"],
    },
    {
        key: "agentrun_report",
        pluginId: "core",
        description: "report",
        inputSchema: { type: "object" },
        groups: ["reflection"],
    },
    {
        key: "whatsapp_mark_read",
        pluginId: "whatsapp",
        description: "mark read",
        inputSchema: { type: "object" },
        groups: [],
    },
];

const NOOP_LOG: Logger = {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
} as unknown as Logger;

describe("HostToolsClient — core sentinel is not an addressable auto-group", () => {
    const realFetch = globalThis.fetch;
    afterEach(() => {
        globalThis.fetch = realFetch;
    });

    it("omits a `core` auto-group but keeps real plugin ids and declared groups", async () => {
        let sentToken: string | null = null;
        globalThis.fetch = (async (_url: string, init?: RequestInit) => {
            sentToken = new Headers(init?.headers).get(BASTION_TOKEN_HEADER);
            return new Response(JSON.stringify(CATALOG), {
                status: 200,
                headers: { "content-type": "application/json" },
            });
        }) as typeof fetch;

        const client = new HostToolsClient({
            bastionUrl: "http://bastion",
            bastionToken: "tok",
            log: NOOP_LOG,
        });
        const { tools, keysById, groupKeys } = await client.tools("evt-1", "run-1", 10_000);
        assert.equal(sentToken, "tok", "catalog fetch carries the bastion token");

        // Every catalog tool still surfaces in the tool set.
        assert.deepEqual(Object.keys(tools).sort(), [
            "agentrun_report",
            "cal_get_events",
            "mail_search",
            "whatsapp_mark_read",
        ]);

        // The `core` sentinel must NOT form a plugin-id auto-group — it
        // would shadow the curated `core` group during resolution. Real
        // plugin ids (`whatsapp`) still get their auto-group.
        assert.equal(keysById.has("core"), false);
        assert.deepEqual([...(keysById.get("whatsapp") ?? [])], ["whatsapp_mark_read"]);

        // Declared `groups` still flow through for host-owned tools, so
        // they stay addressable by name (`tools: core, cal`).
        assert.deepEqual([...(groupKeys.get("cal") ?? [])], ["cal_get_events"]);
        assert.deepEqual([...(groupKeys.get("mail") ?? [])], ["mail_search"]);
        assert.deepEqual([...(groupKeys.get("reflection") ?? [])], ["agentrun_report"]);
    });
});

describe("HostToolsClient — suspended calls", () => {
    const realFetch = globalThis.fetch;
    afterEach(() => {
        globalThis.fetch = realFetch;
    });

    it("parks on a suspension, then resumes with the wait id and returns the final result", async () => {
        const posts: { url: string; body: Record<string, unknown> }[] = [];
        globalThis.fetch = (async (url: string, init?: RequestInit) => {
            if (init?.method === "GET") {
                return Response.json([
                    {
                        key: "ask_secret",
                        pluginId: "core",
                        description: "ask",
                        inputSchema: { type: "object" },
                        groups: ["secrets"],
                    },
                ]);
            }
            const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
            posts.push({ url, body });
            return url.endsWith("/resume")
                ? Response.json({ status: "stored" })
                : Response.json({ suspended: { waitId: "w-1" } });
        }) as typeof fetch;

        const calls: string[] = [];
        const client = new HostToolsClient({
            bastionUrl: "http://bastion",
            bastionToken: "tok",
            log: NOOP_LOG,
        });
        const { tools } = await client.tools("evt-1", "run-1", 10_000, {
            expect: (id) => calls.push(`expect:${id}`),
            wait: async (id) => {
                calls.push(`wait:${id}`);
            },
            release: (id) => calls.push(`release:${id}`),
        });
        const execute = tools.ask_secret.execute as (
            args: unknown,
            options: unknown,
        ) => Promise<unknown>;
        const result = await execute({ name: "x/y" }, { toolCallId: "call-1" });

        assert.deepEqual(result, { status: "stored" });
        assert.deepEqual(calls, ["expect:call-1", "wait:call-1", "release:call-1"]);
        assert.equal(posts.length, 2);
        assert.equal(posts[0].url, "http://bastion/plugin-tools/ask_secret");
        assert.equal(posts[0].body.toolCallId, "call-1");
        assert.equal(posts[1].url, "http://bastion/plugin-tools/ask_secret/resume");
        assert.equal(posts[1].body.waitId, "w-1");
        assert.deepEqual(posts[1].body.args, { name: "x/y" });
    });

    it("sends no tool-call id without wait hooks, so the host refuses to suspend", async () => {
        let sent: Record<string, unknown> = {};
        globalThis.fetch = (async (_url: string, init?: RequestInit) => {
            if (init?.method === "GET") {
                return Response.json([
                    {
                        key: "t",
                        pluginId: "core",
                        description: "d",
                        inputSchema: { type: "object" },
                    },
                ]);
            }
            sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
            return Response.json({ ok: true });
        }) as typeof fetch;
        const client = new HostToolsClient({
            bastionUrl: "http://bastion",
            bastionToken: "tok",
            log: NOOP_LOG,
        });
        const { tools } = await client.tools("evt-1", "run-1", 10_000);
        await (tools.t.execute as (a: unknown, o: unknown) => Promise<unknown>)(
            {},
            { toolCallId: "c" },
        );
        assert.equal(sent.toolCallId, undefined);
    });
});
