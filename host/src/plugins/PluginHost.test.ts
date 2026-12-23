import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type {
    ConfigService,
    Logger,
    PluginManifest,
    PluginTool,
    PluginToolCallContext,
} from "@getfamiliar/shared";
import { defineCommand, runCommand } from "citty";
import { type Bootstrap, bootstrap } from "../Bootstrap.js";
import { McpRegistry } from "../mcp/McpRegistry.js";
import { PluginHost } from "./PluginHost.js";
import { PluginToolsRegistry } from "./ToolsRegistry.js";

/** Logger stub that records error/warn lines so tests can assert on them. */
function recordingLog(lines: string[]): Logger {
    const log = {
        debug: () => {},
        info: () => {},
        warn: (...args: unknown[]) => lines.push(String(args.at(-1))),
        error: (...args: unknown[]) => lines.push(String(args.at(-1))),
        child: () => log,
    };
    return log as unknown as Logger;
}

/** Config stub: every lookup returns the caller's default (or throws when none). */
const defaultsOnlyConfig = new Proxy(
    {},
    {
        get: (_target, prop) => {
            if (prop === "set") {
                return async () => {};
            }
            return (key: string, ...rest: unknown[]) => {
                if (rest.length === 0) {
                    throw new Error(`config key "${key}" not set in test`);
                }
                return rest[0];
            };
        },
    },
) as ConfigService;

/** A trivial tool whose `execute` resolves with `"ok"`. */
function okTool(name: string): PluginTool {
    return {
        name,
        description: `${name} test tool`,
        inputSchema: { type: "object" },
        execute: async () => "ok",
    };
}

let homeDir: string;
let boot: Bootstrap;
let lines: string[];

beforeEach(() => {
    homeDir = mkdtempSync(path.join(tmpdir(), "familiar-pluginhost-"));
    process.env.FAMILIAR_HOME = homeDir;
    boot = bootstrap();
    lines = [];
});

afterEach(() => {
    delete process.env.FAMILIAR_HOME;
    rmSync(homeDir, { recursive: true, force: true });
});

/**
 * Build a daemon-mode {@link PluginHost} (tools registry wired) for the
 * given fake plugins.
 */
function buildHost(plugins: PluginManifest[]): { host: PluginHost; registry: PluginToolsRegistry } {
    const log = recordingLog(lines);
    const mcpRegistry = new McpRegistry(boot.mcpConfigFile, log);
    const host = new PluginHost(boot, log, plugins, defaultsOnlyConfig, mcpRegistry);
    const registry = new PluginToolsRegistry(mcpRegistry, log);
    host.setToolsRegistry(registry);
    return { host, registry };
}

describe("PluginHost plugin failure isolation", () => {
    it("keeps booting when a plugin's start throws, and its tools fail on call", async () => {
        let healthyStarted = false;
        const { host, registry } = buildHost([
            {
                id: "tesla",
                host: {
                    start: async () => {
                        throw new Error("EACCES: permission denied");
                    },
                    tools: () => [okTool("status")],
                },
            } as unknown as PluginManifest,
            {
                id: "healthy",
                host: {
                    start: async () => {
                        healthyStarted = true;
                    },
                    tools: () => [okTool("ping")],
                },
            } as unknown as PluginManifest,
        ]);

        host.prepareAll();
        await host.startDaemons();

        assert.equal(healthyStarted, true);
        assert.equal(
            await registry.get("healthy_ping")?.execute({}, {} as PluginToolCallContext),
            "ok",
        );
        const teslaTool = registry.get("tesla_status");
        assert.ok(teslaTool, "the disabled plugin's tool stays registered");
        await assert.rejects(
            teslaTool.execute({}, {} as PluginToolCallContext),
            /plugin "tesla" failed in start \(EACCES: permission denied\)/,
        );
        assert.ok(lines.some((l) => l.includes('plugin "tesla" failed in start')));
        assert.ok(lines.some((l) => l.includes("1 plugin disabled: tesla (start: EACCES")));
    });

    it("never starts or stops a plugin whose prepare threw", async () => {
        let started = false;
        let stopped = false;
        const { host } = buildHost([
            {
                id: "broken",
                host: {
                    prepare: () => {
                        throw new Error("bad config");
                    },
                    start: async () => {
                        started = true;
                    },
                    stop: async () => {
                        stopped = true;
                    },
                },
            } as unknown as PluginManifest,
        ]);

        host.prepareAll();
        await host.startDaemons();
        await host.close();

        assert.equal(started, false);
        assert.equal(stopped, false);
        assert.ok(lines.some((l) => l.includes('plugin "broken" failed in prepare: bad config')));
    });

    it("keeps running a started plugin whose tools() throws, and still stops it", async () => {
        let stopped = false;
        const { host, registry } = buildHost([
            {
                id: "toolless",
                host: {
                    start: async () => {},
                    stop: async () => {
                        stopped = true;
                    },
                    tools: () => {
                        throw new Error("schema bug");
                    },
                },
            } as unknown as PluginManifest,
        ]);

        host.prepareAll();
        await host.startDaemons();
        await host.close();

        assert.equal(
            registry.list().some((t) => t.pluginId === "toolless"),
            false,
        );
        assert.equal(stopped, true);
        assert.ok(lines.some((l) => l.includes('plugin "toolless" failed in tools: schema bug')));
    });
});

