import { type PluginTool, runJsonTool, ToolError } from "@getfamiliar/shared";
import { resolveDevice } from "../Devices.js";
import { playbackProgressMillis, type SlimPlayback, slimDevices, slimPlayback } from "../Slim.js";
import { parseSpotifyUri, type SpotifyRef } from "../SpotifyUri.js";
import type { SpotifyToolDeps } from "./Deps.js";

/** Every action `spotify_control` performs. */
export const CONTROL_ACTIONS = [
    "play",
    "pause",
    "next",
    "previous",
    "play_item",
    "play_liked",
    "play_radio",
    "volume",
    "seek",
    "shuffle",
    "repeat",
    "transfer",
    "like",
    "unlike",
] as const;
type ControlAction = (typeof CONTROL_ACTIONS)[number];

/** Repeat modes, as Spotify reports them. */
const REPEAT_MODES = ["off", "track", "context"] as const;
type RepeatMode = (typeof REPEAT_MODES)[number];

/** Actions that start or resume audio and therefore need a device. */
const STARTING_ACTIONS: ReadonlySet<ControlAction> = new Set([
    "play",
    "play_item",
    "play_liked",
    "play_radio",
]);

/** Default and maximum number of liked songs `play_liked` queues. */
const DEFAULT_LIKED_LIMIT = 200;
const MAX_LIKED_LIMIT = 10_000;

interface ControlArgs {
    readonly action: string;
    readonly uri?: string;
    readonly device?: string;
    readonly shuffle?: boolean;
    readonly random?: boolean;
    readonly limit?: number;
    readonly volumePercent?: number;
    readonly volumeChange?: number;
    readonly positionSeconds?: number;
    readonly offsetSeconds?: number;
    readonly enabled?: boolean;
    readonly mode?: string;
}

/** A validated request, ready to run. */
type ControlPlan =
    | { readonly action: "play" | "pause" | "next" | "previous" | "like" | "unlike" }
    | { readonly action: "play_item"; readonly ref: SpotifyRef; readonly shuffle: boolean }
    | { readonly action: "play_liked"; readonly random: boolean; readonly limit: number }
    | { readonly action: "play_radio"; readonly ref: SpotifyRef }
    | { readonly action: "volume"; readonly percent?: number; readonly change?: number }
    | { readonly action: "seek"; readonly positionMs?: number; readonly offsetMs?: number }
    | { readonly action: "shuffle"; readonly enabled: boolean }
    | { readonly action: "repeat"; readonly mode: RepeatMode }
    | { readonly action: "transfer" };

/**
 * Build `spotify_control`: control playback on the user's Spotify Connect devices.
 *
 * @param deps CLI, settings and the settle delay.
 * @returns The tool definition.
 */
