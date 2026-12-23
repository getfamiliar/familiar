import { readFileSync } from "node:fs";
import type { Logger, ModelProviderDescriptor, PluginManifest } from "@getfamiliar/shared";
import { parse } from "yaml";
import { lintMcpConfigFile } from "../mcp/McpConfigLoader.js";
import type { McpGateway } from "../mcp/McpGateway.js";
import type { McpDiff, McpRegistry } from "../mcp/McpRegistry.js";
import { mcpIdOfSecret } from "../mcp/McpSecrets.js";
import { defaultProviderError, inferenceKeyName } from "../models/InferenceKeys.js";
import { validateConfiguredProviders } from "../models/ProviderResolution.js";
import type { PluginHost, PluginReloadReport } from "../plugins/PluginHost.js";
import type {
    PluginNotLoaded,
    PluginPackages,
    PluginRestartReason,
    PluginSetChange,
} from "../plugins/PluginPackages.js";
import type { PluginToolsRegistry } from "../plugins/ToolsRegistry.js";
import { lintStorageStatic } from "../storage/StorageConfig.js";
import { lintConfigFile } from "../utils/ConfigLinter.js";
import type { HostConfigService } from "../utils/ConfigService.js";
import { TRUSTED_PROXY_SECRET_PREFIX } from "../web/auth/WebAuth.js";
import { diffConfigLeaves, isConfigKeyOverlapping } from "./ConfigDiff.js";

/**
 * `config.yml` keys the running daemon cannot apply: they are baked into
 * the postgres cluster, the bastion, the agent image, the container's
 * root entrypoint or the log streams at boot. A reload keeps their old
 * value in effect (pinned in the {@link HostConfigService}) and reports
 * them as "restart required".
 */
export const RESTART_ONLY_CONFIG_KEYS: readonly string[] = [
    "core.postgresPassword",
    "core.writablePaths",
    "core.logRetentionDays",
    "python.packages",
    "secrets.unlock",
    "secrets.provider",
];

/** Dependencies of the {@link DaemonReloader}; all owned by the daemon `start` command. */
export interface DaemonReloaderDeps {
    /** Absolute path of `config/config.yml`. */
    readonly configFile: string;
    /** Absolute path of `config/mcp.yml`. */
    readonly mcpConfigFile: string;
    /** The daemon's config service, swapped in place by the reload. */
    readonly config: HostConfigService;
    /** Plugin lifecycle owner (plugin restarts, provider metadata, storage). */
    readonly pluginHost: PluginHost;
    /** Compares the loaded plugin packages with `core.plugins`. */
    readonly pluginPackages: Pick<PluginPackages, "planChange">;
    /**
     * Bring the workspace files of a newly added plugin into the workspace.
     * Returns a warning for the report, or `null`.
     */
    readonly syncPluginWorkspace: (pluginId: string) => Promise<string | null>;
    /** Plugin tools registry, for MCP-id vs plugin-id clash checks. */
    readonly toolsRegistry: PluginToolsRegistry;
    /** Parsed `mcp.yml`. */
    readonly mcpRegistry: McpRegistry;
    /** MCP gateway whose transports follow the registry. */
    readonly mcpGateway: McpGateway;
    /**
     * Re-resolve the inference providers from the (already reloaded)
     * config and swap the reverse proxy's provider table.
     */
    readonly applyInference: () => Promise<void>;
    /**
     * Restart the user-facing webserver with the (already reloaded)
     * `webserver.*` settings. Called only when a `webserver` key changed.
     */
    readonly applyWebServer: () => Promise<void>;
    /**
     * Rebuild the agent container's passed config from the reloaded
     * config and publish it for the container's next agentrun.
     */
    readonly publishContainerConfig: () => Promise<void>;
    /** Logger child for reload lines. */
    readonly log: Logger;
}

/** What a reload did to the plugins. */
export interface PluginSetReport extends PluginReloadReport {
    /** Plugins newly listed in `core.plugins`, loaded and started. */
    readonly added: readonly string[];
    /** Plugins no longer listed in `core.plugins`, stopped and removed. */
    readonly removed: readonly string[];
    /** Listed packages that could not be loaded. */
    readonly notLoaded: readonly PluginNotLoaded[];
}