describe("PluginHost.buildSubCommands", () => {
    /**
     * A plugin with a nested command `<id> mail probe` that records
     * whether every plugin was prepared when it ran.
     */
    function nestedCommandPlugin(id: string, prepare: () => void, seen: boolean[]): PluginManifest {
        let isPrepared = false;
        return {
            id,
            host: {
                prepare: () => {
                    prepare();
                    isPrepared = true;
                },
                commands: () => [
                    defineCommand({
                        meta: { name: "mail" },
                        subCommands: {
                            probe: defineCommand({
                                meta: { name: "probe" },
                                run: () => {
                                    seen.push(isPrepared);
                                },
                            }),
                        },
                    }),
                ],
            },
        } as unknown as PluginManifest;
    }

    it("prepares the plugins before a nested subcommand runs", async () => {
        const seen: boolean[] = [];
        const { host } = buildHost([nestedCommandPlugin("demo", () => {}, seen)]);
        const root = host.buildSubCommands().demo;
        assert.ok(root);

        await runCommand(root, { rawArgs: ["mail", "probe"] });

        assert.deepEqual(seen, [true]);
    });

    it("fails a nested subcommand with the error of its plugin's prepare", async () => {
        const seen: boolean[] = [];
        const { host } = buildHost([
            nestedCommandPlugin(
                "broken",
                () => {
                    throw new Error("bad config");
                },
                seen,
            ),
        ]);
        const root = host.buildSubCommands().broken;
        assert.ok(root);

        await assert.rejects(runCommand(root, { rawArgs: ["mail", "probe"] }), /bad config/);
        assert.deepEqual(seen, []);
    });
});

describe("PluginHost.listEmittedEvents", () => {
    it("collects topics in registration order, skipping throwing hooks, failed plugins and bad topics", () => {
        const { host } = buildHost([
            {
                id: "first",
                host: {
                    getEmittedEvents: () => [
                        { topic: "mail:new:first", description: "new mail" },
                        { topic: "not a topic", description: "bad" },
                    ],
                },
            },
            {
                id: "throws",
                host: {
                    getEmittedEvents: () => {
                        throw new Error("boom");
                    },
                },
            },
            {
                id: "broken",
                host: {
                    prepare: () => {
                        throw new Error("bad config");
                    },
                    getEmittedEvents: () => [{ topic: "chat:broken", description: "never listed" }],
                },
            },
            {
                id: "second",
                host: { getEmittedEvents: () => [{ topic: "chat:second", description: "chat" }] },
            },
        ] as unknown as PluginManifest[]);

        const topics = host.listEmittedEvents();

        assert.deepEqual(topics, [
            { pluginId: "first", topic: "mail:new:first", description: "new mail" },
            { pluginId: "second", topic: "chat:second", description: "chat" },
        ]);
        assert.ok(lines.some((l) => l.includes('invalid event topic "not a topic"')));
        assert.ok(lines.some((l) => l.includes('plugin "throws" getEmittedEvents threw: boom')));
    });
});

