import type {
    SecretInputCancellation,
    SecretInputResult,
    SecretInputSubmission,
} from "@getfamiliar/shared";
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
} from "../secrets/SecretsGateway.js";
import { SECRET_INPUT_PREFIX } from "./SecretInputGateway.js";

/**
 * Client of the running daemon's secret input gateway, used by one-shot
 * CLI processes (`familiar cli-chat`): they show the request, the daemon
 * writes the value. Authenticated with the bastion token and the secrets
 * admin token from `tmp/`.
 */
export class SecretInputDaemonClient {
    private readonly boot: Bootstrap;

    /** @param boot Paths of the token files and the pidfile. */
    constructor(boot: Bootstrap) {
        this.boot = boot;
    }

    /** Hand a value to the daemon. */
    submit(submission: SecretInputSubmission): Promise<SecretInputResult> {
        return this.post("submit", submission);
    }

    /** Cancel a request in the daemon. */
    cancel(cancellation: SecretInputCancellation): Promise<SecretInputResult> {
        return this.post("cancel", cancellation);
    }

    /** Send one request; transport problems come back as a refusal, never with the body. */
    private async post(route: "submit" | "cancel", body: object): Promise<SecretInputResult> {
        if (!isDaemonRunning(this.boot.pidFile)) {
            return { isAccepted: false, message: "The familiar daemon is not running." };
        }
        const adminToken = readSecretsAdminTokenFile(this.boot.secretsAdminTokenFile);
        if (adminToken === null) {
            return {
                isAccepted: false,
                message: `The daemon's secrets admin token (${this.boot.secretsAdminTokenFile}) is missing.`,
            };
        }
        let response: Response;
        try {
            response = await fetch(`${DAEMON_BASTION_LOOPBACK_URL}${SECRET_INPUT_PREFIX}${route}`, {
                method: "POST",
                headers: {
                    ...daemonBastionHeaders(readBastionTokenFile(this.boot)),
                    [SECRETS_ADMIN_TOKEN_HEADER]: adminToken,
                    "content-type": "application/json",
                },
                body: JSON.stringify(body),
            });
        } catch (err) {
            return {
                isAccepted: false,
                message: `Reaching the daemon failed: ${err instanceof Error ? err.message : String(err)}`,
            };
        }
        const text = await response.text();
        if (!response.ok) {
            return {
                isAccepted: false,
                message: `The daemon answered ${response.status}: ${errorOf(text)}`,
            };
        }
        return JSON.parse(text) as SecretInputResult;
    }
}

/** @returns The `error` field of a JSON error body, or the raw text. */
function errorOf(text: string): string {
    try {
        return (JSON.parse(text) as { error?: string }).error ?? text;
    } catch {
        return text;
    }
}
