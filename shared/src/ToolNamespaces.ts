import { TOPIC_PATTERN } from "./Schema.js";
import { matchesAnyToolPattern } from "./ToolsExpressionUtils.js";

const TOPIC_REGEXP = new RegExp(TOPIC_PATTERN);

/**
 * Tool namespaces restrict a tool to handlers of certain topics. A
 * namespace is a topic prefix (`mail`, `chat:telegram`, `research`);
 * a handler topic lies in it when it equals the namespace or continues
 * it with `:` (`mail:analyze` ∈ `mail`, `mailbox` ∉ `mail`).
 *
 * A namespaced tool is visible to an agentrun only when **both** the
 * run's own handler topic and its origin topic (the handler topic of the
 * run that started the lineage, see `AgentRunRow.originTopic`) lie in
 * one of its namespaces. Without the origin check any run could enter a
 * namespace by spawning a subagent there with a prompt of its choice.
 */

/**
 * Validate a declared namespace.
 *
 * @param namespace The namespace as declared (`PluginTool.namespaces`,
 *   `mcp.yml` `namespaces` values).
 * @throws {Error} When the namespace does not match `TOPIC_PATTERN`.
 */
export function validateNamespace(namespace: string): void {
    if (!TOPIC_REGEXP.test(namespace)) {
        throw new Error(
            `tool namespace "${namespace}" is not a valid topic prefix (must match ${TOPIC_PATTERN}, e.g. "mail" or "chat:telegram")`,
        );
    }
}

/**
 * Whether a handler topic lies in a namespace.
 *
 * @param topic Handler topic, e.g. `mail:analyze`.
 * @param namespace Namespace, e.g. `mail`.
 * @returns `true` when `topic` equals `namespace` or starts with `namespace:`.
 */
export function isTopicInNamespace(topic: string, namespace: string): boolean {
    return topic === namespace || topic.startsWith(`${namespace}:`);
}

/**
 * Whether a tool with the given namespaces is visible to an agentrun.
 *
 * @param namespaces The tool's namespaces; empty ⇒ unrestricted.
 * @param handlerTopic Topic of the run's resolved handler file.
 * @param originTopic The run's effective origin topic (its own handler
 *   topic for a run without an inherited origin).
 * @returns `true` when the tool is unrestricted or both topics lie in
 *   one of its namespaces (not necessarily the same one).
 */
export function isToolVisibleInTopic(
    namespaces: readonly string[],
    handlerTopic: string,
    originTopic: string,
): boolean {
    if (namespaces.length === 0) {
        return true;
    }
    const isHandlerInside = namespaces.some((ns) => isTopicInNamespace(handlerTopic, ns));
    const isOriginInside = namespaces.some((ns) => isTopicInNamespace(originTopic, ns));
    return isHandlerInside && isOriginInside;
}

/**
 * The effective origin topic of an agentrun: the inherited
 * `originTopic` when the run descends from another lineage (subagent,
 * deferred wake-up), else the topic of its own handler file.
 *
 * @param originTopic `AgentRunRow.originTopic`.
 * @param handlerTopic Topic of the run's resolved handler file.
 * @returns The topic namespace checks use for the run's origin.
 */
export function effectiveOriginTopic(originTopic: string | null, handlerTopic: string): string {
    return originTopic ?? handlerTopic;
}

/**
 * Explain why a namespaced tool is hidden from a run, for tool errors
 * and log lines.
 *
 * @param toolKey The tool key, e.g. `gmail_send_message`.
 * @param namespaces The tool's namespaces.
 * @param handlerTopic Topic of the run's resolved handler file.
 * @param originTopic The run's effective origin topic.
 * @returns A self-contained sentence naming every identifier.
 */
export function describeNamespaceRefusal(
    toolKey: string,
    namespaces: readonly string[],
    handlerTopic: string,
    originTopic: string,
): string {
    const allowed = namespaces.join(", ");
    if (handlerTopic === originTopic) {
        return `tool ${toolKey} is only available to handlers in namespace(s) ${allowed}; this run's handler is ${handlerTopic}`;
    }
    return `tool ${toolKey} is only available to handlers in namespace(s) ${allowed} whose run also originates there; this run's handler is ${handlerTopic}, its lineage originates at ${originTopic}`;
}

/**
 * Namespaces of one MCP tool from its `mcp.yml` `namespaces` map
 * (bare tool-name glob → namespaces). A tool matching several globs gets
 * their union.
 *
 * @param toolName The MCP tool's own name (without the `<id>_` prefix).
 * @param namespaceMap The MCP's `namespaces` map.
 * @returns The namespaces, sorted and de-duplicated; empty when no glob matches.
 */
export function resolveMcpToolNamespaces(
    toolName: string,
    namespaceMap: Readonly<Record<string, readonly string[]>>,
): readonly string[] {
    const result = new Set<string>();
    for (const [pattern, namespaces] of Object.entries(namespaceMap)) {
        if (matchesAnyToolPattern([pattern], toolName)) {
            for (const ns of namespaces) {
                result.add(ns);
            }
        }
    }
    return [...result].sort();
}
