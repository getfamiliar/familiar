import {
    type AgentRunBus,
    type AgentRunRow,
    type BannerBus,
    type ContainerToolInfo,
    DEFAULT_TOOL_LEVEL,
    describeNamespaceRefusal,
    effectiveOriginTopic,
    estimateTokens,
    type FileReadBus,
    isToolVisibleInTopic,
    type Logger,
    type ScheduledSubagentBus,
    TOOL_CALL_PROXY_NAME,
    type ToolCallBus,
    ToolError,
    type ToolLevel,
    type ToolRunContext,
    topicFromHandlerPath,
} from "@getfamiliar/shared";
import { asSchema, type Tool, type ToolSet } from "ai";
import {
    DEFAULT_MAX_STEPS_CEILING,
    DEFAULT_MAX_STEPS_PER_RUN,
    StepBudget,
} from "../agent-runner/StepBudget.js";
import type { ChatManager } from "../chat/ChatManager.js";
import { buildBannerCreateTool, buildBannerListTool, buildBannerRemoveTool } from "./banners.js";
import { buildBashTool } from "./bash.js";
import { buildExtendStepBudgetTool } from "./extendStepBudget.js";
import { buildFsTools, buildIsolatedFsReadTool, type RecordFileRead } from "./fs.js";
import { buildGetScheduledSubagentsTool } from "./getScheduledSubagents.js";
import { buildScheduleSubagentTool } from "./scheduleSubagent.js";
import { buildSendChatTool } from "./sendChat.js";
import { buildStartSubagentTool, type WaitForSubagent } from "./startSubagent.js";
import { toolDescriptionText } from "./ToolDescription.js";
import { MCP_GROUP_NAME, resolveTools } from "./ToolsExpressionParser.js";
import { buildToolCallTool } from "./toolCall.js";
import { buildToolDescribeTool } from "./toolDescribe.js";
import { buildToolListTool, type ToolCatalogEntry } from "./toolList.js";
import { buildUnscheduleSubagentTool } from "./unscheduleSubagent.js";

/** Agent-facing keys of the always-present discovery meta-tools. */
const TOOL_LIST_KEY = "tool_list";
const TOOL_CALL_KEY = TOOL_CALL_PROXY_NAME;
const TOOL_DESCRIBE_KEY = "tool_describe";

/**
 * Default per-tool description clamp (characters). Keeps individual
 * tool definitions compact in the model-facing toolset; overridable via
 * `core.maxToolDescriptionChars`.
 */
const DEFAULT_MAX_TOOL_DESCRIPTION_CHARS = 1024;

/**
 * Default fraction of the model's context window budgeted for
 * heuristically auto-loaded tool definitions. Overridable via
 * `core.toolDefinitionsContextFraction`.
 */
const DEFAULT_TOOL_DEFINITIONS_CONTEXT_FRACTION = 0.15;

/**
 * Default number of recent non-error runs the heuristic scans for a
 * handler's tool usage. Overridable via `core.toolHeuristicRunWindow`.
 */
const DEFAULT_TOOL_HEURISTIC_RUN_WINDOW = 20;

/**
 * Number of heuristic candidates to load when the model's context
 * window size is unknown (metadata missing), so warm handlers still
 * benefit without a token budget to size against.
 */
const FALLBACK_HEURISTIC_TOOL_CAP = 10;

/**
 * Curated groups every container-built-in tool joins. The
 * `core` group is the implicit default tool set handed to handlers
 * that omit `tools:`; `fs` bundles the filesystem family for
 * `tools: fs`; `reflection` collects introspection tools like
 * `get_scheduled_subagents`. Names not listed here are fine — new
 * groups are coined by listing them in this table or in a plugin
 * tool's `groups` field.
 *
 * Keys are the tool keys this factory may register; entries for
 * tools that didn't get registered (no chat context, etc.) are
 * silently skipped at build time so the resulting group sets only
 * include keys that are actually live for the agentrun.
 */
const CONTAINER_TOOL_GROUPS: Readonly<Record<string, readonly string[]>> = {
    send_chat: ["core"],
    start_subagent: ["core"],
    extend_step_budget: ["core"],
    schedule_subagent: ["core"],
    unschedule_subagent: ["core"],
    get_scheduled_subagents: ["reflection"],
    banner_create: ["core"],
    banner_remove: ["core"],
    banner_list: ["reflection"],
    fs_read: ["core", "fs"],
    fs_write: ["fs"],
    fs_str_replace: ["fs"],
    fs_append: ["fs"],
    fs_ls: ["fs"],
    fs_glob: ["fs"],
    fs_grep: ["fs"],
    fs_remove: ["fs"],
    bash: ["bash"],
};

/**
 * Security level for container built-ins that are not `default`. Any
 * key absent here (including every built-in above and the meta-tools)
 * is `default`. See {@link import("@getfamiliar/shared").ToolLevel}.
 *
 * `banner_create` is `privileged`: a banner reaches every future prompt,
 * so a non-privileged run (e.g. a mail handler reading attacker-controlled
 * content) must not be able to plant one. The fs write tools keep their finer
 * path-scoped privilege gate (a blanket `privileged` would wrongly
 * block their legitimate non-privileged scratch writes), and `bash`
 * keeps its OS-confined `unpriv` downgrade. Most other non-`default`
 * tools live on the plugin side (`mail_send_*`, `event_replay`,
 * `mailstyle_update`). Built-ins can't be `approval`: approved calls are
 * executed by the host, which can't run container code.
 */
const CONTAINER_TOOL_LEVELS: Readonly<Record<string, Exclude<ToolLevel, "approval">>> = {
    banner_create: "privileged",
};

