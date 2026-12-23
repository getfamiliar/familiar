import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { listToolsFor } from "./McpToolListing.js";
import type { PluginMcpService } from "./PluginMcpService.js";

/** A service whose client answers `listTools` with the given function. */
function serviceWith(listTools: (params?: { cursor?: string }) => Promise<unknown>) {
    return { getByKey: () => ({ listTools }) } as unknown as PluginMcpService;
}

describe("listToolsFor", () => {
    it("follows pagination and keeps the server's hints", async () => {
        const result = await listToolsFor(
            serviceWith(async (params) =>
                params?.cursor === undefined
                    ? {
                          tools: [{ name: "a", annotations: { readOnlyHint: true } }],
                          nextCursor: "2",
                      }
                    : { tools: [{ name: "b" }] },
            ),
            "x",
        );
        assert.equal(result.kind, "ok");
        assert.deepEqual(result.kind === "ok" && result.tools.map((t) => [t.name, t.readOnly]), [
            ["a", true],
            ["b", undefined],
        ]);
    });

    it("reports a repeating cursor instead of looping", async () => {
        const result = await listToolsFor(
            serviceWith(async () => ({ tools: [], nextCursor: "same" })),
            "x",
        );
        assert.equal(result.kind, "error");
    });
});
