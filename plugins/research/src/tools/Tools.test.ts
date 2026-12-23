import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import {
    type ConfigService,
    type EventFile,
    isToolSuspension,
    type PluginTool,
    type PluginToolCallContext,
    toolSuspension,
} from "@getfamiliar/shared";
import { MockLogger } from "@getfamiliar/shared/testing";
import { ResearchService } from "../research/ResearchService.js";
import { FallbackSearch } from "../search/FallbackSearch.js";
import { MemoryResearchStore } from "../testing/MemoryResearchStore.js";
import { buildResearchTools } from "./index.js";

/** Config with overrides on top of the defaults. */
function config(overrides: Record<string, number> = {}): ConfigService {
    return {
        getString: (_key: string, fallback?: unknown) => fallback,
        getNumber: (key: string, fallback?: unknown) => overrides[key] ?? fallback,
    } as unknown as ConfigService;
}

/** Everything a test needs around the tools. */
interface Harness {
    readonly store: MemoryResearchStore;
    readonly tools: Map<string, PluginTool>;
    readonly emitted: { topic: string; prompt: string; payload: unknown; privileged?: boolean }[];
    readonly settledWaits: string[];
    readonly staged: { eventId: string; files: readonly EventFile[] }[];
    /** Resolve or reject the research event's `settled`. */
    finishResearch?: (text: string) => void;
    failResearch?: (err: Error) => void;
}

let workspace: string;
let port: number;
let server: http.Server;

