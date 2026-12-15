import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defineCommand } from "citty";
import { describeCommandTree } from "./CommandTree.js";

describe("describeCommandTree", () => {
    it("maps args, resolves lazy subcommands and sorts them", async () => {
        const root = defineCommand({
            meta: { name: "familiar", description: "root" },
            subCommands: {
                zeta: defineCommand({ meta: { description: "last" } }),
                events: () =>
                    Promise.resolve(
                        defineCommand({
                            meta: () => ({ description: "Events" }),
                            subCommands: {
                                list: defineCommand({
                                    args: {
                                        raw: {
                                            type: "boolean",
                                            description: "raw output",
                                            alias: "r",
                                        },
                                        limit: { type: "string", valueHint: "n" },
                                        untyped: {},
                                        id: { type: "positional", required: false },
                                    },
                                }),
                            },
                        }),
                    ),
            },
        });

        const tree = await describeCommandTree(root, "familiar");

        assert.equal(tree.description, "root");
        assert.deepEqual(
            tree.subCommands.map((sub) => sub.name),
            ["events", "zeta"],
        );
        const events = tree.subCommands[0];
        assert.equal(events?.description, "Events");
        const list = events?.subCommands[0];
        assert.deepEqual(list?.options, [
            { name: "raw", aliases: ["r"], type: "boolean", description: "raw output" },
            { name: "limit", aliases: [], type: "string", valueHint: "n" },
            { name: "untyped", aliases: [], type: "string" },
        ]);
        assert.deepEqual(list?.positionals, [{ name: "id", isRequired: false }]);
    });
});