/** Outcome of one {@link DaemonReloader.reload}. */
export interface ReloadReport {
    /**
     * Validation errors. Non-empty means nothing was applied — the
     * daemon keeps running on the previous configuration.
     */
    readonly errors: readonly string[];
    /** Problems after the commit point (partially applied) and advisory findings. */
    readonly warnings: readonly string[];
    /** `config.yml` keys that changed and are in effect now. */
    readonly appliedKeys: readonly string[];
    /** `config.yml` keys that changed but only take effect after a daemon restart. */
    readonly restartRequiredKeys: readonly string[];
    /** What the `mcp.yml` reload changed. */
    readonly mcp: McpDiff;
    /** Plugins added, removed and restarted. */
    readonly plugins: PluginSetReport;
}

/** An empty MCP diff. */
const NO_MCP_CHANGES: McpDiff = { added: [], removed: [], changed: [] };

/** An empty plugin report. */
const NO_PLUGIN_CHANGES: PluginSetReport = {
    added: [],
    removed: [],
    restarted: [],
    failed: [],
    needsDaemonRestart: [],
    notLoaded: [],
};

/** Plan of a reload that leaves the plugin set alone. */
const NO_PLUGIN_SET_CHANGE: PluginSetChange = {
    added: [],
    removed: [],
    needsDaemonRestart: [],
    notLoaded: [],
};

/**
 * Applies edits of `config/config.yml` and `config/mcp.yml` to the running
 * daemon — the replacement for "restart the daemon" after a config change.
 * Triggered explicitly (agent tool `config_reload`, `familiar config
 * reload`), never by a file watcher, so a half-edited file is never applied.
 *
 * A reload first validates both files completely (structure, provider
 * resolution, MCP ids) against the plugins `core.plugins` asks for —
 * newly listed packages are imported for that — and aborts without
 * applying anything when that fails. Then it commits:
 *
 * 1. swaps the config state (restart-only keys stay pinned) — every
 *    per-use reader (mail / calendar safety, storage, chat compaction, …)
 *    sees the new values from here on;
 * 2. removes and adds plugins (the new ones' workspace files included) and
 *    rebuilds the reverse proxy's provider table;
 * 3. starts the added plugins and restarts those whose config group changed;
 * 4. applies the `mcp.yml` diff to the gateway and drops stale plugin
 *    MCP sessions;
 * 5. publishes the rebuilt container config (applies from the next
 *    agentrun on; the container's MCP pool resyncs per run as well).
 *
 * Reloads are serialized; a concurrent call waits for the running one.
 */
export class DaemonReloader {
    private readonly deps: DaemonReloaderDeps;
    private queue: Promise<unknown> = Promise.resolve();

    constructor(deps: DaemonReloaderDeps) {
        this.deps = deps;
    }

    /**
     * Validate and apply both config files.
     *
     * @param options.changedSecrets Secret names the user changed since
     *   the last reload (`familiar secrets set|delete`): inference is
     *   rebuilt anyway; `webserver/*` restarts the webserver, `mcp/<id>/*`
     *   rebuilds that MCP, and plugins whose manifest patterns cover a
     *   name restart.
     * @returns What changed, what needs a restart, and any errors.
     */
    reload(options: { readonly changedSecrets?: readonly string[] } = {}): Promise<ReloadReport> {
        const changedSecrets = options.changedSecrets ?? [];
        const run = this.queue.then(() => this.reloadNow(changedSecrets));
        this.queue = run.catch(() => undefined);
        return run;
    }