/** Inputs the {@link AgentRunner} threads into the factory per agentrun. */
export interface ToolsFactoryContext {
    /** Chat history facade. When omitted, the `send_chat` tool is not registered. */
    readonly chat?: Pick<ChatManager, "fetchHistory" | "appendAssistantMessage">;
    /** Parent event id for the running agentrun; closed over by chat-aware tools. */
    readonly eventId?: string;
    /**
     * Normalized `tools:` entries from the handler header — explicit
     * tool names, `*`-globs, and group names, resolved independently
     * and unioned. When `undefined` or empty, the implicit default
     * `core` group is used (the union of every tool — built-in,
     * host-core, or plugin — whose `groups` lists `core`). See
     * `tools/ToolsExpressionParser.ts` for resolution and reserved
     * group names.
     */
    readonly tools?: readonly string[];
    /**
     * Agentrun bus; required to register `schedule_subagent` (immediate
     * mode inserts a child agentrun) and `start_subagent`.
     */
    readonly bus?: AgentRunBus;
    /**
     * Scheduled-subagent bus; required to register `schedule_subagent`,
     * `unschedule_subagent`, and `get_scheduled_subagents`. The host's
     * `ScheduledSubagentScheduler` observes the same table and installs
     * Croner jobs for inserted rows.
     */
    readonly scheduledSubagentBus?: ScheduledSubagentBus;
    /**
     * Banner bus; required (together with `parent` and `timezone`) to
     * register `banner_create`, `banner_remove` and `banner_list`.
     */
    readonly bannerBus?: BannerBus;
    /**
     * IANA timezone (typically `core.timezone`) used by the scheduled-
     * subagent tools to convert between wall-clock and UTC. When
     * omitted, the scheduled-subagent tools are not registered.
     */
    readonly timezone?: string;
    /**
     * The currently-running agentrun row; closed over by
     * `schedule_subagent` and `start_subagent` for parent inheritance.
     */
    readonly parent?: AgentRunRow;
    /**
     * Scheduler-provided callback that, given a freshly-inserted
     * child agentrun id, suspends the parent until the child settles
     * and resolves with the child's terminal row. Required to register
     * `start_subagent`; `schedule_subagent` does not need it.
     */
    readonly waitForSubagent?: WaitForSubagent;
    /**
     * The run's live step budget; required (with `bus`, `parent` and
     * `waitForSubagent`) to register `extend_step_budget`.
     */
    readonly stepBudget?: StepBudget;
    /**
     * MCP-derived tools, namespaced as `${id}_${toolName}` by the
     * {@link McpClientPool}. Resolved against the same `tools:` entries
     * as system tools — they share one available pool.
     */
    readonly mcpTools?: ToolSet;
    /**
     * Sanitized MCP id → the set of that MCP's sanitized tool keys.
     * Threaded into the resolver's `builtins` so a handler's `tools:`
     * can reference an MCP id directly (`tools: fetch, atlassian`).
     * Reserved names (`all`, `mcp`, `none`) cannot appear as keys
     * because the host's `mcp.yml` linter rejects them as ids.
     */
    readonly mcpKeysById?: ReadonlyMap<string, ReadonlySet<string>>;
    /**
     * Plugin-contributed tools, namespaced as `${pluginId}_${name}`
     * by the host's plugin-tools registry. Merged into the same
     * available pool as system + MCP tools so one `tools:` list
     * decides what survives.
     */
    readonly pluginTools?: ToolSet;
    /**
     * Plugin id → the set of that plugin's sanitized tool keys.
     * Threaded into the resolver's `builtins` so a handler can write
     * `tools: core, mail` to pull in every mail-plugin tool. The host
     * registry rejects plugin ids that collide with reserved names or
     * MCP ids, so the namespace is safe to merge with `mcpKeysById`.
     */
    readonly pluginKeysById?: ReadonlyMap<string, ReadonlySet<string>>;
    /**
     * Curated group name → set of plugin / host-core tool keys
     * declaring membership. Mirrors each tool's `PluginTool.groups`
     * field. Folded into the same per-group map the container's
     * built-ins populate, so e.g. `groups: ["core"]` on the memory
     * plugin's `memory_save` adds its key to the implicit-default
     * `core` set without any other plumbing.
     */
    readonly pluginGroupKeys?: ReadonlyMap<string, ReadonlySet<string>>;
    /**
     * Plugin tool key → its security {@link ToolLevel}, from the
     * host-resolved `/plugin-tools/` catalog. Folded into the per-key
     * level map `build()` assembles (together with
     * `CONTAINER_TOOL_LEVELS`) so the tool wrapper can refuse a
     * non-`default` tool in a non-privileged run.
     */
    readonly pluginLevelsByKey?: ReadonlyMap<string, ToolLevel>;
    /**
     * MCP tool key (`${id}_${name}`) → its security {@link ToolLevel},
     * resolved from each MCP's `mcp.yml` `approval` / `privileged`
     * globs by the {@link import("../mcp/McpClientPool").McpClientPool}.
     * Folded into the per-key level map alongside built-in and plugin
     * levels; keys absent here are `default`.
     */
    readonly mcpLevelsByKey?: ReadonlyMap<string, ToolLevel>;
    /**
     * Plugin / host-core tool key → the handler namespaces it is
     * restricted to (`PluginTool.namespaces`); unrestricted keys are
     * absent. See {@link ToolsFactory.build} for the filter.
     */
    readonly pluginNamespacesByKey?: ReadonlyMap<string, readonly string[]>;
    /**
     * MCP tool key → the handler namespaces its `mcp.yml` `namespaces`
     * globs assign; unrestricted keys are absent.
     */
    readonly mcpNamespacesByKey?: ReadonlyMap<string, readonly string[]>;
    /**
     * Per-call runner context (byte budget + spill function). Threaded
     * into every container-side tool wrapper so the three
     * {@link import("@getfamiliar/shared").runJsonTool}-family runners
     * can offload oversized results to scratch consistently. Required
     * whenever any container-side system tool will be registered.
     */
    readonly toolRunContext?: ToolRunContext;
    /**
     * Runs one tool call under the per-call time limit
     * (`core.agentStepTimeout`). Absent in test / catalog paths, which
     * then call tools without a limit.
     */
    readonly runWithToolTimeout?: RunWithToolTimeout;
    /**
     * Logger child for resolution diagnostics. Resolution errors throw
     * so the agentrun fails loud; warnings are not currently
     * emitted (kept for future use).
     */
    readonly log?: Logger;
    /**
     * Tool-call recorder. When present (together with `handlerPath` and
     * a `parent` carrying an id), every tool invocation is written to
     * `tool_calls` — feeding both the audit trail and the heuristic
     * preloader. Absent in test / catalog paths, which then skip
     * recording and preloading.
     */
    readonly toolCallBus?: ToolCallBus;
    /**
     * Read recorder. When present (together with `handlerPath` and a
     * `parent` carrying an id), every successful `fs_read` of a workspace
     * file is written to `file_reads`. Absent in test / catalog paths.
     */
    readonly fileReadBus?: FileReadBus;
    /**
     * Resolved handler markdown path (workspace-relative, e.g.
     * `chat/telegram/index.md`). Keys the heuristic: the tools this
     * handler successfully used across its recent non-error runs are
     * auto-loaded up front. Also stamped on every recorded tool call.
     */
    readonly handlerPath?: string;
    /**
     * Resolved model's context window in tokens. Bounds how many
     * heuristic tools are auto-loaded (a fraction of this budgets their
     * definitions). When undefined, a fixed candidate cap applies.
     */
    readonly contextLimit?: number;
    /** Per-tool description clamp; defaults to {@link DEFAULT_MAX_TOOL_DESCRIPTION_CHARS}. */
    readonly maxToolDescriptionChars?: number;
    /** Fraction of `contextLimit` budgeted for auto-loaded tool defs; see default. */
    readonly toolDefinitionsContextFraction?: number;
    /** How many recent non-error runs the heuristic scans; see default. */
    readonly toolHeuristicRunWindow?: number;
    /**
     * Quarantine mode (`isolated: true` in the handler frontmatter, see
     * `HandlerFile.ts`): the run gets exactly its `tools:` — no
     * discovery meta-tools, no heuristic preload — and of the container
     * built-ins only an `fs_read` confined to its own scratch directory.
     */
    readonly isolated?: boolean;
    /**
     * Route for `approval`-level tools: the host's approval gate, which
     * asks the user, parks the run until the decision and executes the
     * tool itself. Absent (tests, catalog paths) ⇒ approval tools refuse.
     */
    readonly approvalGate?: ApprovalGate;
}

