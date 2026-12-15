import { randomUUID } from "node:crypto";
import {
    CORE_PLUGIN_ID,
    DEFAULT_TOOL_LEVEL,
    isSuspendedToolBody,
    type Logger,
    ToolError,
    type ToolLevel,
} from "@getfamiliar/shared";
import { jsonSchema, type ToolSet, tool } from "ai";
import { bastionAuthHeaders } from "../utils/BastionAuth.js";

/**
 * Configuration for {@link HostToolsClient}. Mirrors the
 * {@link import("../mcp/McpClientPool").McpClientPool} surface — the
 * agent dials the bastion at the passed config `bastionUrl` and the client logs
 * lifecycle and per-call errors to a daemon-supplied logger.
 */
export interface HostToolsClientConfig {
    /**
     * Bastion base URL. The client GETs `${bastionUrl}/plugin-tools/`
     * for the catalog and POSTs invocations to
     * `${bastionUrl}/plugin-tools/<key>`. The wire path keeps its
     * historical `plugin-tools` name although it serves every host-side
     * tool, plugin-contributed and core alike.
     */
    readonly bastionUrl: string;
    /** Shared bastion token (passed config `bastionToken`), sent on every request. */
    readonly bastionToken: string;
    /** Logger child for fetch / dispatch lines. */
    readonly log: Logger;
}

/**
 * How a run parks a suspended host tool call (see
 * `shared/src/ToolSuspend.ts`). Implemented by the scheduler per run.
 */
export interface HostToolWait {
    /**
     * Register a call before it is sent, so a settle NOTIFY arriving
     * before the call parks is not lost.
     */
    expect(toolCallId: string): void;
    /** Park the run until the host settled the call's wait. */
    wait(toolCallId: string): Promise<void>;
    /** Forget the call (answered or failed). */
    release(toolCallId: string): void;
}

/**
 * One host-side tool as the host gateway exposes it on
 * `GET /plugin-tools/`. Mirrors the registered-tool shape the host
 * registry stores; the client trusts the host's own lint and only
 * needs the three fields to build an AI SDK `tool()`.
 */
interface CatalogEntry {
    readonly key: string;
    /**
     * Plugin id this tool belongs to, or the reserved sentinel
     * {@link CORE_PLUGIN_ID} (`"core"`) for host-owned tools
     * registered without a plugin-id prefix (e.g. the `cal_*`
     * calendar tools). For a real plugin id this buckets the key into
     * a per-plugin auto-group so a handler's `tools: <pluginId>`
     * resolves to every key the plugin contributes. The `core`
     * sentinel is **not** turned into an auto-group: it would collide
     * with — and shadow — the curated `core` group. Host-owned tools
     * reach addressable groups via their {@link groups} field
     * (`["cal"]`, `["mail"]`, `["reflection"]`, …) instead.
     */
    readonly pluginId: string;
    readonly description: string;
    readonly inputSchema: object;
    /**
     * Curated groups this tool joins, in addition to the
     * identity-derived auto-group for its `pluginId`. Mirrors
     * `PluginTool.groups`. The container folds each name into the
     * per-group key map its `ToolsFactory` consults, so e.g.
     * `groups: ["core"]` on a plugin tool adds its key to the
     * implicit-default `core` set.
     */
    readonly groups: readonly string[];
    /**
     * Security classification the host resolved for this tool. The
     * container folds it into `ToolsFactory`'s per-key level map so a
     * non-`default` tool is refused in a non-privileged run.
     */
    readonly level: ToolLevel;
    /**
     * Handler namespaces the tool is restricted to (mirrors
     * `PluginTool.namespaces`); empty ⇒ unrestricted. `ToolsFactory`
     * drops the tool from runs outside them.
     */
    readonly namespaces: readonly string[];
}

