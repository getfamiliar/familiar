import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CliCommandNode } from "@getfamiliar/shared";
import { commonPrefix, completeCommandLine } from "./completion.ts";

/** A small command node. */
function node(name: string, extra: Partial<CliCommandNode> = {}): CliCommandNode {
    return { name, options: [], positionals: [], subCommands: [], ...extra };
}

const ROOT = node("familiar", {
    subCommands: [
        node("events", {
            description: "Events",
            subCommands: [
                node("list", {
                    options: [
                        { name: "raw", aliases: ["r"], type: "boolean", description: "Raw output" },
                        { name: "limit", aliases: ["n"], type: "string" },
                    ],
                }),
                node("list-crons"),
                node("list-topics"),
            ],
        }),
        node("secrets", {
            subCommands: [node("set", { positionals: [{ name: "name", isRequired: true }] })],
        }),
    ],
});

/** Values of the proposals for a line. */
function values(line: string): string[] {
    return completeCommandLine(ROOT, line).candidates.map((candidate) => candidate.value);
}

describe("completeCommandLine", () => {
    it("proposes root commands, also after familiar", () => {
        assert.deepEqual(values(""), ["events", "secrets"]);
        assert.deepEqual(values("ev"), ["events"]);
        assert.deepEqual(values("familiar s"), ["secrets"]);
        assert.equal(completeCommandLine(ROOT, "familiar s").from, 9);
    });

    it("descends into subcommands", () => {
        assert.deepEqual(values("events l"), ["list", "list-crons", "list-topics"]);
        assert.deepEqual(values("secrets "), ["set"]);
    });

    it("proposes unused options of the reached command", () => {
        assert.deepEqual(values("events list --"), ["--raw", "--limit", "--help"]);
        assert.deepEqual(values("events list -r --"), ["--limit", "--help"]);
        assert.deepEqual(values("events list "), ["--raw", "--limit", "--help"]);
    });

    it("proposes nothing for option values, positionals and open quotes", () => {
        assert.deepEqual(values("events list --limit "), []);
        assert.deepEqual(values("events list --limit=5 "), ["--raw", "--help"]);
        assert.deepEqual(values("secrets set my"), []);
        assert.deepEqual(values("events 'l"), []);
    });
});

describe("commonPrefix", () => {
    it("finds the shared start", () => {
        assert.equal(commonPrefix([{ value: "list" }, { value: "list-crons" }]), "list");
        assert.equal(commonPrefix([{ value: "a" }, { value: "b" }]), "");
        assert.equal(commonPrefix([]), "");
    });
});
