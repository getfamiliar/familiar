import dns from "node:dns";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import net from "node:net";
import type { Readable } from "node:stream";
import tls from "node:tls";
import zlib from "node:zlib";

/** Why a fetch was refused or failed; the code goes to the agent as `ToolError` code. */
export class SafeFetchError extends Error {
    /**
     * @param code Stable code (`BlockedUrl`, `BlockedAddress`, `TooLarge`, …).
     * @param message Self-contained message.
     */
    constructor(
        readonly code: string,
        message: string,
    ) {
        super(message);
        this.name = "SafeFetchError";
    }
}

/** Resolves a host name to every address (injectable for tests). */
export type HostResolver = (hostname: string) => Promise<readonly string[]>;

/** Options of {@link safeFetch}. */
export interface SafeFetchOptions {
    /** Whole-fetch timeout, redirects included. */
    readonly timeoutMs: number;
    /** Largest (decompressed) body read; a larger one fails with `TooLarge`. */
    readonly maxBytes: number;
    /** Most redirects followed. Default 5. */
    readonly maxRedirects?: number;
    /** Request method. Default `GET`. */
    readonly method?: "GET" | "POST";
    /** Request body (with `POST`). */
    readonly body?: string;
    /**
     * Request headers in the order they are sent (`navigationHeaders`).
     * `accept-encoding` is added when missing.
     */
    readonly headers?: Readonly<Record<string, string>>;
    /** Host resolver; default `dns.lookup` with `all: true`. */
    readonly resolve?: HostResolver;
    /**
     * Ports allowed besides 80 / 443. Only tests pass one (a local test
     * server); production keeps the default empty list.
     */
    readonly extraPorts?: readonly number[];
    /**
     * Treat these addresses as public. Only tests pass one (the loopback
     * test server); production never does.
     */
    readonly allowAddresses?: readonly string[];
    /**
     * Trusted CA certificates instead of the system roots. Only tests
     * pass one (a self-signed test server); production never does.
     */
    readonly tlsCa?: string;
    /** Aborts the fetch. */
    readonly signal?: AbortSignal;
}

/** A fetched response. */
export interface SafeFetchResponse {
    /** URL after redirects. */
    readonly finalUrl: string;
    readonly status: number;
    /** Lower-case media type without parameters (`text/html`), `""` when absent. */
    readonly contentType: string;
    /** Charset from the content type, if any. */
    readonly charset: string | undefined;
    /** Decompressed body. */
    readonly body: Buffer;
}

/** Status codes that redirect. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** IPv4 ranges that are not publicly routable. */
const PRIVATE_V4: ReadonlyArray<readonly [string, number]> = [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.88.99.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4],
];

/**
 * Parse dotted IPv4 to a number.
 *
 * @param ip Dotted quad.
 * @returns The 32-bit value.
 */
function ipv4ToNumber(ip: string): number {
    return ip.split(".").reduce((acc, part) => acc * 256 + Number(part), 0);
}

/**
 * Whether an IPv4 address lies in a non-public range.
 *
 * @param address Dotted quad.
 * @returns `true` when it must not be reached.
 */
function isPrivateV4(address: string): boolean {
    const value = ipv4ToNumber(address);
    return PRIVATE_V4.some(([base, bits]) => {
        const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
        return (value & mask) >>> 0 === (ipv4ToNumber(base) & mask) >>> 0;
    });
}

/**
 * Expand an IPv6 address to its eight 16-bit groups.
 *
 * @param address IPv6 address (no zone id).
 * @returns The groups, or `null` when it doesn't parse.
 */
function ipv6Groups(address: string): number[] | null {
    let text = address.toLowerCase();
    const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
    if (dotted?.[1]) {
        const value = ipv4ToNumber(dotted[1]);
        text = `${text.slice(0, dotted.index)}${(value >>> 16).toString(16)}:${(value & 0xffff).toString(16)}`;
    }
    const halves = text.split("::");
    if (halves.length > 2) {
        return null;
    }
    const head = halves[0] ? halves[0].split(":") : [];
    const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
    const missing = 8 - head.length - tail.length;
    if (halves.length === 1 ? missing !== 0 : missing < 1) {
        return null;
    }
    const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tail].map(
        (g) => Number.parseInt(g, 16),
    );
    return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff)
        ? groups
        : null;
}