/**
 * Container-side discoverer for host-side tools — tools that execute in
 * the host process rather than in the container. They come from two
 * sources: plugins (registered under their plugin id, e.g.
 * `whatsapp_mark_read`) and the core itself (registered under the
 * reserved {@link CORE_PLUGIN_ID} sentinel, e.g. the `cal_*`, `mail_*`
 * and reflection tools). Both reach the container through the same
 * bastion gateway, so this client treats them uniformly and only
 * distinguishes them when building plugin-id auto-groups.
 *
 * Unlike {@link import("../mcp/McpClientPool").McpClientPool}, this client
 * is **fully lazy**: the catalog is fetched per-agentrun (see
 * {@link tools}) and every call closes over the originating event +
 * agentrun ids so the host gateway can resolve the full rows for
 * the tool's `execute()`.
 *
 * Per-agentrun fetch trades a single sub-millisecond loopback HTTP
 * request for boot-order independence: the container can start
 * before the host finishes registering its tools — plugins do so in
 * their `start(ctx)` hooks, which is the current daemon order (see
 * `host/src/commands/Start.ts`) — and
 * still see tools the moment the first real agentrun fires. No
 * cache, no TTL, no invalidation knob to forget.
 *
 * Tool key namespacing matches MCP: the host already publishes
 * `${pluginId}_${name}` after sanitization, so the client passes
 * keys through verbatim and a handler's `tools:` treats each plugin
 * id as a group via the returned `keysById` map.
 */
export class HostToolsClient {
    private readonly config: HostToolsClientConfig;

    /**
     * @param config Bastion URL and logger for catalog fetches and calls.
     */
    constructor(config: HostToolsClientConfig) {
        this.config = config;
    }

    /**
     * Fetch the live host-side tool catalog and return a tool set whose `execute`
     * callbacks POST back to the gateway with `eventId`,
     * `agentrunId`, and the resolved offloading limit already bound.
     * Empty catalog → empty set.
     *
     * `keysById` maps plugin id → set of that plugin's sanitized tool
     * keys (core tools are left out, see {@link CORE_PLUGIN_ID}),
     * threaded into {@link import("../tools/ToolsFactory").ToolsFactory}'s
     * `builtins` so a handler's `tools:` can reference a plugin id as a
     * group (`tools: core, whatsapp`). `groupKeys` carries the curated
     * groups every host-side tool declares, `levelsByKey` each
     * tool's security level, and `namespacesByKey` the handler
     * namespaces of every restricted tool.
     *
     * @param eventId Originating event id, bound into every call.
     * @param agentrunId Calling agentrun id, bound into every call.
     * @param toolCallOffloadingLimit Token threshold above which the
     *   host offloads a tool result to a scratch file.
     * @param hostWait Parks the run while a suspended call waits. Absent
     *   (catalog paths, tests) ⇒ tools can't suspend (the host refuses).
     * @returns The tool set plus the per-plugin, per-group and per-level maps.
     * @throws Error when the catalog fetch fails or returns a non-array body.
     */
    async tools(
        eventId: string,
        agentrunId: string,
        toolCallOffloadingLimit: number,
        hostWait?: HostToolWait,
    ): Promise<{
        tools: ToolSet;
        keysById: ReadonlyMap<string, ReadonlySet<string>>;
        groupKeys: ReadonlyMap<string, ReadonlySet<string>>;
        levelsByKey: ReadonlyMap<string, ToolLevel>;
        namespacesByKey: ReadonlyMap<string, readonly string[]>;
    }> {
        const catalog = await this.fetchCatalog();
        const namespacesByKey = new Map<string, readonly string[]>();
        const toolSet: ToolSet = {};
        const keysById = new Map<string, Set<string>>();
        const groupKeys = new Map<string, Set<string>>();
        const levelsByKey = new Map<string, ToolLevel>();
        for (const entry of catalog) {
            toolSet[entry.key] = tool({
                description: entry.description,
                inputSchema: jsonSchema(entry.inputSchema),
                execute: async (args: unknown, options: unknown) =>
                    this.call(
                        entry.key,
                        args,
                        { eventId, agentrunId, toolCallOffloadingLimit },
                        toolCallIdOf(options),
                        hostWait,
                    ),
            });
            levelsByKey.set(entry.key, entry.level);
            if (entry.namespaces.length > 0) {
                namespacesByKey.set(entry.key, entry.namespaces);
            }
            // The `core` sentinel is a registration handle, not an
            // addressable plugin id — skip its auto-group so it can't
            // shadow the curated `core` group in the evaluator's
            // `builtins`. Host-owned tools join groups via `groups`.
            if (entry.pluginId !== CORE_PLUGIN_ID) {
                let perPlugin = keysById.get(entry.pluginId);
                if (perPlugin === undefined) {
                    perPlugin = new Set();
                    keysById.set(entry.pluginId, perPlugin);
                }
                perPlugin.add(entry.key);
            }
            for (const group of entry.groups) {
                let perGroup = groupKeys.get(group);
                if (perGroup === undefined) {
                    perGroup = new Set();
                    groupKeys.set(group, perGroup);
                }
                perGroup.add(entry.key);
            }
        }
        return { tools: toolSet, keysById, groupKeys, levelsByKey, namespacesByKey };
    }

