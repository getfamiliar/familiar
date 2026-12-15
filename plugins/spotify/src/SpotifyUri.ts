import { ToolError } from "@getfamiliar/shared";
import { ITEM_TYPES, type ItemType } from "./Slim.js";

/** A parsed Spotify item reference. */
export interface SpotifyRef {
    readonly type: ItemType;
    readonly id: string;
}

const ID_PATTERN = /^[A-Za-z0-9]{10,40}$/;

/**
 * Parse a Spotify URI (`spotify:album:…`) or open.spotify.com link
 * (`https://open.spotify.com/intl-de/album/…?si=…`).
 *
 * @param input What the agent passed.
 * @returns Type and id.
 * @throws {ToolError} `InvalidArgument` for bare ids, other item types or malformed input.
 */
export function parseSpotifyUri(input: string): SpotifyRef {
    const value = input.trim();
    const uriMatch = /^spotify:([a-z]+):([^:?#\s]+)$/.exec(value);
    const linkMatch =
        /^https?:\/\/open\.spotify\.com\/(?:intl-[a-z-]+\/)?([a-z]+)\/([^/?#\s]+)/.exec(value);
    const match = uriMatch ?? linkMatch;
    if (match === null) {
        throw new ToolError(
            "InvalidArgument",
            `"${input}" is not a Spotify URI. Pass the uri from a spotify_search or spotify_info result, e.g. "spotify:album:4aawyAB9vmqN3uQ7FjRGTy".`,
        );
    }
    const [, type, id] = match;
    if (!(ITEM_TYPES as readonly string[]).includes(type)) {
        throw new ToolError(
            "InvalidArgument",
            `"${input}" is a Spotify ${type}; only ${ITEM_TYPES.join(", ")} can be played.`,
        );
    }
    if (!ID_PATTERN.test(id)) {
        throw new ToolError("InvalidArgument", `"${input}" does not contain a valid Spotify id.`);
    }
    return { type: type as ItemType, id };
}
