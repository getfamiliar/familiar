import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { lintConfigFile } from "./ConfigLinter.js";

/** Per-test scratch directory; kept tiny to keep tests fast. */
let scratch: string;

beforeEach(() => {
    scratch = mkdtempSync(path.join(tmpdir(), "familiar-config-lint-"));
});

afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
});

function write(content: string): string {
    const filePath = path.join(scratch, "config.yml");
    writeFileSync(filePath, content, "utf-8");
    return filePath;
}

describe("ConfigLinter — happy path", () => {
    it("accepts a minimal valid config with a native provider", () => {
        const file = write(`
core:
  postgresPassword: secret
  defaultChatChannel: cli
inference:
  defaultProvider: openai
  defaultModel: gpt-5
`);
        const result = lintConfigFile(file);
        assert.equal(result.ok, true, `unexpected errors: ${JSON.stringify(result.errors)}`);
        assert.deepEqual(result.errors, []);
    });

    it("reports credentials that moved to the secret store, naming the command", () => {
        const file = write(`
core:
  postgresPassword: secret
  defaultChatChannel: cli
  bastionToken: ${"a".repeat(32)}
inference:
  defaultProvider: featherless
  defaultModel: zai-org/GLM-5.1
  apiKeys:
    featherless: REAL_KEY
webserver:
  auth:
    users: [me@example.com]
    trustedProxies:
      authelia:
        userHeader: Remote-User
        secret: ${"s".repeat(32)}
`);
        const result = lintConfigFile(file);
        assert.equal(result.ok, false);
        assert.ok(
            result.errors.some((e) =>
                e.includes("familiar secrets set inference/keys/featherless"),
            ),
        );
        assert.ok(
            result.errors.some((e) => e.startsWith("core.bastionToken is no longer supported")),
        );
        assert.ok(
            result.errors.some((e) =>
                e.includes("familiar secrets set webserver/trusted-proxies/authelia"),
            ),
        );
    });
});

