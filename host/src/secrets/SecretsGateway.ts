import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Logger } from "@getfamiliar/shared";
import type { Bastion, BastionModule } from "../bastion/Bastion.js";
import { type SecretVault, UnlockFailedError, UnlockThrottledError } from "./SecretVault.js";

/** URL prefix the gateway claims on the bastion. */
export const SECRETS_PREFIX = "/secrets/";

/**
 * Header carrying the secrets admin token. Required in addition to the
 * bastion token: the agent container knows the bastion token, but never
 * this one, so it can't reach (or brute-force) the unlock endpoint.
 */
export const SECRETS_ADMIN_TOKEN_HEADER = "x-familiar-secrets-admin-token";

/** Upper bound of a request body (a passphrase or 24 words). */
const MAX_BODY_BYTES = 16 * 1024;

/** @returns A fresh random admin token for this daemon run. */
export function generateSecretsAdminToken(): string {
    return randomBytes(32).toString("base64url");
}

/** Write the admin token to its file with mode 0600. */
export function writeSecretsAdminTokenFile(path: string, token: string): void {
    writeFileSync(path, token, { mode: 0o600 });
    chmodSync(path, 0o600);
}

/** @returns The admin token from its file, or `null` when there is none. */
export function readSecretsAdminTokenFile(path: string): string | null {
    return existsSync(path) ? readFileSync(path, "utf8").trim() : null;
}

/** Remove the admin token file (shutdown). */
export function removeSecretsAdminTokenFile(path: string): void {
    rmSync(path, { force: true });
}

/** Body of `GET /secrets/status`. */
export interface SecretsGatewayStatus {
    readonly mode: string;
    readonly method: string | null;
    readonly isUnlocked: boolean;
    readonly lockedReason: string | null;
    readonly isAwaitingPassphrase: boolean;
    readonly recoveryKeyCount: number;
    readonly secretCount: number;
}

/** Configuration of the {@link SecretsGateway}. */
export interface SecretsGatewayConfig {
    readonly vault: SecretVault;
    /** This run's admin token (see {@link SECRETS_ADMIN_TOKEN_HEADER}). */
    readonly adminToken: string;
    readonly log: Logger;
}

/**
 * Bastion module behind `familiar secrets unlock|lock|status` while the
 * daemon runs:
 *
 * - `POST /secrets/unlock` with `{ "input": "<passphrase or recovery key>" }`
 *   → 200 `{ isUnlocked: true }`, 401 on a wrong input, 429 (with
 *   `retryAfterMs`) while failed attempts are throttled,
 * - `POST /secrets/lock` → 200,
 * - `GET /secrets/status` → 200 {@link SecretsGatewayStatus}.
 *
 * Every request needs the admin token besides the bastion token. It is
 * the first module the daemon starts, so a locked daemon can be
 * unlocked before anything else runs.
 */
export class SecretsGateway implements BastionModule {
    readonly name = "secrets-gateway";
    private readonly vault: SecretVault;
    private readonly expectedToken: Buffer;
    private readonly log: Logger;

    /** @param config See {@link SecretsGatewayConfig}. */
    constructor(config: SecretsGatewayConfig) {
        this.vault = config.vault;
        this.expectedToken = Buffer.from(config.adminToken, "utf8");
        this.log = config.log;
    }

    async start(bastion: Bastion): Promise<void> {
        bastion.registerPrefix(SECRETS_PREFIX, (req, res, restPath) =>
            this.dispatch(req, res, restPath),
        );
        this.log.info(`secrets-gateway registered ${SECRETS_PREFIX}`);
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
        if (!this.isAuthorized(req)) {
            this.log.warn(
                `secrets-gateway: rejected ${req.method} ${SECRETS_PREFIX}${restPath.replace(/^\/+/, "")} without a valid admin token`,
            );
            sendJson(res, 401, { error: "missing or wrong secrets admin token" });
            return;
        }
        const route = `${req.method ?? ""} ${restPath.replace(/^\/+|\/+$/g, "")}`;
        try {
            switch (route) {
                case "GET status":
                    sendJson(res, 200, await this.vault.status());
                    return;
                case "POST unlock":
                    await this.unlock(req, res);
                    return;
                case "POST lock":
                    await this.vault.lock();
                    this.log.info("secret store locked via the CLI");
                    sendJson(res, 200, { isUnlocked: false });
                    return;
                default:
                    sendJson(res, 404, { error: `unknown route ${route}` });
            }
        } catch (error) {
            sendJson(res, 400, { error: (error as Error).message });
        }
    }

    /** `POST /secrets/unlock`. */
    private async unlock(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const body = await readJsonBody(req);
        const input = (body as { input?: unknown } | null)?.input;
        if (typeof input !== "string" || input.length === 0) {
            sendJson(res, 400, { error: 'body must be {"input": "<passphrase or recovery key>"}' });
            return;
        }
        try {
            await this.vault.unlock(input);
        } catch (error) {
            if (error instanceof UnlockThrottledError) {
                sendJson(res, 429, { error: error.message, retryAfterMs: error.retryAfterMs });
                return;
            }
            if (error instanceof UnlockFailedError) {
                sendJson(res, 401, { error: error.message });
                return;
            }
            throw error;
        }
        this.log.info("secret store unlocked via the CLI");
        sendJson(res, 200, { isUnlocked: true });
    }

    /** @returns Whether the admin token header matches (constant time). */
    private isAuthorized(req: IncomingMessage): boolean {
        return hasSecretsAdminToken(req, this.expectedToken);
    }
}

/**
 * Check the secrets admin token of a request in constant time.
 *
 * @param req The request.
 * @param expectedToken This run's admin token, as UTF-8 bytes.
 * @returns Whether {@link SECRETS_ADMIN_TOKEN_HEADER} matches.
 */
export function hasSecretsAdminToken(req: IncomingMessage, expectedToken: Buffer): boolean {
    const presented = req.headers[SECRETS_ADMIN_TOKEN_HEADER];
    if (typeof presented !== "string") {
        return false;
    }
    const presentedBuffer = Buffer.from(presented, "utf8");
    return (
        presentedBuffer.length === expectedToken.length &&
        timingSafeEqual(presentedBuffer, expectedToken)
    );
}

/** Write a JSON response. */
function sendJson(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
}

/**
 * Read and parse a small JSON body.
 *
 * @returns The parsed value, or `null` on an empty / invalid / oversized body.
 */
async function readJsonBody(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_BODY_BYTES) {
            return null;
        }
        chunks.push(chunk as Buffer);
    }
    try {
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
        return null;
    }
}
