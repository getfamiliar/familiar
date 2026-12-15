import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FakeSpotify } from "./Fixtures.js";
import { buildSpotifyToolsWith } from "./index.js";

describe("buildSpotifyToolsWith", () => {
    const tools = buildSpotifyToolsWith(new FakeSpotify().deps());

    it("contributes exactly control, info and search", () => {
        assert.deepEqual(tools.map((t) => t.name).sort(), ["control", "info", "search"]);
    });

    it("leaves every tool at the default level", () => {
        for (const tool of tools) {
            assert.equal(tool.level, undefined, `${tool.name} should run at the default level`);
        }
    });

    it("declares a closed object schema with a description for every argument", () => {
        for (const tool of tools) {
            const schema = tool.inputSchema as {
                type?: string;
                additionalProperties?: boolean;
                properties?: Record<string, { description?: string }>;
            };
            assert.equal(schema.type, "object");
            assert.equal(
                schema.additionalProperties,
                false,
                `${tool.name} must reject unknown arguments`,
            );
            assert.ok(tool.description.length > 0);
            for (const [arg, spec] of Object.entries(schema.properties ?? {})) {
                assert.ok(
                    (spec.description ?? "").length > 0,
                    `${tool.name}.${arg} needs a description`,
                );
            }
        }
    });
});