/**
 * Runs one call of an `approval`-level tool through the host's approval
 * gate and resolves with the tool's result once the user allowed it.
 *
 * @param toolKey Agent-facing tool key.
 * @param args The model's arguments.
 * @param toolCallId The model's tool-call id (from the AI SDK options), if any.
 * @returns The tool's result.
 * @throws ToolError when the call was denied, expired or failed.
 */
export type ApprovalGate = (
    toolKey: string,
    args: unknown,
    toolCallId: string | undefined,
) => Promise<unknown>;

/**
 * Runs one tool call and gives up waiting after the per-call time limit.
 *
 * @param toolName Agent-facing tool key, for the message.
 * @param execute Starts the tool.
 * @returns The tool's result.
 * @throws ToolError `ToolTimeout` when the limit expired, else whatever the tool throws.
 */
export type RunWithToolTimeout = (
    toolName: string,
    execute: () => Promise<unknown>,
) => Promise<unknown>;

/**
 * Builds the tool set the {@link import("../agent-runner/AgentRunner").AgentRunner}
 * hands to the Vercel AI SDK's tool-loop agent.
 *
 * **One pool, one resolution.** Built-in container tools (`send_chat`,
 * `schedule_subagent`, `start_subagent`, `unschedule_subagent`,
 * `get_scheduled_subagents`, `fs_*`), MCP tools (`${id}_${name}`), and
 * plugin tools are merged into a single available set. The handler's
 * `tools:` entries — or, when omitted, the implicit `core` default —
 * decide what survives.
 *
 * Built-in groups available to any handler:
 *
 * - `all`  — every key in the available pool.
 * - `mcp`  — just the MCP-tool keys.
 * - `none` — empty set; lets a child handler override its parent's
 *   `tools:` to nothing under the replace-merge rule.
 *
 * Curated groups like `core`, `fs`, `reflection` are populated by
 * the union of every tool whose declaration lists them — see
 * {@link CONTAINER_TOOL_GROUPS} for container built-ins and each
 * plugin tool's `PluginTool.groups` for the rest.
 */
