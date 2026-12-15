import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import zlib from "node:zlib";
import { CHROME_MAJOR_VERSION, navigationHeaders } from "./BrowserHeaders.js";
import { assertFetchableUrl, isPrivateAddress, safeFetch } from "./SafeFetch.js";

describe("isPrivateAddress", () => {
    const privateOnes = [
        "127.0.0.1",
        "10.1.2.3",
        "172.20.0.1",
        "192.168.1.10",
        "169.254.169.254",
        "100.64.0.1",
        "0.0.0.0",
        "224.0.0.1",
        "::1",
        "::",
        "fd00::1",
        "fe80::1",
        "::ffff:127.0.0.1",
        "::ffff:7f00:1",
        "64:ff9b::a00:1",
        "2002:c0a8:0101::1",
        "2001:db8::1",
        "ff02::1",
    ];
    for (const address of privateOnes) {
        it(`refuses ${address}`, () => assert.equal(isPrivateAddress(address), true));
    }
    for (const address of [
        "93.184.216.34",
        "1.1.1.1",
        "2606:4700:4700::1111",
        "::ffff:8.8.8.8",
        "2002:0808:0808::1",
    ]) {
        it(`allows ${address}`, () => assert.equal(isPrivateAddress(address), false));
    }
});

describe("assertFetchableUrl", () => {
    it("refuses other schemes, credentials and non-standard ports", () => {
        assert.throws(
            () => assertFetchableUrl(new URL("file:///etc/passwd")),
            /only http and https/,
        );
        assert.throws(() => assertFetchableUrl(new URL("https://a:b@example.com/")), /credentials/);
        assert.throws(
            () => assertFetchableUrl(new URL("http://example.com:8788/")),
            /standard ports/,
        );
        assert.doesNotThrow(() => assertFetchableUrl(new URL("https://example.com:443/x")));
    });
});

