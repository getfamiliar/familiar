/**
 * Security classification for a tool, controlling who may invoke it.
 *
 * - `default` — anyone may call it (read-only or low-risk tools).
 * - `approval` — runs only after the user allowed the individual call
 *   (approval gate, `host/src/approvals/`), in privileged and
 *   non-privileged runs alike. The call blocks until the decision; the
 *   host executes the tool itself, with exactly the approved arguments.
 * - `privileged` — only runs in a privileged agentrun (one descending
 *   from trusted user input: the cli-chat REPL, an allowlisted Telegram
 *   sender). In a non-privileged run the tool stays visible but its
 *   execution is refused with a clear error.
 *
 * `privileged` is enforced container-side in `ToolsFactory`'s tool
 * wrapper, the single choke point every tool (built-in, plugin, MCP and
 * `tool_call`-proxied) passes through; the wrapper also routes
 * `approval` tools to the host's gate, which refuses direct execution of
 * them. An omitted level defaults to {@link DEFAULT_TOOL_LEVEL}. MCP
 * tools get their level from `mcp.yml`'s `approval` / `privileged` globs.
 */
export type ToolLevel = "default" | "approval" | "privileged";

/** Level applied when a tool declares none. */
export const DEFAULT_TOOL_LEVEL: ToolLevel = "default";
