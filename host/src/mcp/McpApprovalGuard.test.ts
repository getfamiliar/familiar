import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import type { McpToolGating } from "@getfamiliar/shared";
import { APPROVAL_REQUIRED_RPC_CODE, findToolCalls, guardMcpRequest } from "./McpApprovalGuard.js";
import { MCP_HOST_CALLER_HEADER, MCP_HOST_CALLER_SECRET } from "./McpHostCaller.js";

const GATING: McpToolGating = {
    allowlist: [],
    denylist: [],
    approval: ["comment_*"],
    privileged: [],
};

/**
 * A fake POST request carrying `body`.
 *
 * @param body JSON body.
 * @param headers Extra headers.
 * @returns The request.
 */
function post(body: unknown, headers: Record<string, string> = {}): IncomingMessage {
    const req = Readable.from([Buffer.from(JSON.stringify(body))], {
        objectMode: false,
    }) as unknown as IncomingMessage;
    Object.assign(req, { method: "POST", url: "/mcp", headers, rawHeaders: [] });
    return req;
}

/** Read a request stream to text. */
async function readAll(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
        chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
}

describe("McpApprovalGuard", () => {
    it("finds tools/call in single messages and batches", () => {
        assert.deepEqual(
            findToolCalls(
                JSON.stringify([
                    { jsonrpc: "2.0", id: 1, method: "tools/list" },
                    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "x" } },
                ]),
            ),
            [{ id: 2, name: "x" }],
        );
        assert.deepEqual(findToolCalls("not json"), []);
    });

    it("refuses an approval tool called by the container", async () => {
        const outcome = await guardMcpRequest(
            post({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "comment_post" } }),
            GATING,
        );
        assert.equal(outcome.kind, "refuse");
        const body = JSON.parse(outcome.kind === "refuse" ? outcome.body : "{}");
        assert.equal(body.id, 9);
        assert.equal(body.error.code, APPROVAL_REQUIRED_RPC_CODE);
    });

    it("passes other calls with the body replayed", async () => {
        const message = { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read_x" } };
        const outcome = await guardMcpRequest(post(message), GATING);
        assert.equal(outcome.kind, "pass");
        if (outcome.kind === "pass") {
            assert.equal(outcome.request.method, "POST");
            assert.deepEqual(JSON.parse(await readAll(outcome.request)), message);
        }
    });

    it("lets the host's own clients call approval tools", async () => {
        const req = post(
            { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "comment_post" } },
            { [MCP_HOST_CALLER_HEADER]: MCP_HOST_CALLER_SECRET },
        );
        const outcome = await guardMcpRequest(req, GATING);
        assert.equal(outcome.kind, "pass");
        assert.equal(outcome.kind === "pass" ? outcome.request : null, req);
    });

    it("refuses a forged host-caller header", async () => {
        const outcome = await guardMcpRequest(
            post(
                { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "comment_post" } },
                { [MCP_HOST_CALLER_HEADER]: "guess" },
            ),
            GATING,
        );
        assert.equal(outcome.kind, "refuse");
    });
});
