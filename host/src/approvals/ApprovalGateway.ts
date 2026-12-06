import { Buffer } from "node:buffer";
import type { IncomingMessage, ServerResponse } from "node:http";
import { DEFAULT_TOOL_CALL_OFFLOADING_LIMIT, type Logger } from "@getfamiliar/shared";
import type { Bastion, BastionModule } from "../bastion/Bastion.js";
import type { ApprovalService, GateResponse } from "./ApprovalService.js";

/** URL prefix the gateway claims on the bastion. */
const PREFIX = "/approvals/";

/** Configuration of {@link ApprovalGateway}. */
export interface ApprovalGatewayConfig {
    readonly service: ApprovalService;
    readonly log: Logger;
}

/**
 * Bastion module through which the agent container calls approval-level
 * tools. Two endpoints, both `POST` JSON, both answering a
 * {@link GateResponse} with HTTP 200:
 *
 * - `/approvals/request` — `{ agentrunId, toolCallId, tool, args, toolCallOffloadingLimit }`
 * - `/approvals/resume` — `{ agentrunId, approvalId, toolCallOffloadingLimit }`
 *
 * There is deliberately no endpoint to list, read or decide approvals:
 * the container only learns the outcome of its own call.
 */
export class ApprovalGateway implements BastionModule {
    readonly name = "approval-gateway";

    private readonly config: ApprovalGatewayConfig;

    /** @param config Service and logger. */
    constructor(config: ApprovalGatewayConfig) {
        this.config = config;
    }

    async start(bastion: Bastion): Promise<void> {
        bastion.registerPrefix(PREFIX, (req, res, restPath) => this.dispatch(req, res, restPath));
        this.config.log.info(`approval-gateway registered ${PREFIX}`);
    }

    async stop(): Promise<void> {
        // Nothing to release; the service is owned by the daemon.
    }

    /** Route `request` and `resume`; everything else is 404 / 405. */
    private async dispatch(
        req: IncomingMessage,
        res: ServerResponse,
        restPath: string,
    ): Promise<void> {
        const action = restPath.replace(/^\/+|\/+$/g, "");
        if (action !== "request" && action !== "resume") {
            replyText(res, 404, `unknown approvals endpoint "${action}"`);
            return;
        }
        if (req.method !== "POST") {
            replyText(res, 405, `POST ${PREFIX}${action} only`);
            return;
        }
        let body: Record<string, unknown>;
        try {
            body = await readJsonObject(req);
        } catch (err) {
            replyJson(res, failure("BadRequest", errorText(err)));
            return;
        }
        const agentrunId = body.agentrunId;
        if (typeof agentrunId !== "string" || agentrunId.length === 0) {
            replyJson(res, failure("BadRequest", "missing agentrunId"));
            return;
        }
        const limit =
            typeof body.toolCallOffloadingLimit === "number" &&
            Number.isFinite(body.toolCallOffloadingLimit) &&
            body.toolCallOffloadingLimit > 0
                ? body.toolCallOffloadingLimit
                : DEFAULT_TOOL_CALL_OFFLOADING_LIMIT;
        try {
            if (action === "request") {
                const { toolCallId, tool } = body;
                if (typeof toolCallId !== "string" || toolCallId.length === 0) {
                    replyJson(res, failure("BadRequest", "missing toolCallId"));
                    return;
                }
                if (typeof tool !== "string" || tool.length === 0) {
                    replyJson(res, failure("BadRequest", "missing tool"));
                    return;
                }
                replyJson(
                    res,
                    await this.config.service.request({
                        agentrunId,
                        toolCallId,
                        tool,
                        args: body.args ?? {},
                        limit,
                    }),
                );
                return;
            }
            const approvalId = body.approvalId;
            if (typeof approvalId !== "string" || approvalId.length === 0) {
                replyJson(res, failure("BadRequest", "missing approvalId"));
                return;
            }
            replyJson(res, await this.config.service.resume({ agentrunId, approvalId, limit }));
        } catch (err) {
            this.config.log.error(
                `approval-gateway ${action} for agentrun ${agentrunId} failed: ${errorText(err)}`,
            );
            // Default deny: an internal error never executes anything.
            replyJson(res, {
                status: "denied",
                code: "ApprovalUnavailable",
                message: `The approval gate failed (${errorText(err)}); the tool was not executed.`,
            });
        }
    }
}

/** @returns A failure response. */
function failure(code: string, message: string): GateResponse {
    return { status: "failed", code, message };
}

/** Answer JSON with HTTP 200. */
function replyJson(res: ServerResponse, body: GateResponse): void {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
}

/** Answer plain text with a real HTTP status. */
function replyText(res: ServerResponse, status: number, message: string): void {
    if (!res.headersSent) {
        res.writeHead(status, { "content-type": "text/plain" });
    }
    res.end(message);
}

/**
 * Read the request body as a JSON object.
 *
 * @throws {Error} On an empty body, invalid JSON or a non-object.
 */
async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
        chunks.push(chunk as Buffer);
    }
    if (chunks.length === 0) {
        throw new Error("empty request body");
    }
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("request body must be a JSON object");
    }
    return parsed as Record<string, unknown>;
}

/** @returns The error's message. */
function errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}
