import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
    createLogger,
    type Logger,
    type LogLevel,
    prettyStdoutStream,
    writeMarkdown,
} from "@getfamiliar/shared";
import { defineCommand } from "citty";
import ora from "ora";
import { type Bootstrap, bootstrap } from "../Bootstrap.js";
import {
    isFamiliarPlugin,
    PLUGINS_CONFIG_KEY,
    pluginSources,
    readPluginWhitelist,
    resolvePluginPackageJson,
} from "../plugins/PluginLoader.js";
import { type ReloadReport, renderReloadReport } from "../reload/DaemonReloader.js";
import { requestDaemonReload } from "../reload/ReloadClient.js";
import { setConfigValue, writeConfigAtomically } from "../utils/ConfigDocument.js";
import { lintConfigFile } from "../utils/ConfigLinter.js";

/**
 * Write a new plugin whitelist to `core.plugins` in `config/config.yml`,
 * keeping the file's comments. The file is linted after the write and
 * restored when it became invalid.
 *
 * @param boot Bootstrap providing the config file path.
 * @param packages The complete new list of package specifiers.
 * @throws Error when the config file can't be read, isn't valid YAML or
 *   fails the lint after the write.
 */
function writePluginWhitelist(boot: Bootstrap, packages: readonly string[]): void {
    const text = readFileSync(boot.configFile, "utf8");
    const next = setConfigValue(text, PLUGINS_CONFIG_KEY, [...packages]);
    writeConfigAtomically(boot.configFile, next, () => {
        const result = lintConfigFile(boot.configFile);
        if (!result.ok) {
            throw new Error(`config.yml became invalid: ${result.errors.join("; ")}`);
        }
    });
}

/**
 * Run npm in the project folder.
 *
 * npm is chatty, and for a normal user its raw output is noise. So by default
 * we hide it behind an `ora` spinner and *capture* stdout+stderr; the captured
 * text is printed in full only when npm exits non-zero, so failures stay
 * diagnosable. With `verbose` we stream npm's stdio live instead (no spinner).
 *
 * This has to be async: `execFileSync` would block the event loop and freeze
 * the spinner mid-frame — a `spawn` wrapped in a promise keeps the loop free so
 * the spinner animates while npm runs.
 *
 * @param boot Bootstrap context (provides the project `homeDir` as npm's cwd).
 * @param args npm argv, e.g. `["install", pkg]`.
 * @param opts `verbose` streams live; `label` is the spinner text.
 * @throws When npm exits non-zero or fails to spawn (after dumping captured output).
 */
async function runNpm(
    boot: Bootstrap,
    args: readonly string[],
    opts: { readonly verbose: boolean; readonly label: string },
): Promise<void> {
    if (opts.verbose) {
        await new Promise<void>((resolve, reject) => {
            const child = spawn("npm", [...args], { cwd: boot.homeDir, stdio: "inherit" });
            child.on("error", reject);
            child.on("close", (code) => {
                if (code === 0) {
                    resolve();
                    return;
                }
                reject(new Error(`npm ${args[0]} failed (exit ${code})`));
            });
        });
        return;
    }

    const spinner = ora(opts.label).start();
    const captured: Buffer[] = [];
    try {
        await new Promise<void>((resolve, reject) => {
            const child = spawn("npm", [...args], {
                cwd: boot.homeDir,
                stdio: ["ignore", "pipe", "pipe"],
            });
            // Both streams land in one ordered buffer — arrival order is a
            // good-enough interleave for a diagnostic dump.
            child.stdout.on("data", (chunk: Buffer) => captured.push(chunk));
            child.stderr.on("data", (chunk: Buffer) => captured.push(chunk));
            child.on("error", reject);
            child.on("close", (code) => {
                if (code === 0) {
                    resolve();
                    return;
                }
                reject(new Error(`npm ${args[0]} failed (exit ${code})`));
            });
        });
    } catch (error) {
        spinner.fail(opts.label);
        process.stderr.write(Buffer.concat(captured).toString("utf8"));
        throw error;
    }
    spinner.stop();
}

/**
 * Let a running daemon apply `core.plugins` and print its report.
 *
 * @param boot Bootstrap paths.
 * @returns The report, or `null` when no daemon is running.
 * @throws If the daemon is running but the request fails.
 */
async function applyToDaemon(boot: Bootstrap): Promise<ReloadReport | null> {
    const report = await requestDaemonReload(boot);
    if (report !== null) {
        writeMarkdown(renderReloadReport(report));
    }
    return report;
}

/** Make a citty logger for the plugin subcommands; `verbose` enables debug output. */
function makeLog(verbose = false): Logger {
    const level: LogLevel = verbose ? "debug" : "info";
    return createLogger({ component: "plugin", level, streams: [prettyStdoutStream()] });
}

/**
 * `familiar plugins add <pkg>` — install a plugin package into the project
 * and add it to `core.plugins` in `config/config.yml`. A running daemon loads it
 * right away, otherwise it loads on the next start. A package
 * that's already a prebundled core plugin is installed as needed but not
 * appended (bundled plugins load automatically).
 */
