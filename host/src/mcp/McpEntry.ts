/**
 * Source classifier for an MCP entry. Drives which factory builds the
 * `McpServer` instance and which source-specific fields are required.
 *
 * - `docker-mcp-registry` — image pulled from the Docker MCP registry
 *   (https://github.com/docker/mcp-registry). Implemented.
 * - `npm` — npm package run inside a node container. Stub.
 * - `pypi` — pypi package run inside a python container. Stub.
 * - `external` — remote MCP reachable over HTTP; no container started.
 *   Stub (placeholder until the agent's tool wiring lands).
 */
export type McpSource = "docker-mcp-registry" | "npm" | "pypi" | "external";

/**
 * A single environment variable injected into the MCP container at
 * runtime. The shape is shared across all source types so that future
 * UI/CLI helpers don't have to special-case per source.
 *
 * `is_secret` is informational today (no code branches on it) but is
 * the contract for log masking once that lands. `example` and
 * `description` are user-facing helpers for the future "add MCP" CLI.
 */
export interface McpEnvVar {
    readonly name: string;
    readonly value: string;
    readonly is_secret?: boolean;
    readonly example?: string;
    readonly description?: string;
}

/**
 * Networking constraints declared on an MCP entry. Two states: online
 * (default, joins `familiar-net`) or offline (`disable: true`, runs with
 * `--network none`). Hostname-level allowlisting was considered and
 * rejected — docker has no native hostname-egress flag, so real
 * enforcement would mean shipping a forward-proxy sidecar.
 */
export interface McpNetwork {
    readonly disable: boolean;
}

/**
 * One validated MCP entry as parsed from `config/mcp.yml`. Source-
 * specific fields (`image`, `package`/`version`, `url`) are optional
 * at the type level and required by the loader on a per-source basis.
 *
 * Factories receive this shape directly and decide which source-
 * specific fields they need; the discriminator is `source`.
 */
export interface McpEntry {
    readonly id: string;
    readonly title: string;
    readonly description: string;
    readonly source: McpSource;
    readonly env: readonly McpEnvVar[];
    readonly volumes: readonly string[];
    readonly args: readonly string[];
    readonly command: string | null;
    readonly network: McpNetwork;
    /**
     * Per-MCP tool gating globs (bare tool names, `*` wildcard, matched
     * with {@link import("@getfamiliar/shared").toolPatternMatches}).
     * Resolved container-side in order: allowlist → denylist → approval
     * → privileged (privileged wins over approval on overlap).
     *
     * - `allowlist` — if non-empty, only matching tools survive; empty
     *   ⇒ allow all.
     * - `denylist` — matching survivors are dropped (invisible to the agent).
     * - `approval` / `privileged` — surviving matches are assigned that
     *   security {@link import("@getfamiliar/shared").ToolLevel}.
     *
     * All default to `[]` (no filtering, all tools `default`).
     */
    readonly allowlist: readonly string[];
    readonly denylist: readonly string[];
    readonly approval: readonly string[];
    readonly privileged: readonly string[];
    /**
     * Handler namespaces per tool (`shared/src/ToolNamespaces.ts`): bare
     * tool-name glob → namespaces (normalized to lists; `mcp.yml` also
     * accepts a single string). A tool matching several globs gets their
     * union; a tool matching none is unrestricted. Resolved
     * container-side, and by the approval gate for approval-level tools.
     * Default `{}`.
     */
    readonly namespaces: Readonly<Record<string, readonly string[]>>;
    /** Required when `source === "docker-mcp-registry"`. */
    readonly image?: string;
    /** Required when `source === "npm"` or `source === "pypi"`. */
    readonly package?: string;
    /** Optional package version pin for `npm`/`pypi` sources. */
    readonly version?: string;
    /** Required when `source === "external"`. Endpoint URL. */
    readonly url?: string;
    /**
     * Seconds of inactivity after which a stdio-transport MCP child is
     * stopped and reaped. The next request cold-spawns it again.
     * Materialized to {@link DEFAULT_IDLE_TIMEOUT_SECONDS} when omitted
     * from `mcp.yml`. Has no effect on HTTP/external transports.
     */
    readonly idleTimeoutSeconds: number;
}

/**
 * Normalize an `mcp.yml` `namespaces` value (already validated by the
 * loader) to glob → list form. Malformed shapes yield `{}`; non-string
 * list entries are dropped.
 *
 * @param raw The raw `namespaces` value of an entry.
 * @returns The normalized map.
 */
export function normalizeMcpNamespaces(raw: unknown): Readonly<Record<string, readonly string[]>> {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return {};
    }
    const result: Record<string, readonly string[]> = {};
    for (const [pattern, value] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof value === "string") {
            result[pattern] = [value];
        } else if (Array.isArray(value)) {
            result[pattern] = value.filter((item): item is string => typeof item === "string");
        }
    }
    return result;
}

/**
 * Default idle timeout for stdio MCP children when an entry does not set
 * `idleTimeoutSeconds`. Thirty minutes is long enough that a working
 * conversation keeps the child warm; short enough that idle catalogs
 * don't tie up a docker container per declared MCP indefinitely.
 */
export const DEFAULT_IDLE_TIMEOUT_SECONDS = 1800;

/** Map of mcp id → entry. The YAML key is the id. */
export type McpEntries = ReadonlyMap<string, McpEntry>;
