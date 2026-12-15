import type { HostContext, PluginTool } from "@getfamiliar/shared";
import type { SafeFetchOptions } from "../net/SafeFetch.js";
import type { ResearchService } from "../research/ResearchService.js";
import type { FallbackSearch } from "../search/FallbackSearch.js";
import type { ResearchStore } from "../store/ResearchStore.js";
import { buildFetchTool } from "./FetchTool.js";
import { buildQueryTool } from "./QueryTool.js";
import { buildSearchTool } from "./SearchTool.js";

/** Everything the research tools need. */
export interface ResearchToolsDeps {
    readonly host: Pick<HostContext, "config" | "workspaceDir" | "scratch">;
    readonly store: ResearchStore;
    readonly service: ResearchService;
    readonly search: FallbackSearch;
    /** Fetch overrides, for tests only. */
    readonly fetchOptions?: Partial<SafeFetchOptions>;
}

/**
 * The plugin's tools: `research_query` for every handler, and the
 * researcher's `research_search` / `research_fetch`, restricted to the
 * `research` namespace.
 *
 * @param deps Dependencies.
 * @returns The tools.
 */
export function buildResearchTools(deps: ResearchToolsDeps): readonly PluginTool[] {
    const researcher = { host: deps.host, store: deps.store };
    return [
        buildQueryTool(deps.service),
        buildSearchTool(researcher, deps.search),
        buildFetchTool(researcher, deps.fetchOptions),
    ] as readonly PluginTool[];
}
