import {
    normalizeResults,
    postJson,
    type SearchEngine,
    SearchEngineError,
    type SearchResult,
} from "./SearchEngine.js";

/** Firecrawl's search endpoint (API v2). */
const FIRECRAWL_SEARCH_URL = "https://api.firecrawl.dev/v2/search";

/**
 * Firecrawl web search (`POST /v2/search`, bearer API key). Accepts the
 * v2 answer (`data.web[]`) and the older flat `data[]`.
 *
 * @param apiKey The API key, read from the secret store per search.
 * @returns The engine.
 */
export function createFirecrawlEngine(apiKey: string): SearchEngine {
    return {
        id: "firecrawl",
        search: async (query, maxResults, signal): Promise<readonly SearchResult[]> => {
            const answer = (await postJson(
                "firecrawl",
                FIRECRAWL_SEARCH_URL,
                apiKey,
                { query, limit: maxResults },
                signal,
            )) as {
                success?: boolean;
                error?: unknown;
                data?: unknown;
            };
            if (answer.success === false) {
                throw new SearchEngineError(
                    "firecrawl",
                    `firecrawl reported an error: ${String(answer.error ?? "unknown")}`,
                );
            }
            const data = answer.data;
            const hits = Array.isArray(data) ? data : (data as { web?: unknown } | undefined)?.web;
            if (!Array.isArray(hits)) {
                throw new SearchEngineError("firecrawl", "firecrawl's answer has no results list");
            }
            return normalizeResults(
                hits.map((hit: { title?: unknown; url?: unknown; description?: unknown }) => ({
                    title: hit.title,
                    url: hit.url,
                    snippet: hit.description,
                })),
                maxResults,
            );
        },
    };
}