export function buildControlTool(deps: SpotifyToolDeps): PluginTool<ControlArgs, object> {
    return {
        name: "control",
        description:
            "Control Spotify playback on the user's Spotify Connect devices. Actions: " +
            "play (resume), pause, next, previous; " +
            "play_item (uri of a track, album, playlist or artist from spotify_search — never guess a uri; optional shuffle); " +
            "play_liked (the user's liked songs; optional random, limit); " +
            "play_radio (a radio mix seeded by the uri); " +
            "volume (volumePercent 0–100, or volumeChange e.g. -10 for 'quieter'); " +
            "seek (positionSeconds from the start, or offsetSeconds relative); " +
            "shuffle (enabled true/false); repeat (mode off|track|context); " +
            "transfer (move playback to device); like / unlike (the playing track). " +
            "Optional `device` (a name from spotify_info, partial names work) switches to that device first; " +
            "without it, the active device is used, or spotify.defaultDevice when nothing is active. " +
            "Result: {done, playback} with the new playback state as spotify_info reports it. " +
            "Read skills/spotify/SKILL.md for how to turn a music wish into the right search and action.",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["action"],
            properties: {
                action: {
                    type: "string",
                    enum: [...CONTROL_ACTIONS],
                    description: 'What to do, e.g. "play_item".',
                },
                uri: {
                    type: "string",
                    description:
                        'For play_item / play_radio: a uri from spotify_search or spotify_info, e.g. "spotify:album:4aawyAB9vmqN3uQ7FjRGTy" (open.spotify.com links work too).',
                },
                device: {
                    type: "string",
                    description:
                        'Device name to play on, e.g. "Living Room". Required for transfer, optional otherwise.',
                },
                shuffle: {
                    type: "boolean",
                    description: "For play_item with an album, playlist or artist: start shuffled.",
                },
                random: {
                    type: "boolean",
                    description: "For play_liked: pick the liked songs in random order.",
                },
                limit: {
                    type: "integer",
                    minimum: 1,
                    maximum: MAX_LIKED_LIMIT,
                    description: `For play_liked: how many liked songs to queue. Default ${DEFAULT_LIKED_LIMIT}.`,
                },
                volumePercent: {
                    type: "integer",
                    minimum: 0,
                    maximum: 100,
                    description: "For volume: absolute volume, e.g. 40.",
                },
                volumeChange: {
                    type: "integer",
                    minimum: -100,
                    maximum: 100,
                    description:
                        'For volume: relative change in percentage points, e.g. -10 for "a bit quieter".',
                },
                positionSeconds: {
                    type: "number",
                    minimum: 0,
                    description: "For seek: position from the start of the track, e.g. 90.",
                },
                offsetSeconds: {
                    type: "number",
                    description: "For seek: jump relative to now, e.g. 30 or -15.",
                },
                enabled: {
                    type: "boolean",
                    description: "For shuffle: true to turn shuffle on, false to turn it off.",
                },
                mode: {
                    type: "string",
                    enum: [...REPEAT_MODES],
                    description: 'For repeat: "off", "track" or "context".',
                },
            },
        },
        execute: async (args, callCtx) => {
            const plan = planControl(args);
            const device =
                typeof args.device === "string" && args.device.trim() !== ""
                    ? args.device.trim()
                    : null;
            if (plan.action === "transfer" && device === null) {
                throw new ToolError(
                    "InvalidArgument",
                    'transfer needs device, e.g. "Living Room"; spotify_info lists the devices.',
                );
            }
            return runJsonTool(
                () =>
                    deps.cli.exclusive(async () => {
                        await prepareDevice(deps, plan.action, device, callCtx.log);
                        const done = await runPlan(deps, plan);
                        callCtx.log.info(
                            `spotify_control: ${done}${device === null ? "" : ` (device "${device}")`}`,
                        );
                        await deps.settle();
                        const playback = slimPlayback(await deps.cli.getJson("playback"));
                        return { done, playback };
                    }),
                callCtx.toolRunContext,
            );
        },
    };
}

/**
 * Validate the arguments for the chosen action before anything runs.
 *
 * @param args The raw arguments.
 * @returns The plan.
 * @throws {ToolError} `InvalidArgument` naming what is missing or wrong.
 */
export function planControl(args: ControlArgs): ControlPlan {
    const action = String(args.action ?? "")
        .trim()
        .toLowerCase() as ControlAction;
    switch (action) {
        case "play":
        case "pause":
        case "next":
        case "previous":
        case "like":
        case "unlike":
        case "transfer":
            return { action };
        case "play_item": {
            const ref = parseSpotifyUri(requireString(args.uri, "play_item needs uri"));
            const shuffle = args.shuffle === true;
            if (shuffle && ref.type === "track") {
                throw new ToolError(
                    "InvalidArgument",
                    "shuffle only applies to albums, playlists and artists, not to a single track.",
                );
            }
            return { action, ref, shuffle };
        }
        case "play_radio":
            return {
                action,
                ref: parseSpotifyUri(requireString(args.uri, "play_radio needs uri")),
            };
        case "play_liked": {
            const limit = args.limit ?? DEFAULT_LIKED_LIMIT;
            if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIKED_LIMIT) {
                throw new ToolError(
                    "InvalidArgument",
                    `limit is ${args.limit}; pass a whole number from 1 to ${MAX_LIKED_LIMIT}.`,
                );
            }
            return { action, random: args.random === true, limit };
        }
        case "volume": {
            const hasPercent = typeof args.volumePercent === "number";
            const hasChange = typeof args.volumeChange === "number";
            if (hasPercent === hasChange) {
                throw new ToolError(
                    "InvalidArgument",
                    "volume needs exactly one of volumePercent (0–100) or volumeChange (-100–100).",
                );
            }
            if (hasPercent) {
                return {
                    action,
                    percent: requireIntInRange(
                        args.volumePercent as number,
                        0,
                        100,
                        "volumePercent",
                    ),
                };
            }
            return {
                action,
                change: requireIntInRange(args.volumeChange as number, -100, 100, "volumeChange"),
            };
        }
        case "seek": {
            const hasPosition =
                typeof args.positionSeconds === "number" && Number.isFinite(args.positionSeconds);
            const hasOffset =
                typeof args.offsetSeconds === "number" && Number.isFinite(args.offsetSeconds);
            if (hasPosition === hasOffset) {
                throw new ToolError(
                    "InvalidArgument",
                    "seek needs exactly one of positionSeconds or offsetSeconds.",
                );
            }
            if (hasPosition) {
                if ((args.positionSeconds as number) < 0) {
                    throw new ToolError("InvalidArgument", "positionSeconds must not be negative.");
                }
                return { action, positionMs: Math.round((args.positionSeconds as number) * 1000) };
            }
            return { action, offsetMs: Math.round((args.offsetSeconds as number) * 1000) };
        }
        case "shuffle":
            if (typeof args.enabled !== "boolean") {
                throw new ToolError("InvalidArgument", "shuffle needs enabled: true or false.");
            }
            return { action, enabled: args.enabled };
        case "repeat": {
            const mode = String(args.mode ?? "")
                .trim()
                .toLowerCase();
            if (!(REPEAT_MODES as readonly string[]).includes(mode)) {
                throw new ToolError(
                    "InvalidArgument",
                    `repeat needs mode "off", "track" or "context" (got "${args.mode ?? ""}").`,
                );
            }
            return { action, mode: mode as RepeatMode };
        }
        default:
            throw new ToolError(
                "InvalidArgument",
                `Unknown action "${args.action}"; allowed are ${CONTROL_ACTIONS.join(", ")}.`,
            );
    }
}

