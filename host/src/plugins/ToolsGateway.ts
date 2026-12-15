import { Buffer } from "node:buffer";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
    AgentRunBus,
    type AgentRunRow,
    DEFAULT_TOOL_CALL_OFFLOADING_LIMIT,
    EventBus,
    type EventRow,
    isToolSuspension,
    type Logger,
    type PluginToolCallContext,
    type PostgresConnection,
    scratchSpillFileName,
    ToolError,
    type ToolRunContext,
    type ToolSuspension,
    ToolWaitBus,
    toolSuspension,
} from "@getfamiliar/shared";
import type { Bastion, BastionModule } from "../bastion/Bastion.js";
import { namespaceRefusalForRun } from "./ToolNamespaceGuard.js";
import type { PluginToolsRegistry, RegisteredPluginTool } from "./ToolsRegistry.js";

/** URL prefix the gateway claims on the bastion's HTTP server. */
const PREFIX = "/plugin-tools/";

/** Configuration for the {@link PluginToolsGateway} bastion module. */
export interface PluginToolsGatewayConfig {
    /**
     * Live registry of plugin-contributed tools. The gateway holds a
     * reference (not a snapshot) so registrations performed *after*
     * {@link start} resolves — which is the normal case, since plugins
     * declare tools in their `tools(ctx)` hook called by `startDaemons`
     * — are visible to subsequent requests.
     */
    readonly registry: PluginToolsRegistry;
    /**
     * Opens the host's shared postgres connection lazily. Each
     * `POST /plugin-tools/<key>` call needs it twice to load the
     * triggering event and agentrun rows. Reusing the daemon's
     * existing pool keeps the gateway free of any DB lifecycle.
     */
    readonly ensureConnection: () => Promise<PostgresConnection>;
    /** Logger child for gateway lifecycle and dispatch lines. */
    readonly log: Logger;
    /**
     * Host path of the workspace, for the tool-namespace check: a
     * namespaced tool only runs for an agentrun whose handler and origin
     * lie in one of its namespaces (`namespaceRefusalForRun`).
     */
    readonly workspaceDir: string;
}

/**
 * Bastion module that serves the plugin-tools surface: catalog at
 * `GET /plugin-tools/`, invoke at `POST /plugin-tools/<key>`. Models
 * itself on {@link import("../mcp/McpGateway.js").McpGateway} —
 * registers a prefix, dispatches by id, returns clean errors.
 *
 * Wire-level invariants:
 *
 * - The catalog returns `{ key, description, inputSchema }` per tool.
 *   The container builds AI SDK `tool()` objects from this and
 *   resolves per-plugin groups via the `key` prefix.
 * - Invokes are POST `application/json` with body
 *   `{ args, eventId, agentrunId, toolCallOffloadingLimit }`. The
 *   gateway loads both rows, constructs a {@link ToolRunContext} that
 *   spills oversized results into the event's scratch dir, calls the
 *   registered `execute`, and answers with the runner's return value
 *   verbatim (success body = bare result) or `{ ok: false, code,
 *   message, status? }` on a thrown `ToolError`. HTTP 200 throughout;
 *   reserve 5xx for transport faults.
 * - A tool that suspends (returns `await ctx.suspend()`) answers
 *   `{ suspended: { waitId } }`; the container parks the run until the
 *   wait is settled and then POSTs `/plugin-tools/<key>/resume` with the
 *   invoke body plus `waitId`, which calls the tool's `resume`. Calls
 *   carry the model's `toolCallId` so the wait can name the parked call.
 * - Authentication is the bastion's shared-token check (in
 *   `HttpServer`), same as `/mcp/` and `/llm/`; past it, the agent
 *   container and host-side CLI commands are the expected clients.
 */
export class PluginToolsGateway implements BastionModule {
    readonly name = "plugin-tools-gateway";

    private readonly config: PluginToolsGatewayConfig;

    constructor(config: PluginToolsGatewayConfig) {
        this.config = config;
    }

    async start(bastion: Bastion): Promise<void> {
        bastion.registerPrefix(PREFIX, (req, res, restPath) => this.dispatch(req, res, restPath));
        this.config.log.info(`plugin-tools-gateway registered ${PREFIX}`);
    }

    async stop(): Promise<void> {
        // No per-tool resources to release — execute functions live
        // inside the plugin process and follow the plugin's own
        // lifecycle. The HTTP server is owned by the bastion.
    }

