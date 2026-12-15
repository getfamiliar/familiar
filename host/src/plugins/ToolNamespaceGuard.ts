import { statSync } from "node:fs";
import path from "node:path";
import {
    type AgentRunRow,
    describeNamespaceRefusal,
    effectiveOriginTopic,
    isToolVisibleInTopic,
    resolveHandlerPath,
    topicFromHandlerPath,
} from "@getfamiliar/shared";

/**
 * Topic of the handler file an agentrun runs, resolved on the host's
 * view of the workspace with the same rules the container's
 * `HandlerFile.load` uses.
 *
 * @param workspaceDir Host path of the workspace.
 * @param agentrun The calling agentrun.
 * @returns The handler topic, or `null` when no handler file resolves.
 */
export function resolveRunHandlerTopic(workspaceDir: string, agentrun: AgentRunRow): string | null {
    const resolution = resolveHandlerPath(
        agentrun.topic,
        { isExactTopic: agentrun.isExactTopic },
        (relativePath) => isRegularFile(path.join(workspaceDir, relativePath)),
    );
    return resolution === null ? null : topicFromHandlerPath(resolution.relativePath);
}

/**
 * Host-side namespace check for a tool call (second layer behind the
 * container's `ToolsFactory`): a namespaced tool may only run for an
 * agentrun whose handler topic and effective origin both lie in one of
 * its namespaces (`shared/src/ToolNamespaces.ts`).
 *
 * @param workspaceDir Host path of the workspace.
 * @param toolKey Agent-facing tool key, for the message.
 * @param namespaces The tool's namespaces; empty ⇒ unrestricted.
 * @param agentrun The calling agentrun.
 * @returns `null` when the call may run, else a self-contained refusal message.
 */
export function namespaceRefusalForRun(
    workspaceDir: string,
    toolKey: string,
    namespaces: readonly string[],
    agentrun: AgentRunRow,
): string | null {
    if (namespaces.length === 0) {
        return null;
    }
    const handlerTopic = resolveRunHandlerTopic(workspaceDir, agentrun);
    if (handlerTopic === null) {
        return `tool ${toolKey} is only available to handlers in namespace(s) ${namespaces.join(", ")}; the handler of agentrun ${agentrun.id} (topic ${agentrun.topic}) could not be resolved`;
    }
    const originTopic = effectiveOriginTopic(agentrun.originTopic, handlerTopic);
    if (isToolVisibleInTopic(namespaces, handlerTopic, originTopic)) {
        return null;
    }
    return describeNamespaceRefusal(toolKey, namespaces, handlerTopic, originTopic);
}

/**
 * @param filePath Absolute path.
 * @returns Whether the path is an existing regular file.
 */
function isRegularFile(filePath: string): boolean {
    try {
        return statSync(filePath).isFile();
    } catch {
        return false;
    }
}