/**
 * Make sure the action has a device: switch to the named one, or — for actions that
 * start audio while nothing is active — to `spotify.defaultDevice`.
 *
 * @param deps CLI and settings.
 * @param action The planned action.
 * @param device The device name the agent passed, or `null`.
 * @param log Logger for the switch.
 * @throws {ToolError} `DeviceNotFound`, `AmbiguousDevice` or `NoActiveDevice`.
 */
async function prepareDevice(
    deps: SpotifyToolDeps,
    action: ControlAction,
    device: string | null,
    log: { info(message: string): void },
): Promise<void> {
    if (device === null && !STARTING_ACTIONS.has(action)) {
        return;
    }
    const devices = slimDevices(await deps.cli.getJson("devices"));
    if (device === null && devices.some((d) => d.isActive)) {
        return;
    }
    const wanted = device ?? deps.settings().defaultDevice;
    if (wanted === null) {
        const names =
            devices.map((d) => `"${d.name}"`).join(", ") || "none — open Spotify on a device first";
        throw new ToolError(
            "NoActiveDevice",
            `No Spotify device is active, so there is nowhere to play. Available devices: ${names}. ` +
                "Repeat the call with device, or ask the user where to play.",
        );
    }
    const target = resolveDevice(devices, wanted);
    if (target.isActive) {
        return;
    }
    await deps.cli.connect(target.id);
    log.info(`spotify_control: switched playback to device "${target.name}" (${target.id})`);
    await deps.settle();
}

/**
 * Run a validated plan against the CLI.
 *
 * @param deps CLI access.
 * @param plan The plan.
 * @returns A short description of what was done.
 * @throws {ToolError} On CLI failures or when a state change can't be reached.
 */
async function runPlan(deps: SpotifyToolDeps, plan: ControlPlan): Promise<string> {
    const { cli } = deps;
    switch (plan.action) {
        case "play":
        case "pause":
        case "next":
        case "previous":
            await cli.playback([plan.action]);
            return plan.action;
        case "like":
        case "unlike":
            await cli.like(plan.action === "unlike");
            return `${plan.action}d the playing track`;
        case "transfer":
            return "transferred playback";
        case "play_item":
            if (plan.ref.type === "track") {
                await cli.playback(["start", "track", "--id", plan.ref.id]);
            } else {
                await cli.playback([
                    "start",
                    "context",
                    plan.ref.type,
                    "--id",
                    plan.ref.id,
                    ...(plan.shuffle ? ["--shuffle"] : []),
                ]);
            }
            return `started ${plan.ref.type} spotify:${plan.ref.type}:${plan.ref.id}${plan.shuffle ? " shuffled" : ""}`;
        case "play_radio":
            await cli.playback(["start", "radio", plan.ref.type, "--id", plan.ref.id]);
            return `started radio for ${plan.ref.type} spotify:${plan.ref.type}:${plan.ref.id}`;
        case "play_liked":
            await cli.playback([
                "start",
                "liked",
                "--limit",
                String(plan.limit),
                ...(plan.random ? ["--random"] : []),
            ]);
            return `started ${plan.limit} liked songs${plan.random ? " in random order" : ""}`;
        case "volume": {
            const target =
                plan.percent ?? clamp((await currentVolume(deps)) + (plan.change ?? 0), 0, 100);
            await cli.playback(["volume", String(target)]);
            return `set volume to ${target}%`;
        }
        case "seek": {
            const raw = await cli.getJson("playback");
            const progress = playbackProgressMillis(raw);
            if (raw === null || progress === null) {
                throw noPlayback("seek");
            }
            const offset = plan.offsetMs ?? (plan.positionMs as number) - progress;
            // "--" keeps a negative offset from being read as an option.
            await cli.playback(["seek", "--", String(offset)]);
            return `seeked by ${Math.round(offset / 1000)} s`;
        }
        case "shuffle":
            return setShuffle(deps, plan.enabled);
        case "repeat":
            return setRepeat(deps, plan.mode);
    }
}

