import type { SpotifySettings } from "../Config.js";
import type { SpotifyCli } from "../SpotifyCli.js";

/** What the Spotify tools need; tests pass fakes. */
export interface SpotifyToolDeps {
    readonly cli: SpotifyCli;
    /** Reads the current `spotify.*` settings. */
    readonly settings: () => SpotifySettings;
    /** Waits until Spotify reports a changed state (it updates with a short delay). */
    readonly settle: () => Promise<void>;
}
