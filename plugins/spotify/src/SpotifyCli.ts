import { execFile } from "node:child_process";
import { ToolError } from "@getfamiliar/shared";
import type { SpotifySettings } from "./Config.js";

/** Failure of one {@link CommandRunner} call, shaped like node's `execFile` error. */
export interface CommandFailure {
    /** `ENOENT` for a missing binary, otherwise the exit code. */
    readonly code?: string | number | null;
    /** `true` when the process was killed by the timeout. */
    readonly killed?: boolean;
    readonly stderr?: string;
    readonly message?: string;
}

/**
 * Run a program without a shell and resolve with its stdout. Rejects with a
 * {@link CommandFailure} on a non-zero exit, a timeout or a missing binary.
 */
export type CommandRunner = (
    file: string,
    args: readonly string[],
    timeoutMs: number,
) => Promise<string>;

/** Keys of `spotify_player get key …` this plugin reads. */
export type SpotifyGetKey =
    | "playback"
    | "devices"
    | "queue"
    | "user-playlists"
    | "user-liked-tracks"
    | "user-saved-albums"
    | "user-followed-artists";

/** The longest stderr excerpt quoted in an error message. */
const MAX_STDERR_CHARS = 500;

/**
 * The real runner: `execFile` without a shell, stdin closed so an unauthenticated
 * `spotify_player` fails instead of waiting for a pasted redirect URL.
 *
 * @param file Binary to run.
 * @param args Its arguments.
 * @param timeoutMs Kill the process after this long.
 * @returns The process's stdout.
 */
export const execFileRunner: CommandRunner = (file, args, timeoutMs) =>
    new Promise((resolve, reject) => {
        const child = execFile(
            file,
            [...args],
            { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 },
            (error, stdout, stderr) => {
                if (error !== null) {
                    reject({
                        code: (error as NodeJS.ErrnoException).code ?? null,
                        killed: error.killed === true,
                        stderr: String(stderr),
                        message: error.message,
                    } satisfies CommandFailure);
                    return;
                }
                resolve(String(stdout));
            },
        );
        child.stdin?.end();
    });

/**
 * Thin wrapper around the `spotify_player` CLI. Only the read, playback,
 * connect, search and like commands are ever built — playlist editing is
 * deliberately out of scope for this plugin.
 */
export class SpotifyCli {
    private queueTail: Promise<unknown> = Promise.resolve();

    /**
     * @param settings Reads the current settings (per call, so reloads apply).
     * @param run Process runner; tests swap it for a fake.
     */
    constructor(
        private readonly settings: () => SpotifySettings,
        private readonly run: CommandRunner = execFileRunner,
    ) {}

    /**
     * Run `work` while no other tool call of this plugin uses the CLI. Read-then-toggle
     * steps (shuffle, repeat, seek) would otherwise interleave with a concurrent call.
     *
     * @param work The CLI calls to serialize.
     * @returns What `work` resolves with.
     */
    exclusive<T>(work: () => Promise<T>): Promise<T> {
        const result = this.queueTail.then(work, work);
        this.queueTail = result.catch(() => undefined);
        return result;
    }

    /**
     * `spotify_player get key <key>` parsed as JSON.
     *
     * @param key The data key.
     * @returns The parsed JSON (`null` e.g. for `playback` with nothing playing).
     * @throws {ToolError} On a CLI failure or unparsable output.
     */
    async getJson(key: SpotifyGetKey): Promise<unknown> {
        return parseJsonOutput(await this.invoke(["get", "key", key]), `get key ${key}`);
    }

    /**
     * `spotify_player search <query>` parsed as JSON.
     *
     * @param query Free-text search query.
     * @returns The parsed search results.
     * @throws {ToolError} On a CLI failure or unparsable output.
     */
    async search(query: string): Promise<unknown> {
        return parseJsonOutput(await this.invoke(["search", query]), "search");
    }

    /**
     * `spotify_player playback <args…>`.
     *
     * @param args Arguments after `playback`, e.g. `["start", "track", "--id", "…"]`.
     * @throws {ToolError} On a CLI failure.
     */
    async playback(args: readonly string[]): Promise<void> {
        await this.invoke(["playback", ...args]);
    }