    /**
     * Route a request to the catalog or invoke path. Trailing key is
     * the registry key; an empty key (request hit `/plugin-tools/`
     * exactly) means the catalog. Unknown keys 404 so the agent's
     * client sees a clear "tool gone" signal rather than a hung
     * connection.
     */
    private async dispatch(
        req: IncomingMessage,
        res: ServerResponse,
        restPath: string,
    ): Promise<void> {
        const trimmed = restPath.startsWith("/") ? restPath.slice(1) : restPath;
        const slashIdx = trimmed.indexOf("/");
        const key = slashIdx === -1 ? trimmed : trimmed.slice(0, slashIdx);
        if (key.length === 0) {
            this.replyCatalog(req, res);
            return;
        }
        const tool = this.config.registry.get(key);
        if (tool === undefined) {
            replyHttpError(res, 404, `unknown plugin tool "${key}"`);
            return;
        }
        if (req.method !== "POST") {
            replyHttpError(res, 405, "POST /plugin-tools/<key> only");
            return;
        }
        const action = slashIdx === -1 ? "" : trimmed.slice(slashIdx + 1).replace(/\/+$/, "");
        if (action === "") {
            await this.invoke(req, res, tool, "execute");
            return;
        }
        if (action === "resume") {
            await this.invoke(req, res, tool, "resume");
            return;
        }
        replyHttpError(res, 404, `unknown plugin tool action "${action}"`);
    }

    /**
     * Reply with `[{ key, pluginId, description, inputSchema, groups,
     * level, namespaces }, ...]`. Only `GET` is supported; other methods
     * get 405. `groups` is the sorted list of curated groups the tool
     * joins (mirrors `PluginTool.groups`); the container folds each name
     * into the per-group key map its `ToolsFactory` consults.
     * `namespaces` (mirrors `PluginTool.namespaces`) lets the container
     * drop the tool from runs outside them.
     */
    private replyCatalog(req: IncomingMessage, res: ServerResponse): void {
        if (req.method !== "GET") {
            replyHttpError(res, 405, "GET /plugin-tools/ only");
            return;
        }
        const catalog = this.config.registry.list().map((t) => ({
            key: t.key,
            pluginId: t.pluginId,
            description: t.description,
            inputSchema: t.inputSchema,
            groups: [...t.groups].sort(),
            level: t.level,
            namespaces: t.namespaces,
        }));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(catalog));
    }

    /**
     * Read the JSON body, resolve the event + agentrun rows, build the
     * per-call {@link ToolRunContext}, and invoke the plugin's
     * `execute`. Returns the runner's value verbatim on success; on
     * thrown `ToolError`, serializes `{ok:false, code, message, status?}`
     * with HTTP 200 so the container's `ToolsClient` re-throws and the
     * AI SDK emits a `tool-error` block. Other throws become an HTTP
     * 200 `Transport`-coded body for the same reason.
     */
    private async invoke(
        req: IncomingMessage,
        res: ServerResponse,
        tool: RegisteredPluginTool,
        mode: "execute" | "resume",
    ): Promise<void> {
        let body: InvokeBody;
        try {
            body = await readJsonBody(req);
        } catch (err) {
            replyFailureBody(res, "BadRequest", asMessage(err));
            return;
        }
        if (typeof body.eventId !== "string" || body.eventId.length === 0) {
            replyFailureBody(res, "BadRequest", "missing eventId");
            return;
        }
        if (typeof body.agentrunId !== "string" || body.agentrunId.length === 0) {
            replyFailureBody(res, "BadRequest", "missing agentrunId");
            return;
        }
        // Token cap for inline plugin-tool results; the container computes
        // it per run (model-relative) and sends it on every call. The
        // fallback only fires for a malformed / missing field (a caller bug).
        const limit =
            typeof body.toolCallOffloadingLimit === "number" &&
            Number.isFinite(body.toolCallOffloadingLimit) &&
            body.toolCallOffloadingLimit > 0
                ? body.toolCallOffloadingLimit
                : DEFAULT_TOOL_CALL_OFFLOADING_LIMIT;

        let connection: PostgresConnection;
        try {
            connection = await this.config.ensureConnection();
        } catch (err) {
            replyFailureBody(res, "Transport", `db connection failed: ${asMessage(err)}`);
            return;
        }

        const events = new EventBus(connection);
        const agentruns = new AgentRunBus(connection, this.config.log);
        const event = await events.getById(body.eventId);
        if (event === undefined) {
            replyFailureBody(res, "BadRequest", `event ${body.eventId} not found`);
            return;
        }
        const agentrun = await agentruns.getById(body.agentrunId);
        if (agentrun === undefined) {
            replyFailureBody(res, "BadRequest", `agentrun ${body.agentrunId} not found`);
            return;
        }

        const callLog = tool.log.child({
            tool: tool.key,
            eventId: event.id,
            agentrunId: agentrun.id,
        });
        const namespaceRefusal = namespaceRefusalForRun(
            this.config.workspaceDir,
            tool.key,
            tool.namespaces,
            agentrun,
        );
        if (namespaceRefusal !== null) {
            callLog.warn(
                `plugin-tools-gateway refused ${tool.key} for agentrun ${agentrun.id}: ${namespaceRefusal}`,
            );
            replyFailureBody(res, "ToolNotInNamespace", namespaceRefusal);
            return;
        }
        if (tool.level === "approval") {
            // Approval tools run only through the approval gate, which
            // executes them itself with exactly the approved arguments.
            replyFailureBody(
                res,
                "ApprovalRequired",
                `Tool "${tool.key}" needs the user's approval and is executed through the approval gate (/approvals/), not directly.`,
            );
            return;
        }

        const toolCallId =
            typeof body.toolCallId === "string" && body.toolCallId.length > 0
                ? body.toolCallId
                : undefined;
        const waits = new ToolWaitBus(connection);
        const suspend =
            toolCallId === undefined
                ? undefined
                : async (): Promise<ToolSuspension> => {
                      const wait = await waits.create({
                          agentrunId: agentrun.id,
                          toolCallId,
                          tool: tool.key,
                      });
                      return toolSuspension(wait.id);
                  };

        try {
            let result: unknown;
            if (mode === "execute") {
                result = await executeRegisteredTool(tool, body.args, event, agentrun, limit, {
                    suspend,
                });
            } else {
                const waitId = typeof body.waitId === "string" ? body.waitId : "";
                const wait = waitId.length > 0 ? await waits.get(waitId) : undefined;
                if (
                    wait === undefined ||
                    wait.agentrunId !== agentrun.id ||
                    wait.tool !== tool.key
                ) {
                    replyFailureBody(
                        res,
                        "BadRequest",
                        `tool wait ${waitId || "(none)"} does not belong to a call of ${tool.key} by agentrun ${agentrun.id}`,
                    );
                    return;
                }
                result = await resumeRegisteredTool(
                    tool,
                    waitId,
                    body.args,
                    event,
                    agentrun,
                    limit,
                    {
                        suspend,
                    },
                );
            }
            res.writeHead(200, { "content-type": "application/json" });
            if (isToolSuspension(result)) {
                callLog.info(
                    `host tool ${tool.key} suspended its call ${toolCallId ?? "?"} of agentrun ${agentrun.id} on wait ${result.waitId}`,
                );
                res.end(JSON.stringify({ suspended: { waitId: result.waitId } }));
                return;
            }
            res.end(JSON.stringify(result ?? {}));
        } catch (err) {
            if (err instanceof ToolError) {
                callLog.warn(
                    { code: err.code, status: err.status, message: err.message },
                    "plugin tool ToolError",
                );
                replyFailureBody(res, err.code, err.message, err.status);
                return;
            }
            const message = asMessage(err);
            callLog.error({ err: message }, "plugin tool execute threw");
            replyFailureBody(res, "ToolError", message);
        }
    }
}

