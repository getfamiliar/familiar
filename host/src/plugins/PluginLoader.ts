import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, parse as parsePath } from "node:path";
import { pathToFileURL } from "node:url";
import type { Logger, PluginManifest } from "@getfamiliar/shared";
import { parse } from "yaml";
import type { Bootstrap } from "../Bootstrap.js";

/**
 * The subset of a package.json this loader reads. `familiar.plugin`
 * is the required marker that identifies a package as a Familiar plugin —
 * without it the loader refuses to import the package, so a non-plugin can
 * never execute its module top-level at host boot. `familiar.bundled` marks
 * a first-party plugin as prebundled core; `familiar.bundledPlugins` is the
 * CI-generated list carried by the `familiar` meta-package.
 */
interface FamiliarPackageJson {
    readonly name?: string;
    readonly version?: string;
    readonly familiar?: {
        readonly plugin?: boolean;
        readonly bundled?: boolean;
        readonly bundledPlugins?: readonly string[];
    };
}

/**
 * Read and parse a package.json, returning null when it's missing or
 * malformed (callers log and skip rather than crash the whole host over
 * one bad plugin).
 *
 * @param path Absolute path to the package.json.
 * @returns The parsed manifest, or null on any read/parse failure.
 */
function readPackageJson(path: string): FamiliarPackageJson | null {
    try {
        return JSON.parse(readFileSync(path, "utf8")) as FamiliarPackageJson;
    } catch {
        return null;
    }
}

/**
 * Whether a parsed package.json marks itself as a Familiar plugin. This is
 * the required gate: only packages with `familiar.plugin === true` are ever
 * imported, so a non-plugin package listed in `core.plugins` can't run its
 * module top-level at host boot.
 *
 * @param pkg Parsed package.json, or null when it couldn't be read.
 * @returns True only when the package declares `familiar.plugin`.
 */
export function isFamiliarPlugin(pkg: FamiliarPackageJson | null): boolean {
    return pkg?.familiar?.plugin === true;
}

/**
 * Locate and parse a package's own package.json by name, **without importing
 * the package** (so a hijacking module top-level never runs). Tries the
 * package's `<name>/package.json` subpath first, then falls back to walking
 * up from its resolved main entry to the nearest package.json whose `name`
 * matches — covering packages whose `exports` map hides `./package.json`.
 *
 * @param name Package specifier to inspect.
 * @param req Require function anchored at the resolution root.
 * @returns The parsed package.json, or null when it can't be resolved/read.
 */
export function resolvePluginPackageJson(
    name: string,
    req: NodeRequire,
): FamiliarPackageJson | null {
    try {
        return readPackageJson(req.resolve(`${name}/package.json`));
    } catch {
        // exports map may hide ./package.json — fall through to the walk-up.
    }
    let dir: string;
    try {
        dir = dirname(req.resolve(name));
    } catch {
        return null;
    }
    const { root } = parsePath(dir);
    while (true) {
        const candidate = join(dir, "package.json");
        if (existsSync(candidate)) {
            const pkg = readPackageJson(candidate);
            if (pkg?.name === name) {
                return pkg;
            }
        }
        if (dir === root) {
            return null;
        }
        dir = dirname(dir);
    }
}

/**
 * Discover the prebundled (always-on) plugin package names. In a monorepo
 * checkout (`<homeDir>/plugins/` exists) this reads each workspace
 * plugin's `familiar.bundled` flag directly, so the flag is the live
 * source of truth during development. Once installed, the CI-generated
 * `familiar.bundledPlugins` list on the `@getfamiliar/cli` meta-package is
 * read instead — no first-party name-pattern scan of node_modules.
 *
 * @param boot Bootstrap providing the home dir.
 * @param req Require function anchored at the project, used to locate the meta-package.
 * @param log Logger for diagnostics.
 * @returns Package names of the bundled plugins (possibly empty).
 */