describe("ConfigLinter — failure modes", () => {
    it("flags a missing file with a copy-the-example hint", () => {
        const result = lintConfigFile(path.join(scratch, "nope.yml"));
        assert.equal(result.ok, false);
        assert.match(result.errors[0] ?? "", /Config file not found/);
        assert.match(result.errors[0] ?? "", /config\.example\.yml/);
    });

    it("flags malformed YAML", () => {
        const file = write("core: [::: broken");
        const result = lintConfigFile(file);
        assert.equal(result.ok, false);
        assert.match(result.errors[0] ?? "", /YAML parse error/);
    });

    it("flags a YAML root that isn't a mapping", () => {
        const file = write("- one\n- two\n");
        const result = lintConfigFile(file);
        assert.equal(result.ok, false);
        assert.match(result.errors[0] ?? "", /must be a YAML mapping/);
    });

    it("collects every missing required key in a single pass", () => {
        const file = write("inference: {}\n");
        const result = lintConfigFile(file);
        assert.equal(result.ok, false);
        // At minimum: core.postgresPassword, core.defaultChatChannel,
        // inference.defaultProvider, inference.defaultModel are all missing.
        assert.equal(result.errors.length >= 3, true);
        assert.ok(
            result.errors.some((e) => e.includes("core.postgresPassword")),
            `expected an error for core.postgresPassword in: ${JSON.stringify(result.errors)}`,
        );
    });

    it("warns (not errors) when llmDebugRetentionDays is malformed", () => {
        const file = write(`
core:
  postgresPassword: secret
  defaultChatChannel: cli
inference:
  defaultProvider: openai
  defaultModel: gpt-5
  llmDebugRetentionDays: -1
`);
        const result = lintConfigFile(file);
        assert.equal(result.ok, true, `unexpected errors: ${JSON.stringify(result.errors)}`);
        assert.equal(
            result.warnings.some((w) => w.includes("llmDebugRetentionDays")),
            true,
        );
    });

    it("warns (not errors) when logRetentionDays is malformed", () => {
        const file = write(`
core:
  postgresPassword: secret
  defaultChatChannel: cli
  logRetentionDays: -3
inference:
  defaultProvider: openai
  defaultModel: gpt-5
`);
        const result = lintConfigFile(file);
        assert.equal(result.ok, true, `unexpected errors: ${JSON.stringify(result.errors)}`);
        assert.equal(
            result.warnings.some((w) => w.includes("logRetentionDays")),
            true,
        );
    });

    it("warns (not errors) on an unrecognised IANA timezone", () => {
        const file = write(`
core:
  postgresPassword: secret
  defaultChatChannel: cli
  timezone: Europe/Berln
inference:
  defaultProvider: openai
  defaultModel: gpt-5
`);
        const result = lintConfigFile(file);
        assert.equal(result.ok, true, `unexpected errors: ${JSON.stringify(result.errors)}`);
        assert.ok(
            result.warnings.some((w) => w.includes("core.timezone") && w.includes("Europe/Berln")),
            `expected a timezone warning in: ${JSON.stringify(result.warnings)}`,
        );
    });

    it("accepts a valid IANA timezone without warning", () => {
        const file = write(`
core:
  postgresPassword: secret
  defaultChatChannel: cli
  timezone: Europe/Berlin
inference:
  defaultProvider: openai
  defaultModel: gpt-5
`);
        const result = lintConfigFile(file);
        assert.equal(result.ok, true);
        assert.equal(
            result.warnings.some((w) => w.includes("core.timezone")),
            false,
            `unexpected timezone warning in: ${JSON.stringify(result.warnings)}`,
        );
    });

    it("accepts core.writablePaths as a bare string or a string list", () => {
        for (const value of ['"wiki/**"', '["wiki/**", "scratchpad/*.md"]']) {
            const file = write(`
core:
  postgresPassword: secret
  defaultChatChannel: cli
  writablePaths: ${value}
inference:
  defaultProvider: openai
  defaultModel: gpt-5
`);
            const result = lintConfigFile(file);
            assert.equal(result.ok, true);
            assert.equal(
                result.warnings.some((w) => w.includes("core.writablePaths")),
                false,
                `unexpected writablePaths warning for ${value}: ${JSON.stringify(result.warnings)}`,
            );
        }
    });

    it("warns (not errors) on a malformed core.writablePaths", () => {
        const file = write(`
core:
  postgresPassword: secret
  defaultChatChannel: cli
  writablePaths: 42
inference:
  defaultProvider: openai
  defaultModel: gpt-5
`);
        const result = lintConfigFile(file);
        assert.equal(result.ok, true, "malformed writablePaths must not block boot");
        assert.equal(
            result.warnings.some((w) => w.includes("core.writablePaths")),
            true,
            `expected a writablePaths warning in: ${JSON.stringify(result.warnings)}`,
        );
    });

    it("errors on a python.packages entry with whitespace or shell metacharacters", () => {
        const file = write(`
core:
  postgresPassword: secret
  defaultChatChannel: cli
inference:
  defaultProvider: openai
  defaultModel: gpt-5
python:
  packages:
    - numpy
    - "evil; rm -rf /"
`);
        const result = lintConfigFile(file);
        assert.equal(result.ok, false);
        assert.ok(
            result.errors.some(
                (e) => e.includes("python.packages") && e.includes("valid pip requirement"),
            ),
            `expected a python.packages error in: ${JSON.stringify(result.errors)}`,
        );
    });

    it("accepts a clean python.packages list", () => {
        const file = write(`
core:
  postgresPassword: secret
  defaultChatChannel: cli
inference:
  defaultProvider: openai
  defaultModel: gpt-5
python:
  packages:
    - numpy
    - "pandas>=2,<3"
    - python-docx
`);
        const result = lintConfigFile(file);
        assert.equal(result.ok, true, `unexpected errors: ${JSON.stringify(result.errors)}`);
        assert.equal(
            result.errors.some((e) => e.includes("python.packages")),
            false,
        );
    });
});