    /**
     * `spotify_player connect --id <deviceId>`: transfer playback to a device.
     *
     * @param deviceId Spotify Connect device id.
     * @throws {ToolError} On a CLI failure.
     */
    async connect(deviceId: string): Promise<void> {
        await this.invoke(["connect", "--id", deviceId]);
    }

    /**
     * `spotify_player like [--unlike]` on the currently playing track.
     *
     * @param isUnlike Remove the track from the liked songs instead of adding it.
     * @throws {ToolError} On a CLI failure.
     */
    async like(isUnlike: boolean): Promise<void> {
        await this.invoke(isUnlike ? ["like", "--unlike"] : ["like"]);
    }

    /**
     * Run one CLI command and translate its failures into self-contained tool errors.
     *
     * @param args The CLI arguments.
     * @returns stdout.
     * @throws {ToolError} `SpotifyPlayerMissing`, `SpotifyTimeout`, `NotAuthenticated`,
     *   `NoActiveDevice` or `SpotifyPlayerError`.
     */
    private async invoke(args: readonly string[]): Promise<string> {
        const { binary, timeoutMs } = this.settings();
        try {
            return await this.run(binary, args, timeoutMs);
        } catch (error) {
            throw translateFailure(error as CommandFailure, binary, args, timeoutMs);
        }
    }
}

/**
 * Map a runner failure onto a {@link ToolError} the agent can act on.
 *
 * @param failure The runner's rejection.
 * @param binary The binary that was run.
 * @param args Its arguments (for the message).
 * @param timeoutMs The timeout that applied.
 * @returns The error to throw.
 */
export function translateFailure(
    failure: CommandFailure,
    binary: string,
    args: readonly string[],
    timeoutMs: number,
): ToolError {
    const command = `${binary} ${args.join(" ")}`;
    if (failure.code === "ENOENT") {
        return new ToolError(
            "SpotifyPlayerMissing",
            `"${binary}" was not found on the Familiar host. Install spotify_player (see plugins/spotify/README.md) ` +
                "or set spotify.binary in config.yml to its full path, then run familiar config reload.",
        );
    }
    if (failure.killed === true) {
        return new ToolError(
            "SpotifyTimeout",
            `"${command}" did not finish within ${Math.round(timeoutMs / 1000)} s. ` +
                "spotify_player may be waiting for authentication or Spotify is slow — retry once; " +
                "if it keeps happening, the user should run spotify_player authenticate on the host.",
        );
    }
    const stderr = (failure.stderr ?? failure.message ?? "").trim().slice(0, MAX_STDERR_CHARS);
    if (
        /authenticat|access.?token|unauthori[sz]ed|\b401\b|refresh.?token|credentials/i.test(stderr)
    ) {
        return new ToolError(
            "NotAuthenticated",
            `spotify_player is not signed in to Spotify ("${command}" failed: ${stderr}). ` +
                "The user has to run spotify_player authenticate on the Familiar host once.",
        );
    }
    if (/no active (playback|device)|no_active_device|device not found/i.test(stderr)) {
        return new ToolError(
            "NoActiveDevice",
            `No Spotify device is active ("${command}" failed: ${stderr}). ` +
                "Call spotify_info for the device list and repeat the action with a device, " +
                "or use spotify_control action transfer first.",
        );
    }
    return new ToolError(
        "SpotifyPlayerError",
        `"${command}" failed${failure.code === undefined || failure.code === null ? "" : ` with exit code ${failure.code}`}: ${stderr || "no error output"}`,
    );
}

/**
 * Parse the JSON a `get` / `search` command printed.
 *
 * @param stdout The command's output.
 * @param what Command label for the error message.
 * @returns The parsed value; empty output counts as `null`.
 * @throws {ToolError} `SpotifyPlayerError` when the output is not JSON.
 */
function parseJsonOutput(stdout: string, what: string): unknown {
    const text = stdout.trim();
    if (text === "") {
        return null;
    }
    try {
        return JSON.parse(text);
    } catch {
        throw new ToolError(
            "SpotifyPlayerError",
            `spotify_player ${what} printed no JSON: ${text.slice(0, MAX_STDERR_CHARS)}`,
        );
    }
}
