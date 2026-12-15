import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    definePlugin,
    type HostContext,
    WebStaticAssets,
    type WebUiEnv,
} from "@getfamiliar/shared";
import { Hono } from "hono";
import { CliSessionService } from "./CliSessionService.js";
import { signalProcessGroup, spawnNodePty } from "./PtySpawn.js";
import { TERMINAL_SOCKET_PATH, WEB_CLI_PLUGIN_ID } from "./TerminalProtocol.js";

/** The running service; set by `start`, reset by `stop`. */
let service: CliSessionService | null = null;

/** Unsubscribes the daemon-down listener of the running service. */
let detachDaemonDown: (() => void) | null = null;

/**
 * Directory of this plugin's package, found by walking up from this
 * module (works from `build/` and from `src/host/`).
 *
 * @returns Absolute path of the plugin root.
 * @throws {Error} When no `package.json` is found.
 */
function findPluginRoot(): string {
    let dir = path.dirname(fileURLToPath(import.meta.url));
    for (;;) {
        if (existsSync(path.join(dir, "package.json"))) {
            return dir;
        }
        const parent = path.dirname(dir);
        if (parent === dir) {
            throw new Error(`web-cli: no package.json above ${fileURLToPath(import.meta.url)}`);
        }
        dir = parent;
    }
}

/**
 * Start the service that runs console commands.
 *
 * @param ctx Plugin context.
 */
async function start(ctx: HostContext): Promise<void> {
    const started = new CliSessionService({
        cli: ctx.cli,
        logger: ctx.logger,
        spawnPty: spawnNodePty,
        signalGroup: signalProcessGroup,
        baseEnv: process.env,
    });
    const onDaemonDown = (): void => started.closeAll();
    ctx.daemonDownSignal.addEventListener("abort", onDaemonDown);
    detachDaemonDown = () => ctx.daemonDownSignal.removeEventListener("abort", onDaemonDown);
    service = started;
}

/** Close every console (kills running commands) and reset module state for a restart. */
async function stop(): Promise<void> {
    detachDaemonDown?.();
    detachDaemonDown = null;
    const running = service;
    service = null;
    running?.closeAll();
}

/**
 * Web console plugin: a terminal under Settings → Console that runs
 * `familiar` CLI commands, each in its own pseudo terminal on the host.
 * There is no shell — a line is split into arguments by the plugin and
 * passed to the CLI directly — and `init`, `start`, `stop` and `psql`
 * are refused.
 */
export default definePlugin({
    id: WEB_CLI_PLUGIN_ID,
    host: {
        start,
        stop,
        webMenu: () => ({
            weight: 50,
            items: [
                {
                    icon: "square-terminal",
                    label: "Console",
                    route: `/plugins/${WEB_CLI_PLUGIN_ID}`,
                    section: "settings",
                },
            ],
        }),
        webPlugin: (ctx) => {
            const root = findPluginRoot();
            const assets = new WebStaticAssets(path.join(root, "build", "page"), {
                urlPrefix: `/plugins/${WEB_CLI_PLUGIN_ID}/page`,
                spaFallback: false,
                missingBuildHint: "run `npm run build` in plugins/web-cli",
            });
            const controller = new Hono<WebUiEnv>();
            controller.get("/page/*", (c) => assets.handle(c));
            return {
                controller,
                page: {
                    module: "page/page.js",
                    ...(ctx.isDevMode ? { sourceFile: path.join(root, "src", "page.ts") } : {}),
                },
                sockets: [
                    {
                        path: TERMINAL_SOCKET_PATH,
                        onConnection: (peer, info) => {
                            if (service === null) {
                                peer.close(1013, "web-cli is not running");
                                return;
                            }
                            service.onConnection(peer, info);
                        },
                    },
                ],
            };
        },
    },
});
