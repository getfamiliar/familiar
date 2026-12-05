import { mkdirSync } from "node:fs";
import type { Logger } from "@getfamiliar/shared";
import { SHARED_NETWORK_NAME } from "@getfamiliar/shared";
import { createMcpFileSink, type McpFileSink } from "../../utils/LogRetentionTools.js";
import type { McpEntry } from "../McpEntry.js";
import { mcpDockerEnv, mcpDockerEnvArgs } from "../McpSecrets.js";
import type { McpServerFactory } from "../McpServerFactory.js";
import { mcpMountDirFor, NPM_RUNTIME_IMAGE } from "../RuntimeImages.js";
import type { McpTransport } from "../transports/McpTransport.js";
import { StdioMcpTransport } from "../transports/StdioMcpTransport.js";
import type { DockerArgsOptions, RuntimeContainerConfig } from "./DockerArgsOptions.js";
import { prepareOfflineMount } from "./OfflinePrepStamp.js";

/** Configuration for {@link NpmFactory}. */
export interface NpmFactoryConfig extends RuntimeContainerConfig {
    /** Logger used by transports for spawn/exit/error events. */
    readonly log: Logger;
    /** Per-MCP log directory (`data/logs/mcp/`). */
    readonly mcpLogsDir: string;
    /** Days of rotated log retention. */
    readonly logRetentionDays: number;
    /**
     * Id of the runtime image, resolved once the gateway ensured it.
     * Recorded in the prep stamp of offline entries so a rebuilt image
     * (e.g. a package-manager bump with a new cache layout) forces a
     * re-prep.
     */
    readonly resolveRuntimeImageId: () => string;
}

/**
 * Build the `docker run` argv for an npm-source MCP. Composes
 * `<package>[@<version>] [extraArgs...]` against the shared
 * `familiar-mcp-runtime-npm` image (entrypoint `npx -y`).
 *
 * Default layout (no `options` passed):
 *   run -i --rm --name familiar-mcp-<id> --network <net>
 *     --user <uid>:<gid>
 *     -v <tmpDir>/mcp-mount-<id>:/work
 *     [-e KEY=VAL ...]
 *     [-v HOST:CONTAINER[:ro] ...]
 *     familiar-mcp-runtime-npm
 *     <package>[@<version>] [entry.args...]
 *
 * `options` lets one-shot callers (e.g. `familiar mcp call`)
 * tweak the bastion defaults: `interactive: true` adds `-t`,
 * `containerName: null` drops `--name` so the call doesn't
 * collide with a live bastion-managed container of the same id,
 * and `appendArgs` is concatenated AFTER `entry.args` so the user
 * can pass `--login` (or any other CLI tail) without losing the
 * mcp.yml `args:` block — flags like `--org-mode` always apply.
 *
 * When `entry.command` is set, the package and executable are
 * split via `npx -y --package <pkg>[@<ver>] <command>` — required
 * when the package's published binary name differs from the
 * package name. `entry.args` then act as the command's CLI args.
 */
export function buildNpmDockerArgs(
    entry: McpEntry,
    config: RuntimeContainerConfig,
    options: DockerArgsOptions = {},
): string[] {
    if (entry.package === undefined) {
        throw new Error(`MCP "${entry.id}": npm source requires a "package" field.`);
    }

    const containerName =
        options.containerName === undefined ? `familiar-mcp-${entry.id}` : options.containerName;
    const interactive = options.interactive ?? false;

    const args: string[] = ["run", interactive ? "-it" : "-i", "--rm"];
    if (containerName !== null) {
        args.push("--name", containerName);
    }
    args.push("--user", `${config.hostUid}:${config.hostGid}`);

    if (entry.network.disable) {
        args.push("--network", "none");
    } else {
        args.push("--network", SHARED_NETWORK_NAME);
        // Hard-disable IPv6 inside the container. `familiar-net` is IPv4-
        // only at the network level, but docker's embedded DNS
        // (127.0.0.11) returns AAAA records anyway for hosts that
        // publish both — and Node's `getaddrinfo` happily attempts
        // those v6 addresses before failing. Without this sysctl,
        // calls to e.g. `login.microsoftonline.com` surface as a
        // generic "Network request failed" because every connect
        // attempt hits ENETUNREACH on the v6 address. Setting
        // `net.ipv6.conf.all.disable_ipv6=1` in the container's
        // kernel makes `getaddrinfo` filter AAAA out before the
        // app sees it.
        args.push("--sysctl", "net.ipv6.conf.all.disable_ipv6=1");
    }

    // Mandatory `/work` mount comes first so a user-declared
    // overlapping `volumes:` entry layers on top — by docker's
    // own semantics, last `-v` wins. Documented as a footgun.
    args.push("-v", `${mcpMountDirFor(config.tmpDir, entry.id)}:/work`);
    // Shared scratch dir, mounted at the same absolute path inside the
    // agent container and every MCP. Lets the agent pass paths like
    // `/scratch/<event-id>/invoice.pdf` straight through to MCP tool
    // calls without translation.
    args.push("-v", `${config.scratchDir}:/scratch`);

    // Names only: docker reads the values from its own environment
    // (see `mcpDockerEnv`), so secrets never show on a process list.
    args.push(...mcpDockerEnvArgs(entry));
    for (const volume of entry.volumes) {
        args.push("-v", volume);
    }

    args.push(NPM_RUNTIME_IMAGE);

    // Network-disabled phase-2: tell npx to use only the offline
    // cache populated by prep. Without this, npx resolves the
    // package against the registry on every cold spawn, and a
    // `--network none` container hangs on DNS until it times out.
    if (entry.network.disable) {
        args.push("--offline");
    }

    const versionSuffix = entry.version === undefined ? "" : `@${entry.version}`;
    if (entry.command === null) {
        args.push(`${entry.package}${versionSuffix}`);
    } else {
        args.push("--package", `${entry.package}${versionSuffix}`, entry.command);
    }

    // mcp.yml args always apply; user-supplied `appendArgs` tail them.
    // The order matters for tools that consume args positionally —
    // entry.args go first because that's the "default invocation" the
    // operator configured.
    for (const a of entry.args) {
        args.push(a);
    }
    for (const a of options.appendArgs ?? []) {
        args.push(a);
    }

    return args;
}

