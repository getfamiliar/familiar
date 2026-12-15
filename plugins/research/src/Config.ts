import type { ConfigService } from "@getfamiliar/shared";

/** Search providers the plugin can talk to. */
export const SEARCH_ENGINES = ["tavily", "firecrawl", "duckduckgo"] as const;

/** Id of a search provider. */
export type SearchEngineId = (typeof SEARCH_ENGINES)[number];

/** Defaults of the `research.*` settings. */
export const RESEARCH_DEFAULTS = {
    engine: "duckduckgo" as SearchEngineId,
    // Page views + searches + a few fs_read calls must stay below the
    // agent runner's 15-step limit (MAX_STEPS_PER_RUN in the container).
    maxPageViews: 6,
    maxSearches: 4,
    maxQueryChars: 400,
    maxReportChars: 12_000,
    maxFetchBytes: 5 * 1024 * 1024,
    fetchTimeoutMs: 20_000,
    timeoutMinutes: 10,
    inlineFetchChars: 12_000,
} as const;

/** Settings the plugin reads per call from the `research.*` config group. */
export interface ResearchSettings {
    /** Preferred search provider; DuckDuckGo is the fallback. */
    readonly engine: SearchEngineId;
    /** Pages one research run may fetch. */
    readonly maxPageViews: number;
    /** Searches one research run may make. */
    readonly maxSearches: number;
    /** Longest accepted `research_query` query. */
    readonly maxQueryChars: number;
    /** Report length the sanitizer cuts to. */
    readonly maxReportChars: number;
    /** Largest response body `research_fetch` reads (after decompression). */
    readonly maxFetchBytes: number;
    /** Timeout of one fetch, all redirects included. */
    readonly fetchTimeoutMs: number;
    /** How long `research_query` waits for the report. */
    readonly timeoutMinutes: number;
    /** Characters of a page returned inline; the rest goes to a scratch file. */
    readonly inlineFetchChars: number;
}

/**
 * Read a positive number setting, falling back to the default for a
 * missing, non-numeric or non-positive value.
 *
 * @param config The plugin's config service.
 * @param key Key below `research.`.
 * @param fallback Default.
 * @returns The value.
 */
function positiveNumber(config: ConfigService, key: string, fallback: number): number {
    const value = config.getNumber(`research.${key}`, fallback);
    return Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Whether a string names a supported search provider.
 *
 * @param value Candidate.
 * @returns `true` for `tavily`, `firecrawl` or `duckduckgo`.
 */
export function isSearchEngineId(value: string): value is SearchEngineId {
    return (SEARCH_ENGINES as readonly string[]).includes(value);
}

/**
 * Read the plugin's settings. Called per use so `familiar config reload` applies at once.
 *
 * @param config The plugin's config service.
 * @returns The current settings with defaults applied.
 */
export function readResearchSettings(config: ConfigService): ResearchSettings {
    const engine = config.getString("research.search.engine", RESEARCH_DEFAULTS.engine).trim();
    return {
        engine: isSearchEngineId(engine) ? engine : RESEARCH_DEFAULTS.engine,
        maxPageViews: Math.floor(
            positiveNumber(config, "maxPageViews", RESEARCH_DEFAULTS.maxPageViews),
        ),
        maxSearches: Math.floor(
            positiveNumber(config, "maxSearches", RESEARCH_DEFAULTS.maxSearches),
        ),
        maxQueryChars: positiveNumber(config, "maxQueryChars", RESEARCH_DEFAULTS.maxQueryChars),
        maxReportChars: positiveNumber(config, "maxReportChars", RESEARCH_DEFAULTS.maxReportChars),
        maxFetchBytes: positiveNumber(config, "maxFetchBytes", RESEARCH_DEFAULTS.maxFetchBytes),
        fetchTimeoutMs: positiveNumber(config, "fetchTimeoutMs", RESEARCH_DEFAULTS.fetchTimeoutMs),
        timeoutMinutes: positiveNumber(config, "timeoutMinutes", RESEARCH_DEFAULTS.timeoutMinutes),
        inlineFetchChars: positiveNumber(
            config,
            "inlineFetchChars",
            RESEARCH_DEFAULTS.inlineFetchChars,
        ),
    };
}