// biome-ignore lint/complexity/noStaticOnlyClass: Reserved as a growth point for tool registration.
export class ToolsFactory {
    /**
     * Build the tool set for one agentrun.
     *
     * The handler's `tools:` entries (or the implicit `core` default)
     * are the **guaranteed** preload — always present. On top of that,
     * the heuristic auto-loads the tools this handler has recently used
     * (bounded by a token budget), and the always-present `tool_list` /
     * `tool_call` meta-tools let the agent reach anything else in the
     * pool. Every non-meta tool is wrapped so its calls are recorded
     * (feeding the heuristic) and its description is clamped.
     */
    static async build(context: ToolsFactoryContext = {}): Promise<ToolSet> {
        const toolRunContext = context.toolRunContext ?? FALLBACK_TOOL_RUN_CONTEXT;
        const scope = resolveNamespaceScope(context);
        const systemTools =
            context.isolated === true
                ? buildIsolatedSystemTools(context, toolRunContext)
                : buildSystemTools(context, toolRunContext, scope);

        const mcpTools = context.mcpTools ?? {};
        const pluginTools = context.pluginTools ?? {};
        // Tool namespaces: a namespaced tool outside the run's handler
        // and lineage origin does not exist for this run — not in the
        // pool, so not in tool_list / tool_describe / tool_call, not in
        // any group and not resolvable by `tools:`. The host gateways
        // check again at call time.
        const { tools: allTools, hidden: hiddenByNamespace } = filterByNamespace(
            { ...systemTools, ...mcpTools, ...pluginTools },
            context,
            scope,
        );
        warnAboutHiddenToolEntries(context, hiddenByNamespace);
        const availableKeys = new Set(Object.keys(allTools));
        const mcpKeys = new Set(Object.keys(mcpTools));

        // Per-group key map. Container built-ins fold in via the
        // static `CONTAINER_TOOL_GROUPS` table (only keys actually
        // registered above are considered, so a scenario without
        // chat context doesn't promote a non-existent `send_chat`
        // into `core`). Plugin / host-core tools fold in via
        // `pluginGroupKeys`, sourced from each `PluginTool.groups`.
        const groupKeys = new Map<string, Set<string>>();
        for (const key of Object.keys(systemTools)) {
            const groups = CONTAINER_TOOL_GROUPS[key];
            if (!groups) {
                continue;
            }
            for (const group of groups) {
                let set = groupKeys.get(group);
                if (set === undefined) {
                    set = new Set();
                    groupKeys.set(group, set);
                }
                set.add(key);
            }
        }
        if (context.pluginGroupKeys) {
            for (const [group, keys] of context.pluginGroupKeys) {
                let set = groupKeys.get(group);
                if (set === undefined) {
                    set = new Set();
                    groupKeys.set(group, set);
                }
                for (const key of keys) {
                    // Defensive: only include keys that actually
                    // landed in the merged pool. A plugin tool that
                    // never showed up (bastion fetch failed, …)
                    // should not silently appear under its declared
                    // groups.
                    if (allTools[key] !== undefined) {
                        set.add(key);
                    }
                }
            }
        }

        // Per-key security level: built-ins from CONTAINER_TOOL_LEVELS,
        // plugin tools from the host-resolved catalog. MCP keys are
        // absent ⇒ `default`. Drives the wrapper's privilege guard and
        // the `tool_list` listing.
        const levelsByKey = buildLevelsByKey(context, systemTools);
        const privileged = context.parent?.privileged ?? false;

        // Wrap every pool tool once: enforce its security level, clamp
        // its description, and record each invocation. Both the projected
        // toolset and `tool_call` dispatch through this wrapped map, so a
        // proxied call is guarded and recorded under the real tool name
        // exactly as a direct call would be.
        const maxDescriptionChars =
            context.maxToolDescriptionChars ?? DEFAULT_MAX_TOOL_DESCRIPTION_CHARS;
        const record = buildToolCallRecorder(context);
        const wrappedTools: ToolSet = {};
        for (const [name, t] of Object.entries(allTools)) {
            const level = levelsByKey.get(name) ?? DEFAULT_TOOL_LEVEL;
            wrappedTools[name] = wrapTool(
                name,
                t,
                maxDescriptionChars,
                record,
                level,
                privileged,
                context.approvalGate,
                context.runWithToolTimeout,
            );
        }

        // The guaranteed set: the handler's `tools:` (empty ⇒ implicit
        // `core`). Always loaded, never dropped by the budget.
        const guaranteed = resolveMatched({
            available: availableKeys,
            mcpKeys,
            mcpKeysById: context.mcpKeysById,
            pluginKeysById: context.pluginKeysById,
            groupKeys,
            tools: context.tools,
        });

        const out: ToolSet = {};
        for (const name of guaranteed) {
            const tool = wrappedTools[name];
            if (tool !== undefined) {
                out[name] = tool;
            }
        }

        // An isolated run gets exactly its `tools:`: no heuristic preload
        // and no discovery meta-tools, which would reach the whole pool.
        if (context.isolated === true) {
            return out;
        }

        // Heuristic auto-load: this handler's recently-used tools, most-
        // used first, filling the tool-definition token budget left over
        // after the guaranteed set. Never overrides an already-loaded key.
        const heuristic = await selectHeuristicTools({
            context,
            allTools,
            guaranteed,
        });
        for (const name of heuristic) {
            if (out[name] === undefined && wrappedTools[name] !== undefined) {
                out[name] = wrappedTools[name];
            }
        }

        // Discovery meta-tools are always present and bypass the filter,
        // so the agent can always find and invoke the rest of the pool.
        // They are not wrapped (discovery is not heuristic signal, and
        // `tool_call` delegates to the already-wrapped pool).
        const loaded = new Set(Object.keys(out));
        const catalog: ToolCatalogEntry[] = Object.entries(allTools).map(([name, t]) => ({
            name,
            description: toolDescriptionText(t) ?? "",
            level: levelsByKey.get(name) ?? DEFAULT_TOOL_LEVEL,
        }));
        const metaToolRunContext = context.toolRunContext ?? FALLBACK_TOOL_RUN_CONTEXT;
        out[TOOL_LIST_KEY] = buildToolListTool(catalog, loaded, metaToolRunContext);
        out[TOOL_CALL_KEY] = buildToolCallTool(wrappedTools, hiddenByNamespace);
        out[TOOL_DESCRIBE_KEY] = buildToolDescribeTool(
            allTools,
            levelsByKey,
            loaded,
            metaToolRunContext,
            hiddenByNamespace,
        );
        return out;
    }