describe("ConfigLinter — inference.aliases", () => {
    /**
     * Build a minimal valid config with the given YAML spliced in under
     * `inference:` (indented two spaces by the caller).
     */
    function withInference(extra: string): string {
        return write(`
core:
  postgresPassword: secret
  defaultChatChannel: cli
inference:
  defaultProvider: featherless
  defaultModel: workhorse
${extra}
`);
    }

    it("accepts a valid alias map", () => {
        const result = lintConfigFile(
            withInference(`  aliases:
    fast: deepseek/deepseek-v4-flash
    workhorse: zai-org/GLM-5.1
    big-one: openai/gpt-5`),
        );
        assert.equal(result.ok, true, `unexpected errors: ${JSON.stringify(result.errors)}`);
    });

    it("rejects a non-mapping aliases value", () => {
        const result = lintConfigFile(withInference("  aliases: [fast]"));
        assert.equal(result.ok, false);
        assert.ok(result.errors.some((e) => e.includes("inference.aliases must be a mapping")));
    });

    it("rejects an empty alias value", () => {
        const result = lintConfigFile(withInference(`  aliases:\n    fast: ""`));
        assert.equal(result.ok, false);
        assert.ok(result.errors.some((e) => e.includes("inference.aliases.fast")));
    });

    it("rejects an alias name containing a slash", () => {
        const result = lintConfigFile(withInference(`  aliases:\n    "a/b": zai-org/GLM-5.1`));
        assert.equal(result.ok, false);
        assert.ok(result.errors.some((e) => e.includes("inference.aliases.a/b")));
    });

    it("rejects an alias pointing at another alias", () => {
        const result = lintConfigFile(
            withInference(`  aliases:\n    fast: workhorse\n    workhorse: zai-org/GLM-5.1`),
        );
        assert.equal(result.ok, false);
        assert.ok(result.errors.some((e) => e.includes("is itself an alias")));
    });

    it("rejects an alias pointing at another alias with a reasoning suffix", () => {
        const result = lintConfigFile(
            withInference(`  aliases:\n    deep: workhorse@high\n    workhorse: zai-org/GLM-5.1`),
        );
        assert.equal(result.ok, false);
        assert.ok(result.errors.some((e) => e.includes("is itself an alias")));
    });

    it("accepts an alias value with a reasoning suffix", () => {
        const result = lintConfigFile(withInference(`  aliases:\n    deep: zai-org/GLM-5.1@high`));
        assert.equal(
            result.errors.some((e) => e.includes("inference.aliases")),
            false,
        );
    });
});

describe("ConfigLinter — webserver", () => {
    const base = `
core:
  postgresPassword: secret
  defaultChatChannel: cli
inference:
  defaultProvider: openai
  defaultModel: gpt-5
`;

    it("accepts a valid webserver group", () => {
        const result = lintConfigFile(
            write(
                `${base}webserver:\n  enabled: true\n  port: 8080\n  host: 0.0.0.0\n  auth:\n    users: [me@example.com]\n`,
            ),
        );
        assert.deepEqual(result.errors, []);
        assert.deepEqual(result.warnings, []);
    });

    it("rejects wrong types and out-of-range ports", () => {
        const result = lintConfigFile(
            write(`${base}webserver:\n  enabled: "yes"\n  port: 70000\n  host: ""\n`),
        );
        assert.equal(result.ok, false);
        assert.ok(result.errors.some((e) => e.startsWith("webserver.enabled")));
        assert.ok(result.errors.some((e) => e.startsWith("webserver.port")));
        assert.ok(result.errors.some((e) => e.startsWith("webserver.host")));
    });

    it("warns about privileged ports", () => {
        const result = lintConfigFile(
            write(
                `${base}webserver:\n  enabled: true\n  port: 80\n  auth:\n    users: me@example.com\n`,
            ),
        );
        assert.equal(result.ok, true);
        assert.ok(result.warnings.some((w) => w.includes("webserver.port 80")));
    });

    it("requires allowed users when the webserver is enabled", () => {
        const result = lintConfigFile(write(`${base}webserver:\n  enabled: true\n`));
        assert.equal(result.ok, false);
        assert.ok(result.errors.some((e) => e.startsWith("webserver.auth.users")));
        const disabled = lintConfigFile(write(`${base}webserver:\n  enabled: false\n`));
        assert.deepEqual(disabled.errors, []);
    });

    it("validates trusted proxies and the session lifetime", () => {
        const result = lintConfigFile(
            write(
                `${base}webserver:\n  enabled: true\n  auth:\n    users: [me@example.com]\n    sessionDays: 0\n    trustedProxies:\n      good:\n        userHeader: Remote-User\n      noheader:\n        publicUrl: https://example.com\n`,
            ),
        );
        assert.equal(result.ok, false);
        assert.ok(result.errors.some((e) => e.startsWith("webserver.auth.sessionDays")));
        assert.ok(
            result.errors.some((e) =>
                e.startsWith("webserver.auth.trustedProxies.noheader.userHeader"),
            ),
        );
        assert.ok(!result.errors.some((e) => e.includes("trustedProxies.good")));
    });
});

