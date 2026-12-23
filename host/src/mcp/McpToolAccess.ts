import {
    gateMcpTool,
    type McpToolGating,
    matchesAnyToolPattern,
    type ToolLevel,
} from "@getfamiliar/shared";

/** What the gating in `mcp.yml` makes of one MCP tool. */
export type McpToolAccess =
    | { readonly access: ToolLevel }
    | {
          readonly access: "hidden";
          /** Why the agent does not see the tool. */
          readonly reason: string;
      };

/**
 * Resolve one MCP tool's gating like the agent container does
 * ({@link gateMcpTool}), but name the reason when the tool is dropped.
 *
 * @param toolName The tool's bare name.
 * @param gating The MCP's gating globs.
 * @returns The tool's level, or `hidden` with the reason.
 */
export function describeMcpToolAccess(toolName: string, gating: McpToolGating): McpToolAccess {
    const level = gateMcpTool(toolName, gating);
    if (level !== null) {
        return { access: level };
    }
    const denying = gating.denylist.filter((p) => matchesAnyToolPattern([p], toolName));
    const reasons: string[] = [];
    if (gating.allowlist.length > 0 && !matchesAnyToolPattern(gating.allowlist, toolName)) {
        reasons.push("not in allowlist");
    }
    if (denying.length > 0) {
        reasons.push(`denylist ${denying.join(", ")}`);
    }
    return { access: "hidden", reason: reasons.join("; ") };
}