    /**
     * Enumerate every container built-in as a flat catalog of name +
     * description + raw JSON input schema + curated groups. The
     * container POSTs this to the host's `/container-tools/` bastion
     * endpoint on startup so the `tools list` CLI can show built-ins
     * without a hand-maintained host-side copy.
     *
     * Each tool is constructed through its real builder with inert stub
     * deps: construction never touches the runtime deps (they are only
     * used inside `execute`), so the descriptions and schemas read here
     * are exactly what the agent is offered — there is nothing to drift.
     * Group memberships come from {@link CONTAINER_TOOL_GROUPS}, the same
     * map `build()` filters against. Unlike `build()`, every built-in is
     * enumerated unconditionally (no chat / parent / bus gating).
     */
    static async catalog(): Promise<ContainerToolInfo[]> {
        const ctx = FALLBACK_TOOL_RUN_CONTEXT;
        const chat = {} as Parameters<typeof buildSendChatTool>[0];
        const bus = {} as AgentRunBus;
        const scheduled = {} as ScheduledSubagentBus;
        const banners = {} as BannerBus;
        const parent = {} as AgentRunRow;
        const waitForSubagent: WaitForSubagent = async () => {
            throw new Error("ToolsFactory.catalog stub: waitForSubagent must not be invoked");
        };
        const tools: ToolSet = {
            send_chat: buildSendChatTool(chat, "", ctx),
            start_subagent: buildStartSubagentTool(bus, parent, waitForSubagent, ctx, ""),
            extend_step_budget: buildExtendStepBudgetTool({
                bus,
                parent,
                waitForSubagent,
                budget: new StepBudget(DEFAULT_MAX_STEPS_PER_RUN, DEFAULT_MAX_STEPS_CEILING),
                ctx,
                lineageOrigin: "",
            }),
            schedule_subagent: buildScheduleSubagentTool(bus, scheduled, parent, "UTC", ctx, ""),
            unschedule_subagent: buildUnscheduleSubagentTool(scheduled, ctx),
            get_scheduled_subagents: buildGetScheduledSubagentsTool(scheduled, "UTC", ctx),
            banner_create: buildBannerCreateTool(banners, parent, "UTC", ctx),
            banner_remove: buildBannerRemoveTool(banners, ctx),
            banner_list: buildBannerListTool(banners, "UTC", ctx),
            ...buildFsTools(parent, ctx),
            bash: buildBashTool(parent, ctx),
        };

        const out: ContainerToolInfo[] = [];
        for (const [name, t] of Object.entries(tools)) {
            out.push({
                name,
                description: toolDescriptionText(t) ?? "",
                inputSchema: await readRawInputSchema(t),
                groups: CONTAINER_TOOL_GROUPS[name] ?? [],
                level: CONTAINER_TOOL_LEVELS[name] ?? DEFAULT_TOOL_LEVEL,
            });
        }
        return out;
    }
}

/**
 * Resolve a built-in tool's raw JSON Schema. Container built-ins all
 * declare `inputSchema` via `jsonSchema(<plain object>)`, so `asSchema`
 * yields a `Schema` whose `.jsonSchema` is that plain object —
 * synchronous in practice, awaited here to satisfy the SDK's
 * `JSONSchema7 | PromiseLike<JSONSchema7>` type.
 */
async function readRawInputSchema(tool: Tool): Promise<object> {
    const resolved = await Promise.resolve(asSchema(tool.inputSchema).jsonSchema);
    return resolved as object;
}

/**
 * The container built-ins of a regular run: chat, subagent, scheduling,
 * banner, filesystem and bash tools, each registered when its
 * dependencies are in the context.
 *
 * @param context The factory context.
 * @param toolRunContext Per-call runner context.
 * @param scope The run's namespace scope (origin handed to subagent tools).
 * @returns The built-ins.
 */
function buildSystemTools(
    context: ToolsFactoryContext,
    toolRunContext: ToolRunContext,
    scope: NamespaceScope,
): ToolSet {
    const systemTools: ToolSet = {};
    if (context.chat && context.eventId) {
        systemTools.send_chat = buildSendChatTool(context.chat, context.eventId, toolRunContext);
    }
    if (context.bus && context.parent && context.waitForSubagent) {
        systemTools.start_subagent = buildStartSubagentTool(
            context.bus,
            context.parent,
            context.waitForSubagent,
            toolRunContext,
            scope.originTopic,
        );
        if (context.stepBudget) {
            systemTools.extend_step_budget = buildExtendStepBudgetTool({
                bus: context.bus,
                parent: context.parent,
                waitForSubagent: context.waitForSubagent,
                budget: context.stepBudget,
                ctx: toolRunContext,
                lineageOrigin: scope.originTopic,
                ...(context.log ? { log: context.log } : {}),
            });
        }
    }
    if (context.scheduledSubagentBus && context.parent && context.timezone) {
        if (context.bus) {
            systemTools.schedule_subagent = buildScheduleSubagentTool(
                context.bus,
                context.scheduledSubagentBus,
                context.parent,
                context.timezone,
                toolRunContext,
                scope.originTopic,
            );
        }
        systemTools.unschedule_subagent = buildUnscheduleSubagentTool(
            context.scheduledSubagentBus,
            toolRunContext,
        );
        systemTools.get_scheduled_subagents = buildGetScheduledSubagentsTool(
            context.scheduledSubagentBus,
            context.timezone,
            toolRunContext,
        );
    }
    if (context.bannerBus && context.parent && context.timezone) {
        systemTools.banner_create = buildBannerCreateTool(
            context.bannerBus,
            context.parent,
            context.timezone,
            toolRunContext,
        );
        systemTools.banner_remove = buildBannerRemoveTool(context.bannerBus, toolRunContext);
        systemTools.banner_list = buildBannerListTool(
            context.bannerBus,
            context.timezone,
            toolRunContext,
        );
    }
    if (context.parent) {
        // Filesystem tools are always available; the writing tools
        // (fs_write / fs_str_replace / fs_append) consult
        // `parent.privileged` internally to gate everything outside
        // core.writablePaths / scratch, so every agentrun can read but
        // only privileged runs modify protected paths.
        Object.assign(
            systemTools,
            buildFsTools(
                context.parent,
                toolRunContext,
                context.contextLimit,
                buildFileReadRecorder(context),
            ),
        );
        // The bash tool lives in its own opt-in `bash` group (handlers
        // request it via `tools: bash`). Privileged runs run as `priv`,
        // non-privileged drop to `unpriv`; the OS enforces the boundary.
        systemTools.bash = buildBashTool(context.parent, toolRunContext, context.log);
    }

    return systemTools;
}

