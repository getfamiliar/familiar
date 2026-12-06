import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { describeGraphUrl, GraphTimeoutError, graphFetch } from "./GraphHttp.js";

const originalFetch = globalThis.fetch;

/**
 * `graphFetch` unrefs its time-limit timer on purpose (a hanging request
 * must not keep the process alive). In these tests that timer is the
 * only pending work, and Node 22's test runner cancels a test whose
 * promise is pending once the event loop has nothing ref'd left — so
 * keep the loop alive with a ref'd no-op interval for the whole file.
 */
let keepAlive: NodeJS.Timeout | undefined;

before(() => {
    keepAlive = setInterval(() => {}, 60_000);
});

after(() => {
    clearInterval(keepAlive);
});

afterEach(() => {
    globalThis.fetch = originalFetch;
});

/** A fetch that never answers but honours its abort signal, like undici's. */
function hangingFetch(): typeof fetch {
    return ((_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
                once: true,
            });
        })) as typeof fetch;
}

describe("graphFetch time limit", () => {
    it("fails a request that never answers with GraphTimeoutError", async () => {
        globalThis.fetch = hangingFetch();
        await assert.rejects(
            graphFetch(async () => "token", "GET", "https://graph.example/v1.0/me?$deltatoken=x", {
                timeoutMs: 50,
            }),
            (err: unknown) =>
                err instanceof GraphTimeoutError &&
                err.message === "Graph GET https://graph.example/v1.0/me?… timed out after 0s",
        );
    });

    it("fails a token provider that never resolves", async () => {
        let isFetchCalled = false;
        globalThis.fetch = (async () => {
            isFetchCalled = true;
            return new Response("{}");
        }) as typeof fetch;
        await assert.rejects(
            graphFetch(() => new Promise<string>(() => {}), "GET", "https://graph.example/x", {
                timeoutMs: 50,
            }),
            (err: unknown) =>
                err instanceof GraphTimeoutError && err.message.startsWith("Graph token refresh"),
        );
        assert.equal(isFetchCalled, false);
    });

    it("bounds a stalled body when isBodyInTimeout is set", async () => {
        globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
            const body = new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode('{"value":'));
                    init?.signal?.addEventListener(
                        "abort",
                        () => controller.error(init.signal?.reason),
                        { once: true },
                    );
                },
            });
            return Promise.resolve(new Response(body, { status: 200 }));
        }) as typeof fetch;
        await assert.rejects(
            graphFetch(async () => "token", "GET", "https://graph.example/x", {
                timeoutMs: 50,
                isBodyInTimeout: true,
            }),
            GraphTimeoutError,
        );
    });

    it("hands back a readable buffered body when isBodyInTimeout is set", async () => {
        globalThis.fetch = (async () =>
            new Response('{"value":[1]}', { status: 200 })) as typeof fetch;
        const response = await graphFetch(async () => "token", "GET", "https://graph.example/x", {
            isBodyInTimeout: true,
        });
        assert.deepEqual(await response.json(), { value: [1] });
    });
});

describe("describeGraphUrl", () => {
    it("drops the query string", () => {
        assert.equal(
            describeGraphUrl("https://graph.example/a/delta?$deltatoken=abc"),
            "https://graph.example/a/delta?…",
        );
        assert.equal(describeGraphUrl("https://graph.example/a"), "https://graph.example/a");
    });
});
