import path from "node:path";
import { definePlugin } from "@getfamiliar/shared";
import { buildSpotifyTools } from "./tools/index.js";

/**
 * Spotify host-side plugin.
 *
 * Controls Spotify Connect playback through the `spotify_player` CLI, which the
 * user installs and authenticates on the host (see README). Every tool call runs
 * one or a few CLI commands; there are no pollers, events or secrets — the
 * Spotify login lives in spotify_player's own cache.
 */
export default definePlugin({
    id: "spotify",
    workspaceTemplate: path.join(import.meta.dirname, "..", "workspace-template"),
    host: {
        tools: (ctx) => buildSpotifyTools(ctx),
    },
});