/**
 * The container built-ins of an isolated run: only `fs_read`, confined
 * to the run's own scratch directory. Everything else (chat, subagents,
 * banners, workspace files, bash) would be a way out of the quarantine.
 *
 * @param context The factory context.
 * @param toolRunContext Per-call runner context.
 * @returns The built-ins.
 */
function buildIsolatedSystemTools(
    context: ToolsFactoryContext,
    toolRunContext: ToolRunContext,
): ToolSet {
    if (context.parent === undefined) {
        return {};
    }
    return {
        fs_read: buildIsolatedFsReadTool(
            context.parent.eventId,
            toolRunContext,
            context.contextLimit,
        ),
    };
}

/** Handler and lineage origin of a run, as the namespace filter sees them. */
interface NamespaceScope {
    /** Topic of the run's resolved handler file (`null` when unknown). */
    readonly handlerTopic: string | null;
    /**
     * The run's effective lineage origin, handed to the subagent tools so
     * children inherit it. Falls back to the run's own topic when the
     * handler path is unknown (tests, catalog paths).
     */
    readonly originTopic: string;
}

/**
 * Work out the handler topic and effective lineage origin of the run.
 *
 * @param context The factory context (`handlerPath`, `parent`).
 * @returns The scope the namespace filter and subagent tools use.
 */
function resolveNamespaceScope(context: ToolsFactoryContext): NamespaceScope {
    const handlerTopic =
        context.handlerPath === undefined ? null : topicFromHandlerPath(context.handlerPath);
    const ownTopic = handlerTopic ?? context.parent?.topic ?? "";
    return {
        handlerTopic,
        originTopic: effectiveOriginTopic(context.parent?.originTopic ?? null, ownTopic),
    };
}

/**
 * The tool's namespaces from the plugin / MCP maps; empty ⇒ unrestricted.
 *
 * @param context The factory context.
 * @param key Tool key.
 * @returns The namespaces.
 */
function namespacesOf(context: ToolsFactoryContext, key: string): readonly string[] {
    return context.pluginNamespacesByKey?.get(key) ?? context.mcpNamespacesByKey?.get(key) ?? [];
}

/**
 * Drop every namespaced tool the run may not see. Fails closed: with an
 * unknown handler topic every namespaced tool is hidden.
 *
 * @param pool Built-ins ∪ MCP ∪ plugin tools.
 * @param context The factory context.
 * @param scope The run's handler and origin.
 * @returns The visible pool and, per hidden key, the refusal message.
 */
function filterByNamespace(
    pool: ToolSet,
    context: ToolsFactoryContext,
    scope: NamespaceScope,
): { tools: ToolSet; hidden: Map<string, string> } {
    const tools: ToolSet = {};
    const hidden = new Map<string, string>();
    for (const [key, t] of Object.entries(pool)) {
        const namespaces = namespacesOf(context, key);
        if (namespaces.length === 0) {
            tools[key] = t;
            continue;
        }
        if (
            scope.handlerTopic !== null &&
            isToolVisibleInTopic(namespaces, scope.handlerTopic, scope.originTopic)
        ) {
            tools[key] = t;
            continue;
        }
        hidden.set(
            key,
            describeNamespaceRefusal(
                key,
                namespaces,
                scope.handlerTopic ?? "(unknown handler)",
                scope.originTopic,
            ),
        );
    }
    return { tools, hidden };
}

/**
 * Log a warning for every `tools:` entry that names a tool the run may
 * not see, so a handler author learns why it is missing.
 *
 * @param context The factory context (`tools`, `log`, `handlerPath`).
 * @param hidden Hidden key → refusal message.
 */
function warnAboutHiddenToolEntries(
    context: ToolsFactoryContext,
    hidden: ReadonlyMap<string, string>,
): void {
    for (const entry of context.tools ?? []) {
        const refusal = hidden.get(entry);
        if (refusal !== undefined) {
            context.log?.warn(
                `handler ${context.handlerPath ?? "(unknown)"} lists ${entry} in tools:, but ${refusal} — not loaded`,
            );
        }
    }
}

/**
 * Compute the set of tool keys the handler's `tools:` entries select.
 *
 * - `tools:` undefined or empty ⇒ implicit `core` (the union of every
 *   tool whose declared `groups` lists `core`; empty when no tool
 *   opted in for this agentrun).
 * - `tools:` set ⇒ resolve each entry against the unified pool and
 *   union. Curated and identity-derived groups are supplied via the
 *   `builtins` map; `all` and `none` resolve from `available`; `mcp`
 *   resolves to the MCP-key set.
 */