/**
 * Turn shuffle on or off; the CLI only toggles, so read the state first.
 *
 * @param deps CLI access.
 * @param enabled The wanted state.
 * @returns What was done.
 * @throws {ToolError} `NoActiveDevice` when nothing plays.
 */
async function setShuffle(deps: SpotifyToolDeps, enabled: boolean): Promise<string> {
    const playback = await requirePlayback(deps, "shuffle");
    if (playback.shuffle === enabled) {
        return `shuffle was already ${enabled ? "on" : "off"}`;
    }
    await deps.cli.playback(["shuffle"]);
    return `turned shuffle ${enabled ? "on" : "off"}`;
}

/**
 * Set the repeat mode; the CLI only cycles, so cycle until the mode is reached.
 *
 * @param deps CLI access and settle delay.
 * @param mode The wanted mode.
 * @returns What was done.
 * @throws {ToolError} `NoActiveDevice` when nothing plays, `RepeatNotReached` when
 *   three cycles don't reach the mode.
 */
async function setRepeat(deps: SpotifyToolDeps, mode: RepeatMode): Promise<string> {
    let playback = await requirePlayback(deps, "repeat");
    if (playback.repeat === mode) {
        return `repeat was already ${mode}`;
    }
    for (let step = 0; step < REPEAT_MODES.length; step++) {
        await deps.cli.playback(["repeat"]);
        await deps.settle();
        playback = await requirePlayback(deps, "repeat");
        if (playback.repeat === mode) {
            return `set repeat to ${mode}`;
        }
    }
    throw new ToolError(
        "RepeatNotReached",
        `Cycling the repeat mode did not reach "${mode}" (Spotify now reports "${playback.repeat}"). The device may not support that mode.`,
    );
}

/**
 * @param deps CLI access.
 * @returns The current volume of the active device.
 * @throws {ToolError} `NoActiveDevice` when nothing plays or the device has no volume.
 */
async function currentVolume(deps: SpotifyToolDeps): Promise<number> {
    const playback = await requirePlayback(deps, "volume");
    const volume = playback.device?.volumePercent;
    if (volume === null || volume === undefined) {
        throw new ToolError(
            "NoActiveDevice",
            `The device "${playback.device?.name ?? "?"}" reports no volume, so it can't be changed relatively; pass volumePercent instead.`,
        );
    }
    return volume;
}

/**
 * @param deps CLI access.
 * @param action The action that needs a playback (for the message).
 * @returns The current playback.
 * @throws {ToolError} `NoActiveDevice` when nothing plays.
 */
async function requirePlayback(deps: SpotifyToolDeps, action: string): Promise<SlimPlayback> {
    const playback = slimPlayback(await deps.cli.getJson("playback"));
    if (playback === null) {
        throw noPlayback(action);
    }
    return playback;
}

/**
 * @param action The action that needed a playback.
 * @returns The error for "nothing is playing anywhere".
 */
function noPlayback(action: string): ToolError {
    return new ToolError(
        "NoActiveDevice",
        `${action} needs a running Spotify playback, but no device is playing. Start something first (play_item, play_liked) or transfer to a device.`,
    );
}

/**
 * @param value The raw value.
 * @param message Error message when it is missing.
 * @returns The trimmed string.
 * @throws {ToolError} `InvalidArgument` when empty.
 */
function requireString(value: string | undefined, message: string): string {
    if (typeof value !== "string" || value.trim() === "") {
        throw new ToolError(
            "InvalidArgument",
            `${message}, e.g. "spotify:album:4aawyAB9vmqN3uQ7FjRGTy" from spotify_search.`,
        );
    }
    return value.trim();
}

/**
 * @param value The raw number.
 * @param min Lowest allowed value.
 * @param max Highest allowed value.
 * @param name Argument name for the message.
 * @returns The value.
 * @throws {ToolError} `InvalidArgument` when it is no integer in range.
 */
function requireIntInRange(value: number, min: number, max: number, name: string): number {
    if (!Number.isInteger(value) || value < min || value > max) {
        throw new ToolError(
            "InvalidArgument",
            `${name} is ${value}; pass a whole number from ${min} to ${max}.`,
        );
    }
    return value;
}

/**
 * @param value A number.
 * @param min Lower bound.
 * @param max Upper bound.
 * @returns The value clamped into [min, max].
 */
function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}