    /**
     * GET the bastion's host-side tool catalog. Trailing slash is
     * required for the bastion's prefix router (same convention as
     * `/mcp/`).
     *
     * @returns The well-formed catalog entries; malformed items are skipped.
     * @throws Error when the request fails or the body is not an array.
     */
    private async fetchCatalog(): Promise<CatalogEntry[]> {
        const url = `${this.config.bastionUrl.replace(/\/$/, "")}/plugin-tools/`;
        const res = await fetch(url, {
            method: "GET",
            headers: bastionAuthHeaders(this.config.bastionToken),
        });
        if (!res.ok) {
            throw new Error(`fetch ${url} → ${res.status} ${res.statusText}`);
        }
        const body = (await res.json()) as unknown;
        if (!Array.isArray(body)) {
            throw new Error("bastion /plugin-tools/ returned non-array body");
        }
        const out: CatalogEntry[] = [];
        for (const item of body) {
            if (
                item !== null &&
                typeof item === "object" &&
                typeof (item as { key?: unknown }).key === "string" &&
                typeof (item as { pluginId?: unknown }).pluginId === "string" &&
                typeof (item as { description?: unknown }).description === "string" &&
                typeof (item as { inputSchema?: unknown }).inputSchema === "object" &&
                (item as { inputSchema?: unknown }).inputSchema !== null
            ) {
                const raw = item as {
                    key: string;
                    pluginId: string;
                    description: string;
                    inputSchema: object;
                    groups?: unknown;
                    level?: unknown;
                    namespaces?: unknown;
                };
                const groups: string[] = [];
                if (Array.isArray(raw.groups)) {
                    for (const g of raw.groups) {
                        if (typeof g === "string") {
                            groups.push(g);
                        }
                    }
                }
                out.push({
                    key: raw.key,
                    pluginId: raw.pluginId,
                    description: raw.description,
                    inputSchema: raw.inputSchema,
                    groups,
                    level: parseToolLevel(raw.level),
                    namespaces: Array.isArray(raw.namespaces)
                        ? raw.namespaces.filter((ns): ns is string => typeof ns === "string")
                        : [],
                });
            }
        }
        return out;
    }

    /**
     * Run one call: invoke the tool and, while it answers with a
     * suspension, park the run until the host settled the wait and ask
     * the tool to resume.
     *
     * @param key Sanitized tool key.
     * @param args Tool arguments as produced by the model.
     * @param run Ids and result budget bound into every request.
     * @param modelToolCallId The model's tool-call id, if the SDK passed one.
     * @param hostWait Parks the run; absent ⇒ the call can't suspend.
     * @returns The tool's success value, verbatim.
     * @throws ToolError on transport faults or a failure body.
     */
    private async call(
        key: string,
        args: unknown,
        run: RunBinding,
        modelToolCallId: string | undefined,
        hostWait: HostToolWait | undefined,
    ): Promise<unknown> {
        if (hostWait === undefined) {
            return this.post(key, { args, ...run });
        }
        const toolCallId = modelToolCallId ?? randomUUID();
        hostWait.expect(toolCallId);
        try {
            let body = await this.post(key, { args, ...run, toolCallId });
            while (isSuspendedToolBody(body)) {
                const waitId = body.suspended.waitId;
                this.config.log.info(
                    { tool: key, agentrunId: run.agentrunId, waitId },
                    `agentrun ${run.agentrunId} waits for host tool ${key} (wait ${waitId})`,
                );
                await hostWait.wait(toolCallId);
                body = await this.post(`${key}/resume`, { args, ...run, toolCallId, waitId });
            }
            return body;
        } finally {
            hostWait.release(toolCallId);
        }
    }

