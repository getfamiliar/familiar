import path from "node:path";
import {
    ASSISTANT_AVATAR_CONFIG_KEY,
    ASSISTANT_NAME_CONFIG_KEY,
    AVATAR_NAME_FIELD,
    definePlugin,
    type HostContext,
    WebStaticAssets,
} from "@getfamiliar/shared";
import { BuiltAuthPages } from "./BuiltAuthPages.js";
import { findPluginRoot } from "./PluginRoot.js";
import { ViteDevBridge } from "./ViteDevBridge.js";
import { type AuthPageSource, buildWebUi, type UiAssetHandler } from "./WebUiController.js";

/** Route of the avatar editor (a page of the web UI itself). */
const SETTINGS_AVATAR_ROUTE = "/settings/avatar";

/** Route of the open approval requests (a page of the web UI itself). */
const APPROVALS_ROUTE = "/approvals";

/** Page / asset handler of the running plugin; set by `start`, reset by `stop`. */
let assets: UiAssetHandler | null = null;
/** Login-page renderer of the running plugin; set by `start`, reset by `stop`. */
let authPages: AuthPageSource | null = null;
/** The Vite dev server in dev mode, else null. */
let devBridge: ViteDevBridge | null = null;

/**
 * Pick the asset handler and login-page renderer: Vite (hot reload,
 * SSR from source) in dev mode, the built bundles from `build/client` and
 * `build/ssr` otherwise.
 *
 * @param ctx Plugin context.
 */
async function start(ctx: HostContext): Promise<void> {
    const pluginRoot = findPluginRoot();
    if (ctx.isDevMode) {
        devBridge = await ViteDevBridge.start(pluginRoot, ctx.logger);
        assets = devBridge;
        authPages = devBridge;
        return;
    }
    assets = new WebStaticAssets(path.join(pluginRoot, "build", "client"), {
        spaFallback: true,
        missingBuildHint: "run `npm run build` in plugins/web-ui",
    });
    authPages = new BuiltAuthPages(path.join(pluginRoot, "build", "ssr", "render-auth-page.js"));
}

/** Close the dev server (if any) and reset module state for a restart. */
async function stop(): Promise<void> {
    const bridge = devBridge;
    devBridge = null;
    assets = null;
    authPages = null;
    await bridge?.close();
}

/**
 * Web UI plugin: the familiar web interface (React + shadcn/ui), handed
 * to the core webserver as its root controller, plus the markup of the
 * login pages. Authentication stays in the core; this plugin only
 * renders what the core decided.
 */
export default definePlugin({
    id: "web-ui",
    host: {
        start,
        stop,
        // The web UI's own pages; always last in their sections.
        webMenu: () => ({
            weight: 1000,
            items: [
                {
                    icon: "shield-check",
                    label: "Approvals",
                    route: APPROVALS_ROUTE,
                    section: "tools",
                },
                {
                    icon: "smile",
                    label: "Avatar",
                    route: SETTINGS_AVATAR_ROUTE,
                    section: "settings",
                },
            ],
        }),
        webUi: (ctx) => {
            if (assets === null || authPages === null) {
                throw new Error("web-ui: webUi called before start");
            }
            return buildWebUi(assets, authPages, {
                familiarVersion: ctx.familiarVersion,
                get assistant() {
                    return { name: ctx.assistantName, avatar: ctx.assistantAvatar };
                },
                saveAssistantAvatar: (avatar) => {
                    // The name shares the group: write it back with the options.
                    const name = ctx.config.getValue(ASSISTANT_NAME_CONFIG_KEY);
                    return ctx.config.set(
                        ASSISTANT_AVATAR_CONFIG_KEY,
                        name === undefined ? avatar : { [AVATAR_NAME_FIELD]: name, ...avatar },
                    );
                },
                listMenuItems: () => ctx.web.listMenuItems(),
                listPages: () => ctx.web.listPages(),
                approvals: ctx.approvals,
            });
        },
    },
});