    /** Worker for {@link reload}; runs with the queue held. */
    private async reloadNow(changedSecrets: readonly string[]): Promise<ReloadReport> {
        const { deps } = this;
        const configLint = lintConfigFile(deps.configFile);
        const change = configLint.ok
            ? await deps.pluginPackages.planChange()
            : NO_PLUGIN_SET_CHANGE;
        const errors = await this.validate(configLint, change);
        if (errors.length > 0) {
            deps.log.warn(
                `config reload aborted, nothing applied: ${errors.length} error(s): ${errors.join("; ")}`,
            );
            return {
                errors,
                warnings: [],
                appliedKeys: [],
                restartRequiredKeys: [],
                mcp: NO_MCP_CHANGES,
                plugins: NO_PLUGIN_CHANGES,
            };
        }

        const warnings: string[] = [];
        const { previous } = deps.config.reload(RESTART_ONLY_CONFIG_KEYS);
        const changedKeys = diffConfigLeaves(previous, readConfigTree(deps.configFile));
        const restartRequiredKeys = changedKeys.filter((key) =>
            RESTART_ONLY_CONFIG_KEYS.some((pinned) => isConfigKeyOverlapping(key, pinned)),
        );
        const appliedKeys = changedKeys.filter((key) => !restartRequiredKeys.includes(key));

        const added = change.added.map((plugin) => plugin.id);
        const removed: string[] = [];
        const failed: PluginReloadReport["failed"][number][] = [];
        const needsDaemonRestart: PluginRestartReason[] = [...change.needsDaemonRestart];
        for (const plugin of change.removed) {
            await this.step(`removing plugin "${plugin.id}"`, warnings, async () => {
                const restartReason = await deps.pluginHost.removePlugin(plugin.id);
                if (restartReason === null) {
                    removed.push(plugin.id);
                } else {
                    needsDaemonRestart.push(restartReason);
                }
            });
        }
        if (change.added.length > 0) {
            await this.step("new plugins", warnings, () =>
                deps.pluginHost.addPlugins(change.added),
            );
        }
        // Before the plugins start: they may expect their files.
        for (const id of added) {
            await this.step(`workspace files of plugin "${id}"`, warnings, async () => {
                const warning = await deps.syncPluginWorkspace(id);
                if (warning !== null) {
                    warnings.push(warning);
                }
            });
        }

        await this.step("inference providers", warnings, () => deps.applyInference());
        if (appliedKeys.some((key) => isConfigKeyOverlapping(key, "storage"))) {
            deps.pluginHost.storage.resetCaches();
        }
        if (added.length > 0) {
            await this.step("starting new plugins", warnings, async () => {
                failed.push(...(await deps.pluginHost.startAddedPlugins()).failed);
            });
        }
        let restarted: readonly string[] = [];
        await this.step("plugin restarts", warnings, async () => {
            const report = await deps.pluginHost.reloadPluginsForChanges(
                appliedKeys,
                changedSecrets,
            );
            restarted = report.restarted;
            failed.push(...report.failed);
            needsDaemonRestart.push(...report.needsDaemonRestart);
        });
        const plugins: PluginSetReport = {
            added: added.filter((id) => !failed.some((failure) => failure.pluginId === id)),
            removed,
            restarted,
            failed,
            needsDaemonRestart,
            notLoaded: change.notLoaded,
        };
        let mcp = NO_MCP_CHANGES;
        await this.step("mcp.yml", warnings, async () => {
            mcp = withSecretChangedMcps(
                deps.mcpRegistry.reload(),
                changedSecrets,
                (id) => deps.mcpRegistry.get(id) !== undefined,
            );
            await deps.mcpGateway.applyDiff(mcp);
            await deps.pluginHost.mcp.invalidate([...mcp.removed, ...mcp.changed]);
        });
        if (
            appliedKeys.some((key) => isConfigKeyOverlapping(key, "webserver")) ||
            changedSecrets.some((name) => name.startsWith(TRUSTED_PROXY_SECRET_PREFIX))
        ) {
            await this.step("webserver", warnings, () => deps.applyWebServer());
        }
        await this.step("container config", warnings, () => deps.publishContainerConfig());
        warnings.push(...this.lintStorageAgainstProviders());

        deps.log.info(
            `config reloaded: applied [${appliedKeys.join(", ")}], restart required [${restartRequiredKeys.join(", ")}], ` +
                `plugins added [${plugins.added.join(", ")}] removed [${plugins.removed.join(", ")}] restarted [${plugins.restarted.join(", ")}], mcp added [${mcp.added.join(", ")}] removed [${mcp.removed.join(", ")}] changed [${mcp.changed.join(", ")}]`,
        );
        return { errors: [], warnings, appliedKeys, restartRequiredKeys, mcp, plugins };
    }

    /**
     * Run one commit step; a throw is logged and recorded as a warning
     * (the reload is past its commit point, so the remaining steps
     * still run).
     *
     * @param label Step name for the message.
     * @param warnings Collector for the failure message.
     * @param body The step.
     */
    private async step(
        label: string,
        warnings: string[],
        body: () => Promise<void>,
    ): Promise<void> {
        try {
            await body();
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            warnings.push(`${label}: not applied — ${message}`);
            this.deps.log.error(`config reload step "${label}" failed: ${message}`);
        }
    }

