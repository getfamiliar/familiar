import { type PluginTool, runJsonLinesTool, ToolError } from "@getfamiliar/shared";
import { ITEM_TYPES, type ItemType, type SlimItem, searchSection, slimItem } from "../Slim.js";
import type { SpotifyGetKey } from "../SpotifyCli.js";
import type { SpotifyToolDeps } from "./Deps.js";

/** Default and maximum number of hits per item type. */
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;

/** Where `source: "library"` reads each item type from. */
const LIBRARY_KEYS: Readonly<Record<ItemType, SpotifyGetKey>> = {
    track: "user-liked-tracks",
    album: "user-saved-albums",
    artist: "user-followed-artists",
    playlist: "user-playlists",
};

interface SearchArgs {
    readonly query: string;
    readonly types?: readonly string[];
    readonly limit?: number;
    readonly source?: string;
}

/**
 * Build `spotify_search`: find tracks, albums, artists and playlists in the
 * Spotify catalog or in the user's own library, returning uris for spotify_control.
 *
 * @param deps CLI and settings.
 * @returns The tool definition.
 */
export function buildSearchTool(deps: SpotifyToolDeps): PluginTool<SearchArgs, string> {
    return {
        name: "search",
        description:
            'Search Spotify and get playable uris. source "catalog" (default) searches all of Spotify; ' +
            'source "library" searches only the user\'s own playlists, saved albums, followed artists ' +
            'and liked songs — use it first whenever the user says "my …" ("my running playlist"). ' +
            "Result: one JSON object per line, {type, name, artists?, album?, year?, owner?, duration?, uri}, " +
            "grouped by type in Spotify's relevance order. Pass the chosen uri to spotify_control " +
            "(action play_item or play_radio). If several hits fit equally well, ask the user instead of guessing.",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["query"],
            properties: {
                query: {
                    type: "string",
                    description: 'Search words, e.g. "Kind of Blue Miles Davis" or "running".',
                },
                types: {
                    type: "array",
                    items: { type: "string", enum: [...ITEM_TYPES] },
                    description: 'Item types to return, e.g. ["album"]. Default: all four.',
                },
                limit: {
                    type: "integer",
                    minimum: 1,
                    maximum: MAX_LIMIT,
                    description: `Maximum hits per type, 1–${MAX_LIMIT}. Default ${DEFAULT_LIMIT}.`,
                },
                source: {
                    type: "string",
                    enum: ["catalog", "library"],
                    description:
                        'Where to search: "catalog" (all of Spotify, default) or "library" (the user\'s own).',
                },
            },
        },
        execute: async (args, callCtx) => {
            const query = typeof args.query === "string" ? args.query.trim() : "";
            const types = readTypes(args.types);
            const limit = readLimit(args.limit);
            const source = readSource(args.source);
            if (query === "") {
                throw new ToolError(
                    "InvalidArgument",
                    'query is empty; pass search words, e.g. "Kind of Blue".',
                );
            }
            let count = 0;
            return runJsonLinesTool(
                async () => {
                    const items = await deps.cli.exclusive(() =>
                        source === "catalog"
                            ? searchCatalog(deps, query, types, limit)
                            : searchLibrary(deps, query, types, limit),
                    );
                    count = items.length;
                    return items;
                },
                callCtx.toolRunContext,
                () => ({ header: `# ${count} ${source} result(s) for "${query}"` }),
            );
        },
    };
}

/**
 * Search the Spotify catalog.
 *
 * @param deps CLI access.
 * @param query The search words.
 * @param types Requested item types.
 * @param limit Hits per type.
 * @returns The slim hits.
 */
async function searchCatalog(
    deps: SpotifyToolDeps,
    query: string,
    types: readonly ItemType[],
    limit: number,
): Promise<SlimItem[]> {
    const results = await deps.cli.search(query);
    return types.flatMap((type) => slimList(type, searchSection(results, type), limit));
}

/**
 * Search the user's library: every word of the query has to occur in the entry's
 * name, artists, album or owner (case-insensitive).
 *
 * @param deps CLI access.
 * @param query The search words.
 * @param types Requested item types.
 * @param limit Hits per type.
 * @returns The slim hits.
 */
async function searchLibrary(
    deps: SpotifyToolDeps,
    query: string,
    types: readonly ItemType[],
    limit: number,
): Promise<SlimItem[]> {
    const words = query
        .toLowerCase()
        .split(/\s+/)
        .filter((w) => w !== "");
    const hits: SlimItem[] = [];
    for (const type of types) {
        const raw = await deps.cli.getJson(LIBRARY_KEYS[type]);
        const entries = slimList(type, Array.isArray(raw) ? raw : [], Number.POSITIVE_INFINITY);
        hits.push(...entries.filter((entry) => isMatch(entry, words)).slice(0, limit));
    }
    return hits;
}

/**
 * @param entry A library entry.
 * @param words Lower-cased query words.
 * @returns `true` when every word occurs in the entry's searchable text.
 */
function isMatch(entry: SlimItem, words: readonly string[]): boolean {
    const haystack = [entry.name, ...(entry.artists ?? []), entry.album ?? "", entry.owner ?? ""]
        .join(" ")
        .toLowerCase();
    return words.every((word) => haystack.includes(word));
}

/**
 * Project raw entries of one type, dropping unusable ones.
 *
 * @param type The item type.
 * @param raw The raw entries.
 * @param limit Maximum entries.
 * @returns The slim entries.
 */
function slimList(type: ItemType, raw: readonly unknown[], limit: number): SlimItem[] {
    const result: SlimItem[] = [];
    for (const entry of raw) {
        if (result.length >= limit) {
            break;
        }
        const item = slimItem(type, entry);
        if (item !== null) {
            result.push(item);
        }
    }
    return result;
}

/**
 * @param types The raw `types` argument.
 * @returns The requested types in canonical order.
 * @throws {ToolError} `InvalidArgument` for unknown types.
 */
function readTypes(types: readonly string[] | undefined): readonly ItemType[] {
    if (types === undefined || types.length === 0) {
        return ITEM_TYPES;
    }
    const wanted = new Set(types.map((t) => String(t).trim().toLowerCase().replace(/s$/, "")));
    for (const type of wanted) {
        if (!(ITEM_TYPES as readonly string[]).includes(type)) {
            throw new ToolError(
                "InvalidArgument",
                `types contains "${type}"; allowed are ${ITEM_TYPES.join(", ")}.`,
            );
        }
    }
    return ITEM_TYPES.filter((type) => wanted.has(type));
}

/**
 * @param limit The raw `limit` argument.
 * @returns The validated limit.
 * @throws {ToolError} `InvalidArgument` outside 1–20.
 */
function readLimit(limit: number | undefined): number {
    if (limit === undefined || limit === null) {
        return DEFAULT_LIMIT;
    }
    const value = Number(limit);
    if (!Number.isInteger(value) || value < 1 || value > MAX_LIMIT) {
        throw new ToolError(
            "InvalidArgument",
            `limit is ${limit}; pass a whole number from 1 to ${MAX_LIMIT}.`,
        );
    }
    return value;
}

/**
 * @param source The raw `source` argument.
 * @returns `catalog` or `library`.
 * @throws {ToolError} `InvalidArgument` for other values.
 */
function readSource(source: string | undefined): "catalog" | "library" {
    const value = (source ?? "catalog").trim().toLowerCase();
    if (value !== "catalog" && value !== "library") {
        throw new ToolError(
            "InvalidArgument",
            `source is "${source}"; pass "catalog" or "library".`,
        );
    }
    return value;
}
