import { randomBytes } from "node:crypto";

/**
 * Header with which host-side MCP clients (plugins' `ctx.mcp`, the approval
 * gate executing an approved call) identify themselves to the MCP gateway.
 * The gateway refuses direct `tools/call` requests for approval-level MCP
 * tools from anyone else — the agent container must go through the
 * approval gate. Stripped before a request reaches an MCP server.
 */
export const MCP_HOST_CALLER_HEADER = "x-familiar-mcp-host-caller";

/**
 * Per-process secret sent in {@link MCP_HOST_CALLER_HEADER}. Lives only in
 * the daemon's memory, so the agent container (which knows the bastion
 * token) cannot present it. A one-shot CLI process has its own value and is
 * therefore treated like any other caller.
 */
export const MCP_HOST_CALLER_SECRET = randomBytes(32).toString("hex");
