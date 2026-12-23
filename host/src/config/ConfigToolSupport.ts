import { type Logger, ToolError } from "@getfamiliar/shared";
import type { Bootstrap } from "../Bootstrap.js";
import type { McpCommandRunner } from "../mcp/McpCommandRunner.js";
import type { McpRegistry } from "../mcp/McpRegistry.js";
import type { McpListResult } from "../mcp/McpToolListing.js";
import type { DaemonReloader } from "../reload/DaemonReloader.js";
import type { HostConfigService } from "../utils/ConfigService.js";

/** Dependencies of the agent-facing config tools. */
export interface ConfigToolsDeps {
    /** Absolute path of `config/config.yml`. */
    readonly configFile: string;
    /** Absolute path of `config/mcp.yml`. */
    readonly mcpConfigFile: string;
    /** The daemon's config service (live state). */
    readonly config: HostConfigService;
    /** The daemon's parsed `mcp.yml` (live state). */
    readonly mcpRegistry: McpRegistry;
    /** Every tool a running MCP server reports, before any gating. */
    readonly listMcpTools: (id: string) => Promise<McpListResult>;
    /** Applies both files to the running daemon. */
    readonly reloader: DaemonReloader;
    /** Whether a plugin with this id contributes tools (MCP ids must not clash). */
    readonly isPluginToolGroup: (id: string) => boolean;
    /** Host paths and uid/gid for one-shot MCP containers. */
    readonly boot: Bootstrap;
    /** Daemon logger. */
    readonly log: Logger;
    /** Keeps the agent's one-shot MCP commands alive across tool calls. */
    readonly mcpCommandRunner: McpCommandRunner;
    /** Reads one secret (`mcp/<id>/<NAME>`); `undefined` when it doesn't exist. */
    readonly readSecret: (name: string) => Promise<string | undefined>;
}

/** Tool group every config tool joins (`tools: core + config`). */
export const CONFIG_TOOL_GROUP = "config";

/**
 * Error for an attempt to write a secret through the agent.
 *
 * @param what Human description of the target (e.g. `config key telegram.botToken`).
 * @param secretName When the value belongs in the secret store: its name
 *   there (the user enters it through `ask_secret` or `familiar secrets set <name>`).
 * @returns The tool error to throw.
 */
export function secretRefusedError(what: string, secretName?: string): ToolError {
    const howToEnter =
        secretName === undefined
            ? "Ask the user to enter it with `familiar config set` in a terminal (or by editing the file), then call config_reload."
            : `Call ask_secret with name "${secretName}" (the user types it into their chat UI and you never see it), or ask the user to run \`familiar secrets set ${secretName}\` in a terminal; either applies to the running daemon by itself. Never ask for the value in a chat message.`;
    return new ToolError(
        "SecretValue",
        `${what} is a secret; secrets never pass through the agent. ${howToEnter}`,
    );
}