describe("ConfigLinter — assistant avatar", () => {
    it("warns about unknown avatar options and values, without failing", () => {
        const file = write(`
core:
  postgresPassword: secret
  defaultChatChannel: cli
avatar:
  name: Jeeves
  topType: Hat
  eyeType: Laser
  glasses: true
inference:
  defaultProvider: openai
  defaultModel: gpt-5
`);
        const result = lintConfigFile(file);
        assert.equal(result.ok, true, `unexpected errors: ${JSON.stringify(result.errors)}`);
        const warnings = result.warnings.join("\n");
        assert.match(warnings, /avatar: eyeType must be one of/);
        assert.match(warnings, /avatar: unknown option glasses/);
        assert.doesNotMatch(warnings, /topType/);
        assert.doesNotMatch(warnings, /name/);
    });
});

describe("ConfigLinter — inference.concurrency", () => {
    /** Minimal valid config with the given YAML spliced in under `inference:`. */
    function withInference(extra: string): string {
        return write(`
core:
  postgresPassword: secret
  defaultChatChannel: cli
  maxConcurrentAgentruns: 4
inference:
  defaultProvider: deepseek
  defaultModel: deepseek-v4-flash
${extra}
`);
    }

    it("accepts provider and provider/model keys", () => {
        const result = lintConfigFile(
            withInference(`  concurrency:\n    deepseek: 4\n    "deepseek/deepseek-v4-pro": 1`),
        );
        assert.equal(result.ok, true, `unexpected errors: ${JSON.stringify(result.errors)}`);
        assert.deepEqual(
            result.warnings.filter((w) => w.includes("concurrency")),
            [],
        );
    });

    it("rejects a non-positive limit", () => {
        const result = lintConfigFile(withInference(`  concurrency:\n    deepseek: 0`));
        assert.equal(result.ok, false);
        assert.ok(result.errors.some((e) => e.includes(`inference.concurrency."deepseek"`)));
    });

    it("rejects a non-mapping value", () => {
        const result = lintConfigFile(withInference(`  concurrency: 2`));
        assert.equal(result.ok, false);
        assert.ok(result.errors.some((e) => e.includes("inference.concurrency must be a mapping")));
    });
});

describe("ConfigLinter — model call limits", () => {
    /** Lint a valid config with the given extra `inference` lines. */
    const lintLimits = (lines: string) =>
        lintConfigFile(
            write(`
core:
  postgresPassword: secret
  defaultChatChannel: cli
inference:
  defaultProvider: openai
  defaultModel: gpt-5
${lines}
`),
        );

    it("accepts sensible limits", () => {
        const result = lintLimits(
            "  firstTokenTimeout: 240\n  streamIdleTimeout: 60\n  requestTimeout: 1800",
        );
        assert.deepEqual(result.warnings, []);
    });

    it("warns about silence limits node's fetch would undercut, and about non-integers", () => {
        const result = lintLimits(
            '  firstTokenTimeout: 600\n  streamIdleTimeout: 60\n  requestTimeout: "long"',
        );
        assert.equal(result.ok, true);
        assert.equal(result.warnings.length, 2);
        assert.match(result.warnings.join("\n"), /firstTokenTimeout should stay below 300/);
        assert.match(result.warnings.join("\n"), /requestTimeout should be a positive integer/);
    });
});

describe("ConfigLinter — core.plugins", () => {
    /** Minimal config with the given `core.plugins` YAML fragment. */
    const withPlugins = (fragment: string): string =>
        write(`
core:
  postgresPassword: secret
  defaultChatChannel: cli
${fragment}
inference:
  defaultProvider: openai
  defaultModel: gpt-5
`);

    it("accepts a list of package names", () => {
        const result = lintConfigFile(withPlugins('  plugins:\n    - "@getfamiliar/plugin-ms365"'));
        assert.deepEqual(result.errors, []);
    });

    it("errors on a bare string", () => {
        const result = lintConfigFile(withPlugins("  plugins: foo"));
        assert.equal(result.ok, false);
        assert.ok(result.errors.some((error) => error.includes("core.plugins")));
    });

    it("errors on an empty or non-string entry", () => {
        const result = lintConfigFile(withPlugins('  plugins: ["", 42]'));
        assert.equal(result.errors.filter((error) => error.includes("core.plugins")).length, 2);
    });
});
