import { Buffer } from "node:buffer";
import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { gateMcpTool, type McpToolGating } from "@getfamiliar/shared";
import { MCP_HOST_CALLER_HEADER, MCP_HOST_CALLER_SECRET } from "./McpHostCaller.js";

/** JSON-RPC error code the gateway answers a refused `tools/call` with. */
export const APPROVAL_REQUIRED_RPC_CODE = -32001;

/** Outcome of {@link guardMcpRequest}. */
export type McpGuardOutcome =
    | { readonly kind: "pass"; readonly request: IncomingMessage }
    | { readonly kind: "refuse"; readonly body: string };

/**
 * Whether the request carries the daemon's host-caller secret, i.e. comes
 * from a host-side MCP client (plugin `ctx.mcp`, approval gate).
 *
 * @param req The incoming request.
 * @returns `true` for the daemon's own clients.
 */
export function isHostCaller(req: IncomingMessage): boolean {
    const presented = req.headers[MCP_HOST_CALLER_HEADER];
    if (typeof presented !== "string") {
        return false;
    }
    const expected = Buffer.from(MCP_HOST_CALLER_SECRET, "utf8");
    const actual = Buffer.from(presented, "utf8");
    return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Names of the tools a JSON-RPC body (single message or batch) calls via
 * `tools/call`, paired with the message id.
 *
 * @param body Raw request body.
 * @returns The calls; empty for anything else (including unparsable bodies,
 *   which the MCP server rejects itself).
 */
export function findToolCalls(body: string): Array<{ id: unknown; name: string }> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(body);
    } catch {
        return [];
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    const calls: Array<{ id: unknown; name: string }> = [];
    for (const message of messages) {
        if (message === null || typeof message !== "object") {
            continue;
        }
        const { method, params, id } = message as {
            method?: unknown;
            params?: unknown;
            id?: unknown;
        };
        if (method !== "tools/call" || params === null || typeof params !== "object") {
            continue;
        }
        const name = (params as { name?: unknown }).name;
        if (typeof name === "string") {
            calls.push({ id, name });
        }
    }
    return calls;
}

/**
 * Keep approval-level MCP tools behind the approval gate: a `tools/call`
 * for a tool matching the MCP's `approval` globs is refused unless the
 * caller is a host-side client. Other requests pass unchanged; a POST body
 * that had to be read is replayed through a fresh request stream.
 *
 * @param req The incoming request.
 * @param gating The MCP's `mcp.yml` gating globs.
 * @returns `pass` with the request to hand to the transport, or `refuse`
 *   with a JSON-RPC error body.
 */
export async function guardMcpRequest(
    req: IncomingMessage,
    gating: McpToolGating,
): Promise<McpGuardOutcome> {
    if (req.method !== "POST" || gating.approval.length === 0 || isHostCaller(req)) {
        return { kind: "pass", request: req };
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
        chunks.push(chunk as Buffer);
    }
    const body = Buffer.concat(chunks);
    const refused = findToolCalls(body.toString("utf8")).find(
        (call) => gateMcpTool(call.name, gating) === "approval",
    );
    if (refused !== undefined) {
        return {
            kind: "refuse",
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: refused.id ?? null,
                error: {
                    code: APPROVAL_REQUIRED_RPC_CODE,
                    message: `Tool "${refused.name}" needs the user's approval; it runs only through the approval gate.`,
                },
            }),
        };
    }
    return { kind: "pass", request: replayRequest(req, body) };
}

/**
 * A stand-in request whose body stream yields `body` again, carrying the
 * original's method, URL and headers, and forwarding its abort.
 */
function replayRequest(original: IncomingMessage, body: Buffer): IncomingMessage {
    const replay = Readable.from([body], { objectMode: false }) as unknown as IncomingMessage;
    Object.assign(replay, {
        method: original.method,
        url: original.url,
        headers: original.headers,
        rawHeaders: original.rawHeaders,
        httpVersion: original.httpVersion,
        socket: original.socket,
    });
    original.on("aborted", () => {
        replay.emit("aborted");
    });
    return replay;
}
