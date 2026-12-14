/**
 * Egress proxy for the browser container (runs in its own sidecar with
 * plain `node`, type-stripped — node builtins only, erasable syntax only).
 *
 * The browser sits on an `--internal` docker network; this proxy is its
 * only way out. Per request it
 * - checks the host against the allowlist (`EGRESS_ALLOWED`, comma list of
 *   `example.com` / `*.example.com` / `*`),
 * - resolves DNS itself and refuses private, loopback, link-local, CGNAT,
 *   multicast and reserved addresses (also for literal IPs), then connects
 *   to the vetted address (no second lookup → no DNS rebinding),
 * - logs one JSON line per decision (`host`, `port`, `allowed`, `reason`),
 *   which doubles as the "visited domains" record while recording.
 */
import * as dns from "node:dns/promises";
import * as http from "node:http";
import * as net from "node:net";
import { pathToFileURL } from "node:url";

/** Port inside the sidecar. */
export const EGRESS_PORT = 3128;

/**
 * Parse the comma-separated allowlist from the environment.
 *
 * @param raw `EGRESS_ALLOWED` value.
 * @returns Lower-cased patterns.
 */
export function parseAllowlist(raw: string | undefined): string[] {
    return (raw ?? "")
        .split(",")
        .map((entry) => entry.trim().toLowerCase())
        .filter((entry) => entry.length > 0);
}

let allowedPatterns: string[] = [];

/** Log one decision as a JSON line. */
function logDecision(entry: Record<string, unknown>): void {
    process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`);
}

/**
 * Whether a host matches an allowlist (`*`, `host`, `*.host` = subdomains only).
 *
 * @param host Hostname or IP literal.
 * @param allowed Patterns.
 * @returns true when allowed.
 */
export function isHostAllowed(host: string, allowed: readonly string[] = allowedPatterns): boolean {
    const name = host.toLowerCase().replace(/\.$/, "");
    return allowed.some((pattern) => {
        if (pattern === "*") {
            return true;
        }
        if (pattern.startsWith("*.")) {
            return name.endsWith(pattern.slice(1));
        }
        return name === pattern;
    });
}

/** Parse dotted IPv4 to a number. */
function ipv4ToNumber(ip: string): number {
    return ip.split(".").reduce((acc, part) => acc * 256 + Number(part), 0);
}

const PRIVATE_V4: ReadonlyArray<readonly [string, number]> = [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4],
];

/**
 * Whether an address is not publicly routable (private, loopback,
 * link-local, CGNAT, benchmark, multicast, reserved; IPv4-mapped IPv6).
 *
 * @param address IP address.
 * @returns true when it must not be reached.
 */
export function isPrivateAddress(address: string): boolean {
    if (net.isIPv4(address)) {
        const value = ipv4ToNumber(address);
        return PRIVATE_V4.some(([base, bits]) => {
            const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
            return (value & mask) >>> 0 === (ipv4ToNumber(base) & mask) >>> 0;
        });
    }
    const lower = address.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped?.[1]) {
        return isPrivateAddress(mapped[1]);
    }
    return (
        lower === "::" ||
        lower === "::1" ||
        lower.startsWith("fc") ||
        lower.startsWith("fd") ||
        lower.startsWith("fe8") ||
        lower.startsWith("fe9") ||
        lower.startsWith("fea") ||
        lower.startsWith("feb") ||
        lower.startsWith("ff")
    );
}

/** Decide a host and resolve it to a vetted public address. */
async function vet(host: string): Promise<{ address: string } | { reason: string }> {
    const bare = host.replace(/^\[|\]$/g, "");
    if (!isHostAllowed(bare)) {
        return { reason: "not-allowlisted" };
    }
    const addresses = net.isIP(bare)
        ? [{ address: bare }]
        : await dns.lookup(bare, { all: true }).catch(() => []);
    if (addresses.length === 0) {
        return { reason: "dns-failed" };
    }
    if (addresses.some((entry) => isPrivateAddress(entry.address))) {
        return { reason: "private-address" };
    }
    return { address: addresses[0]?.address ?? "" };
}

/**
 * Start the proxy server (sidecar entry point).
 */
export function startEgressProxy(): void {
    allowedPatterns = parseAllowlist(process.env.EGRESS_ALLOWED);
    const server = http.createServer((req, res) => {
        // Plain-HTTP proxy request: absolute URI in req.url.
        let target: URL;
        try {
            target = new URL(req.url ?? "");
        } catch {
            res.writeHead(400).end("absolute URI required");
            return;
        }
        const port = Number(target.port || 80);
        void vet(target.hostname).then((decision) => {
            logDecision({
                kind: "http",
                host: target.hostname,
                port,
                ...decision,
                allowed: "address" in decision,
            });
            if (!("address" in decision)) {
                res.writeHead(403, { "content-type": "text/plain" }).end(
                    `blocked by familiar egress policy: ${decision.reason}`,
                );
                return;
            }
            const headers = { ...req.headers };
            delete headers["proxy-connection"];
            delete headers["proxy-authorization"];
            const upstream = http.request(
                {
                    host: decision.address,
                    port,
                    method: req.method,
                    path: `${target.pathname}${target.search}`,
                    headers: { ...headers, host: target.host },
                },
                (upstreamRes) => {
                    res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
                    upstreamRes.pipe(res);
                },
            );
            upstream.on("error", () => res.destroy());
            req.pipe(upstream);
        });
    });

    server.on("connect", (req: http.IncomingMessage, clientSocket: net.Socket, head: Buffer) => {
        const [host = "", portText = "443"] = (req.url ?? "").split(/:(?=\d+$)/);
        const port = Number(portText);
        void vet(host).then((decision) => {
            logDecision({
                kind: "connect",
                host,
                port,
                ...decision,
                allowed: "address" in decision,
            });
            if (!("address" in decision)) {
                clientSocket.end(
                    `HTTP/1.1 403 Forbidden\r\nX-Familiar-Egress: ${decision.reason}\r\n\r\n`,
                );
                return;
            }
            const upstream = net.connect(port, decision.address, () => {
                clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
                if (head.length > 0) {
                    upstream.write(head);
                }
                upstream.pipe(clientSocket);
                clientSocket.pipe(upstream);
            });
            upstream.on("error", () => clientSocket.destroy());
            clientSocket.on("error", () => upstream.destroy());
        });
    });

    server.listen(EGRESS_PORT, "0.0.0.0", () => {
        logDecision({ kind: "ready", port: EGRESS_PORT, allowed: allowedPatterns });
    });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
    startEgressProxy();
}