describe("PluginHost.reloadPluginsForChanges", () => {
    it("restarts only plugins whose own group or declared foreign key changed", async () => {
        const events: string[] = [];
        const plugin = (id: string, extra: Record<string, unknown> = {}) =>
            ({
                id,
                host: {
                    prepare: () => events.push(`${id}:prepare`),
                    start: async () => {
                        events.push(`${id}:start`);
                    },
                    stop: async () => {
                        events.push(`${id}:stop`);
                    },
                    tools: () => [okTool("ping")],
                    ...extra,
                },
            }) as unknown as PluginManifest;
        const { host, registry } = buildHost([
            plugin("telegram"),
            plugin("whisper", { restartOnConfigChange: ["inference.apiKeys.openai"] }),
            plugin("untouched"),
        ]);
        host.prepareAll();
        await host.startDaemons();
        events.length = 0;

        const report = await host.reloadPluginsForChanges([
            "telegram.botToken",
            "inference.apiKeys.openai",
            "mail.allowSend",
        ]);

        assert.deepEqual(report, {
            restarted: ["telegram", "whisper"],
            failed: [],
            needsDaemonRestart: [],
        });
        assert.deepEqual(events, [
            "telegram:stop",
            "telegram:prepare",
            "telegram:start",
            "whisper:stop",
            "whisper:prepare",
            "whisper:start",
        ]);
        assert.ok(registry.get("telegram_ping"), "tools re-registered after the restart");
        assert.ok(registry.get("untouched_ping"));
    });

    it("starts a plugin that failed at boot once its config is fixed", async () => {
        let isConfigured = false;
        const { host, registry } = buildHost([
            {
                id: "telegram",
                host: {
                    start: async () => {
                        if (!isConfigured) {
                            throw new Error("telegram.botToken missing");
                        }
                    },
                    stop: async () => {},
                    tools: () => [okTool("send")],
                },
            } as unknown as PluginManifest,
        ]);
        host.prepareAll();
        await host.startDaemons();
        await assert.rejects(
            registry.get("telegram_send")?.execute({}, {} as PluginToolCallContext) ??
                Promise.resolve(),
        );

        isConfigured = true;
        const report = await host.reloadPluginsForChanges(["telegram.botToken"]);
        assert.deepEqual(report.restarted, ["telegram"]);
        assert.equal(
            await registry.get("telegram_send")?.execute({}, {} as PluginToolCallContext),
            "ok",
        );
    });

    it("reports a running plugin without a stop hook instead of starting it twice", async () => {
        let starts = 0;
        const { host } = buildHost([
            {
                id: "legacy",
                host: {
                    start: async () => {
                        starts++;
                    },
                },
            } as unknown as PluginManifest,
        ]);
        host.prepareAll();
        await host.startDaemons();
        const report = await host.reloadPluginsForChanges(["legacy.x"]);
        assert.deepEqual(
            report.needsDaemonRestart.map((entry) => entry.pluginId),
            ["legacy"],
        );
        assert.equal(starts, 1);
    });

    it("only prepares again during boot, so the boot starts the plugin once", async () => {
        const events: string[] = [];
        const { host } = buildHost([
            {
                id: "telegram",
                host: {
                    prepare: () => events.push("prepare"),
                    start: async () => {
                        events.push("start");
                    },
                    stop: async () => {
                        events.push("stop");
                    },
                    secrets: ["telegram/*"],
                },
            } as unknown as PluginManifest,
        ]);
        host.prepareAll();
        events.length = 0;

        const report = await host.reloadPluginsForChanges([], ["telegram/bot-token"]);
        await host.startDaemons();

        assert.deepEqual(report.restarted, ["telegram"]);
        assert.deepEqual(events, ["prepare", "start"]);
    });

    it("lets a reload arriving mid-boot wait for the boot's starts", async () => {
        const events: string[] = [];
        let releaseStart: () => void = () => {};
        const { host } = buildHost([
            {
                id: "telegram",
                host: {
                    start: async () => {
                        events.push("start");
                        if (events.length === 1) {
                            await new Promise<void>((resolve) => {
                                releaseStart = resolve;
                            });
                        }
                    },
                    stop: async () => {
                        events.push("stop");
                    },
                },
            } as unknown as PluginManifest,
        ]);
        host.prepareAll();
        const boot = host.startDaemons();
        await new Promise((resolve) => setImmediate(resolve));
        const reload = host.reloadPluginsForChanges(["telegram.authorizedUserId"]);
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(events, ["start"], "the reload must not interleave with the boot start");

        releaseStart();
        await boot;
        await reload;
        assert.deepEqual(events, ["start", "stop", "start"]);
    });

    it("restarts nothing after close", async () => {
        let starts = 0;
        const { host } = buildHost([
            {
                id: "telegram",
                host: {
                    start: async () => {
                        starts++;
                    },
                    stop: async () => {},
                },
            } as unknown as PluginManifest,
        ]);
        host.prepareAll();
        await host.startDaemons();
        await host.close();
        const report = await host.reloadPluginsForChanges(["telegram.x"]);
        assert.deepEqual(report.restarted, []);
        assert.equal(starts, 1);
    });

    it("records a restart whose start throws as failed", async () => {
        let shouldFail = false;
        const { host } = buildHost([
            {
                id: "flaky",
                host: {
                    start: async () => {
                        if (shouldFail) {
                            throw new Error("boom");
                        }
                    },
                    stop: async () => {},
                },
            } as unknown as PluginManifest,
        ]);
        host.prepareAll();
        await host.startDaemons();
        shouldFail = true;
        const report = await host.reloadPluginsForChanges(["flaky"]);
        assert.deepEqual(report.failed, [{ pluginId: "flaky", message: "start: boom" }]);
    });
});

