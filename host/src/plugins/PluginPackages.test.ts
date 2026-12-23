import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Logger } from "@getfamiliar/shared";
import { type Bootstrap, bootstrap } from "../Bootstrap.js";
import { type LoadedPlugin, loadPlugins } from "./PluginLoader.js";
import { PluginPackages, type PluginSetChange } from "./PluginPackages.js";

const silentLog = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child: () => silentLog,
} as unknown as Logger;

let homeDir: string;
let boot: Bootstrap;
let activeIds: string[];

/**
 * Install a plugin package into the test home's node_modules.
 *
 * @param name Package name.
 * @param options Version, plugin id and module source overrides.
 */
function install(
    name: string,
    options: { version?: string; id?: string; source?: string } = {},
): void {
    const dir = path.join(homeDir, "node_modules", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({
            name,
            version: options.version ?? "1.0.0",
            type: "module",
            main: "index.js",
            familiar: { plugin: true },
        }),
    );
    writeFileSync(
        path.join(dir, "index.js"),
        options.source ?? `export default { id: "${options.id ?? name}" };`,
    );
}

/** @param names The new `core.plugins`. */
function whitelist(...names: string[]): void {
    mkdirSync(path.dirname(boot.configFile), { recursive: true });
    writeFileSync(boot.configFile, JSON.stringify({ core: { plugins: names } }));
}

/** @returns The ids in a change, for compact assertions. */
function summary(change: PluginSetChange) {
    return {
        added: change.added.map((plugin) => plugin.id),
        removed: change.removed.map((plugin) => plugin.id),
        restart: change.needsDaemonRestart.map((entry) => entry.pluginId),
        notLoaded: change.notLoaded.map((entry) => entry.packageName),
    };
}

/** Plan a change and pretend the plugin host applied it. */
async function planAndApply(packages: PluginPackages) {
    const result = summary(await packages.planChange());
    activeIds = [...activeIds.filter((id) => !result.removed.includes(id)), ...result.added];
    return result;
}

const NOTHING = { added: [], removed: [], restart: [], notLoaded: [] };

beforeEach(() => {
    homeDir = mkdtempSync(path.join(tmpdir(), "familiar-plugin-packages-"));
    process.env.FAMILIAR_HOME = homeDir;
    boot = bootstrap();
    writeFileSync(path.join(homeDir, "package.json"), '{"name":"home"}');
    activeIds = [];
});

afterEach(() => {
    delete process.env.FAMILIAR_HOME;
    rmSync(homeDir, { recursive: true, force: true });
});

/** Packages as after a daemon start with the current whitelist. */
async function booted(): Promise<PluginPackages> {
    const loaded = await loadPlugins(boot, silentLog);
    activeIds = loaded.map((plugin) => plugin.manifest.id);
    return new PluginPackages(boot, loaded, () => activeIds);
}

describe("PluginPackages.planChange", () => {
    it("adds, removes and re-adds a package installed after the start", async () => {
        whitelist();
        const packages = await booted();
        install("late");
        whitelist("late");
        assert.deepEqual(await planAndApply(packages), { ...NOTHING, added: ["late"] });
        assert.deepEqual(await planAndApply(packages), NOTHING);
        whitelist();
        assert.deepEqual(await planAndApply(packages), { ...NOTHING, removed: ["late"] });
        whitelist("late");
        assert.deepEqual(await planAndApply(packages), { ...NOTHING, added: ["late"] });
    });

    it("asks for a daemon restart when another version is installed", async () => {
        install("tool");
        whitelist("tool");
        const packages = await booted();
        install("tool", { version: "2.0.0" });
        assert.deepEqual(await planAndApply(packages), { ...NOTHING, restart: ["tool"] });
        whitelist();
        assert.deepEqual(await planAndApply(packages), { ...NOTHING, removed: ["tool"] });
        whitelist("tool");
        assert.deepEqual(await planAndApply(packages), { ...NOTHING, restart: ["tool"] });
    });

    it("reports packages that can't be loaded and still adds the others", async () => {
        whitelist();
        const packages = await booted();
        install("throws", { source: 'throw new Error("boom");' });
        install("good");
        install("twin", { id: "good" });
        whitelist("missing", "throws", "good", "twin");
        const change = await packages.planChange();
        assert.deepEqual(summary(change), {
            ...NOTHING,
            added: ["good"],
            notLoaded: ["missing", "throws", "twin"],
        });
        assert.match(change.notLoaded[1]?.message ?? "", /boom/);
    });

    it("does not revive a package that is listed but uninstalled", async () => {
        install("gone");
        whitelist("gone");
        const packages = await booted();
        whitelist();
        await planAndApply(packages);
        rmSync(path.join(homeDir, "node_modules", "gone"), { recursive: true });
        whitelist("gone");
        assert.deepEqual(await planAndApply(packages), { ...NOTHING, notLoaded: ["gone"] });
    });

    it("never removes a bundled plugin", async () => {
        whitelist();
        const bundled: LoadedPlugin = {
            packageName: "core-chat",
            version: "1.0.0",
            isBundled: true,
            manifest: { id: "core-chat" },
        };
        activeIds = ["core-chat"];
        const packages = new PluginPackages(boot, [bundled], () => activeIds);
        assert.deepEqual(await planAndApply(packages), NOTHING);
    });
});
