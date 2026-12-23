import { strict as assert } from "node:assert";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import {
    createServer,
    type IncomingMessage,
    type RequestListener,
    request,
    type Server,
    type ServerResponse,
} from "node:http";
import type { request as httpsRequest, RequestOptions } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createGzip } from "node:zlib";
import { BASTION_TOKEN_HEADER, LLM_CAPTURE_ID_HEADER, type Logger } from "@getfamiliar/shared";
import type { ResolvedProvider } from "../models/ProviderResolution.js";
import type { Bastion } from "./Bastion.js";
import { buildProviders, ReverseProxy, sanitizeHeaders } from "./ReverseProxy.js";

describe("sanitizeHeaders", () => {
    it("never forwards the bastion token or inbound auth upstream", () => {
        const out = sanitizeHeaders({
            [BASTION_TOKEN_HEADER]: "secret",
            Authorization: "Bearer via-proxy",
            "x-api-key": "via-proxy",
            "Content-Type": "application/json",
        });
        assert.deepEqual(out, { "content-type": "application/json" });
    });
});

/** Listen on a free loopback port. */
async function listen(handler: RequestListener): Promise<{ server: Server; port: number }> {
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { server, port: (server.address() as AddressInfo).port };
}

/** Poll until the condition holds; fails after two seconds. */
async function until(condition: () => boolean): Promise<void> {
    for (let i = 0; i < 200; i++) {
        if (condition()) {
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail("condition not met in time");
}

/** A capturing proxy in front of an upstream handler; plain HTTP instead of TLS. */
async function startProxy(upstreamHandler: RequestListener) {
    const captureDir = mkdtempSync(join(tmpdir(), "familiar-proxy-"));
    const upstream = await listen(upstreamHandler);
    const log = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;
    const proxy = new ReverseProxy({
        providers: { p: { upstreamBase: "https://upstream.test/v1", applyAuth: () => undefined } },
        log,
        captureModelHttpRequestBodies: true,
        captureDir,
        requestUpstream: ((options: RequestOptions, onResponse: (res: IncomingMessage) => void) =>
            request(
                { ...options, hostname: "127.0.0.1", port: upstream.port },
                onResponse,
            )) as unknown as typeof httpsRequest,
    });
    let handle: (req: IncomingMessage, res: ServerResponse, restPath: string) => void = () =>
        assert.fail("proxy not registered");
    await proxy.start({
        registerPrefix: (_prefix: string, handler: typeof handle) => {
            handle = handler;
        },
    } as unknown as Bastion);
    const front = await listen((req, res) => handle(req, res, req.url ?? "/"));
    return {
        url: `http://127.0.0.1:${front.port}/p/chat/completions`,
        responseCapture: () => {
            const name = readdirSync(captureDir).find((file) => file.endsWith(".resp.log"));
            return name === undefined ? "" : readFileSync(join(captureDir, name), "utf8");
        },
        close: () => {
            for (const { server } of [front, upstream]) {
                server.closeAllConnections();
                server.close();
            }
            rmSync(captureDir, { recursive: true, force: true });
        },
    };
}

describe("aborted model calls", () => {
    for (const isCompressed of [false, true]) {
        it(`stops the upstream and keeps the partial stream when the client gives up (${isCompressed ? "gzip" : "plain"})`, async () => {
            let isUpstreamClosed = false;
            const proxy = await startProxy((req, res) => {
                req.resume();
                res.on("close", () => {
                    isUpstreamClosed = true;
                });
                res.writeHead(200, {
                    "content-type": "text/event-stream",
                    ...(isCompressed ? { "content-encoding": "gzip" } : {}),
                });
                if (!isCompressed) {
                    res.write("data: thinking\n\n");
                    return;
                }
                const gzip = createGzip();
                gzip.pipe(res);
                gzip.write("data: thinking\n\n");
                gzip.flush();
            });
            try {
                const controller = new AbortController();
                const res = await fetch(proxy.url, {
                    method: "POST",
                    body: "{}",
                    signal: controller.signal,
                });
                assert.ok(res.headers.get(LLM_CAPTURE_ID_HEADER));
                await res.body?.getReader().read();
                controller.abort();
                await until(() => isUpstreamClosed);
                await until(() => proxy.responseCapture().includes("[client aborted"));
                assert.match(
                    proxy.responseCapture(),
                    /data: thinking[\s\S]*\[client aborted the request\]/,
                );
            } finally {
                proxy.close();
            }
        });
    }

    it("stops the upstream when the client gives up before the response started", async () => {
        let isUpstreamClosed = false;
        let hasRequest = false;
        const proxy = await startProxy((req, res) => {
            req.resume();
            hasRequest = true;
            res.on("close", () => {
                isUpstreamClosed = true;
            });
        });
        try {
            const controller = new AbortController();
            const pending = fetch(proxy.url, {
                method: "POST",
                body: "{}",
                signal: controller.signal,
            });
            pending.catch(() => undefined);
            await until(() => hasRequest);
            controller.abort();
            await until(() => isUpstreamClosed);
            await until(() => proxy.responseCapture().includes("before the response started"));
        } finally {
            proxy.close();
        }
    });

    it("breaks the client connection when the upstream breaks off", async () => {
        const proxy = await startProxy((req, res) => {
            req.resume();
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write("data: half\n\n");
            setTimeout(() => res.destroy(), 20);
        });
        try {
            const res = await fetch(proxy.url, { method: "POST", body: "{}" });
            await assert.rejects(async () => res.text());
            await until(() => proxy.responseCapture().includes("[upstream broke off"));
            assert.match(proxy.responseCapture(), /data: half/);
        } finally {
            proxy.close();
        }
    });
});

describe("buildProviders", () => {
    it("maps providers to upstream URLs + auth from their npm package", () => {
        const providers = buildProviders([
            { key: "openai", apiKey: "okey", npmPackage: "@ai-sdk/openai" },
            { key: "anthropic", apiKey: "akey", npmPackage: "@ai-sdk/anthropic" },
        ]);
        assert.equal(providers.openai?.upstreamBase, "https://api.openai.com/v1");
        assert.equal(providers.anthropic?.upstreamBase, "https://api.anthropic.com/v1");

        const openaiHeaders: Record<string, string | string[]> = {};
        providers.openai?.applyAuth(openaiHeaders);
        assert.equal(openaiHeaders.authorization, "Bearer okey");

        const anthropicHeaders: Record<string, string | string[]> = {};
        providers.anthropic?.applyAuth(anthropicHeaders);
        assert.equal(anthropicHeaders["x-api-key"], "akey");
        assert.equal(anthropicHeaders["anthropic-version"], "2023-06-01");
    });

    it("uses the explicit apiEndpoint for an openai-compatible provider", () => {
        const providers = buildProviders([
            {
                key: "featherless",
                apiKey: "fkey",
                npmPackage: "@ai-sdk/openai-compatible",
                apiEndpoint: "https://api.featherless.ai/v1",
            },
        ]);
        assert.equal(providers.featherless?.upstreamBase, "https://api.featherless.ai/v1");
        const headers: Record<string, string | string[]> = {};
        providers.featherless?.applyAuth(headers);
        assert.equal(headers.authorization, "Bearer fkey");
    });

    it("strips a trailing slash from the resolved upstream base", () => {
        const providers = buildProviders([
            {
                key: "gateway",
                apiKey: "k",
                npmPackage: "@ai-sdk/openai-compatible",
                apiEndpoint: "https://api.example.com/",
            },
        ]);
        assert.equal(providers.gateway?.upstreamBase, "https://api.example.com");
    });

    it("throws for an unsupported npm package", () => {
        assert.throws(
            () => buildProviders([{ key: "x", apiKey: "k", npmPackage: "@ai-sdk/cohere" }]),
            /unsupported npm package/,
        );
    });

    it("throws for an openai-compatible provider with no apiEndpoint", () => {
        assert.throws(
            () =>
                buildProviders([
                    { key: "x", apiKey: "k", npmPackage: "@ai-sdk/openai-compatible" },
                ]),
            /has no default base URL/,
        );
    });

    it("returns an empty map when nothing is configured", () => {
        assert.deepEqual(buildProviders([] as ResolvedProvider[]), {});
    });
});