function resolveMatched(args: {
    available: ReadonlySet<string>;
    mcpKeys: ReadonlySet<string>;
    mcpKeysById: ReadonlyMap<string, ReadonlySet<string>> | undefined;
    pluginKeysById: ReadonlyMap<string, ReadonlySet<string>> | undefined;
    groupKeys: ReadonlyMap<string, ReadonlySet<string>>;
    tools: readonly string[] | undefined;
}): Set<string> {
    if (args.tools === undefined || args.tools.length === 0) {
        return new Set(args.groupKeys.get("core") ?? new Set());
    }
    // Order matters only on collisions, which the host-side linters
    // already preclude — but we still write curated groups first,
    // then identity-derived auto-groups, then `mcp` last, so the
    // reserved-name semantics win unambiguously.
    const builtins = new Map<string, ReadonlySet<string>>();
    for (const [name, keys] of args.groupKeys) {
        builtins.set(name, keys);
    }
    if (args.mcpKeysById) {
        for (const [id, keys] of args.mcpKeysById) {
            builtins.set(id, keys);
        }
    }
    if (args.pluginKeysById) {
        for (const [id, keys] of args.pluginKeysById) {
            builtins.set(id, keys);
        }
    }
    builtins.set(MCP_GROUP_NAME, args.mcpKeys);
    try {
        return resolveTools(args.tools, args.available, builtins);
    } catch (err) {
        throw new Error(
            `Cannot resolve tools frontmatter attribute ${JSON.stringify(args.tools)}, aborting: ${errorMessage(err)}`,
            { cause: err },
        );
    }
}

/**
 * Best-effort extraction of a human-readable message from a thrown value.
 * Falls back to `String(err)` when `err` is not an `Error`.
 */
function errorMessage(err: unknown): string {
    if (err instanceof Error) {
        return err.message;
    }
    return String(err);
}

/**
 * Build the fire-and-forget read recorder for `fs_read`. Returns
 * `undefined` when the recording deps (bus, handler path, agentrun id)
 * aren't all present. Recording never faults the read — a write failure
 * is logged and swallowed.
 *
 * @param context - The factory context.
 * @returns The recorder, or `undefined`.
 */
function buildFileReadRecorder(context: ToolsFactoryContext): RecordFileRead | undefined {
    const bus = context.fileReadBus;
    const handlerPath = context.handlerPath;
    const parent = context.parent;
    if (bus === undefined || handlerPath === undefined || parent?.id === undefined) {
        return undefined;
    }
    const agentRunId = parent.id;
    const eventId = parent.eventId;
    return (readPath) => {
        void bus.add({ path: readPath, agentRunId, eventId, handlerPath }).catch((err) => {
            context.log?.warn(
                `failed to record the read of ${readPath} by handler ${handlerPath}: ${errorMessage(err)}`,
            );
        });
    };
}

/**
 * Build the fire-and-forget tool-call recorder. Returns a no-op when
 * the recording deps (bus, handler path, agentrun id) aren't all
 * present (test / catalog paths). Recording never faults the tool
 * result — an audit-write failure is logged and swallowed.
 */
function buildToolCallRecorder(
    context: ToolsFactoryContext,
): (toolName: string, successful: boolean) => void {
    const bus = context.toolCallBus;
    const handlerPath = context.handlerPath;
    const agentRunId = context.parent?.id;
    if (bus === undefined || handlerPath === undefined || agentRunId === undefined) {
        return () => {};
    }
    return (toolName, successful) => {
        void bus.add({ agentRunId, handlerPath, toolName, successful }).catch((err) => {
            context.log?.warn(
                `failed to record tool call ${toolName} (successful=${successful}) for handler ${handlerPath}: ${errorMessage(err)}`,
            );
        });
    };
}

/**
 * Wrap one pool tool: clamp its description to `maxDescriptionChars`
 * run each call under the per-call time limit, and record each
 * invocation's outcome. `successful` is "execute did
 * not throw" — a hard throw is the clean "don't preload this" signal;
 * tools that report errors in-band still count as successful (a known
 * limitation of this first cut). Tools without an `execute` (not
 * expected in this pool) are description-clamped only.
 */
function wrapTool(
    name: string,
    original: Tool,
    maxDescriptionChars: number,
    record: (toolName: string, successful: boolean) => void,
    level: ToolLevel,
    privileged: boolean,
    approvalGate: ApprovalGate | undefined,
    runWithToolTimeout: RunWithToolTimeout = (_toolName, execute) => execute(),
): Tool {
    const description = clampDescription(toolDescriptionText(original), maxDescriptionChars);
    const originalExecute = original.execute as
        | ((input: unknown, options: unknown) => unknown)
        | undefined;
    if (typeof originalExecute !== "function") {
        return { ...original, description } as Tool;
    }
    // A privileged tool refuses in a non-privileged run. The guard
    // short-circuits before execute — the tool never ran, so the refusal
    // is not recorded to `tool_calls`. The tool stays visible in the
    // toolset / `tool_list`; only the invocation errors.
    const guarded = !privileged && level === "privileged";
    // An approval tool never runs here: the host's approval gate asks the
    // user and executes it itself, with exactly the approved arguments.
    const isApprovalTool = level === "approval";
    return {
        ...original,
        description,
        execute: async (args: unknown, options: unknown) => {
            if (guarded) {
                throw new ToolError("PrivilegeDenied", toolLevelRefusal(name));
            }
            if (isApprovalTool && approvalGate === undefined) {
                throw new ToolError(
                    "ApprovalUnavailable",
                    `Tool "${name}" needs the user's approval, but the approval gate is not available here; the call was refused.`,
                );
            }
            try {
                const result = await runWithToolTimeout(name, async () =>
                    isApprovalTool && approvalGate !== undefined
                        ? approvalGate(name, args, toolCallIdOf(options))
                        : originalExecute(args, options),
                );
                record(name, true);
                return result;
            } catch (err) {
                record(name, false);
                throw err;
            }
        },
    } as Tool;
}

/**
 * Assemble the per-key security-level map for one run: container
 * built-ins from {@link CONTAINER_TOOL_LEVELS} (keyed off the tools
 * actually registered this run) plus plugin tools from the host-resolved
 * `context.pluginLevelsByKey`. Keys absent from both (MCP tools, most
 * built-ins) resolve to {@link DEFAULT_TOOL_LEVEL} at lookup time.
 */
