import type { ConfigService } from "@getfamiliar/shared";

/** Default name of the `spotify_player` binary, looked up on the host's PATH. */
export const DEFAULT_SPOTIFY_BINARY = "spotify_player";

/** Default per-command timeout. A cold call starts its own client and authenticates. */
export const DEFAULT_TIMEOUT_SECONDS = 30;

/** Settings the plugin reads per call from the `spotify.*` config group. */
export interface SpotifySettings {
    /** Binary name or absolute path of `spotify_player`. */
    readonly binary: string;
    /** Timeout of one CLI invocation in milliseconds. */
    readonly timeoutMs: number;
    /** Device to connect to when nothing is active and the call names no device, or `null`. */
    readonly defaultDevice: string | null;
}

/**
 * Read the plugin's settings. Called per tool call so `familiar config reload` applies at once.
 *
 * @param config The plugin's config service.
 * @returns The current settings with defaults applied.
 */
export function readSpotifySettings(config: ConfigService): SpotifySettings {
    const binary = config.getString("spotify.binary", DEFAULT_SPOTIFY_BINARY).trim();
    const timeoutSeconds = config.getNumber("spotify.timeoutSeconds", DEFAULT_TIMEOUT_SECONDS);
    const defaultDevice = config.getString("spotify.defaultDevice", "").trim();
    return {
        binary: binary === "" ? DEFAULT_SPOTIFY_BINARY : binary,
        timeoutMs:
            Number.isFinite(timeoutSeconds) && timeoutSeconds > 0
                ? timeoutSeconds * 1000
                : DEFAULT_TIMEOUT_SECONDS * 1000,
        defaultDevice: defaultDevice === "" ? null : defaultDevice,
    };
}