/**
 * Build a `docker run` argv that pre-populates the per-MCP `/work`
 * cache with the npm package, but does **not** start the MCP server.
 * Used for `network.disable: true` entries whose phase-2 container
 * can't reach the registry. Forces full network and IPv6 sysctl
 * regardless of the entry's network policy, drops user env vars and
 * user volumes, and runs anonymously (no `--name`) so it can't
 * collide with the live `familiar-mcp-<id>` container.
 *
 * The entrypoint is overridden to `npx -y --package <pkg>[@<ver>] --
 * node -e ""` — npx fetches and installs the package, then runs an
 * inline no-op and exits 0. The cache populated lives in
 * `tmp/mcp-mount-<id>/.npm/_npx/`, the same path the phase-2
 * `npx -y <pkg>` consults.
 */
export function buildNpmPrepDockerArgs(entry: McpEntry, config: RuntimeContainerConfig): string[] {
    if (entry.package === undefined) {
        throw new Error(`MCP "${entry.id}": npm source requires a "package" field.`);
    }
    const versionSuffix = entry.version === undefined ? "" : `@${entry.version}`;
    return [
        "run",
        "--rm",
        "--user",
        `${config.hostUid}:${config.hostGid}`,
        "--network",
        SHARED_NETWORK_NAME,
        "--sysctl",
        "net.ipv6.conf.all.disable_ipv6=1",
        "-v",
        `${mcpMountDirFor(config.tmpDir, entry.id)}:/work`,
        "--entrypoint",
        "npx",
        NPM_RUNTIME_IMAGE,
        "-y",
        "--package",
        `${entry.package}${versionSuffix}`,
        "--",
        "node",
        "-e",
        "",
    ];
}

/**
 * Factory for `source: npm`. Produces a {@link StdioMcpTransport}
 * that runs `npx -y <package>` inside the shared
 * `familiar-mcp-runtime-npm` image. The runtime image must already exist
 * (the gateway calls `ensureRuntimeImage("npm", …)` at start before
 * any factory is invoked).
 */
export class NpmFactory implements McpServerFactory {
    private readonly config: NpmFactoryConfig;

    constructor(config: NpmFactoryConfig) {
        this.config = config;
    }

    create(entry: McpEntry): McpTransport {
        // Offline entries get their package cache prepped with full
        // network before the first phase-2 spawn — once per cache
        // lifetime. A cache whose prep stamp no longer matches the
        // entry or runtime image is wiped first, never re-prepped in
        // place: rerunning npx with full network would let the
        // package's install hooks exfiltrate anything the offline phase-2 run
        // had stashed in /work. Online entries resolve packages
        // themselves; their mount dir (which may hold login state) is
        // never wiped.
        const mountDir = mcpMountDirFor(this.config.tmpDir, entry.id);
        const offlineMount = entry.network.disable
            ? prepareOfflineMount(
                  entry,
                  this.config.tmpDir,
                  this.config.resolveRuntimeImageId(),
                  this.config.log,
              )
            : undefined;
        if (offlineMount === undefined) {
            mkdirSync(mountDir, { recursive: true });
        }
        const isPrepNeeded = offlineMount?.isPrepNeeded === true;

        const { mcpLogsDir, logRetentionDays } = this.config;
        const openFileSink = (): Promise<McpFileSink> =>
            createMcpFileSink(mcpLogsDir, entry.id, logRetentionDays);
        const prepDockerArgs = isPrepNeeded
            ? buildNpmPrepDockerArgs(entry, this.config)
            : undefined;
        return new StdioMcpTransport({
            id: entry.id,
            title: entry.title,
            description: entry.description,
            dockerArgs: buildNpmDockerArgs(entry, this.config),
            dockerEnv: mcpDockerEnv(entry),
            prepDockerArgs,
            onPrepSuccess: isPrepNeeded ? offlineMount?.writeStamp : undefined,
            mountDir,
            idleTimeoutSeconds: entry.idleTimeoutSeconds,
            log: this.config.log.child({ mcp: entry.id }),
            openFileSink,
        });
    }
}
