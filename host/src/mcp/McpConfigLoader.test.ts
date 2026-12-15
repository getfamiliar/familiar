import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { MockLogger } from "@getfamiliar/shared/testing";
import { lintMcpConfigFile, loadMcpEntries } from "./McpConfigLoader.js";

let scratch: string;

beforeEach(() => {
    scratch = mkdtempSync(path.join(tmpdir(), "familiar-mcp-lint-"));
});

afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
});

function write(content: string): string {
    const filePath = path.join(scratch, "mcp.yml");
    writeFileSync(filePath, content, "utf-8");
    return filePath;
}

describe("McpConfigLoader — absence and emptiness", () => {
    it("treats a missing file as ok (no MCPs declared)", () => {
        const result = lintMcpConfigFile(path.join(scratch, "nope.yml"));
        assert.equal(result.ok, true);
        assert.deepEqual(result.errors, []);
    });

    it("treats an empty file as ok", () => {
        const file = write("");
        const result = lintMcpConfigFile(file);
        assert.equal(result.ok, true);
    });
});

describe("McpConfigLoader — happy path", () => {
    it("accepts a fetch entry with required fields only", () => {
        const file = write(`
fetch:
  title: "Fetch"
  description: "Fetches a URL."
  source: docker-mcp-registry
  image: mcp/fetch
`);
        const result = lintMcpConfigFile(file);
        assert.equal(result.ok, true, `errors: ${JSON.stringify(result.errors)}`);
    });

    it("accepts an external entry with url", () => {
        const file = write(`
remote:
  title: "Remote"
  description: "An HTTP MCP."
  source: external
  url: "https://example.com/mcp"
`);
        const result = lintMcpConfigFile(file);
        assert.equal(result.ok, true, `errors: ${JSON.stringify(result.errors)}`);
    });
});

describe("McpConfigLoader — failure modes", () => {
    it("rejects a docker-mcp-registry entry without `image`", () => {
        const file = write(`
fetch:
  title: "Fetch"
  description: "Fetches a URL."
  source: docker-mcp-registry
`);
        const result = lintMcpConfigFile(file);
        assert.equal(result.ok, false);
        assert.match(result.errors.join("\n"), /missing required field "image"/);
    });

    it("rejects an unknown source", () => {
        const file = write(`
weird:
  title: "Weird"
  description: "A made-up source."
  source: bittorrent
`);
        const result = lintMcpConfigFile(file);
        assert.equal(result.ok, false);
        assert.match(result.errors.join("\n"), /source must be one of/);
    });

    it("rejects an id that doesn't match the regex", () => {
        const file = write(`
"BadName!":
  title: "X"
  description: "Y"
  source: docker-mcp-registry
  image: mcp/x
`);
        const result = lintMcpConfigFile(file);
        assert.equal(result.ok, false);
        assert.match(result.errors.join("\n"), /must match/);
    });

    it("rejects idleTimeoutSeconds that isn't a positive integer", () => {
        const file = write(`
fetch:
  title: "Fetch"
  description: "Fetches a URL."
  source: docker-mcp-registry
  image: mcp/fetch
  idleTimeoutSeconds: -5
`);
        const result = lintMcpConfigFile(file);
        assert.equal(result.ok, false);
        assert.match(result.errors.join("\n"), /idleTimeoutSeconds/);
    });
});

describe("McpConfigLoader — secret env values", () => {
    it("warns about a secret value in mcp.yml (without blocking) and names the secret to set", () => {
        const file = path.join(scratch, "mcp.yml");
        writeFileSync(
            file,
            'github:\n  title: G\n  description: g\n  source: external\n  url: http://x\n  env:\n    - name: GITHUB_TOKEN\n      value: ghp_real\n    - name: REGION\n      value: eu\n    - name: EMPTY_TOKEN\n      value: ""\n',
        );
        const result = lintMcpConfigFile(file);
        assert.equal(result.ok, true, JSON.stringify(result.errors));
        assert.deepEqual(
            result.warnings.filter((w) => w.includes("secret")).length,
            1,
            JSON.stringify(result.warnings),
        );
        assert.ok(
            result.warnings.some((w) => w.includes("familiar secrets set mcp/github/GITHUB_TOKEN")),
        );
    });
});

describe("McpConfigLoader — tool namespaces", () => {
    it("accepts a namespace or a list per glob and normalizes both to lists", () => {
        const file = write(`
gmail:
  title: "Gmail"
  description: "Mail."
  source: external
  url: "https://example.com/mcp"
  namespaces:
    "send_*": mail
    search_threads: [mail, "chat:telegram"]
`);
        const result = lintMcpConfigFile(file);
        assert.equal(result.ok, true, `errors: ${JSON.stringify(result.errors)}`);
        const entry = loadMcpEntries(file, new MockLogger()).get("gmail");
        assert.deepEqual(entry?.namespaces, {
            "send_*": ["mail"],
            search_threads: ["mail", "chat:telegram"],
        });
    });

    it("defaults to no namespaces", () => {
        const file = write(`
fetch:
  title: "Fetch"
  description: "Fetches a URL."
  source: docker-mcp-registry
  image: mcp/fetch
`);
        assert.deepEqual(loadMcpEntries(file, new MockLogger()).get("fetch")?.namespaces, {});
    });

    it("rejects a list instead of a mapping, an empty list and an invalid namespace", () => {
        const asList = write(`
gmail:
  title: "Gmail"
  description: "Mail."
  source: external
  url: "https://example.com/mcp"
  namespaces: [mail]
`);
        assert.match(lintMcpConfigFile(asList).errors.join("\n"), /namespaces must be a mapping/);
        const bad = write(`
gmail:
  title: "Gmail"
  description: "Mail."
  source: external
  url: "https://example.com/mcp"
  namespaces:
    "send_*": []
    search: "mail/inbox"
`);
        const errors = lintMcpConfigFile(bad).errors.join("\n");
        assert.match(errors, /namespaces\["send_\*"\] must be a namespace or a non-empty list/);
        assert.match(
            errors,
            /namespaces\["search"\]: tool namespace "mail\/inbox" is not a valid topic prefix/,
        );
    });
});