describe("safeFetch against a local server", () => {
    let server: http.Server;
    let port: number;
    let base: string;

    before(async () => {
        server = http.createServer((req, res) => {
            if (req.url === "/page") {
                res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
                res.end("<html><body>hello</body></html>");
            } else if (req.url === "/gzip") {
                res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
                res.end(zlib.gzipSync("compressed text"));
            } else if (req.url === "/big") {
                res.writeHead(200, { "content-type": "text/plain" });
                res.end("x".repeat(5000));
            } else if (req.url === "/redirect-internal") {
                res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
                res.end();
            } else if (req.url === "/redirect-local") {
                res.writeHead(301, { location: "/page" });
                res.end();
            } else {
                res.writeHead(404).end();
            }
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        port = (server.address() as AddressInfo).port;
        base = `http://test.example:${port}`;
    });

    after(() => {
        server.close();
    });

    /** Options that let exactly the test server through. */
    function options(extra: object = {}) {
        return {
            timeoutMs: 5000,
            maxBytes: 1000,
            extraPorts: [port],
            allowAddresses: ["127.0.0.1"],
            resolve: async (host: string) =>
                host === "test.example" ? ["127.0.0.1"] : ["10.0.0.5"],
            ...extra,
        };
    }

    it("fetches through the pinned address and reports the content type", async () => {
        const response = await safeFetch(`${base}/page`, options());
        assert.equal(response.status, 200);
        assert.equal(response.contentType, "text/html");
        assert.equal(response.charset, "utf-8");
        assert.match(response.body.toString(), /hello/);
    });

    it("decompresses gzip", async () => {
        const response = await safeFetch(`${base}/gzip`, options());
        assert.equal(response.body.toString(), "compressed text");
    });

    it("follows a relative redirect", async () => {
        const response = await safeFetch(`${base}/redirect-local`, options());
        assert.equal(response.finalUrl, `${base}/page`);
    });

    it("refuses a redirect to the metadata address", async () => {
        await assert.rejects(
            safeFetch(`${base}/redirect-internal`, options()),
            (err: Error & { code?: string }) => {
                assert.equal(err.code, "BlockedAddress");
                return true;
            },
        );
    });

    it("refuses a host that resolves to a private address", async () => {
        await assert.rejects(
            safeFetch(`http://intranet.example:${port}/`, options()),
            /private or internal/,
        );
    });

    it("refuses a mixed public / private DNS answer", async () => {
        await assert.rejects(
            safeFetch(`${base}/page`, options({ resolve: async () => ["127.0.0.1", "10.0.0.9"] })),
            /private or internal/,
        );
    });

    it("refuses loopback without the test allowance", async () => {
        await assert.rejects(
            safeFetch(`http://127.0.0.1:${port}/page`, options({ allowAddresses: [] })),
            /private or internal/,
        );
    });

    it("stops at maxBytes", async () => {
        await assert.rejects(
            safeFetch(`${base}/big`, options()),
            (err: Error & { code?: string }) => err.code === "TooLarge",
        );
    });
});

/** What both test servers' responses offer. */
interface TestResponse {
    writeHead(status: number, headers: Record<string, string>): unknown;
    end(body?: string | Buffer): unknown;
}

describe("safeFetch over TLS", () => {
    const fixtures = path.join(import.meta.dirname, "fixtures");
    const cert = readFileSync(path.join(fixtures, "test-server.crt"), "utf8");
    const key = readFileSync(path.join(fixtures, "test-server.key"), "utf8");
    /** What the servers saw last. */
    const seen: { version?: string; method?: string; headerNames?: string[]; body?: string } = {};

    /** Shared handler of both servers. */
    const handle = (req: http.IncomingMessage | http2.Http2ServerRequest, res: TestResponse) => {
        let body = "";
        req.on("data", (chunk: Buffer) => {
            body += chunk.toString();
        });
        req.on("end", () => {
            seen.version = req.httpVersion;
            seen.method = req.method;
            seen.headerNames = Object.keys(req.headers).filter((name) => !name.startsWith(":"));
            seen.body = body;
            if (req.url === "/post-redirect") {
                res.writeHead(303, { location: "/zstd" });
                res.end();
                return;
            }
            if (req.url === "/zstd") {
                res.writeHead(200, { "content-type": "text/plain", "content-encoding": "zstd" });
                res.end(zlib.zstdCompressSync(Buffer.from("zstd text")));
                return;
            }
            res.writeHead(200, { "content-type": "text/plain" });
            res.end(`hello over ${req.httpVersion}`);
        });
    };

    let h2Server: http2.Http2SecureServer;
    let h1Server: https.Server;
    let h2Port: number;
    let h1Port: number;

    before(async () => {
        h2Server = http2.createSecureServer({ cert, key, allowHTTP1: true }, (req, res) =>
            handle(req, res as unknown as TestResponse),
        );
        h1Server = https.createServer({ cert, key }, (req, res) =>
            handle(req, res as unknown as TestResponse),
        );
        await Promise.all([
            new Promise<void>((resolve) => h2Server.listen(0, "127.0.0.1", resolve)),
            new Promise<void>((resolve) => h1Server.listen(0, "127.0.0.1", resolve)),
        ]);
        h2Port = (h2Server.address() as AddressInfo).port;
        h1Port = (h1Server.address() as AddressInfo).port;
    });

    after(() => {
        h2Server.close();
        h1Server.close();
        h1Server.closeAllConnections();
    });

    /** Options for the TLS test servers. */
    const tlsOptions = (port: number) => ({
        timeoutMs: 5000,
        maxBytes: 10_000,
        extraPorts: [port],
        allowAddresses: ["127.0.0.1"],
        resolve: async () => ["127.0.0.1"],
        tlsCa: cert,
    });

    it("speaks HTTP/2 when the server offers it and keeps the header order", async () => {
        const headers = navigationHeaders({ kind: "google" });
        const response = await safeFetch(`https://test.example:${h2Port}/`, {
            ...tlsOptions(h2Port),
            headers,
        });
        assert.equal(response.body.toString(), "hello over 2.0");
        assert.deepEqual(seen.headerNames, Object.keys(headers));
    });

    it("falls back to HTTP/1.1 on the same TLS connection", async () => {
        const response = await safeFetch(`https://test.example:${h1Port}/`, tlsOptions(h1Port));
        assert.equal(response.body.toString(), "hello over 1.1");
    });

    it("checks the certificate against the URL's host name", async () => {
        await assert.rejects(
            safeFetch(`https://other.example:${h2Port}/`, tlsOptions(h2Port)),
            /FetchFailed|failed/,
        );
    });

    it("posts a form, follows a 303 as GET and decodes zstd", async () => {
        const response = await safeFetch(`https://test.example:${h2Port}/post-redirect`, {
            ...tlsOptions(h2Port),
            method: "POST",
            body: "q=x",
            headers: navigationHeaders({
                kind: "same-origin",
                referer: "https://test.example/",
                isFormPost: true,
            }),
        });
        assert.equal(response.body.toString(), "zstd text");
        assert.equal(seen.method, "GET");
        assert.equal(seen.body, "");
        assert.ok(!seen.headerNames?.includes("content-type"));
    });
});

describe("navigationHeaders", () => {
    it("claims a Google result click: origin-only referer, cross-site", () => {
        const headers = navigationHeaders({ kind: "google" });
        assert.equal(headers.referer, "https://www.google.com/");
        assert.equal(headers["sec-fetch-site"], "cross-site");
        assert.match(headers["user-agent"] ?? "", new RegExp(`Chrome/${CHROME_MAJOR_VERSION}\\.`));
        assert.match(headers["sec-ch-ua"] ?? "", new RegExp(`v="${CHROME_MAJOR_VERSION}"`));
    });
});
