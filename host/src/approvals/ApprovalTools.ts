import {
    type AgentRunRow,
    type EventRow,
    gateMcpTool,
    resolveMcpToolNamespaces,
    type ToolLevel,
} from "@getfamiliar/shared";
import type { McpRegistry } from "../mcp/McpRegistry.js";
import type { PluginMcpService } from "../mcp/PluginMcpService.js";
import { executeRegisteredTool } from "../plugins/ToolsGateway.js";
import type { PluginToolsRegistry } from "../plugins/ToolsRegistry.js";

/** The run a gated tool executes for. */
export interface GatedToolRun {
    readonly event: EventRow;
    readonly agentrun: AgentRunRow;
    /** Inline result budget in tokens (see `toolCallOffloadingLimit`). */
    readonly limit: number;
}

/** What the summary run learns about a tool. */
export interface GatedToolDefinition {
    readonly description: string;
    readonly inputSchema: unknown;
}

/**
 * A tool the approval gate can look at and execute: a host tool (core or
 * plugin) or an MCP tool, addressed by its agent-facing key.
 */
export interface GatedTool {
    /** Agent-facing key (`mail_send_new`, `<mcp-id>_<tool>`). */
    readonly key: string;
    /** Security level as the host resolves it. */
    readonly level: ToolLevel;
    /** Handler namespaces the tool is restricted to; empty ⇒ unrestricted. */
    readonly namespaces: readonly string[];
    /** @returns Description and input schema, for the summary run. */
    describe(): Promise<GatedToolDefinition>;
    /**
     * Execute the tool.
     *
     * @param args Tool arguments (the approved ones).
     * @param run The run the call belongs to.
     * @returns The tool's result, in the shape the agent would have got directly.
     * @throws Whatever the tool throws.
     */
    execute(args: Record<string, unknown>, run: GatedToolRun): Promise<unknown>;
}

/** Dependencies of {@link ApprovalToolResolver}. */
export interface ApprovalToolResolverDeps {
    /** The host tool registry; `undefined` until the daemon set it up. */
    readonly toolsRegistry: () => PluginToolsRegistry | undefined;
    /** Parsed `mcp.yml`. */
    readonly mcpRegistry: McpRegistry;
    /** Host-side MCP clients (they pass the gateway's approval check). */
    readonly mcp: PluginMcpService;
}

/**
 * Resolves agent-facing tool keys for the approval gate. Host tools are
 * looked up in the plugin-tools registry; anything else is tried as an
 * MCP key `<mcp-id>_<tool>` (MCP ids contain no `_`, so the first `_`
 * splits). The level comes from the host's own data — the tool
 * declaration or `mcp.yml` — never from the caller.
 */
export class ApprovalToolResolver {
    private readonly deps: ApprovalToolResolverDeps;

    /** @param deps Registries and MCP clients. */
    constructor(deps: ApprovalToolResolverDeps) {
        this.deps = deps;
    }

    /**
     * @param key Agent-facing tool key.
     * @returns The tool, or `undefined` when no host or MCP tool has this key
     *   (or the MCP's allow/deny lists drop it).
     */
    resolve(key: string): GatedTool | undefined {
        const hostTool = this.deps.toolsRegistry()?.get(key);
        if (hostTool !== undefined) {
            return {
                key,
                level: hostTool.level,
                namespaces: hostTool.namespaces,
                describe: async () => ({
                    description: hostTool.description,
                    inputSchema: hostTool.inputSchema,
                }),
                execute: (args, run) =>
                    executeRegisteredTool(hostTool, args, run.event, run.agentrun, run.limit),
            };
        }
        const separator = key.indexOf("_");
        if (separator <= 0) {
            return undefined;
        }
        const mcpId = key.slice(0, separator);
        const toolName = key.slice(separator + 1);
        const entry = this.deps.mcpRegistry.get(mcpId);
        if (entry === undefined) {
            return undefined;
        }
        const level = gateMcpTool(toolName, entry);
        if (level === null) {
            return undefined;
        }
        return {
            key,
            level,
            namespaces: resolveMcpToolNamespaces(toolName, entry.namespaces),
            describe: async () => {
                const listed = await this.deps.mcp.getByKey(mcpId).listTools();
                const definition = listed.tools.find((tool) => tool.name === toolName);
                return {
                    description: definition?.description ?? "",
                    inputSchema: definition?.inputSchema ?? {},
                };
            },
            execute: (args) =>
                this.deps.mcp.getByKey(mcpId).callTool({ name: toolName, arguments: args }),
        };
    }
}