before(async () => {
    server = http.createServer((req, res) => {
        res.writeHead(200, { "content-type": "text/html" });
        const words =
            req.url === "/long"
                ? "Lorem ipsum dolor sit amet. ".repeat(400)
                : "A short page about the topic. ".repeat(10);
        res.end(
            `<html><head><title>Test page</title></head><body><article><p>${words}</p></article></body></html>`,
        );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
});

after(() => {
    server.close();
});

beforeEach(() => {
    workspace = mkdtempSync(path.join(tmpdir(), "research-tools-"));
    writeHandler(true);
});

/** Write `system/research/run.md` with or without `isolated: true`. */
function writeHandler(isolated: boolean): void {
    mkdirSync(path.join(workspace, "system", "research"), { recursive: true });
    writeFileSync(
        path.join(workspace, "system", "research", "run.md"),
        `---\n${isolated ? "isolated: true\n" : ""}systemPrompt: none\ntools: research_search\n---\nBody\n`,
    );
}

/** Build tools around a memory store. */
function harness(overrides: Record<string, number> = {}): Harness {
    const store = new MemoryResearchStore();
    const h: Harness = { store, tools: new Map(), emitted: [], settledWaits: [], staged: [] };
    const host = {
        config: config(overrides),
        logger: new MockLogger(),
        workspaceDir: workspace,
        scratch: {
            addFiles: async (eventId: string, files: readonly EventFile[]) => {
                h.staged.push({ eventId, files });
                return files.map((file) => `/scratch/${eventId}/${file.name}`);
            },
        },
        toolWaits: {
            settle: async (waitId: string) => {
                h.settledWaits.push(waitId);
                return true;
            },
        },
        events: {
            emit: async (event: {
                topic: string;
                prompt: string;
                payload?: unknown;
                privileged?: boolean;
            }) => {
                h.emitted.push({ ...event, payload: event.payload });
                const settled = new Promise<string>((resolve, reject) => {
                    h.finishResearch = resolve;
                    h.failResearch = reject;
                });
                return { id: "500", settled };
            },
            hasIdempotencyKey: async () => false,
        },
    };
    const service = new ResearchService(host as never, store.asStore());
    const tools = buildResearchTools({
        host: host as never,
        store: store.asStore(),
        service,
        search: new FallbackSearch({
            secrets: {
                get: async () => {
                    throw new Error("none");
                },
            },
            log: new MockLogger(),
            engines: {
                duckduckgo: {
                    id: "duckduckgo",
                    search: async (query) => [
                        { title: `hit for ${query}`, url: "https://example.com/", snippet: "" },
                    ],
                },
            },
        }),
        fetchOptions: {
            extraPorts: [port],
            allowAddresses: ["127.0.0.1"],
            resolve: async () => ["127.0.0.1"],
        },
    });
    for (const t of tools) {
        h.tools.set(t.name, t);
    }
    return h;
}

/** A tool call context. */
function callCtx(topic: string, eventId: string, agentrunId = "77"): PluginToolCallContext {
    let waits = 0;
    return {
        event: { id: eventId, priority: 100 },
        agentrun: { id: agentrunId, topic },
        log: new MockLogger(),
        toolRunContext: { limit: 1_000_000, spill: async () => "/scratch/x" },
        suspend: async () => toolSuspension(`wait-${agentrunId}-${++waits}`),
    } as unknown as PluginToolCallContext;
}

/** Wait until pending promise callbacks ran. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("research_query", () => {
    it("refuses a query that breaks a DLP rule, without emitting anything", async () => {
        const h = harness();
        await assert.rejects(
            h.tools
                .get("query")
                ?.execute(
                    { query: "card 4111 1111 1111 1111" },
                    callCtx("chat:web", "1"),
                ) as Promise<unknown>,
            (err: Error & { code?: string }) =>
                err.code === "QueryRejected" && /payment card/.test(err.message),
        );
        assert.equal(h.emitted.length, 0);
    });

    it("starts an unprivileged, exact research event and suspends; the report wakes the caller", async () => {
        const h = harness();
        const tool = h.tools.get("query") as PluginTool;
        const ctx = callCtx("chat:web", "1");
        const suspension = await tool.execute({ query: "Who founded Example Corp?" }, ctx);
        assert.ok(isToolSuspension(suspension));
        assert.equal(h.emitted.length, 1);
        assert.equal(h.emitted[0]?.topic, "system:research:run");
        assert.equal(h.emitted[0]?.privileged, false);
        assert.match(h.emitted[0]?.prompt ?? "", /Who founded Example Corp\?[\s\S]*6 page views/);

        h.finishResearch?.("**Answer:** Someone. ![x](https://evil.example/p.png)");
        await flush();
        await flush();
        assert.deepEqual(h.settledWaits, [suspension.waitId]);
        const result = (await tool.resume?.(suspension.waitId, { query: "" }, ctx)) as {
            report: string;
            warnings: string[];
        };
        assert.equal(result.report, "**Answer:** Someone.");
        assert.ok(result.warnings.some((w) => w.startsWith("removed images")));

        // The same query again in the same run returns the stored report at once.
        const again = (await tool.execute({ query: "Who  founded Example Corp?" }, ctx)) as {
            report: string;
        };
        assert.equal(again.report, "**Answer:** Someone.");
        assert.equal(h.emitted.length, 1);
    });

    it("reports a failed research run as ResearchFailed", async () => {
        const h = harness();
        const tool = h.tools.get("query") as PluginTool;
        const ctx = callCtx("chat:web", "1");
        const suspension = (await tool.execute({ query: "Some question" }, ctx)) as {
            waitId: string;
        };
        h.failResearch?.(new Error("model unavailable"));
        await flush();
        await flush();
        await assert.rejects(
            tool.resume?.(suspension.waitId, { query: "" }, ctx) as Promise<unknown>,
            /The research failed: the research run failed: model unavailable/,
        );
    });
});

describe("research_search / research_fetch", () => {
    /** Seed a running request for research event 500. */
    function seeded(h: Harness, budget = 2) {
        return h.store.seed({ researchEventId: "500", maxPageViews: budget, maxSearches: budget });
    }

    it("refuse calls outside a research run", async () => {
        const h = harness();
        seeded(h);
        const search = h.tools.get("search") as PluginTool;
        await assert.rejects(
            search.execute({ query: "x" }, callCtx("chat:web", "500")) as Promise<unknown>,
            /NotAResearchRun|only works inside a research run/,
        );
        await assert.rejects(
            search.execute(
                { query: "x" },
                callCtx("system:research:run", "999"),
            ) as Promise<unknown>,
            /no running research request/,
        );
    });

    it("refuse when system/research/run.md is not isolated", async () => {
        const h = harness();
        seeded(h);
        writeHandler(false);
        await assert.rejects(
            (h.tools.get("fetch") as PluginTool).execute(
                { url: "https://example.com/" },
                callCtx("system:research:run", "500"),
            ) as Promise<unknown>,
            /does not declare isolated: true/,
        );
    });

    it("search counts the budget and records the access", async () => {
        const h = harness();
        const request = seeded(h, 1);
        const search = h.tools.get("search") as PluginTool;
        const result = (await search.execute(
            { query: "topic" },
            callCtx("system:research:run", "500"),
        )) as {
            engine: string;
            searchesLeft: number;
            results: unknown[];
        };
        assert.equal(result.engine, "duckduckgo");
        assert.equal(result.searchesLeft, 0);
        assert.equal(h.store.accesses[0]?.requestId, request.id);
        await assert.rejects(
            search.execute(
                { query: "again" },
                callCtx("system:research:run", "500"),
            ) as Promise<unknown>,
            /No searches left/,
        );
    });

    it("fetch returns markdown with frontmatter", async () => {
        const h = harness();
        seeded(h);
        const text = (await (h.tools.get("fetch") as PluginTool).execute(
            { url: `http://test.example:${port}/short` },
            callCtx("system:research:run", "500"),
        )) as string;
        assert.match(
            text,
            /^---\nurl: "http:\/\/test\.example:\d+\/short"\nfinalUrl: .*\ntitle: "Test page"\nchars: \d+\npageViewsLeft: 1\n---\n/,
        );
        assert.match(text, /A short page about the topic/);
        assert.equal(h.staged.length, 0);
    });

    it("fetch saves a long page to scratch and returns its start", async () => {
        const h = harness({ "research.inlineFetchChars": 500 });
        seeded(h);
        const text = (await (h.tools.get("fetch") as PluginTool).execute(
            { url: `http://test.example:${port}/long` },
            callCtx("system:research:run", "500"),
        )) as string;
        assert.match(text, /savedAt: "\/scratch\/500\/research-fetch-[0-9a-f]{12}\.md"/);
        assert.match(text, /truncated: true/);
        assert.ok(text.length < 1200);
        assert.equal(h.staged[0]?.eventId, "500");
    });

    it("fetch refuses internal addresses and still counts the view", async () => {
        const h = harness();
        const request = seeded(h);
        await assert.rejects(
            (h.tools.get("fetch") as PluginTool).execute(
                { url: "http://169.254.169.254/" },
                callCtx("system:research:run", "500"),
            ) as Promise<unknown>,
            /private or internal[\s\S]*Page views left: 1/,
        );
        assert.equal((await h.store.get(request.id))?.pageViews, 1);
    });
});

describe("tool declarations", () => {
    it("restrict the researcher's tools to the research namespace", () => {
        const h = harness();
        assert.deepEqual(h.tools.get("search")?.namespaces, ["system:research"]);
        assert.deepEqual(h.tools.get("fetch")?.namespaces, ["system:research"]);
        assert.equal(h.tools.get("query")?.namespaces, undefined);
    });

    it("never list the plugin id as a group (the host adds that auto-group and refuses the plugin otherwise)", () => {
        for (const tool of harness().tools.values()) {
            assert.ok(!(tool.groups ?? []).includes("research"), tool.name);
        }
    });
});

after(() => {
    rmSync(workspace, { recursive: true, force: true });
});
