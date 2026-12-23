import { type HostContext, type PluginTool, runJsonTool, ToolError } from "@getfamiliar/shared";
import { readResearchSettings } from "../Config.js";
import { assertResearchRun } from "../research/RunGuard.js";
import type { FallbackSearch } from "../search/FallbackSearch.js";
import type { ResearchStore } from "../store/ResearchStore.js";

/** Default and most results per search. */
const DEFAULT_RESULTS = 8;
const MAX_RESULTS = 10;
/** Timeout of one search. */
const SEARCH_TIMEOUT_MS = 20_000;

/** Arguments of `research_search`. */
interface SearchArgs {
    readonly query: string;
    readonly maxResults?: number;
}

/** Dependencies of the researcher's tools. */
export interface ResearcherToolDeps {
    readonly host: Pick<HostContext, "config" | "workspaceDir" | "scratch">;
    readonly store: ResearchStore;
}

/**
 * `research_search` — web search for the quarantined researcher. Only in
 * namespace `research` and only inside a running research request.
 *
 * @param deps Host, store.
 * @param search The search with fallback.
 * @returns The tool.
 */
export function buildSearchTool(
    deps: ResearcherToolDeps,
    search: FallbackSearch,
): PluginTool<SearchArgs, object> {
    return {
        name: "search",
        namespaces: ["system:research"],
        description:
            "Search the web. Returns `{engine, searchesLeft, results: [{title, url, snippet}]}`; snippets are short " +
            "and may be outdated — read the pages that matter with research_fetch. Each call uses one search from " +
            "your budget, a failed one too.",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["query"],
            properties: {
                query: {
                    type: "string",
                    description: "Search terms, like you would type them into a search engine.",
                },
                maxResults: {
                    type: "integer",
                    minimum: 1,
                    maximum: MAX_RESULTS,
                    description: `Most results to return (default ${DEFAULT_RESULTS}).`,
                },
            },
        },
        execute: async (args, callCtx) => {
            const request = await assertResearchRun(deps.store, deps.host.workspaceDir, callCtx);
            const query = typeof args.query === "string" ? args.query.trim() : "";
            if (query.length === 0) {
                throw new ToolError("BadArgs", "query must not be empty");
            }
            const left = await deps.store.takeBudget(request.id, "search");
            if (left === null) {
                throw new ToolError(
                    "BudgetExhausted",
                    "No searches left. Write the report now with what you have found.",
                );
            }
            const settings = readResearchSettings(deps.host.config);
            const maxResults = Math.min(
                MAX_RESULTS,
                Math.max(1, Math.floor(args.maxResults ?? DEFAULT_RESULTS)),
            );
            try {
                const outcome = await search.search(
                    settings.engine,
                    query,
                    maxResults,
                    AbortSignal.timeout(SEARCH_TIMEOUT_MS),
                );
                await deps.store.recordAccess(request.id, {
                    kind: "search",
                    target: query,
                    engine: outcome.engine,
                    outcome: "ok",
                });
                return runJsonTool(
                    async () => ({
                        engine: outcome.engine,
                        ...(outcome.fallbackReason === undefined
                            ? {}
                            : { fallbackReason: outcome.fallbackReason }),
                        searchesLeft: left,
                        results: outcome.results,
                    }),
                    callCtx.toolRunContext,
                );
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                await deps.store.recordAccess(request.id, {
                    kind: "search",
                    target: query,
                    outcome: `failed: ${message}`,
                });
                throw new ToolError(
                    "SearchFailed",
                    `The search failed: ${message}. Searches left: ${left}.`,
                );
            }
        },
    };
}
