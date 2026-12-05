import type { IncomingMessage, ServerResponse } from "node:http";
import type { Logger } from "@getfamiliar/shared";
import type { Bastion, BastionModule } from "../bastion/Bastion.js";
import type { DaemonReloader } from "./DaemonReloader.js";

/** URL prefix the gateway claims on the bastion's HTTP server. */
export const RELOAD_PREFIX = "/config-reload/";

/** Configuration for the {@link ReloadGateway} bastion module. */
export interface ReloadGatewayConfig {
    /** The daemon's reloader. */
    readonly reloader: DaemonReloader;
    /** Logger child for lifecycle lines. */
    readonly log: Logger;
}

/**
 * Bastion module behind `familiar config reload`: `POST /config-reload/`
 * runs {@link DaemonReloader.reload} — with an optional body
 * `{"changedSecrets": [...]}` naming secrets the user just changed — and answers 200 with the
 * {@link import("./DaemonReloader.js").ReloadReport} as JSON (validation
 * errors are part of the report, not an HTTP error). 405 for other
 * methods. Authentication is the bastion's shared-token check — the CLI
 * reads the token from `tmp/.bastion-token`.
 */
export class ReloadGateway implements BastionModule {
    readonly name = "reload-gateway";

    private readonly reloader: DaemonReloader;
    private readonly log: Logger;

    constructor(config: ReloadGatewayConfig) {
        this.reloader = config.reloader;
        this.log = config.log;
    }

    async start(bastion: Bastion): Promise<void> {
        bastion.registerPrefix(RELOAD_PREFIX, (req, res) => this.dispatch(req, res));
        this.log.info(`reload-gateway registered ${RELOAD_PREFIX}`);
    }

    async stop(): Promise<void> {
        // No resources of our own.
    }

    /** Single-route dispatch: only `POST /config-reload/`. */
    private async dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
        if (req.method !== "POST") {
            res.writeHead(405, { "content-type": "text/plain" });
            res.end("POST /config-reload/ only");
            return;
        }
        const body = await readJsonBody(req);
        const changedSecrets = parseChangedSecrets(body);
        if (changedSecrets === null) {
            res.writeHead(400, { "content-type": "text/plain" });
            res.end('body must be empty or {"changedSecrets": ["<name>", …]}');
            return;
        }
        const report = await this.reloader.reload({ changedSecrets });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(report));
    }
}

/**
 * Upper bound of a request body (a list of secret names — a WhatsApp
 * pairing alone writes hundreds of key secrets).
 */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * Read an optional JSON body.
 *
 * @returns The parsed value, `undefined` for an empty body, `null` for an invalid or oversized one.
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
    const text = Buffer.concat(chunks).toString("utf8").trim();
    if (text === "") {
        return undefined;
    }
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

/**
 * @param body Parsed request body.
 * @returns The changed secret names (`[]` without a body), or `null` when the body is malformed.
 */
function parseChangedSecrets(body: unknown): string[] | null {
    if (body === undefined) {
        return [];
    }
    const names = (body as { changedSecrets?: unknown } | null)?.changedSecrets;
    if (!Array.isArray(names) || names.some((name) => typeof name !== "string")) {
        return null;
    }
    return names as string[];
}
