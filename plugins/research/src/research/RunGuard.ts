import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { type PluginToolCallContext, resolveHandlerPath, ToolError } from "@getfamiliar/shared";
import type { ResearchRequest, ResearchStore } from "../store/ResearchStore.js";

/** Topic of the quarantined research run. */
export const RESEARCH_RUN_TOPIC = "system:research:run";

/** Leading YAML frontmatter block. */
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---/;

/**
 * Whether a handler file's frontmatter declares `isolated: true`.
 *
 * @param source File text.
 * @returns `true` when the handler runs isolated.
 */
export function isIsolatedHandler(source: string): boolean {
    const frontmatter = FRONTMATTER.exec(source.trimStart())?.[1] ?? "";
    return /^isolated:\s*true\s*(?:#.*)?$/m.test(frontmatter);
}

/**
 * Make sure a `research_search` / `research_fetch` call comes from a
 * quarantined research run, before anything leaves the house:
 *
 * 1. the calling run's topic is `system:research:run`;
 * 2. its event belongs to a running research request (so a cli-direct
 *    `/system/research/run …` or a stale run gets nothing);
 * 3. the handler file the run executes declares `isolated: true` (a
 *    handler edited into a non-isolated one would see the user's data).
 *
 * The `research` namespace on the tools keeps them out of other runs
 * already; this is the second, plugin-side layer.
 *
 * @param store Request store.
 * @param workspaceDir Host path of the workspace.
 * @param callCtx The tool call.
 * @returns The running request.
 * @throws {ToolError} `NotAResearchRun` otherwise.
 */
export async function assertResearchRun(
    store: ResearchStore,
    workspaceDir: string,
    callCtx: Pick<PluginToolCallContext, "agentrun" | "event">,
): Promise<ResearchRequest> {
    const refuse = (why: string): never => {
        throw new ToolError(
            "NotAResearchRun",
            `This tool only works inside a research run started by research_query (${why}).`,
        );
    };
    if (callCtx.agentrun.topic !== RESEARCH_RUN_TOPIC) {
        refuse(`this run's topic is ${callCtx.agentrun.topic}`);
    }
    const request = await store.runningByResearchEvent(callCtx.event.id);
    if (request === undefined) {
        return refuse("no running research request belongs to this event");
    }
    const resolution = resolveHandlerPath(RESEARCH_RUN_TOPIC, { isExactTopic: true }, (relative) =>
        existsSync(path.join(workspaceDir, relative)),
    );
    if (resolution === null) {
        return refuse("the handler system/research/run.md is missing");
    }
    const source = await readFile(path.join(workspaceDir, resolution.relativePath), "utf8");
    if (!isIsolatedHandler(source)) {
        refuse(`the handler ${resolution.relativePath} does not declare isolated: true`);
    }
    return request;
}