    /**
     * Validate both files without applying anything.
     *
     * @param lint Lint result of `config.yml`.
     * @param change Planned plugin change; checks run against the set it leads to.
     * @returns Error messages; empty when the reload may proceed.
     */
    private async validate(
        lint: ReturnType<typeof lintConfigFile>,
        change: PluginSetChange,
    ): Promise<string[]> {
        const { deps } = this;
        const errors: string[] = [];
        errors.push(...lint.errors.map((e) => `config.yml: ${e}`));
        if (lint.ok) {
            const tree = readConfigTree(deps.configFile);
            const providerKeys = await deps.pluginHost.listInferenceProviders();
            const futureProviders = deps.pluginHost.listModelProviders([
                ...deps.pluginHost.activePlugins.filter(
                    (plugin) => !change.removed.some((removed) => removed.id === plugin.id),
                ),
                ...change.added,
            ]);
            const providerErrors = await validateConfiguredProviders(providerKeys, (key) =>
                deps.pluginHost.modelMetadata.lookupProvider(key, futureProviders),
            );
            for (const plugin of change.removed) {
                errors.push(...this.findUsesOfPlugin(plugin, providerKeys, futureProviders, tree));
            }
            const defaultProvider = readPath(tree, "inference.defaultProvider");
            const defaultProblem =
                typeof defaultProvider === "string"
                    ? defaultProviderError(defaultProvider, providerKeys)
                    : null;
            errors.push(
                ...[...providerErrors, ...(defaultProblem === null ? [] : [defaultProblem])].map(
                    (e) => `inference: ${e}`,
                ),
            );
        }

        const mcpLint = lintMcpConfigFile(deps.mcpConfigFile);
        errors.push(...mcpLint.errors.map((e) => `mcp.yml: ${e}`));
        if (mcpLint.ok) {
            const preview = deps.mcpRegistry.previewReload();
            for (const id of preview.added) {
                const isNewPlugin = change.added.some(
                    (plugin) => plugin.id === id && plugin.host?.tools !== undefined,
                );
                if (deps.toolsRegistry.hasPlugin(id) || isNewPlugin) {
                    errors.push(
                        `mcp.yml: MCP id "${id}" collides with the plugin "${id}" that contributes tools — "tools: ${id}" would be ambiguous; rename the MCP`,
                    );
                }
            }
        }
        return errors;
    }

    /**
     * What still needs a plugin that is about to be removed. Without this
     * check the daemon would refuse its next start.
     *
     * @param plugin The plugin to remove.
     * @param providerKeys Inference providers with a stored key.
     * @param futureProviders Provider descriptors left after the removal.
     * @param tree Parsed `config.yml`.
     * @returns Error messages; empty when nothing uses it.
     */
    private findUsesOfPlugin(
        plugin: PluginManifest,
        providerKeys: readonly string[],
        futureProviders: readonly ModelProviderDescriptor[],
        tree: Record<string, unknown>,
    ): string[] {
        const errors = this.deps.pluginHost
            .listModelProviders([plugin])
            .filter(
                ({ key }) =>
                    providerKeys.includes(key) &&
                    !futureProviders.some((provider) => provider.key === key),
            )
            .map(
                ({ key }) =>
                    `plugin "${plugin.id}" can't be removed: it provides the inference provider "${key}", which has an API key — run \`familiar secrets delete ${inferenceKeyName(key)}\` first`,
            );
        const mounts = readPath(tree, "storage.mounts");
        if (mounts !== null && typeof mounts === "object") {
            for (const [alias, mount] of Object.entries(mounts)) {
                if ((mount as { plugin?: unknown } | null)?.plugin === plugin.id) {
                    errors.push(
                        `plugin "${plugin.id}" can't be removed: the storage mount "${alias}" uses it — run \`familiar storage remove ${alias}\` first`,
                    );
                }
            }
        }
        return errors;
    }

    /**
     * Plugin-aware storage check (does each mount's `plugin:` name a
     * registered storage provider?). Runs after the plugin restarts so a
     * provider plugin enabled by this very reload counts.
     *
     * @returns Findings as warning strings.
     */
    private lintStorageAgainstProviders(): string[] {
        const findings = lintStorageStatic(this.deps.config.getValue("storage"), {
            knownPlugins: this.deps.pluginHost.storageProviders.pluginIds(),
        });
        return findings
            .filter((f) => f.severity === "error")
            .map((f) => `storage${f.alias ? `.mounts.${f.alias}` : ""}: ${f.message}`);
    }
}

