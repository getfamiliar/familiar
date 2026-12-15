import { type PluginTool, runJsonTool, ToolError } from "@getfamiliar/shared";
import { slimDevices, slimPlayback, slimQueue } from "../Slim.js";
import type { SpotifyToolDeps } from "./Deps.js";

/** Parts of the state `spotify_info` can report. */
const INFO_PARTS = ["playback", "devices", "queue"] as const;
type InfoPart = (typeof INFO_PARTS)[number];

/** How many upcoming queue entries are reported. */
const QUEUE_LIMIT = 10;

interface InfoArgs {
    readonly include?: readonly string[];
}

/**
 * Build `spotify_info`: what plays where, the available devices and the queue.
 *
 * @param deps CLI and settings.
 * @returns The tool definition.
 */
export function buildInfoTool(deps: SpotifyToolDeps): PluginTool<InfoArgs, object> {
    return {
        name: "info",
        description:
            "Current Spotify state: what is playing (track or episode, artists, album, progress, " +
            "shuffle, repeat, the playing context's uri), on which Spotify Connect device and at what " +
            "volume, plus the list of available devices and optionally the next tracks in the queue. " +
            "`playback` is null when nothing is playing anywhere. Device names from `devices` are " +
            "what spotify_control's `device` field accepts. spotify_control already returns the new " +
            "playback after every action, so there is no need to call this afterwards.",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                include: {
                    type: "array",
                    items: { type: "string", enum: [...INFO_PARTS] },
                    description:
                        'Which parts to report. Default ["playback", "devices"]; add "queue" for the upcoming tracks.',
                },
            },
        },
        execute: (args, callCtx) =>
            runJsonTool(async () => {
                const parts = readParts(args.include);
                return deps.cli.exclusive(async () => {
                    const result: Record<string, unknown> = {};
                    if (parts.has("playback")) {
                        result.playback = slimPlayback(await deps.cli.getJson("playback"));
                    }
                    if (parts.has("devices")) {
                        result.devices = slimDevices(await deps.cli.getJson("devices")).map(
                            ({ id: _id, ...device }) => device,
                        );
                    }
                    if (parts.has("queue")) {
                        result.queue = slimQueue(await deps.cli.getJson("queue"), QUEUE_LIMIT);
                    }
                    return result;
                });
            }, callCtx.toolRunContext),
    };
}

/**
 * Validate the `include` argument.
 *
 * @param include The raw argument.
 * @returns The requested parts.
 * @throws {ToolError} `InvalidArgument` for unknown parts.
 */
function readParts(include: readonly string[] | undefined): ReadonlySet<InfoPart> {
    if (include === undefined || include.length === 0) {
        return new Set<InfoPart>(["playback", "devices"]);
    }
    const parts = new Set<InfoPart>();
    for (const raw of include) {
        const part = String(raw).trim().toLowerCase();
        if (!(INFO_PARTS as readonly string[]).includes(part)) {
            throw new ToolError(
                "InvalidArgument",
                `include contains "${raw}"; allowed are ${INFO_PARTS.join(", ")}.`,
            );
        }
        parts.add(part as InfoPart);
    }
    return parts;
}
