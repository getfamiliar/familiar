import type { ToolLevel } from "./ToolLevel.js";
import { matchesAnyToolPattern } from "./ToolsExpressionUtils.js";

/**
 * Per-MCP tool-gating globs from `mcp.yml` (`allowlist` / `denylist` /
 * `approval` / `privileged`). Resolved by the container when it builds an
 * MCP's tools, and by the host when it decides whether a call of an MCP
 * tool must pass the approval gate.
 */
export interface McpToolGating {
    readonly allowlist: readonly string[];
    readonly denylist: readonly string[];
    readonly approval: readonly string[];
    readonly privileged: readonly string[];
}

/**
 * Apply one MCP's gating to a single bare tool name, in order:
 * allowlist → denylist → approval → privileged.
 *
 * @param toolName The MCP tool's own name (without the `<id>_` prefix).
 * @param gating The MCP's gating globs.
 * @returns the tool's {@link ToolLevel} if it survives allow/deny, or
 *   `null` if it should be dropped (allowlist miss or denylist hit).
 *   `privileged` is evaluated after `approval`, so a tool matching both
 *   ends up `privileged`.
 */
export function gateMcpTool(toolName: string, gating: McpToolGating): ToolLevel | null {
    if (gating.allowlist.length > 0 && !matchesAnyToolPattern(gating.allowlist, toolName)) {
        return null;
    }
    if (matchesAnyToolPattern(gating.denylist, toolName)) {
        return null;
    }
    let level: ToolLevel = "default";
    if (matchesAnyToolPattern(gating.approval, toolName)) {
        level = "approval";
    }
    if (matchesAnyToolPattern(gating.privileged, toolName)) {
        level = "privileged";
    }
    return level;
}