/**
 * Run a registered host tool for an agentrun: builds the per-call
 * {@link ToolRunContext} (results over `limit` spill into the event's
 * scratch folder) and calls the tool's `execute`. Shared by the gateway
 * and the approval gate, which executes approved calls itself.
 *
 * @param tool The registered tool.
 * @param args The tool arguments.
 * @param event The event the calling run belongs to.
 * @param agentrun The calling agentrun.
 * @param limit Inline result budget in tokens.
 * @returns The tool's result, verbatim.
 * @throws Whatever the tool throws (typically a `ToolError`).
 */
export async function executeRegisteredTool(
    tool: RegisteredPluginTool,
    args: unknown,
    event: EventRow,
    agentrun: AgentRunRow,
    limit: number,
    options: CallOptions = {},
): Promise<unknown> {
    return tool.execute(args, buildCallContext(tool, event, agentrun, limit, options));
}

/**
 * Continue a suspended call of a registered host tool (see
 * `PluginTool.resume`).
 *
 * @param tool The registered tool.
 * @param waitId The settled wait the call was parked on.
 * @param args The call's original arguments.
 * @param event The event the calling run belongs to.
 * @param agentrun The calling agentrun.
 * @param limit Inline result budget in tokens.
 * @param options Per-call options (suspension support).
 * @returns The tool's result, or a further suspension.
 * @throws ToolError `ResumeUnsupported` for a tool without `resume`, or whatever `resume` throws.
 */
