import type { Bootstrap } from "../Bootstrap.js";
import { readBastionTokenFile } from "../bastion/BastionToken.js";
import {
    DAEMON_BASTION_LOOPBACK_URL,
    daemonBastionHeaders,
    isDaemonRunning,
} from "../commands/tools/render.js";
import {
    readSecretsAdminTokenFile,
    SECRETS_ADMIN_TOKEN_HEADER,
    SECRETS_PREFIX,
    type SecretsGatewayStatus,
} from "./SecretsGateway.js";

/** Outcome of an unlock request to the daemon. */
export type DaemonUnlockOutcome =
    | { readonly kind: "unlocked" }
    | { readonly kind: "wrong-input"; readonly message: string }
    | { readonly kind: "throttled"; readonly message: string; readonly retryAfterMs: number };

/**
 * Client of the running daemon's secrets gateway, authenticated with the
 * bastion token and the secrets admin token from `tmp/`.
 */
export class SecretsDaemonClient {
    private readonly boot: Bootstrap;

    /** @param boot Paths of the token files and the pidfile. */
    constructor(boot: Bootstrap) {
        this.boot = boot;
    }

    /** @returns Whether a daemon runs and its secrets gateway is reachable with our tokens. */
    isAvailable(): boolean {
        return (
            isDaemonRunning(this.boot.pidFile) &&
            readBastionTokenFile(this.boot) !== null &&
            readSecretsAdminTokenFile(this.boot.secretsAdminTokenFile) !== null
        );
    }

    /** @returns The daemon vault's status. */
    async status(): Promise<SecretsGatewayStatus> {
        const response = await this.request("GET", "status");
        return (await this.parse(response)) as SecretsGatewayStatus;
    }

    /**
     * Unlock the daemon's store with a passphrase or recovery key.
     *
     * @throws Error on transport or unexpected errors.
     */
    async unlock(input: string): Promise<DaemonUnlockOutcome> {
        const response = await this.request("POST", "unlock", { input });
        if (response.status === 401) {
            return { kind: "wrong-input", message: await errorMessage(response) };
        }
        if (response.status === 429) {
            const body = (await response.json()) as { error: string; retryAfterMs: number };
            return { kind: "throttled", message: body.error, retryAfterMs: body.retryAfterMs };
        }
        await this.parse(response);
        return { kind: "unlocked" };
    }

    /** Lock the daemon's store. */
    async lock(): Promise<void> {
        await this.parse(await this.request("POST", "lock"));
    }

    /** Send one request. */
    private async request(
        method: "GET" | "POST",
        route: string,
        body?: unknown,
    ): Promise<Response> {
        const adminToken = readSecretsAdminTokenFile(this.boot.secretsAdminTokenFile);
        if (adminToken === null) {
            throw new Error(
                `The daemon's secrets admin token (${this.boot.secretsAdminTokenFile}) is missing.`,
            );
        }
        return fetch(`${DAEMON_BASTION_LOOPBACK_URL}${SECRETS_PREFIX}${route}`, {
            method,
            headers: {
                ...daemonBastionHeaders(readBastionTokenFile(this.boot)),
                [SECRETS_ADMIN_TOKEN_HEADER]: adminToken,
                ...(body === undefined ? {} : { "content-type": "application/json" }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
    }

    /**
     * @returns The JSON body of a 2xx response.
     * @throws Error with the daemon's message otherwise.
     */
    private async parse(response: Response): Promise<unknown> {
        if (!response.ok) {
            throw new Error(
                `secrets gateway answered ${response.status}: ${await errorMessage(response)}`,
            );
        }
        return response.json();
    }
}

/** @returns The `error` field of a JSON error body, or the raw text. */
async function errorMessage(response: Response): Promise<string> {
    const text = await response.text();
    try {
        return (JSON.parse(text) as { error?: string }).error ?? text;
    } catch {
        return text;
    }
}