function buildLevelsByKey(
    context: ToolsFactoryContext,
    systemTools: ToolSet,
): Map<string, ToolLevel> {
    const levels = new Map<string, ToolLevel>();
    for (const name of Object.keys(systemTools)) {
        const level = CONTAINER_TOOL_LEVELS[name];
        if (level !== undefined) {
            levels.set(name, level);
        }
    }
    if (context.pluginLevelsByKey) {
        for (const [key, level] of context.pluginLevelsByKey) {
            levels.set(key, level);
        }
    }
    if (context.mcpLevelsByKey) {
        for (const [key, level] of context.mcpLevelsByKey) {
            levels.set(key, level);
        }
    }
    return levels;
}

/**
 * The AI SDK's tool-call id from a tool's `execute` options, when present.
 *
 * @param options The second `execute` argument.
 * @returns The id, or `undefined`.
 */
function toolCallIdOf(options: unknown): string | undefined {
    if (options === null || typeof options !== "object") {
        return undefined;
    }
    const id = (options as { toolCallId?: unknown }).toolCallId;
    return typeof id === "string" && id.length > 0 ? id : undefined;
}

/**
 * The self-contained refusal message for a privileged tool invoked by a
 * non-privileged run.
 */
function toolLevelRefusal(name: string): string {
    return (
        `Tool "${name}" is privileged: it only runs in a privileged agentrun (one ` +
        "descending from trusted user input, e.g. the cli-chat REPL or an allowlisted " +
        "Telegram sender). This run is non-privileged, so the call was refused."
    );
}

/** Clamp a description to `max` chars with a trailing ellipsis. */
function clampDescription(description: string | undefined, max: number): string | undefined {
    if (description === undefined || description.length <= max) {
        return description;
    }
    return `${description.slice(0, max).trimEnd()}…`;
}

/**
 * Rank and select this handler's recently-used tools to auto-load,
 * filling the tool-definition token budget left after the guaranteed
 * set. Candidates come from {@link import("@getfamiliar/shared").ToolCallBus#topToolsForHandler}
 * (most-used first) and are filtered to keys that exist in the pool,
 * aren't already guaranteed, and aren't the meta-tools. Returns `[]`
 * when recording deps are absent or nothing qualifies.
 */
async function selectHeuristicTools(args: {
    context: ToolsFactoryContext;
    allTools: ToolSet;
    guaranteed: ReadonlySet<string>;
}): Promise<string[]> {
    const { context, allTools, guaranteed } = args;
    if (context.toolCallBus === undefined || context.handlerPath === undefined) {
        return [];
    }
    const runWindow = context.toolHeuristicRunWindow ?? DEFAULT_TOOL_HEURISTIC_RUN_WINDOW;
    const ranked = await context.toolCallBus.topToolsForHandler(context.handlerPath, runWindow);
    const candidates = ranked
        .map((r) => r.toolName)
        .filter(
            (name) =>
                allTools[name] !== undefined &&
                !guaranteed.has(name) &&
                name !== TOOL_LIST_KEY &&
                name !== TOOL_CALL_KEY &&
                name !== TOOL_DESCRIBE_KEY,
        );
    if (candidates.length === 0) {
        return [];
    }

    // No context window known → load a fixed number rather than sizing
    // against a budget we can't compute.
    if (context.contextLimit === undefined) {
        return candidates.slice(0, FALLBACK_HEURISTIC_TOOL_CAP);
    }

    const fraction =
        context.toolDefinitionsContextFraction ?? DEFAULT_TOOL_DEFINITIONS_CONTEXT_FRACTION;
    const budgetTokens = Math.floor(context.contextLimit * fraction);
    let remaining = budgetTokens - (await sumDefinitionTokens(guaranteed, allTools));
    const selected: string[] = [];
    for (const name of candidates) {
        const tool = allTools[name];
        if (tool === undefined) {
            continue;
        }
        const cost = await estimateToolDefinitionTokens(name, tool);
        if (cost > remaining) {
            // Skip this one; a smaller lower-ranked tool may still fit.
            continue;
        }
        remaining -= cost;
        selected.push(name);
    }
    return selected;
}

/** Sum the estimated definition-token size of every named tool present in the pool. */
async function sumDefinitionTokens(names: Iterable<string>, pool: ToolSet): Promise<number> {
    let total = 0;
    for (const name of names) {
        const tool = pool[name];
        if (tool !== undefined) {
            total += await estimateToolDefinitionTokens(name, tool);
        }
    }
    return total;
}

/**
 * Estimate the token cost of a tool's model-facing definition —
 * name + description + raw input JSON Schema — via the shared
 * character-based `estimateTokens` heuristic. Schema-read failures
 * degrade to sizing name + description only rather than faulting the
 * build.
 */
async function estimateToolDefinitionTokens(name: string, tool: Tool): Promise<number> {
    let inputSchema: object = {};
    if (tool.inputSchema !== undefined) {
        try {
            inputSchema = await readRawInputSchema(tool);
        } catch {
            inputSchema = {};
        }
    }
    return estimateTokens(
        JSON.stringify({ name, description: tool.description ?? "", inputSchema }),
    );
}

/**
 * Inert {@link ToolRunContext} for callers (typically tests) that
 * build a {@link ToolsFactory} without wiring scratch offloading.
 * The 10000-byte limit matches the platform default; the `spill`
 * stub throws to make accidental offload attempts loud rather than
 * silently dropping bytes.
 */
const FALLBACK_TOOL_RUN_CONTEXT: ToolRunContext = {
    limit: 10000,
    spill: () => {
        throw new Error(
            "ToolsFactory.build was called without a toolRunContext; " +
                "configure one (with a real scratch spill) before exercising tools that " +
                "may exceed the inline byte budget.",
        );
    },
};