    /**
     * POST the call to the gateway. The response body is the runner's
     * output verbatim: either the bare success value (which we return
     * straight to the AI SDK) or `{ok:false, code, message, status?}`
     * — which we reconstruct into a {@link ToolError} and **throw**.
     * Transport faults (5xx, parse errors) throw a synthesised
     * `ToolError("Transport", …)` for the same reason: every failure
     * mode becomes a `tool-error` block in the agent's transcript.
     *
     * @param path Sanitized tool key, optionally followed by `/resume`.
     * @param requestBody Request body: `args`, the run binding, `toolCallId`, `waitId`.
     * @returns The tool's success value (or a suspension body), verbatim.
     * @throws ToolError on transport faults or a failure body.
     */
    private async post(path: string, requestBody: object): Promise<unknown> {
        const [key, action] = path.split("/", 2) as [string, string | undefined];
        const url = `${this.config.bastionUrl.replace(/\/$/, "")}/plugin-tools/${encodeURIComponent(key)}${action === undefined ? "" : `/${action}`}`;
        let res: Response;
        try {
            res = await fetch(url, {
                method: "POST",
                headers: {
                    ...bastionAuthHeaders(this.config.bastionToken),
                    "content-type": "application/json",
                },
                body: JSON.stringify(requestBody),
            });
        } catch (err) {
            throw new ToolError(
                "Transport",
                `host tool ${key} fetch failed: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
        if (!res.ok) {
            const text = await res.text().catch(() => "");
            throw new ToolError(
                "Transport",
                `host tool ${key} HTTP ${res.status} ${res.statusText}${text ? `: ${text}` : ""}`,
                res.status,
            );
        }
        let body: unknown;
        try {
            body = await res.json();
        } catch (err) {
            throw new ToolError(
                "Transport",
                `host tool ${key} returned non-JSON body: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
        if (isFailureBody(body)) {
            this.config.log.warn(
                { tool: key, code: body.code, status: body.status, message: body.message },
                `host tool ${key} failed with ${body.code}: ${body.message}`,
            );
            throw new ToolError(body.code, body.message, body.status);
        }
        return body;
    }
}

/** Ids and result budget every request of one run carries. */
interface RunBinding {
    readonly eventId: string;
    readonly agentrunId: string;
    readonly toolCallOffloadingLimit: number;
}

/**
 * @param options The AI SDK's tool-execution options.
 * @returns The model's tool-call id, if present.
 */
function toolCallIdOf(options: unknown): string | undefined {
    if (options === null || typeof options !== "object") {
        return undefined;
    }
    const id = (options as { toolCallId?: unknown }).toolCallId;
    return typeof id === "string" && id.length > 0 ? id : undefined;
}

/**
 * Coerce a wire `level` value to a {@link ToolLevel}. Unknown or absent
 * values fall back to {@link DEFAULT_TOOL_LEVEL} — the host always
 * serializes a concrete level, so this is just a defensive parse.
 */
function parseToolLevel(raw: unknown): ToolLevel {
    if (raw === "privileged" || raw === "approval" || raw === "default") {
        return raw;
    }
    return DEFAULT_TOOL_LEVEL;
}

/**
 * Type-guard for the failure shape the host gateway uses on the wire:
 * `{ok:false, code, message, status?}`. Returned bodies missing `ok`
 * are treated as success — that's the no-wrap success contract.
 */
function isFailureBody(
    body: unknown,
): body is { ok: false; code: string; message: string; status?: number } {
    if (body === null || typeof body !== "object") {
        return false;
    }
    const ok = (body as { ok?: unknown }).ok;
    if (ok !== false) {
        return false;
    }
    const code = (body as { code?: unknown }).code;
    const message = (body as { message?: unknown }).message;
    return typeof code === "string" && typeof message === "string";
}
