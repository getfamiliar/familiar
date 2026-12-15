import {
    CORE_PLUGIN_ID,
    DEFAULT_TOOL_LEVEL,
    type HostContext,
    IDENT_PATTERN,
    type Logger,
    type PluginTool,
    RESERVED_GROUP_NAMES,
    type ToolLevel,
    validateGroupName,
    validateNamespace,
} from "@getfamiliar/shared";
import type { McpRegistry } from "../mcp/McpRegistry.js";

/**
 * One tool the registry has accepted from a plugin, ready for the
 * gateway to look up at dispatch time. Bundles everything the
 * invoke path needs (the {@link execute} function, its declared
 * schema, the plugin's {@link HostContext}, a scoped logger) so the
 * gateway doesn't have to re-walk the registry per call.
 */
export interface RegisteredPluginTool {
    /** Plugin id this tool belongs to, or the reserved string `"core"` for host-owned tools. */
    readonly pluginId: string;
    /** Bare tool name as the plugin declared it. */
    readonly toolName: string;
    /**
     * Public agent-facing key. For `pluginId === "core"` this is the
     * bare `toolName`; for any other plugin it is `${pluginId}_${toolName}`.
     */
    readonly key: string;
    /** Description forwarded to the agent's tool list. */
    readonly description: string;
    /** JSON Schema for the tool's args. */
    readonly inputSchema: object;
    /** Plugin's HostContext — same instance its `start`/`tools` saw. */
    readonly hostContext: HostContext;
    /** Logger child for this plugin (caller usually narrows further per-call). */
    readonly log: Logger;
    /** The plugin-provided execute function. */
    readonly execute: PluginTool["execute"];
    /** The plugin-provided resume function of a suspending tool, if any. */
    readonly resume: PluginTool["resume"];
    /**
     * Curated groups this tool joins, in addition to the
     * identity-derived auto-group for its `pluginId`. Mirrors
     * `PluginTool.groups`; the bastion's `/plugin-tools/` listing
     * forwards this set to the container so its `ToolsFactory` can
     * fold the key into each declared group (and, by convention,
     * into the implicit-default `core` group when the tool opts in).
     */
    readonly groups: ReadonlySet<string>;
    /**
     * Security classification, resolved to a concrete {@link ToolLevel}
     * (`PluginTool.level ?? "default"`). Forwarded over `/plugin-tools/`
     * so the container's `ToolsFactory` can enforce it.
     */
    readonly level: ToolLevel;
    /**
     * Handler namespaces the tool is restricted to (`PluginTool.namespaces`,
     * sorted, de-duplicated); empty ⇒ unrestricted. Forwarded over
     * `/plugin-tools/` and enforced by the container's `ToolsFactory` and
     * again by the gateway at call time.
     */
    readonly namespaces: readonly string[];
}

/**
 * Holds every plugin-contributed tool the daemon currently knows
 * about. The {@link ToolsGateway} reads from this registry on every
 * request, so registrations must complete *before* the registry is
 * advertised to the agent — which is why the
 * {@link import("./PluginHost.js").PluginHost} populates it only
 * after each plugin's `start` resolves.
 *
 * Constraints enforced at {@link register} (plugin path —
 * `pluginId !== "core"`):
 *
 * 1. Plugin id matches {@link IDENT_PATTERN} (lowercase alnum, leading
 *    letter) so the id is usable as a tool group name. Plugins with
 *    hyphenated ids (e.g. `cli-chat`) can ship workspace templates and
 *    commands fine; they just can't contribute tools without first
 *    renaming. The check fails loud at startup so the constraint is
 *    obvious.
 * 2. Plugin id is not in {@link RESERVED_GROUP_NAMES}. Same logic the
 *    MCP loader applies to mcp.yml keys.
 * 3. Plugin id does not collide with any MCP id. Without this, `tools:
 *    mail` would be ambiguous between the mail plugin and a (hypothetical)
 *    mail MCP.
 * 4. Each plugin registers only once. Two `register(pluginId, ...)` calls
 *    are a wiring bug, not a feature — a plugin restart (config reload)
 *    calls {@link unregisterPlugin} first.
 * 5. No duplicate keys across the whole registry. Two plugins that both
 *    declare a `send` tool would collide as `<a>_send`/`<b>_send` already,
 *    but identical keys *within* a plugin (after sanitization) are also
 *    rejected.
 * 6. Each entry in {@link PluginTool.groups} passes
 *    {@link validateGroupName}, and the array does not list the
 *    plugin's own id (the auto-group already covers that).
 * 7. Each entry in {@link PluginTool.namespaces} passes
 *    {@link validateNamespace}.
 *
 * The `"core"` path skips checks 1–3 (the reserved id is, by
 * definition, none of the three things those guards forbid) and
 * lays out tool keys without the plugin-id prefix. Validation of
 * declared groups (check 6 minus the self-id rule) and namespaces
 * (check 7) still applies.
 */
