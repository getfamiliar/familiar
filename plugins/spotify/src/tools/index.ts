import type { HostContext, PluginTool } from "@getfamiliar/shared";
import { readSpotifySettings } from "../Config.js";
import { SpotifyCli } from "../SpotifyCli.js";
import { buildControlTool } from "./Control.js";
import type { SpotifyToolDeps } from "./Deps.js";
import { buildInfoTool } from "./Info.js";
import { buildSearchTool } from "./Search.js";

/** How long to wait before reading the state after a change; Spotify reports it with a delay. */
const SETTLE_DELAY_MS = 700;

/**
 * The tools of the Spotify plugin, registered as `spotify_control`, `spotify_info`
 * and `spotify_search` (the plugin id doubles as their group). All run at the default
 * level: they play music and read the library, nothing else. Playlist editing is
 * deliberately not offered.
 *
 * @param ctx The plugin's host context.
 * @returns The tools.
 */
export function buildSpotifyTools(ctx: HostContext): readonly PluginTool[] {
    const settings = () => readSpotifySettings(ctx.config);
    return buildSpotifyToolsWith({
        cli: new SpotifyCli(settings),
        settings,
        settle: () => new Promise((resolve) => setTimeout(resolve, SETTLE_DELAY_MS)),
    });
}

/**
 * Build the tools from explicit dependencies (tests pass a fake CLI runner).
 *
 * @param deps CLI, settings and settle delay.
 * @returns The tools.
 */
export function buildSpotifyToolsWith(deps: SpotifyToolDeps): readonly PluginTool[] {
    return [
        buildControlTool(deps),
        buildInfoTool(deps),
        buildSearchTool(deps),
    ] as readonly PluginTool[];
}
