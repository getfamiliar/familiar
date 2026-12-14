import { type ChildProcessByStdio, spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { Readable, Writable } from "node:stream";

/** CDP port on the browser container's loopback. */
export const CONTAINER_CDP_PORT = 9222;

/** Header carrying the gateway token on every request and WebSocket handshake. */
export const BROWSER_TOKEN_HEADER = "x-familiar-browser-token";

/** Paths whose JSON body advertises WebSocket URLs that need rewriting. */
const JSON_PATH_PATTERN = /^\/json(\/(version|list))?\/?(\?.*)?$/;

/** Counters exposed for the experiments. */
export interface GatewayStats {
    httpRequests: number;
    upgrades: number;
    rejected: number;
}

/**
 * Host-side CDP gateway for one browser container. Listens on a random
 * loopback port, requires {@link BROWSER_TOKEN_HEADER}, and tunnels every
 * request through its own `docker exec -i <container> socat STDIO
 * TCP:127.0.0.1:9222` stream — the container publishes no port.
 *
 * `/json/version` and `/json/list` responses are rewritten so their
 * `webSocketDebuggerUrl`s point at the gateway (Stagehand only forwards
 * its headers to a WebSocket URL on the same host and port as `cdpUrl`).
 * {@link internalBrowserWsUrl} keeps the original URL for Stagehand's
 * `extensionCdpUrl`: the extension inside Chromium dials that one itself.
 */
export class CdpGateway {
    readonly token = randomBytes(32).toString("base64url");
    readonly stats: GatewayStats = { httpRequests: 0, upgrades: 0, rejected: 0 };
    private readonly server: http.Server;
    private readonly tunnels = new Set<ChildProcessByStdio<Writable, Readable, null>>();
    private port = 0;
    private browserWsPath: string | undefined;

    /**
     * @param containerName Name of the browser container to tunnel into.
     */
    constructor(private readonly containerName: string) {
        this.server = http.createServer((req, res) => {
            void this.handleHttp(req, res);
        });
        this.server.on("upgrade", (req, socket, head) => {
            this.handleUpgrade(req, socket as Socket, head);
        });
    }

    /**
     * Start listening on `127.0.0.1:<random>`.
     *
     * @returns The gateway's base URL, e.g. `http://127.0.0.1:41234`.
     */
    async listen(): Promise<string> {
        await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
        this.port = (this.server.address() as AddressInfo).port;
        return this.baseUrl;
    }

    /** Base URL to pass as Stagehand's `cdpUrl`. */
    get baseUrl(): string {
        return `http://127.0.0.1:${this.port}`;
    }

    /** Headers to pass to Stagehand's `connect({ headers })`. */
    get headers(): Record<string, string> {
        return { [BROWSER_TOKEN_HEADER]: this.token };
    }

    /**
     * Browser-level WebSocket URL as seen *inside* the container, for
     * Stagehand's `extensionCdpUrl`. Fetches `/json/version` once.
     *
     * @returns e.g. `ws://127.0.0.1:9222/devtools/browser/<id>`.
     */
    async internalBrowserWsUrl(): Promise<string> {
        if (this.browserWsPath === undefined) {
            const { body } = await this.tunnelHttp("GET", "/json/version");
            const version = JSON.parse(body) as { webSocketDebuggerUrl: string };
            this.browserWsPath = new URL(version.webSocketDebuggerUrl).pathname;
        }
        return `ws://127.0.0.1:${CONTAINER_CDP_PORT}${this.browserWsPath}`;
    }

    /** Stop listening and kill all open tunnels. */
    async close(): Promise<void> {
        for (const tunnel of this.tunnels) {
            tunnel.kill();
        }
        this.server.closeAllConnections();
        await new Promise<void>((resolve) => this.server.close(() => resolve()));
    }

    /**
     * Whether the request carries the right token (constant-time compare).
     *
     * @param req Incoming request.
     * @returns true when authorized.
     */
    private isAuthorized(req: http.IncomingMessage): boolean {
        const presented = req.headers[BROWSER_TOKEN_HEADER];
        if (typeof presented !== "string") {
            return false;
        }
        const expected = Buffer.from(this.token);
        const actual = Buffer.from(presented);
        return actual.length === expected.length && timingSafeEqual(actual, expected);
    }

    /**
     * Open a raw byte tunnel to Chromium's DevTools port in the container.
     *
     * @returns The `docker exec` child; stdin/stdout are the tunnel ends.
     */
    private openTunnel(): ChildProcessByStdio<Writable, Readable, null> {
        const proc = spawn(
            "docker",
            [
                "exec",
                "-i",
                this.containerName,
                "socat",
                "STDIO",
                `TCP:127.0.0.1:${CONTAINER_CDP_PORT}`,
            ],
            { stdio: ["pipe", "pipe", "ignore"] },
        );
        this.tunnels.add(proc);
        proc.on("close", () => this.tunnels.delete(proc));
        // A tunnel can die mid-write (browser gone, container stopped). The
        // resulting EPIPE must end this tunnel, never the host process.
        proc.stdin.on("error", () => proc.kill());
        proc.stdout.on("error", () => proc.kill());
        return proc;
    }

    /**
     * Send one HTTP/1.1 request (`Connection: close`) through a fresh tunnel
     * and read the reply by its `Content-Length` (DevTools HTTP refuses 1.0).
     *
     * @param method HTTP method.
     * @param pathAndQuery Request target.
     * @returns Status code and body.
     */
    private tunnelHttp(
        method: string,
        pathAndQuery: string,
    ): Promise<{ status: number; body: string }> {
        return new Promise((resolve, reject) => {
            const tunnel = this.openTunnel();
            let raw = Buffer.alloc(0);
            let settled = false;
            const finish = (result: { status: number; body: string } | Error): void => {
                if (settled) {
                    return;
                }
                settled = true;
                tunnel.kill();
                if (result instanceof Error) {
                    reject(result);
                } else {
                    resolve(result);
                }
            };
            const tryParse = (final: boolean): void => {
                const split = raw.indexOf("\r\n\r\n");
                if (split < 0) {
                    if (final) {
                        finish(
                            new Error(
                                `CDP gateway: no HTTP response from ${this.containerName} for ${pathAndQuery}`,
                            ),
                        );
                    }
                    return;
                }
                const head = raw.subarray(0, split).toString("latin1");
                const body = raw.subarray(split + 4);
                const length = /\r\ncontent-length:\s*(\d+)/i.exec(head)?.[1];
                if (length !== undefined && body.length < Number(length) && !final) {
                    return;
                }
                if (length === undefined && !final) {
                    return;
                }
                const status = Number(head.split(" ")[1] ?? 502);
                const bytes = length === undefined ? body : body.subarray(0, Number(length));
                finish({ status, body: bytes.toString("utf8") });
            };
            tunnel.stdout.on("data", (chunk: Buffer) => {
                raw = Buffer.concat([raw, chunk]);
                tryParse(false);
            });
            tunnel.on("error", (error) => finish(error));
            tunnel.on("close", () => tryParse(true));
            tunnel.stdin.write(
                `${method} ${pathAndQuery} HTTP/1.1\r\nHost: 127.0.0.1:${CONTAINER_CDP_PORT}\r\nConnection: close\r\n\r\n`,
            );
        });
    }

    /**
     * Plain HTTP (DevTools discovery endpoints): tunnel, rewrite WS URLs.
     *
     * @param req Incoming request.
     * @param res Response to write.
     */
    private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        if (!this.isAuthorized(req)) {
            this.stats.rejected++;
            res.writeHead(401).end("unauthorized");
            return;
        }
        this.stats.httpRequests++;
        try {
            const target = req.url ?? "/";
            const { status, body } = await this.tunnelHttp(req.method ?? "GET", target);
            const rewritten = JSON_PATH_PATTERN.test(target)
                ? body.replaceAll(
                      `ws://127.0.0.1:${CONTAINER_CDP_PORT}/`,
                      `ws://127.0.0.1:${this.port}/`,
                  )
                : body;
            res.writeHead(status, { "content-type": "application/json; charset=UTF-8" }).end(
                rewritten,
            );
        } catch (error) {
            res.writeHead(502).end(error instanceof Error ? error.message : String(error));
        }
    }

    /**
     * WebSocket upgrade: replay the handshake (Host rewritten, token
     * removed) into a fresh tunnel and splice both directions.
     *
     * @param req Upgrade request.
     * @param socket Client socket.
     * @param head First packet after the headers.
     */
    private handleUpgrade(req: http.IncomingMessage, socket: Socket, head: Buffer): void {
        if (!this.isAuthorized(req)) {
            this.stats.rejected++;
            socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
            return;
        }
        this.stats.upgrades++;
        const lines = [
            `${req.method} ${req.url} HTTP/1.1`,
            `Host: 127.0.0.1:${CONTAINER_CDP_PORT}`,
        ];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
            const name = req.rawHeaders[i] ?? "";
            const lower = name.toLowerCase();
            if (lower === "host" || lower === BROWSER_TOKEN_HEADER) {
                continue;
            }
            lines.push(`${name}: ${req.rawHeaders[i + 1] ?? ""}`);
        }
        const tunnel = this.openTunnel();
        tunnel.stdin.write(`${lines.join("\r\n")}\r\n\r\n`);
        if (head.length > 0) {
            tunnel.stdin.write(head);
        }
        socket.pipe(tunnel.stdin);
        tunnel.stdout.pipe(socket);
        socket.on("error", () => tunnel.kill());
        socket.on("close", () => tunnel.kill());
        tunnel.on("close", () => socket.destroy());
    }
}
