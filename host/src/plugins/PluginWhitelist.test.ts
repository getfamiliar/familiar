import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { pluginWhitelistOf, readPluginWhitelist } from "./PluginLoader.js";

let scratch: string;

beforeEach(() => {
    scratch = mkdtempSync(path.join(tmpdir(), "familiar-plugin-whitelist-"));
});

afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
});

describe("readPluginWhitelist", () => {
    it("reads core.plugins in file order", () => {
        const configFile = path.join(scratch, "config.yml");
        writeFileSync(
            configFile,
            'core:\n  plugins:\n    - "@getfamiliar/plugin-ms365"\n    - " @acme/familiar-jira "\n',
        );
        assert.deepEqual(readPluginWhitelist(configFile), [
            "@getfamiliar/plugin-ms365",
            "@acme/familiar-jira",
        ]);
    });

    it("returns an empty list for a missing file or key", () => {
        const configFile = path.join(scratch, "config.yml");
        assert.deepEqual(readPluginWhitelist(configFile), []);
        writeFileSync(configFile, "core:\n  defaultChatChannel: cli\n");
        assert.deepEqual(readPluginWhitelist(configFile), []);
    });

    it("skips malformed values and entries", () => {
        assert.deepEqual(pluginWhitelistOf({ core: { plugins: "foo" } }), []);
        assert.deepEqual(pluginWhitelistOf({ core: { plugins: ["a", 42, ""] } }), ["a"]);
        assert.deepEqual(pluginWhitelistOf(null), []);
    });
});
