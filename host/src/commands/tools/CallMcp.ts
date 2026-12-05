import { existsSync, mkdirSync } from "node:fs";
import {
    createLogger,
    dockerCapture,
    dockerInteractive,
    prettyStdoutStream,
} from "@getfamiliar/shared";
import { defineCommand } from "citty";
import { bootstrap } from "../../Bootstrap.js";
import type {
    DockerArgsOptions,
    RuntimeContainerConfig,
} from "../../mcp/factories/DockerArgsOptions.js";
import { lintMcpConfigFile } from "../../mcp/McpConfigLoader.js";
import type { McpEntry } from "../../mcp/McpEntry.js";
import { buildMcpOneShotDockerArgs, loadMcpEntryFromFile } from "../../mcp/McpOneShot.js";
import { isSecretMcpEnv, mcpDockerEnv, resolveMcpSecrets } from "../../mcp/McpSecrets.js";
import { ensureRuntimeImage, mcpMountDirFor } from "../../mcp/RuntimeImages.js";
import { readOptionalSecret } from "../../secrets/SecretStore.js";
import { ensureCliUnlocked } from "../../secrets/SecretsCliSupport.js";
import { withSecrets } from "../Secrets.js";

/**
 * `familiar tools call-mcp <id> -- <args...>` — one-shot interactive
 * invocation of an MCP's runtime container that uses the *same*
 * docker invocation the bastion would build for the same `mcp.yml`
 * entry. Mount, env, `--user`, network, and the entry's `args:`
 * block all flow through unchanged; the user's `-- <tail>` is
 * **appended** to the entry's args (it never replaces them), so a
 * call like `familiar tools call-mcp ms365 -- --login` runs with the
 * mcp.yml-declared flags first (e.g. `--org-mode`) and then
 * `--login`. The OAuth scopes the user authenticates with thus
 * match what the bastion will request silently later.
 *
 * Use case: `familiar tools call-mcp ms-365 -- --login` walks the user
 * through Microsoft's device-code OAuth flow, drops a token into
 * the bind mount, and exits — no daemon restart required.
 *
 * Uses `--` as the explicit boundary between citty's parsed args
 * and the user's verbatim command line so flags like `--login`
 * aren't misinterpreted as our own.
 *
 * Drops `--name` from the docker invocation so it doesn't collide
 * with the bastion's live `familiar-mcp-<id>` container (the daemon may
 * be running). `--rm` still cleans up the one-shot container.
 */
export const callMcpCommand = defineCommand({
    meta: {
        name: "call-mcp",
        description:
            "Run a one-shot interactive command against an MCP's runtime container. Use `--` to separate the user's args from citty's flags.",
    },
    args: {
        id: {
            type: "positional",
            required: true,
            description: "MCP id from config/mcp.yml.",
        },
    },
    async run({ args, rawArgs }) {
        const id = args.id;
        // citty puts every positional into `args._` (declared
        // ones included), so we can't use `_` to detect "extra
        // args after --". Look for the literal `--` token in
        // `rawArgs` instead — anything after it is the user's
        // command line, anything before isn't ours to forward.
        const dashIdx = rawArgs.indexOf("--");
        const extraArgs = dashIdx >= 0 ? rawArgs.slice(dashIdx + 1) : [];
        if (extraArgs.length === 0) {
            process.stderr.write(
                `usage: familiar tools call-mcp <id> -- <args...>\n` +
                    `(at least one arg after \`--\` is required; the args are appended after the package or image)\n`,
            );
            process.exit(1);
        }

        const boot = bootstrap();
        if (!existsSync(boot.mcpConfigFile)) {
            process.stderr.write(
                `config/mcp.yml not present; declare the MCP entry first (see familiar tools add-mcp)\n`,
            );
            process.exit(1);
        }

        const lint = lintMcpConfigFile(boot.mcpConfigFile);
        if (!lint.ok) {
            process.stderr.write(`config/mcp.yml is malformed; fix it before calling. Errors:\n`);
            for (const e of lint.errors) {
                process.stderr.write(`  - ${e}\n`);
            }
            process.exit(1);
        }

        const entry = loadMcpEntryFromFile(boot.mcpConfigFile, id);
        if (entry === null) {
            process.stderr.write(`unknown mcp "${id}" (not declared in config/mcp.yml)\n`);
            process.exit(1);
        }

        if (entry.source === "external") {
            process.stderr.write(
                `mcp "${id}" has source: external — no container to call; reach the upstream URL directly\n`,
            );
            process.exit(1);
        }

        const log = createLogger({
            component: "cli",
            level: "info",
            streams: [prettyStdoutStream()],
        });
        const runtimeConfig: RuntimeContainerConfig = {
            tmpDir: boot.tmpDir,
            scratchDir: boot.scratchDir,
            hostUid: boot.hostUid,
            hostGid: boot.hostGid,
        };

        // Pre-create the per-id mount and ensure the runtime image
        // exists. The bastion does both at start; we replicate so
        // `tools call-mcp` works even when the daemon has never run.
        // Secret env values come from the secret store; resolve them
        // before handing the terminal to docker (spawnAndExit never returns).
        const resolved = await resolveEntrySecrets(entry);
        if (entry.source === "npm" || entry.source === "pypi") {
            mkdirSync(mcpMountDirFor(boot.tmpDir, id), { recursive: true });
            void ensureRuntimeImage(entry.source, boot, log).then(
                () => spawnAndExit(resolved, runtimeConfig, extraArgs, id),
                (err: unknown) => {
                    const cause = err instanceof Error ? err.message : String(err);
                    process.stderr.write(`failed to build runtime image: ${cause}\n`);
                    process.exit(1);
                },
            );
            return;
        }

        // docker-mcp-registry: the image is pulled lazily by docker
        // on first use; nothing to do here.
        spawnAndExit(resolved, runtimeConfig, extraArgs, id);
    },
});

