import {
    normalizeResults,
    postJson,
    type SearchEngine,
    SearchEngineError,
    type SearchResult,
} from "./SearchEngine.js";

/** Tavily's search endpoint. */
const TAVILY_SEARCH_URL = "https://api.tavily.com/search";

/**
 * Tavily web search (`POST /search`, bearer API key).
 *
 * @param apiKey The API key, read from the secret store per search.
 * @returns The engine.
 */
export function createTavilyEngine(apiKey: string): SearchEngine {
    return {
        id: "tavily",
        search: async (query, maxResults, signal): Promise<readonly SearchResult[]> => {
            const answer = await postJson(
                "tavily",
                TAVILY_SEARCH_URL,
                apiKey,
                { query, max_results: maxResults, search_depth: "basic", include_answer: false },
                signal,
            );
            const results = (answer as { results?: unknown }).results;
            if (!Array.isArray(results)) {
                throw new SearchEngineError("tavily", "tavily's answer has no results list");
            }
            return normalizeResults(
                results.map((hit: { title?: unknown; url?: unknown; content?: unknown }) => ({
                    title: hit.title,
                    url: hit.url,
                    snippet: hit.content,
                })),
                maxResults,
            );
        },
    };
}
