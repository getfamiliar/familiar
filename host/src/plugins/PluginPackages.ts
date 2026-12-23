import type { PluginManifest } from "@getfamiliar/shared";
import type { Bootstrap } from "../Bootstrap.js";
import {
    importPlugin,
    installedPluginVersion,
    type LoadedPlugin,
    readPluginWhitelist,
} from "./PluginLoader.js";

/** A plugin change the running daemon can't apply. */
export interface PluginRestartReason {
    readonly pluginId: string;
    readonly reason: string;
}

/** A listed package that could not be loaded. */
export interface PluginNotLoaded {
    readonly packageName: string;
    readonly message: string;
}

/** What has to happen so the active plugins match `core.plugins`. */
export interface PluginSetChange {
    /** Manifests to add, already imported. */
    readonly added: readonly PluginManifest[];
    /** Manifests to remove. */
    readonly removed: readonly PluginManifest[];
    /** Packages whose installed version differs from the code in this process. */
    readonly needsDaemonRestart: readonly PluginRestartReason[];
    /** Listed packages that can't be loaded. */
    readonly notLoaded: readonly PluginNotLoaded[];
}

/**
 * The plugin packages this process imported, compared with the whitelist
 * `core.plugins` on disk by {@link planChange}.
 *
 * A package is imported at most once per process: node keeps ES modules
 * cached until the process ends, so another version of a package seen
 * before needs a daemon restart. The active set is asked from the plugin
 * host each time, so a change that could not be applied shows up again in
 * the next plan. Bundled plugins are never removed.
 */
export class PluginPackages {
    private readonly boot: Bootstrap;
    /** Every package imported so far, active or not, by package name. */
    private readonly imported: Map<string, LoadedPlugin>;
    private readonly listActiveIds: () => readonly string[];

    /**
     * @param boot Bootstrap providing home dir and config file.
     * @param loaded Plugins loaded at daemon start.
     * @param listActiveIds Ids of the plugins currently in the plugin host.
     */
    constructor(
        boot: Bootstrap,
        loaded: readonly LoadedPlugin[],
        listActiveIds: () => readonly string[],
    ) {
        this.boot = boot;
        this.imported = new Map(loaded.map((plugin) => [plugin.packageName, plugin]));
        this.listActiveIds = listActiveIds;
    }

    /**
     * Compare the active plugins with `core.plugins`. Imports packages this
     * process has not seen yet, but changes nothing in the plugin host.
     *
     * @returns The change to apply.
     * @throws Error when `config.yml` is not valid YAML.
     */
    async planChange(): Promise<PluginSetChange> {
        const whitelist = new Set(readPluginWhitelist(this.boot.configFile));
        const activeIds = new Set(this.listActiveIds());
        const added: PluginManifest[] = [];
        const removed: PluginManifest[] = [];
        const needsDaemonRestart: PluginRestartReason[] = [];
        const notLoaded: PluginNotLoaded[] = [];

        for (const plugin of this.imported.values()) {
            const { id } = plugin.manifest;
            if (activeIds.has(id) && !plugin.isBundled && !whitelist.has(plugin.packageName)) {
                removed.push(plugin.manifest);
                activeIds.delete(id);
            }
        }
        for (const plugin of this.imported.values()) {
            const isWanted = plugin.isBundled || whitelist.has(plugin.packageName);
            const reason = isWanted ? this.versionChange(plugin) : null;
            if (reason !== null) {
                needsDaemonRestart.push({ pluginId: plugin.manifest.id, reason });
            }
        }
        for (const packageName of whitelist) {
            const known = this.imported.get(packageName);
            if (known !== undefined && activeIds.has(known.manifest.id)) {
                continue;
            }
            if (known !== undefined && this.versionChange(known) !== null) {
                continue; // reported above
            }
            try {
                const plugin = known ?? (await importPlugin(this.boot, packageName, false));
                if (known === undefined) {
                    this.imported.set(packageName, plugin);
                } else {
                    // Uninstalled packages stay in the module cache; don't revive one.
                    installedPluginVersion(this.boot, packageName);
                }
                const { id } = plugin.manifest;
                if (activeIds.has(id)) {
                    notLoaded.push({
                        packageName,
                        message: `its plugin id "${id}" is already used by another plugin`,
                    });
                    continue;
                }
                activeIds.add(id);
                added.push(plugin.manifest);
            } catch (err) {
                notLoaded.push({
                    packageName,
                    message: err instanceof Error ? err.message : String(err),
                });
            }
        }
        return { added, removed, needsDaemonRestart, notLoaded };
    }

    /**
     * Whether the installed version differs from the imported one.
     *
     * @param plugin An imported plugin.
     * @returns Why a restart is needed, or `null` (also when the package is gone).
     */
    private versionChange(plugin: LoadedPlugin): string | null {
        let installed: string;
        try {
            installed = installedPluginVersion(this.boot, plugin.packageName);
        } catch {
            // Not installed any more: no newer code to restart for.
            return null;
        }
        return installed === plugin.version
            ? null
            : `version ${installed} is installed, but this daemon already loaded ${plugin.version}`;
    }
}
