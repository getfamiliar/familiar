/**
 * Projections of spotify_player's JSON onto the small shapes the agent sees.
 *
 * Two sources with different conventions arrive here: rspotify's Web API models
 * (`get key playback|devices|queue`: `duration_ms`, `progress_ms`, `type`) and
 * spotify_player's own models (`search`, `get key user-*`: `duration` as
 * `{secs, nanos}`, playlist `owner` as `[name, userId]`). Every reader below is
 * defensive, since neither format is a stable API.
 */

/** Kinds of Spotify items the tools handle. */
export type ItemType = "track" | "album" | "artist" | "playlist";

/** All item kinds, in the order search results are listed. */
export const ITEM_TYPES: readonly ItemType[] = ["track", "album", "artist", "playlist"];

/** One search or library hit as the agent sees it. */
export interface SlimItem {
    readonly type: ItemType;
    readonly name: string;
    readonly artists?: readonly string[];
    readonly album?: string;
    readonly year?: string;
    readonly owner?: string;
    readonly duration?: string;
    readonly uri: string;
}

/** A Spotify Connect device as the agent sees it. */
export interface SlimDevice {
    readonly id: string | null;
    readonly name: string;
    readonly type: string | null;
    readonly isActive: boolean;
    readonly volumePercent: number | null;
}

/** The current playback as the agent sees it. */
export interface SlimPlayback {
    readonly isPlaying: boolean;
    readonly device: {
        readonly name: string;
        readonly type: string | null;
        readonly volumePercent: number | null;
    } | null;
    readonly item: {
        readonly type: string;
        readonly name: string;
        readonly artists?: readonly string[];
        readonly album?: string;
        readonly show?: string;
        readonly uri: string | null;
    } | null;
    readonly progress: string | null;
    readonly duration: string | null;
    readonly shuffle: boolean;
    readonly repeat: string;
    readonly context: { readonly type: string | null; readonly uri: string } | null;
}

type Json = Record<string, unknown>;

/**
 * @param value Any JSON value.
 * @returns `true` when it is a plain object.
 */
