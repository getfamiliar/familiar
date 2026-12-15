import { existsSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { definePlugin, type HostContext, WebStaticAssets } from "@getfamiliar/shared";
import { readBrowserSettings } from "./BrowserConfig.js";
import { RecordingService } from "./record/RecordingService.js";
import { BrowserPool } from "./run/BrowserPool.js";
import { BROWSER_RUN_TOPIC, BrowserRunService } from "./run/BrowserRunService.js";
import { platformHooks } from "./run/PlatformHooks.js";
import { RunStore } from "./run/RunStore.js";
import { ensureBrowserImage } from "./runtime/BrowserImage.js";
import { browserResources, removeStaleBrowserContainers } from "./runtime/BrowserSession.js";
import { AutomationStore } from "./store/AutomationStore.js";
import { buildBrowserTools } from "./tools/BrowserTools.js";
import {
    buildBrowserController,
    buildRecordingSocket,
    buildRunSocket,
} from "./web/BrowserController.js";

/** Plugin id (tools register as `browser_<name>`, secrets under `browser/…`). */
export const BROWSER_PLUGIN_ID = "browser";

/**
 * Directory of this plugin's package (works from `build/` and `src/host/`).
 *
 * @returns Absolute path of the plugin root.
 * @throws {Error} When no `package.json` is found.
 */
export function findPluginRoot(): string {
    let dir = path.dirname(fileURLToPath(import.meta.url));
    for (;;) {
        if (existsSync(path.join(dir, "package.json"))) {
            return dir;
        }
        const parent = path.dirname(dir);
        if (parent === dir) {
            throw new Error(`browser: no package.json above ${fileURLToPath(import.meta.url)}`);
        }
        dir = parent;
    }
}

/** Everything that lives between `start` and `stop`. */
interface Running {
    readonly ctx: HostContext;
    readonly store: AutomationStore;
    readonly runs: RunStore;
    readonly service: BrowserRunService;
    readonly recordings: RecordingService;
    readonly pool: BrowserPool;
}

let running: Running | null = null;

/**
 * The running plugin state.
 *
 * @returns State.
 * @throws {Error} Before `start` / after `stop`.
 */
function current(): Running {
    if (running === null) {
        throw new Error("The browser plugin is not running.");
    }
    return running;
}

/**
 * Start: stores, schema, stale containers, image warm-up (background).
 *
 * @param ctx Plugin context.
 */
async function start(ctx: HostContext): Promise<void> {
    const root = findPluginRoot();
    const resources = browserResources(root);
    const store = new AutomationStore(path.join(ctx.dataDir, BROWSER_PLUGIN_ID, "automations"));
    const runs = new RunStore(ctx.database);
    await removeStaleBrowserContainers(ctx.logger);
    let imagePromise: Promise<string> | null = null;
    const image = (): Promise<string> => {
        imagePromise ??= ensureBrowserImage(ctx, resources.imageContext).catch((error: unknown) => {
            imagePromise = null;
            throw error;
        });
        return imagePromise;
    };
    // Warm up in the background: the first build takes minutes in dev.
    void image().catch((error: unknown) => {
        ctx.logger.warn(
            `browser: preparing the browser image failed (retried on the first run): ${error instanceof Error ? error.message : String(error)}`,
        );
    });
    const pool = new BrowserPool(() => readBrowserSettings(ctx.config).maxConcurrent);
    const service = new BrowserRunService({
        ctx,
        store,
        runs,
        pool,
        resources,
        image,
        hooks: platformHooks(ctx),
        log: ctx.logger,
    });
    await service.start();
    const recordings = new RecordingService({ ctx, store, pool, runs, resources, image });
    running = { ctx, store, runs, service, recordings, pool };
}

/** Abort runs and reset module state. */
async function stop(): Promise<void> {
    const state = running;
    running = null;
    await state?.recordings.closeAll();
    await state?.service.stop();
}

/**
 * Browser plugin: recorded, self-healing browser automations. The user
 * records them in the web UI; the agent runs them by id and gets text,
 * data or files — never a browser. Chromium runs in a sandboxed container
 * on an egress-less network behind an allowlisting proxy; Stagehand runs
 * here in the host and reaches it through a token-checked CDP gateway.
 */
export default definePlugin({
    id: BROWSER_PLUGIN_ID,
    workspaceTemplate: path.join(findPluginRoot(), "workspace-template"),
    host: {
        secrets: [`${BROWSER_PLUGIN_ID}/*`],
        start,
        stop,
        getEmittedEvents: () => [
            {
                topic: BROWSER_RUN_TOPIC,
                description:
                    "Record of a browser automation test run started from the web UI (created as done, no handler runs); approvals and code prompts of the run refer to it.",
                isExactTopic: true,
            },
        ],
        tools: () =>
            buildBrowserTools({
                store: current().store,
                runs: current().runs,
                service: () => current().service,
            }),
        webMenu: () => ({
            weight: -70,
            items: [
                {
                    icon: "globe",
                    label: "Browser automations",
                    route: `/plugins/${BROWSER_PLUGIN_ID}`,
                    section: "tools",
                },
            ],
        }),
        webPlugin: (ctx) => {
            const root = findPluginRoot();
            return {
                controller: buildBrowserController(
                    current,
                    new WebStaticAssets(path.join(root, "build", "page"), {
                        urlPrefix: `/plugins/${BROWSER_PLUGIN_ID}/page`,
                        spaFallback: false,
                        missingBuildHint: "run `npm run build` in plugins/browser",
                    }),
                ),
                page: {
                    module: "page/page.js",
                    ...(ctx.isDevMode ? { sourceFile: path.join(root, "src", "page.tsx") } : {}),
                },
                sockets: [buildRecordingSocket(current), buildRunSocket(current)],
            };
        },
    },
});