function discoverBundled(boot: Bootstrap, req: NodeRequire, log: Logger): string[] {
    const pluginsDir = join(boot.homeDir, "plugins");
    if (existsSync(pluginsDir)) {
        const out: string[] = [];
        for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
            if (!entry.isDirectory()) {
                continue;
            }
            const pkg = readPackageJson(join(pluginsDir, entry.name, "package.json"));
            if (pkg?.familiar?.bundled === true && pkg.name) {
                out.push(pkg.name);
            }
        }
        return out;
    }
    try {
        const pkg = readPackageJson(req.resolve("@getfamiliar/cli/package.json"));
        return [...(pkg?.familiar?.bundledPlugins ?? [])];
    } catch {
        log.warn(
            "@getfamiliar/cli meta-package not resolvable from the project; no bundled plugins will load",
        );
        return [];
    }
}

/** Config key of the plugin whitelist in `config/config.yml`. */
export const PLUGINS_CONFIG_KEY = "core.plugins";

/**
 * Read the plugin whitelist `core.plugins` from `config/config.yml` — a
 * list of package specifiers. This is the explicit, third-party-friendly
 * surface for optional plugins (any package name, not just
 * `@getfamiliar/*`). A missing file or key → empty list; the linter
 * reports a malformed value, non-string entries are skipped here.
 *
 * @param configFile Absolute path of `config/config.yml`.
 * @returns The listed package specifiers, in file order.
 * @throws Error when the file exists but is not valid YAML.
 */
export function readPluginWhitelist(configFile: string): string[] {
    if (!existsSync(configFile)) {
        return [];
    }
    return pluginWhitelistOf(parse(readFileSync(configFile, "utf8")) as unknown);
}

/**
 * Extract the plugin whitelist `core.plugins` from a parsed config root.
 *
 * @param root Parsed `config.yml` content (any shape).
 * @returns The listed package specifiers; empty when the key is missing or malformed.
 */
export function pluginWhitelistOf(root: unknown): string[] {
    const core = isMapping(root) ? root.core : undefined;
    const list = isMapping(core) ? core.plugins : undefined;
    if (!Array.isArray(list)) {
        return [];
    }
    return list
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
}

/**
 * Whether a parsed YAML value is a mapping.
 *
 * @param value Parsed value.
 * @returns True for a plain object (not an array, not null).
 */