const addCommand = defineCommand({
    meta: { name: "add", description: "Install a plugin and enable it in core.plugins" },
    args: {
        pkg: { type: "positional", required: true, description: "npm package name" },
        verbose: {
            type: "boolean",
            alias: "v",
            description: "Stream npm's output live instead of a spinner.",
            default: false,
        },
    },
    async run({ args }) {
        const boot = bootstrap();
        const verbose = Boolean(args.verbose);
        const log = makeLog(verbose);
        const pkg = args.pkg;
        try {
            await runNpm(boot, ["install", pkg], { verbose, label: `Installing "${pkg}"…` });

            // Confirm the installed package actually declares itself a Familiar
            // plugin *before* whitelisting it — a statically-read check that never
            // imports the package, so a hijacking module top-level can't run. If it
            // isn't a plugin, roll the install back and fail loudly.
            const req = createRequire(pathToFileURL(join(boot.homeDir, "package.json")));
            if (!isFamiliarPlugin(resolvePluginPackageJson(pkg, req))) {
                await runNpm(boot, ["uninstall", pkg], {
                    verbose,
                    label: `Uninstalling "${pkg}"…`,
                });
                const isBareName = !pkg.startsWith("@") && !pkg.includes("/");
                const hint = isBareName
                    ? ` Did you mean "@getfamiliar/plugin-${pkg}"? Plugins must be added by their full package name.`
                    : "";
                log.error(
                    `"${pkg}" is not a Familiar plugin (missing \`familiar.plugin\` in its package.json) — uninstalled it, nothing was enabled.${hint}`,
                );
                process.exit(1);
            }

            const { bundled } = pluginSources(boot, log);
            if (bundled.includes(pkg)) {
                log.info(
                    `"${pkg}" is a prebundled core plugin; installed but not added to core.plugins`,
                );
                return;
            }
            const whitelisted = readPluginWhitelist(boot.configFile);
            if (whitelisted.includes(pkg)) {
                log.info(`"${pkg}" is already listed in core.plugins`);
            } else {
                writePluginWhitelist(boot, [...whitelisted, pkg]);
                log.info(`added "${pkg}" to core.plugins`);
            }
            const report = await applyToDaemon(boot);
            if (report === null) {
                log.info(`"${pkg}" loads on the next \`familiar start\``);
            } else if (report.errors.length > 0) {
                log.error(
                    `"${pkg}" is installed and listed, but not loaded: fix the errors above, then run \`familiar config reload\``,
                );
                process.exitCode = 1;
            } else if (report.plugins.notLoaded.some((entry) => entry.packageName === pkg)) {
                process.exitCode = 1;
            }
        } catch (error) {
            // runNpm has already dumped npm's full output; log a clean one-line
            // summary and exit non-zero instead of letting citty print a stack.
            log.error(error instanceof Error ? error.message : String(error));
            process.exitCode = 1;
        }
    },
});

/**
 * `familiar plugins remove <pkg>` — remove a plugin from `core.plugins`
 * and uninstall the package. A running daemon stops the plugin first; when it
 * refuses (something still uses the plugin), nothing is changed. Refuses to remove a prebundled core plugin
 * (those are managed by the `@getfamiliar/cli` meta-package, not the whitelist).
 */
const removeCommand = defineCommand({
    meta: {
        name: "remove",
        description: "Disable a plugin (drop from core.plugins) and uninstall it",
    },
    args: {
        pkg: { type: "positional", required: true, description: "npm package name" },
        verbose: {
            type: "boolean",
            alias: "v",
            description: "Stream npm's output live instead of a spinner.",
            default: false,
        },
    },
    async run({ args }) {
        const boot = bootstrap();
        const verbose = Boolean(args.verbose);
        const log = makeLog(verbose);
        const pkg = args.pkg;

        const { bundled } = pluginSources(boot, log);
        if (bundled.includes(pkg)) {
            log.warn(`"${pkg}" is a prebundled core plugin and can't be removed via the whitelist`);
            return;
        }
        try {
            const whitelisted = readPluginWhitelist(boot.configFile);
            if (whitelisted.includes(pkg)) {
                writePluginWhitelist(
                    boot,
                    whitelisted.filter((name) => name !== pkg),
                );
                let isRefused = false;
                try {
                    isRefused = ((await applyToDaemon(boot))?.errors.length ?? 0) > 0;
                } catch (error) {
                    writePluginWhitelist(boot, whitelisted);
                    throw error;
                }
                if (isRefused) {
                    writePluginWhitelist(boot, whitelisted);
                    log.error(`"${pkg}" was not removed: fix the errors above, then try again`);
                    process.exitCode = 1;
                    return;
                }
                log.info(`removed "${pkg}" from core.plugins`);
            }
            await runNpm(boot, ["uninstall", pkg], { verbose, label: `Uninstalling "${pkg}"…` });
        } catch (error) {
            // runNpm has already dumped npm's full output; log a clean one-line
            // summary and exit non-zero instead of letting citty print a stack.
            log.error(error instanceof Error ? error.message : String(error));
            process.exitCode = 1;
        }
    },
});

/**
 * `familiar plugins list` — print the prebundled core plugins and the
 * whitelisted optional/third-party plugins for this project.
 */
const listCommand = defineCommand({
    meta: { name: "list", description: "List active plugins (bundled core + whitelisted)" },
    args: {
        raw: {
            type: "boolean",
            description:
                "Skip terminal styling and emit the raw markdown verbatim. Useful for piping into a file or a markdown viewer.",
            default: false,
        },
    },
    run({ args }) {
        const boot = bootstrap();
        const { bundled, whitelisted } = pluginSources(boot, makeLog());
        const section = (title: string, names: readonly string[]): string => {
            const items = names.length > 0 ? names : ["(none)"];
            return `## ${title}\n${items.map((name) => `- ${name}`).join("\n")}\n`;
        };
        const markdown = `${section("Bundled (core, always on)", bundled)}\n${section(
            "Whitelisted (core.plugins)",
            whitelisted,
        )}`;
        writeMarkdown(markdown, { raw: args.raw === true });
    },
});

/** Parent `familiar plugins` command grouping add/remove/list. */
export const pluginsCommand = defineCommand({
    meta: { name: "plugins", description: "Manage installed plugins (add, remove, list)" },
    subCommands: {
        add: addCommand,
        remove: removeCommand,
        list: listCommand,
    },
});