/**
 * Whether an address is not publicly routable. IPv4: private, loopback,
 * link-local, CGNAT, documentation, benchmark, multicast, reserved. IPv6:
 * everything outside global unicast `2000::/3`, plus documentation,
 * Teredo and 6to4 / IPv4-mapped / NAT64 forms of private IPv4 addresses.
 * Logic as in the browser plugin's egress proxy, which may only use node
 * builtins and so cannot share it.
 *
 * @param address IP address.
 * @returns `true` when it must not be reached.
 */
export function isPrivateAddress(address: string): boolean {
    const bare = address.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
    if (net.isIPv4(bare)) {
        return isPrivateV4(bare);
    }
    if (!net.isIPv6(bare)) {
        return true;
    }
    const groups = ipv6Groups(bare);
    if (groups === null) {
        return true;
    }
    const embeddedV4 = (high: number, low: number): string =>
        [high >>> 8, high & 0xff, low >>> 8, low & 0xff].join(".");
    const isMapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
    const isNat64 =
        groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0);
    if (isMapped || isNat64) {
        return isPrivateV4(embeddedV4(groups[6] ?? 0, groups[7] ?? 0));
    }
    const first = groups[0] ?? 0;
    if ((first & 0xe000) !== 0x2000) {
        return true; // not global unicast: loopback, ::, ULA, link-local, multicast, …
    }
    if (first === 0x2001 && (groups[1] === 0x0db8 || groups[1] === 0)) {
        return true; // documentation, Teredo
    }
    if (first === 0x2002) {
        return isPrivateV4(embeddedV4(groups[1] ?? 0, groups[2] ?? 0)); // 6to4
    }
    return false;
}

/**
 * Default resolver: every address of the host.
 *
 * @param hostname Host name.
 * @returns The addresses.
 */
const defaultResolve: HostResolver = async (hostname) => {
    const entries = await dns.promises.lookup(hostname, { all: true, verbatim: true });
    return entries.map((entry) => entry.address);
};

/**
 * Check scheme, credentials and port of a URL.
 *
 * @param url The URL.
 * @param extraPorts Ports allowed besides 80 / 443.
 * @throws {SafeFetchError} `BlockedUrl` when it may not be fetched.
 */
export function assertFetchableUrl(url: URL, extraPorts: readonly number[] = []): void {
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new SafeFetchError(
            "BlockedUrl",
            `only http and https URLs can be fetched (got ${url.protocol})`,
        );
    }
    if (url.username !== "" || url.password !== "") {
        throw new SafeFetchError(
            "BlockedUrl",
            "URLs with credentials (user:pass@) are not fetched",
        );
    }
    if (url.port !== "" && !extraPorts.includes(Number(url.port))) {
        throw new SafeFetchError(
            "BlockedUrl",
            `only the standard ports 80 and 443 are allowed (got ${url.port})`,
        );
    }
}

/**
 * Resolve the URL's host and pick a public address. Every resolved
 * address must be public — a host with one private address is refused,
 * so DNS answers mixing public and internal targets don't help.
 *
 * @param url The URL.
 * @param options Resolver and test allowances.
 * @returns The address to connect to.
 * @throws {SafeFetchError} `BlockedAddress` or `DnsFailed`.
 */
