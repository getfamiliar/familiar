import type { SpotifySettings } from "../Config.js";
import { type CommandFailure, SpotifyCli } from "../SpotifyCli.js";
import type { SpotifyToolDeps } from "./Deps.js";

/** A playback as `get key playback` prints it (rspotify's Web API model). */
export function playbackJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        device: {
            id: "dev-kitchen",
            is_active: true,
            name: "Kitchen Speaker",
            type: "Speaker",
            volume_percent: 40,
        },
        repeat_state: "off",
        shuffle_state: false,
        context: { uri: "spotify:album:1weenld61qoidwYuZ1GESA", type: "album" },
        progress_ms: 61_000,
        is_playing: true,
        item: {
            id: "6rqhFgbbKwnb9MLmUQDhG6",
            name: "So What",
            duration_ms: 562_000,
            artists: [{ id: "0kbYTNQb4Pb1rPbbaF0pT4", name: "Miles Davis" }],
            album: {
                id: "1weenld61qoidwYuZ1GESA",
                name: "Kind Of Blue",
                release_date: "1959-08-17",
            },
        },
        ...overrides,
    };
}

/** A device list as `get key devices` prints it. */
export const DEVICES_JSON = [
    {
        id: "dev-kitchen",
        is_active: true,
        name: "Kitchen Speaker",
        type: "Speaker",
        volume_percent: 40,
    },
    { id: "dev-living", is_active: false, name: "Living Room TV", type: "TV", volume_percent: 20 },
    { id: "dev-laptop", is_active: false, name: "Laptop", type: "Computer", volume_percent: 70 },
];

/** Search output as spotify_player prints it (its own models: Duration as {secs, nanos}). */
export const SEARCH_JSON = {
    tracks: [
        {
            id: "6rqhFgbbKwnb9MLmUQDhG6",
            name: "So What",
            artists: [{ id: "0kbYTNQb4Pb1rPbbaF0pT4", name: "Miles Davis" }],
            album: {
                id: "1weenld61qoidwYuZ1GESA",
                release_date: "1959-08-17",
                name: "Kind Of Blue",
                artists: [],
                typ: null,
                added_at: 0,
            },
            duration: { secs: 562, nanos: 0 },
            explicit: false,
        },
    ],
    artists: [{ id: "0kbYTNQb4Pb1rPbbaF0pT4", name: "Miles Davis" }],
    albums: [
        {
            id: "1weenld61qoidwYuZ1GESA",
            release_date: "1959-08-17",
            name: "Kind Of Blue",
            artists: [{ id: "0kbYTNQb4Pb1rPbbaF0pT4", name: "Miles Davis" }],
            typ: "album",
            added_at: 0,
        },
    ],
    playlists: [
        {
            id: "37i9dQZF1DXbITWG1ZJKYt",
            collaborative: false,
            name: "Jazz Classics",
            owner: ["Spotify", "spotify"],
            desc: "",
            snapshot_id: "x",
        },
    ],
    shows: [],
    episodes: [],
};

/** Library playlists as `get key user-playlists` prints them. */
export const USER_PLAYLISTS_JSON = [
    {
        id: "3cEYpjA9oz9GiPac4AsH4n",
        collaborative: false,
        name: "Running Mix",
        owner: ["Alex", "alex"],
        desc: "",
        snapshot_id: "a",
    },
    {
        id: "4cEYpjA9oz9GiPac4AsH4n",
        collaborative: false,
        name: "Sunday Morning",
        owner: ["Alex", "alex"],
        desc: "",
        snapshot_id: "b",
    },
];

/** A scripted fake of the spotify_player CLI. */
export class FakeSpotify {
    /** Every argument list the tools ran, in order. */
    readonly calls: string[][] = [];
    /** Output per `get key` key; a function is called per read. */
    readonly keys: Record<string, unknown | (() => unknown)> = {};
    searchResult: unknown = SEARCH_JSON;
    /** When set, the next command with this first argument fails like this. */
    failNext: { readonly command: string; readonly failure: CommandFailure } | null = null;
    /** Called for every `playback` command, to mutate the scripted state. */
    onPlayback: (args: readonly string[]) => void = () => {};

    /** Settings returned to the tools. */
    settings: SpotifySettings = { binary: "spotify_player", timeoutMs: 1000, defaultDevice: null };

    /** @returns Tool dependencies backed by this fake. */
    deps(): SpotifyToolDeps {
        const run = async (_file: string, args: readonly string[]): Promise<string> => {
            this.calls.push([...args]);
            if (this.failNext !== null && args[0] === this.failNext.command) {
                const { failure } = this.failNext;
                this.failNext = null;
                throw failure;
            }
            if (args[0] === "get") {
                const value = this.keys[args[2]];
                return JSON.stringify(
                    typeof value === "function" ? (value as () => unknown)() : (value ?? null),
                );
            }
            if (args[0] === "search") {
                return JSON.stringify(this.searchResult);
            }
            if (args[0] === "playback") {
                this.onPlayback(args.slice(1));
            }
            return "";
        };
        return {
            cli: new SpotifyCli(() => this.settings, run),
            settings: () => this.settings,
            settle: async () => {},
        };
    }

    /** @returns The non-`get` commands that ran. */
    commands(): string[][] {
        return this.calls.filter((c) => c[0] !== "get");
    }
}

/** A minimal call context for tool tests. */
export const CALL_CTX = {
    toolRunContext: { limit: 100_000, spill: async () => "/scratch/x" },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
} as never;
