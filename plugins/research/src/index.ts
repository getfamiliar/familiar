import path from "node:path";
import { definePlugin, type HostContext, type PluginTool } from "@getfamiliar/shared";
import { ResearchService } from "./research/ResearchService.js";
import { RESEARCH_RUN_TOPIC } from "./research/RunGuard.js";
import { FallbackSearch } from "./search/FallbackSearch.js";
import { ResearchStore } from "./store/ResearchStore.js";
import { buildResearchTools } from "./tools/index.js";

/** The daemon's research service. Set in `start`, stopped and cleared in `stop`. */
let service: ResearchService | undefined;
/** The daemon's request store. Set in `start`. */
let store: ResearchStore | undefined;

/**
 * Web research plugin.
 *
 * `research_query` runs a question through a quarantined research run
 * (`system/research/run.md`, `isolated: true`): the researcher sees only the
 * DLP-checked query, searches (Tavily, Firecrawl or DuckDuckGo) and reads
 * pages (SSRF-safe, hidden content removed) within a page-view budget, and
 * its report is sanitized before it goes back. The researcher's tools live
 * in the `research` namespace and refuse calls outside a running request.
 */
export default definePlugin({
    id: "research",
    workspaceTemplate: path.join(import.meta.dirname, "..", "workspace-template"),
    host: {
        secrets: ["research/*"],
        getEmittedEvents: () => [
            {
                topic: RESEARCH_RUN_TOPIC,
                description:
                    "A research question for the quarantined researcher, started by research_query.",
                isExactTopic: true,
            },
        ],
        start: async (ctx: HostContext): Promise<void> => {
            const openedStore = new ResearchStore(ctx.database);
            await openedStore.open();
            store = openedStore;
            service = new ResearchService(ctx, openedStore);
            await service.recoverAfterRestart();
        },
        stop: async (): Promise<void> => {
            service?.stop();
            service = undefined;
            store = undefined;
        },
        tools: (ctx: HostContext): readonly PluginTool[] => {
            if (service === undefined || store === undefined) {
                throw new Error("research: tools requested before start");
            }
            return buildResearchTools({
                host: ctx,
                store,
                service,
                search: new FallbackSearch({ secrets: ctx.secrets, log: ctx.logger }),
            });
        },
    },
});