function isObject(value: unknown): value is Json {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param value Any JSON value.
 * @returns The value if it is a non-empty string, else `undefined`.
 */
function str(value: unknown): string | undefined {
    return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * Format milliseconds as `m:ss` (or `h:mm:ss`).
 *
 * @param ms Milliseconds.
 * @returns The wall-clock style duration.
 */
export function formatDuration(ms: number): string {
    const totalSeconds = Math.max(0, Math.round(ms / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = String(totalSeconds % 60).padStart(2, "0");
    return hours > 0
        ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
        : `${minutes}:${seconds}`;
}

/**
 * Read a duration from either format: `duration_ms` / `progress_ms` numbers or a
 * serialized `std::time::Duration` (`{secs, nanos}`).
 *
 * @param value The field value.
 * @returns Milliseconds, or `null` when absent.
 */
export function readMillis(value: unknown): number | null {
    if (typeof value === "number" && Number.isFinite(value)) {
        return value;
    }
    if (isObject(value) && typeof value.secs === "number") {
        const nanos = typeof value.nanos === "number" ? value.nanos : 0;
        return value.secs * 1000 + Math.round(nanos / 1_000_000);
    }
    return null;
}

/**
 * Build a `spotify:<type>:<id>` URI from an id field, which serializes as a bare id
 * or, depending on the rspotify version, already as a URI.
 *
 * @param type The item kind.
 * @param id The id field.
 * @returns The URI, or `null` when there is no id.
 */
export function toUri(type: string, id: unknown): string | null {
    const value = str(id);
    if (value === undefined) {
        return null;
    }
    return value.startsWith("spotify:") ? value : `spotify:${type}:${value}`;
}

/**
 * @param artists An `artists` array of `{name}` objects.
 * @returns The artist names.
 */
function artistNames(artists: unknown): string[] {
    if (!Array.isArray(artists)) {
        return [];
    }
    return artists
        .map((a) => (isObject(a) ? str(a.name) : str(a)))
        .filter((n): n is string => n !== undefined);
}

/**
 * @param owner Playlist owner: `[name, userId]` (spotify_player) or `{display_name, id}` (Web API).
 * @returns The owner's display name.
 */
function ownerName(owner: unknown): string | undefined {
    if (Array.isArray(owner)) {
        return str(owner[0]);
    }
    if (isObject(owner)) {
        return str(owner.display_name) ?? str(owner.id);
    }
    return str(owner);
}

/**
 * Project one search / library entry.
 *
 * @param type The kind of the list the entry came from.
 * @param raw The entry.
 * @returns The slim item, or `null` for entries without name or id.
 */
export function slimItem(type: ItemType, raw: unknown): SlimItem | null {
    if (!isObject(raw)) {
        return null;
    }
    const name = str(raw.name);
    const uri = str(raw.uri) ?? toUri(type, raw.id);
    if (name === undefined || uri === null) {
        return null;
    }
    switch (type) {
        case "track": {
            const album = isObject(raw.album) ? raw.album : undefined;
            const millis = readMillis(raw.duration ?? raw.duration_ms);
            return {
                type,
                name,
                artists: artistNames(raw.artists),
                ...(album !== undefined && str(album.name) !== undefined
                    ? { album: str(album.name) }
                    : {}),
                ...(millis === null ? {} : { duration: formatDuration(millis) }),
                uri,
            };
        }
        case "album": {
            const year = str(raw.release_date)?.slice(0, 4);
            return {
                type,
                name,
                artists: artistNames(raw.artists),
                ...(year === undefined ? {} : { year }),
                uri,
            };
        }
        case "artist":
            return { type, name, uri };
        case "playlist": {
            const owner = ownerName(raw.owner);
            return { type, name, ...(owner === undefined ? {} : { owner }), uri };
        }
    }
}

/**
 * Pull the list for one kind out of a search result. `spotify_player search`
 * returns plain arrays; Web API pages (`{items: […]}`) are accepted too.
 *
 * @param results The parsed search output.
 * @param type The kind.
 * @returns The raw entries.
 */
export function searchSection(results: unknown, type: ItemType): unknown[] {
    if (!isObject(results)) {
        return [];
    }
    const section = results[`${type}s`];
    if (Array.isArray(section)) {
        return section;
    }
    if (isObject(section) && Array.isArray(section.items)) {
        return section.items;
    }
    return [];
}

/**
 * Project the device list of `get key devices`.
 *
 * @param raw The parsed output.
 * @returns The devices.
 */
export function slimDevices(raw: unknown): SlimDevice[] {
    const list = Array.isArray(raw)
        ? raw
        : isObject(raw) && Array.isArray(raw.devices)
          ? raw.devices
          : [];
    return list.filter(isObject).map((d) => ({
        id: str(d.id) ?? null,
        name: str(d.name) ?? "(unnamed device)",
        type: str(d.type) ?? str(d._type) ?? null,
        isActive: d.is_active === true,
        volumePercent: typeof d.volume_percent === "number" ? d.volume_percent : null,
    }));
}

/**
 * Project the current playback of `get key playback`.
 *
 * @param raw The parsed output (`null` when Spotify reports no playback).
 * @returns The playback, or `null`.
 */
export function slimPlayback(raw: unknown): SlimPlayback | null {
    if (!isObject(raw)) {
        return null;
    }
    const device = isObject(raw.device) ? raw.device : null;
    const item = isObject(raw.item) ? raw.item : null;
    const context = isObject(raw.context) ? raw.context : null;
    const progress = readMillis(raw.progress_ms ?? raw.progress);
    const duration = item === null ? null : readMillis(item.duration_ms ?? item.duration);
    return {
        isPlaying: raw.is_playing === true,
        device:
            device === null
                ? null
                : {
                      name: str(device.name) ?? "(unnamed device)",
                      type: str(device.type) ?? str(device._type) ?? null,
                      volumePercent:
                          typeof device.volume_percent === "number" ? device.volume_percent : null,
                  },
        item: item === null ? null : slimPlayingItem(item),
        progress: progress === null ? null : formatDuration(progress),
        duration: duration === null ? null : formatDuration(duration),
        shuffle: raw.shuffle_state === true,
        repeat: str(raw.repeat_state)?.toLowerCase() ?? "off",
        context:
            context !== null && str(context.uri) !== undefined
                ? { type: str(context.type) ?? null, uri: str(context.uri) as string }
                : null,
    };
}

/**
 * Progress of the current playback in milliseconds, for relative seeks.
 *
 * @param raw The parsed `get key playback` output.
 * @returns The progress, or `null` when unknown.
 */
export function playbackProgressMillis(raw: unknown): number | null {
    return isObject(raw) ? readMillis(raw.progress_ms ?? raw.progress) : null;
}

/**
 * Project the playing item, a track or a podcast episode.
 *
 * @param item The `item` of the playback.
 * @returns The slim item.
 */
function slimPlayingItem(item: Json): NonNullable<SlimPlayback["item"]> {
    const isEpisode = isObject(item.show) || item.type === "episode";
    const type = isEpisode ? "episode" : "track";
    const name = str(item.name) ?? "(unknown)";
    const uri = str(item.uri) ?? toUri(type, item.id);
    if (isEpisode) {
        const show = isObject(item.show) ? str(item.show.name) : undefined;
        return { type, name, ...(show === undefined ? {} : { show }), uri };
    }
    const album = isObject(item.album) ? str(item.album.name) : undefined;
    return {
        type,
        name,
        artists: artistNames(item.artists),
        ...(album === undefined ? {} : { album }),
        uri,
    };
}

/**
 * Project the upcoming tracks of `get key queue`.
 *
 * @param raw The parsed output (`{currently_playing, queue: […]}`).
 * @param limit Maximum number of entries.
 * @returns The upcoming items.
 */
export function slimQueue(raw: unknown, limit: number): SlimItem[] {
    const list = isObject(raw) && Array.isArray(raw.queue) ? raw.queue : [];
    return list
        .slice(0, limit)
        .map((entry) => slimItem("track", entry))
        .filter((entry): entry is SlimItem => entry !== null);
}
