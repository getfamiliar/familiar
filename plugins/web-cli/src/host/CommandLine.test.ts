import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    CommandLineError,
    findBlockedCommand,
    scanCommandLine,
    stripFamiliarPrefix,
    tokenizeCommandLine,
} from "./CommandLine.js";

describe("tokenizeCommandLine", () => {
    it("splits on whitespace and honours quotes and escapes", () => {
        assert.deepEqual(tokenizeCommandLine('  config set  core.x \'a b\' "c \\"d\\"" e\\ f '), [
            "config",
            "set",
            "core.x",
            "a b",
            'c "d"',
            "e f",
        ]);
    });

    it("keeps shell syntax as plain text", () => {
        assert.deepEqual(tokenizeCommandLine("ls; rm -rf $(pwd) | cat"), [
            "ls;",
            "rm",
            "-rf",
            "$(pwd)",
            "|",
            "cat",
        ]);
    });

    it("throws on an unclosed quote", () => {
        assert.throws(() => tokenizeCommandLine("events 'list"), CommandLineError);
    });
});

describe("scanCommandLine", () => {
    it("reports offsets, open quotes and trailing space", () => {
        assert.deepEqual(scanCommandLine("events li"), {
            tokens: [
                { value: "events", start: 0 },
                { value: "li", start: 7 },
            ],
            isQuoteOpen: false,
            hasTrailingSpace: false,
        });
        assert.equal(scanCommandLine("events ").hasTrailingSpace, true);
        assert.equal(scanCommandLine("events 'li").isQuoteOpen, true);
    });
});

describe("stripFamiliarPrefix / findBlockedCommand", () => {
    it("drops a leading familiar", () => {
        assert.deepEqual(stripFamiliarPrefix(["familiar", "events", "list"]), ["events", "list"]);
        assert.deepEqual(stripFamiliarPrefix(["events", "familiar"]), ["events", "familiar"]);
    });

    it("blocks the lifecycle commands and psql, wherever options stand", () => {
        assert.equal(findBlockedCommand(["stop"]), "stop");
        assert.equal(findBlockedCommand(["--verbose", "start"]), "start");
        assert.equal(findBlockedCommand(["psql", "--help"]), "psql");
        assert.equal(findBlockedCommand(["init"]), "init");
    });

    it("allows everything else", () => {
        assert.equal(findBlockedCommand(["--help"]), null);
        assert.equal(findBlockedCommand([]), null);
        assert.equal(findBlockedCommand(["events", "stop"]), null);
        assert.equal(findBlockedCommand(["secrets", "set", "x"]), null);
    });
});