function isMapping(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A listed plugin package that can't be used: not installed, not a plugin, or its import failed. */
export class PluginLoadError extends Error {
    readonly packageName: string;

    /**
     * @param packageName Package specifier.
     * @param message Self-contained message.
     * @param options Standard error options (`cause`).
     */
    constructor(packageName: string, message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = "PluginLoadError";
        this.packageName = packageName;
    }
}

/** One imported plugin package. */
export interface LoadedPlugin {
    /** npm package name, as listed in `core.plugins` or the bundled set. */
    readonly packageName: string;
    /** Version in its package.json when it was imported (empty when it has none). */
    readonly version: string;
    /** Whether it is a prebundled core plugin (always on, not controlled by `core.plugins`). */
    readonly isBundled: boolean;
    /** Its `definePlugin` default export. */
    readonly manifest: PluginManifest;
}

/**
 * Require function anchored at the project's node_modules.
 *
 * @param boot Bootstrap providing the home dir.
 * @returns The require function.
 */
function projectRequire(boot: Bootstrap): NodeRequire {
    return createRequire(pathToFileURL(join(boot.homeDir, "package.json")));
}

/**
 * Locate an installed plugin package without importing it. Resolution is
 * anchored at the project's node_modules; on failure it falls back to the
 * host package's own node_modules (covers a global `npm i -g familiar`
 * install).
 *
 * @param name Package specifier.
 * @param req Require anchored at the project.
 * @returns Entry file and version.
 * @throws {PluginLoadError} When it is not installed or not a Familiar plugin.
 */
function locatePlugin(
    name: string,
    req: NodeRequire,
): { readonly entryFile: string; readonly version: string } {
    let entryFile: string;
    let anchoredReq = req;
    try {
        entryFile = req.resolve(name);
    } catch {
        try {
            anchoredReq = createRequire(import.meta.url);
            entryFile = anchoredReq.resolve(name);
        } catch (err) {
            throw new PluginLoadError(name, `plugin "${name}" is listed but not installed`, {
                cause: err,
            });
        }
    }
    const pkg = resolvePluginPackageJson(name, anchoredReq);
    if (!isFamiliarPlugin(pkg)) {
        throw new PluginLoadError(
            name,
            `plugin "${name}" is not a Familiar plugin (missing \`familiar.plugin\` in its package.json)`,
        );
    }
    return { entryFile, version: pkg?.version ?? "" };
}

/**
 * Version of an installed plugin package, read from disk without importing it.
 *
 * @param boot Bootstrap providing the home dir.
 * @param name Package specifier.
 * @returns The version (empty when its package.json has none).
 * @throws {PluginLoadError} When it is not installed or not a Familiar plugin.
 */
export function installedPluginVersion(boot: Bootstrap, name: string): string {
    return locatePlugin(name, projectRequire(boot)).version;
}

/**
 * Resolve and import one plugin by package specifier.
 *
 * @param boot Bootstrap providing the home dir.
 * @param name Package specifier to import.
 * @param isBundled Whether it belongs to the prebundled core set.
 * @returns The imported plugin.
 * @throws {PluginLoadError} When it can't be found, isn't a plugin, or its import fails.
 */
export async function importPlugin(
    boot: Bootstrap,
    name: string,
    isBundled: boolean,
): Promise<LoadedPlugin> {
    const { entryFile, version } = locatePlugin(name, projectRequire(boot));
    let mod: { default?: PluginManifest };
    try {
        mod = (await import(pathToFileURL(entryFile).href)) as { default?: PluginManifest };
    } catch (err) {
        const cause = err instanceof Error ? err.message : String(err);
        throw new PluginLoadError(name, `failed to load plugin "${name}": ${cause}`, {
            cause: err,
        });
    }
    if (!mod.default || typeof mod.default.id !== "string") {
        throw new PluginLoadError(
            name,
            `plugin "${name}" has no valid definePlugin() default export`,
        );
    }
    return { packageName: name, version, isBundled, manifest: mod.default };
}

/** The two name sources feeding the active plugin set. */
export interface PluginSources {
    /** Prebundled core plugin package names (always on). */
    readonly bundled: string[];
    /** Optional/third-party package names from the `core.plugins` whitelist. */
    readonly whitelisted: string[];
}

/**
 * Collect the plugin package names from both sources without importing
 * them — the prebundled core set ({@link discoverBundled}) and the
 * `core.plugins` whitelist ({@link readPluginWhitelist}). Used by
 * {@link loadPlugins} and by `familiar plugins list`.
 *
 * @param boot Bootstrap providing the home dir.
 * @param log Logger for diagnostics.
 * @returns The bundled and whitelisted package names.
 */
export function pluginSources(boot: Bootstrap, log: Logger): PluginSources {
    return {
        bundled: discoverBundled(boot, projectRequire(boot), log),
        whitelisted: readPluginWhitelist(boot.configFile),
    };
}

/**
 * Load the active plugins for this project. The active set is the union
 * of the prebundled core plugins ({@link discoverBundled}) and the
 * `core.plugins` whitelist ({@link readPluginWhitelist}), resolved and
 * imported from the project's node_modules and deduped by manifest id.
 *
 * Replaces the former static `Registry.ts` array: plugin-ness is no
 * longer a compile-time import list but a runtime union of an explicit
 * per-plugin `familiar.bundled` flag and a user-editable whitelist, so
 * third-party plugins are first-class.
 *
 * @param boot Bootstrap providing the home dir and asset root.
 * @param log Logger for load diagnostics.
 * @returns The loaded plugins, in load order.
 */
export async function loadPlugins(boot: Bootstrap, log: Logger): Promise<LoadedPlugin[]> {
    const { bundled, whitelisted } = pluginSources(boot, log);
    const names = [...new Set([...bundled, ...whitelisted])];
    const out: LoadedPlugin[] = [];
    const seenIds = new Set<string>();
    for (const name of names) {
        let loaded: LoadedPlugin;
        try {
            loaded = await importPlugin(boot, name, bundled.includes(name));
        } catch (err) {
            log.warn(`${err instanceof Error ? err.message : String(err)} — skipping`);
            continue;
        }
        const { id } = loaded.manifest;
        if (seenIds.has(id)) {
            log.warn(`duplicate plugin id "${id}" from "${name}" — ignored`);
            continue;
        }
        seenIds.add(id);
        out.push(loaded);
    }
    log.debug(
        `loaded ${out.length} plugin(s): ${out.map((p) => p.manifest.id).join(", ") || "none"}`,
    );
    return out;
}