export class PluginToolsRegistry {
    private readonly mcp: McpRegistry;
    private readonly log: Logger;
    private readonly tools: Map<string, RegisteredPluginTool> = new Map();
    private readonly pluginIds: Set<string> = new Set();

    constructor(mcp: McpRegistry, log: Logger) {
        this.mcp = mcp;
        this.log = log;
    }

    /**
     * Register every tool a plugin (or the host, via `pluginId =
     * "core"`) declares. Validates the plugin id and each tool key /
     * group entry against the rules in the class doc; the *first*
     * offending tool throws synchronously — partial registration of a
     * plugin's tools is not allowed.
     */
    register(pluginId: string, hostContext: HostContext, tools: readonly PluginTool[]): void {
        if (tools.length === 0) {
            return;
        }
        const isCore = pluginId === CORE_PLUGIN_ID;
        if (!isCore) {
            if (!IDENT_PATTERN.test(pluginId)) {
                throw new Error(
                    `plugin "${pluginId}" contributes tools but its id is not a valid tool group ` +
                        `name (must match ${IDENT_PATTERN}). Rename the plugin or drop its tools().`,
                );
            }
            if (RESERVED_GROUP_NAMES.has(pluginId)) {
                throw new Error(
                    `plugin "${pluginId}" cannot contribute tools — id collides with a reserved ` +
                        `tool group name (${[...RESERVED_GROUP_NAMES].join(", ")}).`,
                );
            }
            if (this.mcp.get(pluginId) !== undefined) {
                throw new Error(
                    `plugin "${pluginId}" cannot contribute tools — an MCP with the same id exists ` +
                        `in mcp.yml; "tools: ${pluginId}" would be ambiguous.`,
                );
            }
        }
        if (this.pluginIds.has(pluginId)) {
            throw new Error(`plugin "${pluginId}" already registered tools — double call?`);
        }

        const pluginLog = this.log.child({ plugin: pluginId });

        // Validate every tool before committing any, so a throw leaves the
        // registry untouched (the host isolates a failing plugin and keeps
        // running — half its tools must not linger).
        const staged = new Map<string, RegisteredPluginTool>();
        for (const tool of tools) {
            const key = isCore ? tool.name : `${pluginId}_${tool.name}`;
            if (this.tools.has(key) || staged.has(key)) {
                throw new Error(
                    `plugin "${pluginId}" tool "${tool.name}" maps to key "${key}" which ` +
                        `is already registered.`,
                );
            }
            const declared = tool.groups ?? [];
            const groups = new Set<string>();
            for (const name of declared) {
                validateGroupName(name);
                if (!isCore && name === pluginId) {
                    throw new Error(
                        `plugin "${pluginId}" tool "${tool.name}" lists its own plugin id as a ` +
                            `group — the auto-group already covers that. Drop it from groups.`,
                    );
                }
                groups.add(name);
            }
            const namespaces = new Set<string>();
            for (const namespace of tool.namespaces ?? []) {
                try {
                    validateNamespace(namespace);
                } catch (err) {
                    throw new Error(
                        `plugin "${pluginId}" tool "${tool.name}": ${err instanceof Error ? err.message : String(err)}`,
                    );
                }
                namespaces.add(namespace);
            }
            staged.set(key, {
                pluginId,
                toolName: tool.name,
                key,
                description: tool.description,
                inputSchema: tool.inputSchema,
                hostContext,
                log: pluginLog,
                execute: tool.execute.bind(tool),
                resume: tool.resume?.bind(tool),
                groups,
                level: tool.level ?? DEFAULT_TOOL_LEVEL,
                namespaces: [...namespaces].sort(),
            });
        }
        for (const [key, registered] of staged) {
            this.tools.set(key, registered);
        }
        this.pluginIds.add(pluginId);
    }

    /**
     * Remove every tool a plugin registered, so a restarted plugin can
     * register again. The gateway reads the registry per request, so
     * calls arriving in between fail as unknown tools. No-op for a
     * plugin that registered nothing.
     *
     * @param pluginId The plugin whose tools to drop.
     */
    unregisterPlugin(pluginId: string): void {
        for (const [key, tool] of this.tools) {
            if (tool.pluginId === pluginId) {
                this.tools.delete(key);
            }
        }
        this.pluginIds.delete(pluginId);
    }

    /**
     * Whether a plugin with this id contributes tools. Used to refuse an
     * `mcp.yml` reload that would add an MCP id equal to a plugin's tool
     * group (the same ambiguity {@link register} guards against).
     *
     * @param pluginId Plugin id to test.
     * @returns `true` when the plugin has registered tools.
     */
    hasPlugin(pluginId: string): boolean {
        return this.pluginIds.has(pluginId);
    }

    /** Snapshot of every registered tool, in insertion order. */
    list(): readonly RegisteredPluginTool[] {
        return [...this.tools.values()];
    }

    /** Lookup by the public sanitized key. */
    get(key: string): RegisteredPluginTool | undefined {
        return this.tools.get(key);
    }
}