export async function resumeRegisteredTool(
    tool: RegisteredPluginTool,
    waitId: string,
    args: unknown,
    event: EventRow,
    agentrun: AgentRunRow,
    limit: number,
    options: CallOptions = {},
): Promise<unknown> {
    if (tool.resume === undefined) {
        throw new ToolError(
            "ResumeUnsupported",
            `Tool "${tool.key}" suspended a call but cannot resume it (it has no resume function).`,
        );
    }
    return tool.resume(waitId, args, buildCallContext(tool, event, agentrun, limit, options));
}

/** Per-call options of {@link executeRegisteredTool} / {@link resumeRegisteredTool}. */
export interface CallOptions {
    /**
     * Persists a tool wait for this call. Absent where a call can't be
     * parked (approval-gate executions, calls without a tool-call id):
     * `ctx.suspend()` then throws.
     */
    readonly suspend?: () => Promise<ToolSuspension>;
}

/** Build the {@link PluginToolCallContext} of one call. */
function buildCallContext(
    tool: RegisteredPluginTool,
    event: EventRow,
    agentrun: AgentRunRow,
    limit: number,
    options: CallOptions,
): PluginToolCallContext {
    const callLog = tool.log.child({ tool: tool.key, eventId: event.id, agentrunId: agentrun.id });
    return {
        event,
        agentrun,
        host: tool.hostContext,
        log: callLog,
        toolRunContext: buildHostToolRunContext(tool.hostContext, event.id, limit),
        suspend:
            options.suspend ??
            (async () => {
                throw new ToolError(
                    "SuspendUnsupported",
                    `Tool "${tool.key}" can't wait here (this call can't be parked); it was refused.`,
                );
            }),
    };
}

/** Wire-level success body is the runner output verbatim — no envelope. */

/**
 * Wire-level failure body: `{ok:false, code, message, status?}`.
 * Returned with HTTP 200 so the agent's tool loop sees a serialised
 * envelope instead of a transport-level failure.
 */
function replyFailureBody(
    res: ServerResponse,
    code: string,
    message: string,
    status?: number,
): void {
    res.writeHead(200, { "content-type": "application/json" });
    const body =
        status === undefined ? { ok: false, code, message } : { ok: false, code, message, status };
    res.end(JSON.stringify(body));
}

/** POST body shape — args are passed through opaquely to `execute`. */
interface InvokeBody {
    readonly args: unknown;
    readonly eventId: unknown;
    readonly agentrunId: unknown;
    readonly toolCallOffloadingLimit?: unknown;
    /** The model's tool-call id; required for a call that may suspend. */
    readonly toolCallId?: unknown;
    /** `…/resume` only: the settled wait. */
    readonly waitId?: unknown;
}

/**
 * Read the request stream to completion and parse JSON. Rejects on
 * empty bodies and non-object payloads — both are bugs in the caller,
 * not legitimate calls.
 */
async function readJsonBody(req: IncomingMessage): Promise<InvokeBody> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
        chunks.push(chunk as Buffer);
    }
    if (chunks.length === 0) {
        throw new Error("empty request body");
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (err) {
        throw new Error(`invalid JSON body: ${asMessage(err)}`);
    }
    if (parsed === null || typeof parsed !== "object") {
        throw new Error("request body must be a JSON object");
    }
    return parsed as InvokeBody;
}

/** Plain-text protocol-level error: real HTTP status, no envelope. */
function replyHttpError(res: ServerResponse, status: number, message: string): void {
    if (!res.headersSent) {
        res.writeHead(status, { "content-type": "text/plain" });
    }
    res.end(message);
}

/**
 * Build the per-call {@link ToolRunContext} used by host-side tools.
 * `spill` writes oversized results into `/scratch/<eventId>/` via the
 * plugin's own scratch surface (`host.scratch.addFiles`) — the same
 * mechanism `mail_fetch_attachments` and `cal_get_event_attachments`
 * already use, so a tool result and its sibling attachment land
 * under the same directory.
 */
function buildHostToolRunContext(
    host: RegisteredPluginTool["hostContext"],
    eventId: string,
    limit: number,
): ToolRunContext {
    return {
        limit,
        spill: async (suggestedName, contents) => {
            const filename = scratchSpillFileName(suggestedName);
            const [absPath] = await host.scratch.addFiles(eventId, [{ name: filename, contents }]);
            return absPath;
        },
    };
}

function asMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}