/**
 * Render a {@link ReloadReport} as markdown for the CLI and the agent tool.
 *
 * @param report The reload outcome.
 * @returns Markdown text.
 */
export function renderReloadReport(report: ReloadReport): string {
    if (report.errors.length > 0) {
        return [
            "# Config reload aborted",
            "",
            "Nothing was applied; the daemon keeps running on the previous configuration.",
            "",
            ...report.errors.map((e) => `- ${e}`),
        ].join("\n");
    }
    const lines: string[] = ["# Config reloaded", ""];
    const list = (items: readonly string[]): string =>
        items.length === 0 ? "none" : items.map((i) => `\`${i}\``).join(", ");
    lines.push(`- **Applied config keys:** ${list(report.appliedKeys)}`);
    if (report.restartRequiredKeys.length > 0) {
        lines.push(
            `- **Daemon restart required for:** ${list(report.restartRequiredKeys)} (old values stay in effect until then)`,
        );
    }
    if (report.plugins.added.length > 0) {
        lines.push(`- **Plugins added:** ${list(report.plugins.added)}`);
    }
    if (report.plugins.removed.length > 0) {
        lines.push(`- **Plugins removed:** ${list(report.plugins.removed)}`);
    }
    lines.push(`- **Plugins restarted:** ${list(report.plugins.restarted)}`);
    for (const failure of report.plugins.failed) {
        lines.push(`- **Plugin \`${failure.pluginId}\` failed:** ${failure.message}`);
    }
    for (const { packageName, message } of report.plugins.notLoaded) {
        lines.push(`- **Plugin package \`${packageName}\` not loaded:** ${message}`);
    }
    for (const { pluginId, reason } of report.plugins.needsDaemonRestart) {
        lines.push(`- **Daemon restart required for plugin \`${pluginId}\`:** ${reason}`);
    }
    lines.push(
        `- **MCPs:** added ${list(report.mcp.added)}, removed ${list(report.mcp.removed)}, changed ${list(report.mcp.changed)}`,
    );
    if (report.warnings.length > 0) {
        lines.push("", "## Warnings", "", ...report.warnings.map((w) => `- ${w}`));
    }
    lines.push(
        "",
        "Agent settings and MCP tools apply from the next agentrun on; runs in progress keep their snapshot.",
    );
    return lines.join("\n");
}

/**
 * Parse `config.yml` into a plain tree. The caller has linted the file.
 *
 * @param configFile Absolute path.
 * @returns The root mapping (empty for an empty file).
 */
function readConfigTree(configFile: string): Record<string, unknown> {
    const parsed = parse(readFileSync(configFile, "utf-8")) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
}

/**
 * Add the MCPs whose `mcp/<id>/…` secrets changed to a registry diff, so
 * their transports are rebuilt with the new values.
 *
 * @param diff The `mcp.yml` diff.
 * @param changedSecrets Changed secret names.
 * @param isKnown Whether an MCP id exists in the registry.
 * @returns The extended diff.
 */
function withSecretChangedMcps(
    diff: McpDiff,
    changedSecrets: readonly string[],
    isKnown: (id: string) => boolean,
): McpDiff {
    const ids = changedSecrets
        .map(mcpIdOfSecret)
        .filter((id): id is string => id !== undefined && isKnown(id))
        .filter((id) => !diff.added.includes(id) && !diff.changed.includes(id));
    return ids.length === 0 ? diff : { ...diff, changed: [...diff.changed, ...new Set(ids)] };
}

/**
 * Read the value at a dotted path of a parsed tree.
 *
 * @param tree Parsed config root.
 * @param key Dotted path.
 * @returns The value, or `undefined` when absent.
 */
function readPath(tree: Record<string, unknown>, key: string): unknown {
    let cursor: unknown = tree;
    for (const segment of key.split(".")) {
        if (cursor === null || typeof cursor !== "object" || Array.isArray(cursor)) {
            return undefined;
        }
        cursor = (cursor as Record<string, unknown>)[segment];
    }
    return cursor;
}
