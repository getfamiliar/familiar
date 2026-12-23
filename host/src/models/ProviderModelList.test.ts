import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { Logger } from "@getfamiliar/shared";
import { ProviderModelList, parseModelList } from "./ProviderModelList.js";

const MINUTE_MS = 60_000;
const silentLog = { info() {}, warn() {} } as unknown as Logger;

/** A list against a scripted endpoint and a settable clock. */
function harness(respond: () => Response) {
    const requests: { url: string; init: RequestInit }[] = [];
    const clock = { now: 1_000_000 };
    const list = new ProviderModelList({
        resolveProvider: async (key) =>
            key === "gateway"
                ? {
                      key,
                      apiKey: "k",
                      npmPackage: "@ai-sdk/openai-compatible",
                      apiEndpoint: "https://gateway.example/v1/",
                  }
                : undefined,
        log: silentLog,
        now: () => clock.now,
        fetch: (async (url: string, init: RequestInit) => {
            requests.push({ url, init });
            return respond();
        }) as unknown as typeof fetch,
    });
    return { list, requests, clock };
}

const BODY = { data: [{ id: "alias:large", context_length: 524_288, max_output_length: 65_536 }] };

describe("parseModelList", () => {
    it("reads limits under the names providers use", () => {
        const models = parseModelList({
            data: [
                {
                    id: "a",
                    context_length: 1000,
                    max_output_length: 100,
                    supported_features: ["tools", "reasoning"],
                },
                { id: "b", max_model_len: 2000 },
                { id: "c", context_length: 3000, top_provider: { max_completion_tokens: 300 } },
                { id: "d", context_window: 4000, max_tokens: 400 },
                { id: "e", context_length: 0, max_output_length: "many" },
                { name: "no id" },
                null,
            ],
        });
        assert.deepEqual(
            [...models].map(([id, meta]) => [id, meta.contextLimit, meta.outputLimit]),
            [
                ["a", 1000, 100],
                ["b", 2000, undefined],
                ["c", 3000, 300],
                ["d", 4000, 400],
                ["e", undefined, undefined],
            ],
        );
        assert.equal(models.get("a")?.toolCall, true);
        assert.equal(models.get("a")?.reasoning, true);
        assert.equal(models.get("b")?.toolCall, undefined);
    });

    it("drops an output limit that covers the whole context window", () => {
        const models = parseModelList([
            { id: "a", context_length: 1000, max_completion_tokens: 1000 },
        ]);
        assert.deepEqual(models.get("a")?.contextLimit, 1000);
        assert.equal(models.get("a")?.outputLimit, undefined);
    });

    it("yields nothing for an unexpected body", () => {
        assert.equal(parseModelList({ error: "nope" }).size, 0);
        assert.equal(parseModelList(null).size, 0);
    });
});

describe("ProviderModelList", () => {
    it("asks the provider once, with its key, for parallel and later lookups", async () => {
        const { list, requests } = harness(() => Response.json(BODY));
        const [first, second] = await Promise.all([
            list.lookup("gateway", "alias:large"),
            list.lookup("gateway", "alias:large"),
        ]);
        assert.equal(first?.outputLimit, 65_536);
        assert.deepEqual(second, first);
        await list.lookup("gateway", "alias:large");
        assert.equal(requests.length, 1);
        assert.equal(requests[0]?.url, "https://gateway.example/v1/models");
        const headers = requests[0]?.init.headers as Record<string, string>;
        assert.equal(headers.authorization, "Bearer k");
        assert.equal(requests[0]?.init.redirect, "error");
    });

    it("asks again for a missing model, but not right away", async () => {
        const { list, requests, clock } = harness(() => Response.json(BODY));
        assert.equal(await list.lookup("gateway", "new"), undefined);
        await list.lookup("gateway", "new");
        assert.equal(requests.length, 1);
        clock.now += 11 * MINUTE_MS;
        await list.lookup("gateway", "alias:large");
        assert.equal(requests.length, 1);
        await list.lookup("gateway", "new");
        assert.equal(requests.length, 2);
    });

    it("keeps the old list when a refresh fails", async () => {
        let isUp = true;
        const { list, requests, clock } = harness(() =>
            isUp ? Response.json(BODY) : new Response("down", { status: 503 }),
        );
        await list.lookup("gateway", "alias:large");
        isUp = false;
        clock.now += 25 * 60 * MINUTE_MS;
        const meta = await list.lookup("gateway", "alias:large");
        assert.equal(requests.length, 2);
        assert.equal(meta?.contextLimit, 524_288);
    });

    it("answers undefined for unknown providers and unreadable lists", async () => {
        const { list } = harness(() => new Response("<html>"));
        assert.equal(await list.lookup("gateway", "x"), undefined);
        assert.equal(await list.lookup("other", "x"), undefined);
    });
});