/**
 * Final step shared by all source paths: warn if the bastion is
 * already running this MCP (shared `/work` mount), build the
 * source-specific argv, and hand the terminal to docker. Exits the
 * process with the docker child's status — never returns.
 */
function spawnAndExit(
    entry: McpEntry,
    runtimeConfig: RuntimeContainerConfig,
    extraArgs: readonly string[],
    id: string,
): never {
    void warnIfBastionAlive(id);
    const options: DockerArgsOptions = {
        interactive: process.stdin.isTTY === true,
        containerName: null,
        appendArgs: extraArgs,
    };
    try {
        process.exit(
            dockerInteractive(
                buildMcpOneShotDockerArgs(entry, runtimeConfig, options),
                mcpDockerEnv(entry),
            ),
        );
    } catch (err) {
        const cause = err instanceof Error ? err.message : String(err);
        process.stderr.write(`${cause}\n`);
        process.exit(1);
    }
}

/**
 * Best-effort probe: if the bastion's `familiar-mcp-<id>` container is
 * currently running, print a one-line warning that this call's
 * one-shot container will share `/work` with it. Doesn't refuse —
 * for the OAuth-setup use case the user wants to log in *while*
 * the daemon is up so the next request finds the token.
 */
async function warnIfBastionAlive(id: string): Promise<void> {
    try {
        const result = await dockerCapture([
            "ps",
            "--filter",
            `name=familiar-mcp-${id}`,
            "--format",
            "{{.Names}}",
        ]);
        if (result.code === 0 && result.stdout.includes(`familiar-mcp-${id}`)) {
            process.stderr.write(
                `note: bastion-managed familiar-mcp-${id} is currently running; this one-shot call will share its /work mount\n`,
            );
        }
    } catch {
        // ignore — docker probe failure isn't worth blocking the call
    }
}

/**
 * Fill the entry's secret env values from the secret store (`mcp/<id>/<NAME>`).
 * Entries without secret env vars don't touch the store. Missing secrets
 * are reported and the call goes ahead with empty values.
 *
 * @param entry The entry from `mcp.yml`.
 * @returns The entry with secret values filled in.
 */
async function resolveEntrySecrets(entry: McpEntry): Promise<McpEntry> {
    if (!entry.env.some((variable) => isSecretMcpEnv(variable))) {
        return entry;
    }
    const resolved = await withSecrets(async (context) => {
        await ensureCliUnlocked(context.store);
        const secrets = context.store.broker.forActor("cli", "any");
        return resolveMcpSecrets(entry, (name) => readOptionalSecret(secrets, name));
    });
    for (const name of resolved.missingSecrets) {
        process.stderr.write(
            `warning: secret ${name} is not stored — run "familiar secrets set ${name}"\n`,
        );
    }
    return resolved.entry;
}