async function resolvePublicAddress(url: URL, options: SafeFetchOptions): Promise<string> {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const allowed = options.allowAddresses ?? [];
    let addresses: readonly string[];
    if (net.isIP(host)) {
        addresses = [host];
    } else {
        try {
            addresses = await (options.resolve ?? defaultResolve)(host);
        } catch (err) {
            throw new SafeFetchError(
                "DnsFailed",
                `could not resolve ${host}: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
    }
    if (addresses.length === 0) {
        throw new SafeFetchError("DnsFailed", `${host} has no address`);
    }
    if (addresses.some((address) => isPrivateAddress(address) && !allowed.includes(address))) {
        throw new SafeFetchError(
            "BlockedAddress",
            `${host} points to a private or internal network address`,
        );
    }
    return addresses[0] ?? "";
}

/**
 * Fetch an http(s) URL without reaching anything internal (SSRF):
 * scheme, credentials and port are checked; the host is resolved here
 * and the connection goes to exactly the checked address (no second DNS
 * lookup, so DNS rebinding can't swap it); every redirect hop is checked
 * the same way; the body is read up to `maxBytes` after decompression.
 *
 * @param rawUrl URL to fetch.
 * @param options Limits and headers.
 * @returns The final response.
 * @throws {SafeFetchError} When refused, too large, timed out or the redirect chain is too long.
 */
export async function safeFetch(
    rawUrl: string,
    options: SafeFetchOptions,
): Promise<SafeFetchResponse> {
    const timeout = AbortSignal.timeout(options.timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const maxRedirects = options.maxRedirects ?? 5;
    let url = parseUrl(rawUrl);
    let spec: RequestSpec = {
        method: options.method ?? "GET",
        headers: withAcceptEncoding(options.headers ?? {}),
        body: options.body,
    };
    for (let hop = 0; ; hop++) {
        assertFetchableUrl(url, options.extraPorts);
        const address = await resolvePublicAddress(url, options);
        const response = await requestOnce(url, address, spec, options, signal);
        if (REDIRECT_STATUSES.has(response.status) && response.location !== undefined) {
            response.stream.resume();
            if (hop >= maxRedirects) {
                throw new SafeFetchError("TooManyRedirects", `more than ${maxRedirects} redirects`);
            }
            url = parseUrl(new URL(response.location, url).toString());
            if (spec.method === "POST" && response.status !== 307 && response.status !== 308) {
                spec = {
                    method: "GET",
                    headers: withoutBodyHeaders(spec.headers),
                    body: undefined,
                };
            }
            continue;
        }
        const body = await readBody(response.stream, response.encoding, options.maxBytes, signal);
        const [mediaType = "", ...params] = (response.contentType ?? "").split(";");
        const charset = params
            .map((param) => /^\s*charset\s*=\s*"?([^";\s]+)/i.exec(param)?.[1])
            .find((value) => value !== undefined);
        return {
            finalUrl: url.toString(),
            status: response.status,
            contentType: mediaType.trim().toLowerCase(),
            charset: charset?.toLowerCase(),
            body,
        };
    }
}

/**
 * Add `accept-encoding` (at the end) when the caller didn't set it.
 *
 * @param headers Caller's headers.
 * @returns Headers with `accept-encoding`.
 */
function withAcceptEncoding(headers: Readonly<Record<string, string>>): Record<string, string> {
    return "accept-encoding" in headers
        ? { ...headers }
        : { ...headers, "accept-encoding": "gzip, deflate, br, zstd" };
}

/**
 * Drop the headers that describe a request body, for a POST that a
 * redirect turned into a GET.
 *
 * @param headers The POST's headers.
 * @returns The GET's headers.
 */
function withoutBodyHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
    return Object.fromEntries(
        Object.entries(headers).filter(([name]) => name !== "content-type" && name !== "origin"),
    );
}

/**
 * Parse a URL or fail with `BlockedUrl`.
 *
 * @param raw URL text.
 * @returns The URL.
 * @throws {SafeFetchError} When it does not parse.
 */
function parseUrl(raw: string): URL {
    try {
        return new URL(raw);
    } catch {
        throw new SafeFetchError("BlockedUrl", `not a valid URL: ${raw.slice(0, 200)}`);
    }
}

/** Head of a response, body still unread. */
interface RawResponse {
    readonly status: number;
    readonly location: string | undefined;
    readonly contentType: string | undefined;
    readonly encoding: string | undefined;
    readonly stream: Readable;
}

/** Method, headers and body of one request. */
interface RequestSpec {
    readonly method: "GET" | "POST";
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string | undefined;
}

/**
 * Turn a connection or request error into a {@link SafeFetchError}.
 *
 * @param url Target, for the message.
 * @param err The error.
 * @param signal Abort signal; aborted means timeout or cancel.
 * @returns The error to throw.
 */
function connectionError(url: URL, err: unknown, signal: AbortSignal): SafeFetchError {
    if (signal.aborted) {
        return new SafeFetchError("Timeout", `fetching ${url.host} timed out or was aborted`);
    }
    return new SafeFetchError(
        "FetchFailed",
        `fetching ${url.host} failed: ${err instanceof Error ? err.message : String(err)}`,
    );
}

/**
 * One request to a pinned address. https connects TLS to exactly the
 * vetted address (certificate checked against the URL's host name) and
 * offers HTTP/2 like a browser; a server without HTTP/2 gets HTTP/1.1 on
 * the same socket. Plain http goes through `http.request` with a
 * `lookup` override that hands out only the vetted address.
 *
 * @param url Target.
 * @param address Vetted address.
 * @param spec Method, headers, body.
 * @param options Test allowances (`tlsCa`).
 * @param signal Abort signal.
 * @returns The response head and body stream.
 * @throws {SafeFetchError} `Timeout` or `FetchFailed`.
 */
async function requestOnce(
    url: URL,
    address: string,
    spec: RequestSpec,
    options: SafeFetchOptions,
    signal: AbortSignal,
): Promise<RawResponse> {
    if (url.protocol === "http:") {
        return requestHttp1(url, spec, signal, { lookup: pinnedLookup(address) });
    }
    const socket = await connectTls(url, address, options, signal);
    if (socket.alpnProtocol === "h2") {
        return requestHttp2(url, socket, spec, signal);
    }
    return requestHttp1(url, spec, signal, { createConnection: () => socket });
}

/**
 * A `lookup` that answers every query with the vetted address.
 *
 * @param address Vetted address.
 * @returns The lookup function.
 */
function pinnedLookup(address: string): http.RequestOptions["lookup"] {
    const family = net.isIPv6(address) ? 6 : 4;
    return (_host, lookupOptions, callback) => {
        if ((lookupOptions as { all?: boolean }).all === true) {
            (
                callback as unknown as (
                    err: null,
                    list: { address: string; family: number }[],
                ) => void
            )(null, [{ address, family }]);
            return;
        }
        callback(null, address, family);
    };
}

/**
 * Open a TLS connection to the vetted address, offering `h2` and
 * `http/1.1` via ALPN.
 *
 * @param url Target (host name for SNI and the certificate check, port).
 * @param address Vetted address.
 * @param options Test allowances (`tlsCa`).
 * @param signal Abort signal.
 * @returns The connected socket.
 * @throws {SafeFetchError} `Timeout` or `FetchFailed`.
 */
function connectTls(
    url: URL,
    address: string,
    options: SafeFetchOptions,
    signal: AbortSignal,
): Promise<tls.TLSSocket> {
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    return new Promise((resolve, reject) => {
        const socket = tls.connect({
            host: address,
            port: url.port === "" ? 443 : Number(url.port),
            servername: net.isIP(hostname) ? undefined : hostname,
            ALPNProtocols: ["h2", "http/1.1"],
            ...(options.tlsCa === undefined ? {} : { ca: options.tlsCa }),
        });
        const onAbort = (): void => {
            socket.destroy(new Error("aborted"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        socket.once("secureConnect", () => {
            signal.removeEventListener("abort", onAbort);
            resolve(socket);
        });
        socket.once("error", (err) => {
            signal.removeEventListener("abort", onAbort);
            reject(connectionError(url, err, signal));
        });
    });
}

/**
 * An HTTP/1.1 request through `http` / `https`.
 *
 * @param url Target.
 * @param spec Method, headers, body.
 * @param signal Abort signal.
 * @param connection Pinned lookup (plain http) or the TLS socket.
 * @returns The response head and body stream.
 */
function requestHttp1(
    url: URL,
    spec: RequestSpec,
    signal: AbortSignal,
    connection: Pick<http.RequestOptions, "lookup" | "createConnection">,
): Promise<RawResponse> {
    const transport = url.protocol === "https:" ? https : http;
    return new Promise((resolve, reject) => {
        const request = transport.request(
            url,
            // With a socket of our own (createConnection) the agent must stay
            // unset; `agent: false` would make node open its own connection.
            {
                method: spec.method,
                headers: spec.headers,
                signal,
                ...(connection.createConnection === undefined ? { agent: false } : {}),
                ...connection,
            },
            (response) => {
                response.on("close", () => request.destroy());
                resolve({
                    status: response.statusCode ?? 0,
                    location: response.headers.location,
                    contentType: response.headers["content-type"],
                    encoding: response.headers["content-encoding"]?.toLowerCase(),
                    stream: response,
                });
            },
        );
        request.on("error", (err) => reject(connectionError(url, err, signal)));
        request.end(spec.body);
    });
}

/**
 * An HTTP/2 request on an already negotiated TLS socket. The session
 * closes with the stream.
 *
 * @param url Target.
 * @param socket TLS socket that negotiated `h2`.
 * @param spec Method, headers, body.
 * @param signal Abort signal.
 * @returns The response head and body stream.
 */
function requestHttp2(
    url: URL,
    socket: tls.TLSSocket,
    spec: RequestSpec,
    signal: AbortSignal,
): Promise<RawResponse> {
    return new Promise((resolve, reject) => {
        const session = http2.connect(url.origin, { createConnection: () => socket });
        const onAbort = (): void => {
            session.destroy();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        session.on("error", (err) => reject(connectionError(url, err, signal)));
        session.on("close", () => signal.removeEventListener("abort", onAbort));
        const stream = session.request(
            { ":method": spec.method, ":path": `${url.pathname}${url.search}`, ...spec.headers },
            { endStream: spec.body === undefined },
        );
        stream.on("response", (headers) => {
            const header = (name: string): string | undefined => {
                const value = headers[name];
                return Array.isArray(value) ? value[0] : value;
            };
            resolve({
                status: Number(headers[":status"] ?? 0),
                location: header("location"),
                contentType: header("content-type"),
                encoding: header("content-encoding")?.toLowerCase(),
                stream,
            });
        });
        stream.on("error", (err) => reject(connectionError(url, err, signal)));
        stream.on("close", () => session.close());
        if (spec.body !== undefined) {
            stream.end(spec.body);
        }
    });
}

/**
 * Read and decompress a body up to `maxBytes` decompressed bytes.
 *
 * @param stream Raw body.
 * @param encoding `content-encoding`.
 * @param maxBytes Limit.
 * @param signal Abort signal.
 * @returns The body.
 * @throws {SafeFetchError} `TooLarge`, `Timeout` or `FetchFailed`.
 */
async function readBody(
    stream: Readable,
    encoding: string | undefined,
    maxBytes: number,
    signal: AbortSignal,
): Promise<Buffer> {
    let source: Readable = stream;
    if (encoding === "gzip" || encoding === "x-gzip") {
        source = stream.pipe(zlib.createGunzip());
    } else if (encoding === "deflate") {
        source = stream.pipe(zlib.createInflate());
    } else if (encoding === "br") {
        source = stream.pipe(zlib.createBrotliDecompress());
    } else if (encoding === "zstd") {
        source = stream.pipe(zlib.createZstdDecompress());
    }
    const chunks: Buffer[] = [];
    let total = 0;
    try {
        for await (const chunk of source) {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
            total += buffer.length;
            if (total > maxBytes) {
                stream.destroy();
                throw new SafeFetchError(
                    "TooLarge",
                    `the response is larger than ${maxBytes} bytes`,
                );
            }
            chunks.push(buffer);
        }
    } catch (err) {
        if (err instanceof SafeFetchError) {
            throw err;
        }
        if (signal.aborted) {
            throw new SafeFetchError("Timeout", "reading the response timed out or was aborted");
        }
        throw new SafeFetchError(
            "FetchFailed",
            `reading the response failed: ${err instanceof Error ? err.message : String(err)}`,
        );
    }
    return Buffer.concat(chunks);
}
