import type { Logger, PluginSecrets } from "@getfamiliar/shared";
import type { SearchEngineId } from "../Config.js";
import { createDuckDuckGoEngine } from "./DuckDuckGo.js";
import { createFirecrawlEngine } from "./Firecrawl.js";
import type { SearchEngine, SearchResult } from "./SearchEngine.js";
import { createTavilyEngine } from "./Tavily.js";

/** Secret names of the provider API keys. */
export const SEARCH_API_KEY_SECRETS: Readonly<
    Record<Exclude<SearchEngineId, "duckduckgo">, string>
> = {
    tavily: "research/tavily-api-key",
    firecrawl: "research/firecrawl-api-key",
};

/** Outcome of one search. */
export interface SearchOutcome {
    /** Provider that answered. */
    readonly engine: string;
    /** Why the configured provider was not used, when DuckDuckGo stood in. */
    readonly fallbackReason?: string;
    readonly results: readonly SearchResult[];
}

/** Dependencies of {@link FallbackSearch}. */
export interface FallbackSearchDeps {
    readonly secrets: Pick<PluginSecrets, "get">;
    readonly log: Logger;
    /** Engine factories; tests replace them. */
    readonly engines?: {
        readonly tavily?: (apiKey: string) => SearchEngine;
        readonly firecrawl?: (apiKey: string) => SearchEngine;
        readonly duckduckgo?: SearchEngine;
    };
}

/**
 * The configured search provider with DuckDuckGo as fallback: when the
 * provider's API key is missing or the provider fails, the search runs
 * on DuckDuckGo and the outcome names the reason.
 */
export class FallbackSearch {
    private readonly duckduckgo: SearchEngine;

    /** @param deps Secrets, logger and optional engine factories. */
    constructor(private readonly deps: FallbackSearchDeps) {
        this.duckduckgo = deps.engines?.duckduckgo ?? createDuckDuckGoEngine();
    }

    /**
     * Search with the configured provider, falling back to DuckDuckGo.
     *
     * @param engineId Configured provider.
     * @param query Search query.
     * @param maxResults Most results.
     * @param signal Abort signal.
     * @returns Results and the provider that delivered them.
     * @throws {import("./SearchEngine.js").SearchEngineError} When DuckDuckGo fails too.
     */
    async search(
        engineId: SearchEngineId,
        query: string,
        maxResults: number,
        signal: AbortSignal,
    ): Promise<SearchOutcome> {
        if (engineId === "duckduckgo") {
            return {
                engine: "duckduckgo",
                results: await this.duckduckgo.search(query, maxResults, signal),
            };
        }
        let fallbackReason: string;
        const engine = await this.buildKeyedEngine(engineId);
        if (typeof engine === "string") {
            fallbackReason = engine;
        } else {
            try {
                return {
                    engine: engine.id,
                    results: await engine.search(query, maxResults, signal),
                };
            } catch (err) {
                fallbackReason = err instanceof Error ? err.message : String(err);
                this.deps.log.warn(
                    `research: ${engineId} search failed, falling back to duckduckgo: ${fallbackReason}`,
                );
            }
        }
        return {
            engine: "duckduckgo",
            fallbackReason,
            results: await this.duckduckgo.search(query, maxResults, signal),
        };
    }

    /**
     * Build the keyed provider, or explain why it can't be used.
     *
     * @param engineId `tavily` or `firecrawl`.
     * @returns The engine, or the reason as text.
     */
    private async buildKeyedEngine(
        engineId: Exclude<SearchEngineId, "duckduckgo">,
    ): Promise<SearchEngine | string> {
        const secretName = SEARCH_API_KEY_SECRETS[engineId];
        let apiKey: string;
        try {
            apiKey = (await this.deps.secrets.get(secretName)).reveal();
        } catch (err) {
            const reason = `no usable API key for ${engineId} (${err instanceof Error ? err.message : String(err)})`;
            this.deps.log.warn(
                `research: ${reason} — searching with duckduckgo instead; set it with \`familiar secrets set ${secretName}\``,
            );
            return reason;
        }
        const factory =
            engineId === "tavily"
                ? (this.deps.engines?.tavily ?? createTavilyEngine)
                : (this.deps.engines?.firecrawl ?? createFirecrawlEngine);
        return factory(apiKey);
    }
}
