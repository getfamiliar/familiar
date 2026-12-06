import type { IncomingMessage, ServerResponse } from "node:http";
import {
    type Logger,
    SECRET_INPUT_MAX_VALUE_BYTES,
    type SecretInputResult,
} from "@getfamiliar/shared";
import type { Bastion, BastionModule } from "../bastion/Bastion.js";
import { hasSecretsAdminToken } from "../secrets/SecretsGateway.js";
import type { SecretInputService } from "./SecretInputService.js";

/** URL prefix the gateway claims on the bastion. */
export const SECRET_INPUT_PREFIX = "/secret-input/";

/** Upper bound of a request body: the value plus JSON overhead. */
const MAX_BODY_BYTES = SECRET_INPUT_MAX_VALUE_BYTES * 2 + 4096;

/** Configuration of the {@link SecretInputGateway}. */
export interface SecretInputGatewayConfig {
    readonly service: SecretInputService;
    /** This run's secrets admin token (the agent never has it). */
    readonly adminToken: string;
    readonly log: Logger;
}

/**
 * Bastion module through which one-shot CLI processes (`familiar
 * cli-chat`) hand secret input to the daemon:
 *
 * - `POST /secret-input/submit` with `{ id, channelId, value, submittedBy }`,
 * - `POST /secret-input/cancel` with `{ id, channelId, cancelledBy }`,
 *
 * both answering 200 with a `SecretInputResult`. Every request needs the
 * secrets admin token besides the bastion token, so the agent container
 * (which knows only the bastion token) can't submit values. Bodies are
 * never logged.
 */
export class SecretInputGateway implements BastionModule {
    readonly name = "secret-input-gateway";
    private readonly service: SecretInputService;
    private readonly expectedToken: Buffer;
    private readonly log: Logger;

    /** @param config See {@link SecretInputGatewayConfig}. */
    constructor(config: SecretInputGatewayConfig) {
        this.service = config.service;
        this.expectedToken = Buffer.from(config.adminToken, "utf8");
        this.log = config.log;
    }

    async start(bastion: Bastion): Promise<void> {
        bastion.registerPrefix(SECRET_INPUT_PREFIX, (req, res, restPath) =>
            this.dispatch(req, res, restPath),
        );
        this.log.info(`secret-input-gateway registered ${SECRET_INPUT_PREFIX}`);
    }

    async stop(): Promise<void> {
        // No resources of our own.
    }

    /** Route one request. */
    private async dispatch(
        req: IncomingMessage,
        res: ServerResponse,
        restPath: string,
    ): Promise<void> {
        const route = `${req.method ?? ""} ${restPath.replace(/^\/+|\/+$/g, "")}`;
        if (!hasSecretsAdminToken(req, this.expectedToken)) {
            this.log.warn(
                `secret-input-gateway: rejected ${route} without a valid secrets admin token`,
            );
            sendJson(res, 401, { error: "missing or wrong secrets admin token" });
            return;
        }
        const body = await readJsonBody(req);
        if (body === null) {
            sendJson(res, 400, { error: "body must be a JSON object" });
            return;
        }
        try {
            switch (route) {
                case "POST submit":
                    sendJson(res, 200, await this.submit(body));
                    return;
                case "POST cancel":
                    sendJson(res, 200, await this.cancel(body));
                    return;
                default:
                    sendJson(res, 404, { error: `unknown route ${route}` });
            }
        } catch (error) {
            this.log.error(`secret-input-gateway: ${route} failed: ${(error as Error).message}`);
            sendJson(res, 500, { error: (error as Error).message });
        }
    }

    /** `POST /secret-input/submit`. */
    private async submit(body: Record<string, unknown>): Promise<SecretInputResult> {
        const { id, channelId, value, submittedBy } = body;
        if (
            typeof id !== "string" ||
            typeof channelId !== "string" ||
            typeof value !== "string" ||
            typeof submittedBy !== "string"
        ) {
            return { isAccepted: false, message: "Malformed submit request." };
        }
        return this.service.submit({ id, channelId, value, submittedBy });
    }

    /** `POST /secret-input/cancel`. */
    private async cancel(body: Record<string, unknown>): Promise<SecretInputResult> {
        const { id, channelId, cancelledBy } = body;
        if (
            typeof id !== "string" ||
            typeof channelId !== "string" ||
            typeof cancelledBy !== "string"
        ) {
            return { isAccepted: false, message: "Malformed cancel request." };
        }
        return this.service.cancel({ id, channelId, cancelledBy });
    }
}

/** Write a JSON response. */
function sendJson(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
}

/**
 * Read and parse a small JSON object body.
 *
 * @returns The object, or `null` on an empty / invalid / oversized body.
 */
async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_BODY_BYTES) {
            return null;
        }
        chunks.push(chunk as Buffer);
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
        return null;
    }
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
}
