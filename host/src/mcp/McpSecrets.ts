import type { McpEntry } from "./McpEntry.js";

/**
 * Secret env values of MCP servers live in the secret store, not in
 * `mcp.yml`: the value of env var `<NAME>` of MCP `<id>` is the secret
 * `mcp/<id>/<NAME>`. In `mcp.yml` such an entry keeps its name (and
 * `is_secret: true`) with an empty value. The host fills the value in
 * right before it starts the container and hands it to docker through
 * the docker CLI's environment (`-e NAME` without a value), so it shows
 * neither in the files nor on a process list.
 */

/**
 * Substrings that mark an env var name as secret (case-insensitive).
 * Deliberately broad — a false positive only moves a value into the
 * secret store; a false negative would leave a credential in `mcp.yml`.
 */
const SECRET_ENV_NAME_FRAGMENTS: readonly string[] = ["key", "token", "password", "secret"];

/**
 * Whether an MCP env var holds a secret: flagged `is_secret` or named
 * like one (`GITHUB_TOKEN`, `API_KEY`, …).
 *
 * @param env The env entry (or its name and flag).
 * @returns `true` for a secret.
 */
export function isSecretMcpEnv(env: {
    readonly name: string;
    readonly is_secret?: unknown;
}): boolean {
    const lower = env.name.toLowerCase();
    return (
        env.is_secret === true ||
        SECRET_ENV_NAME_FRAGMENTS.some((fragment) => lower.includes(fragment))
    );
}

/** Prefix of every MCP secret. */
export const MCP_SECRET_PREFIX = "mcp/";

/**
 * @param mcpId MCP id from `mcp.yml`.
 * @param envName Env var name.
 * @returns The secret holding that env var's value.
 */
export function mcpEnvSecretName(mcpId: string, envName: string): string {
    return `${MCP_SECRET_PREFIX}${mcpId}/${envName}`;
}

/**
 * @param secretName A secret name.
 * @returns The MCP id of an `mcp/<id>/<NAME>` secret, else `undefined`.
 */
export function mcpIdOfSecret(secretName: string): string | undefined {
    if (!secretName.startsWith(MCP_SECRET_PREFIX)) {
        return undefined;
    }
    const [id, ...rest] = secretName.slice(MCP_SECRET_PREFIX.length).split("/");
    return id === undefined || id === "" || rest.length === 0 ? undefined : id;
}

/** An entry with its secret env values filled in from the secret store. */
export interface ResolvedMcpEntry {
    readonly entry: McpEntry;
    /** Secret names that were missing; their env vars stay empty. */
    readonly missingSecrets: readonly string[];
    /** The filled-in secret values (for masking command output). */
    readonly secretValues: readonly string[];
}

/**
 * Fill the secret env values of `entry` from the secret store. Env vars
 * that aren't secret keep their `mcp.yml` value.
 *
 * @param entry The entry as parsed from `mcp.yml`.
 * @param readSecret Reads one secret; `undefined` when it doesn't exist.
 * @returns The resolved entry plus what was missing.
 */
export async function resolveMcpSecrets(
    entry: McpEntry,
    readSecret: (name: string) => Promise<string | undefined>,
): Promise<ResolvedMcpEntry> {
    const missingSecrets: string[] = [];
    const secretValues: string[] = [];
    const env = [];
    for (const variable of entry.env) {
        if (!isSecretMcpEnv(variable)) {
            env.push(variable);
            continue;
        }
        const name = mcpEnvSecretName(entry.id, variable.name);
        const value = await readSecret(name);
        if (value === undefined) {
            missingSecrets.push(name);
            env.push({ ...variable, value: "" });
            continue;
        }
        secretValues.push(value);
        env.push({ ...variable, value });
    }
    return { entry: { ...entry, env }, missingSecrets, secretValues };
}

/**
 * The `docker run` env flags of an entry: `-e NAME` per variable, without
 * the value — docker takes it from its own environment, see
 * {@link mcpDockerEnv}.
 *
 * @param entry The (resolved) entry.
 * @returns Flat argv fragment.
 */
export function mcpDockerEnvArgs(entry: McpEntry): string[] {
    return entry.env.flatMap((variable) => ["-e", variable.name]);
}

/**
 * The environment for the docker CLI process that starts an entry's
 * container: the current environment plus every env var of the entry.
 *
 * @param entry The (resolved) entry.
 * @returns Environment for `spawn("docker", …, { env })`.
 */
export function mcpDockerEnv(entry: McpEntry): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const variable of entry.env) {
        env[variable.name] = variable.value;
    }
    return env;
}