describe("PluginHost plugins added and removed at runtime", () => {
    /** Plugin that records its lifecycle calls. */
    function recordingPlugin(id: string, calls: string[], hooks: object = {}): PluginManifest {
        return {
            id,
            host: {
                prepare: () => calls.push(`${id}:prepare`),
                start: async () => {
                    calls.push(`${id}:start`);
                },
                stop: async () => {
                    calls.push(`${id}:stop`);
                },
                tools: () => [okTool("ping")],
                ...hooks,
            },
        } as unknown as PluginManifest;
    }

    it("starts an added plugin once, without stopping it first", async () => {
        const calls: string[] = [];
        const { host, registry } = buildHost([recordingPlugin("old", calls)]);
        host.prepareAll();
        await host.startDaemons();
        calls.length = 0;

        await host.addPlugins([recordingPlugin("fresh", calls)]);
        assert.deepEqual(calls, [], "adding runs no hook");
        // The same reload also sees its new config group: must not start it twice.
        const reload = await host.reloadPluginsForChanges(["fresh.key"]);
        assert.deepEqual(reload.restarted, []);
        assert.deepEqual(await host.startAddedPlugins(), { started: ["fresh"], failed: [] });
        await host.startAddedPlugins();

        assert.deepEqual(calls, ["fresh:prepare", "fresh:start"]);
        assert.ok(registry.hasPlugin("fresh"));
        await host.close();
        assert.deepEqual(calls.slice(2), ["fresh:stop", "old:stop"]);
    });

    it("lets the boot start a plugin added before it", async () => {
        const calls: string[] = [];
        const { host } = buildHost([]);
        host.prepareAll();
        await host.addPlugins([recordingPlugin("fresh", calls)]);
        assert.deepEqual(await host.startAddedPlugins(), { started: [], failed: [] });
        await host.startDaemons();
        await host.startAddedPlugins();
        assert.deepEqual(calls, ["fresh:prepare", "fresh:start"]);
        await host.close();
    });

    it("reports an added plugin whose start throws and keeps the others", async () => {
        const calls: string[] = [];
        const { host } = buildHost([]);
        await host.startDaemons();
        await host.addPlugins([
            recordingPlugin("broken", calls, {
                start: async () => {
                    throw new Error("no token");
                },
            }),
            recordingPlugin("fine", calls),
        ]);
        assert.deepEqual(await host.startAddedPlugins(), {
            started: ["fine"],
            failed: [{ pluginId: "broken", message: "start: no token" }],
        });
        await host.close();
        assert.ok(!calls.includes("broken:stop"));
    });

    it("removes a plugin with its tools, and can add it again", async () => {
        const calls: string[] = [];
        const plugin = recordingPlugin("tesla", calls);
        const { host, registry } = buildHost([plugin]);
        host.prepareAll();
        await host.startDaemons();

        assert.equal(await host.removePlugin("tesla"), null);
        assert.ok(!registry.hasPlugin("tesla"));
        assert.deepEqual(host.activePlugins, []);

        await host.addPlugins([plugin]);
        await host.startAddedPlugins();
        assert.ok(registry.hasPlugin("tesla"));
        assert.deepEqual(calls, [
            "tesla:prepare",
            "tesla:start",
            "tesla:stop",
            "tesla:prepare",
            "tesla:start",
        ]);
        await host.close();
    });

    it("keeps a running plugin without a stop hook", async () => {
        const { host } = buildHost([recordingPlugin("legacy", [], { stop: undefined })]);
        await host.startDaemons();
        assert.equal((await host.removePlugin("legacy"))?.pluginId, "legacy");
        assert.equal(host.activePlugins.length, 1);
        await host.close();
    });
});
