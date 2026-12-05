import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { McpEntry } from "./McpEntry.js";
import {
    mcpDockerEnv,
    mcpDockerEnvArgs,
    mcpEnvSecretName,
    mcpIdOfSecret,
    resolveMcpSecrets,
} from "./McpSecrets.js";

const entry = {
    id: "github",
    env: [
        { name: "GITHUB_TOKEN", value: "" },
        { name: "REGION", value: "eu" },
        { name: "PLAIN", value: "", is_secret: true },
    ],
} as unknown as McpEntry;

describe("McpSecrets", () => {
    it("maps names both ways", () => {
        assert.equal(mcpEnvSecretName("github", "GITHUB_TOKEN"), "mcp/github/GITHUB_TOKEN");
        assert.equal(mcpIdOfSecret("mcp/github/GITHUB_TOKEN"), "github");
        assert.equal(mcpIdOfSecret("mcp/github"), undefined);
        assert.equal(mcpIdOfSecret("inference/keys/openai"), undefined);
    });

    it("fills secret env values from the store and reports missing ones", async () => {
        const stored = new Map([["mcp/github/GITHUB_TOKEN", "ghp_x"]]);
        const resolved = await resolveMcpSecrets(entry, async (name) => stored.get(name));
        assert.deepEqual(
            resolved.entry.env.map((variable) => [variable.name, variable.value]),
            [
                ["GITHUB_TOKEN", "ghp_x"],
                ["REGION", "eu"],
                ["PLAIN", ""],
            ],
        );
        assert.deepEqual(resolved.missingSecrets, ["mcp/github/PLAIN"]);
        assert.deepEqual(resolved.secretValues, ["ghp_x"]);
    });

    it("keeps values off the docker argv", async () => {
        const resolved = await resolveMcpSecrets(entry, async () => "ghp_x");
        const args = mcpDockerEnvArgs(resolved.entry);
        assert.deepEqual(args, ["-e", "GITHUB_TOKEN", "-e", "REGION", "-e", "PLAIN"]);
        assert.equal(args.join(" ").includes("ghp_x"), false);
        const env = mcpDockerEnv(resolved.entry);
        assert.equal(env.GITHUB_TOKEN, "ghp_x");
        assert.equal(env.REGION, "eu");
    });
});
