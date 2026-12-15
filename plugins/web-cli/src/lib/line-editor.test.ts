import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Completion } from "./completion.ts";
import { LineEditor, splitKeys } from "./line-editor.ts";

/** A terminal that records writes. */
class FakeTerminal {
    cols = 80;
    output = "";
    write(data: string): void {
        this.output += data;
    }
}

/** An active editor on a fake terminal. */
function setup(options: { history?: string[]; complete?: (text: string) => Completion } = {}) {
    const terminal = new FakeTerminal();
    const saved: (readonly string[])[] = [];
    const editor = new LineEditor(terminal, {
        prompt: "> ",
        promptWidth: 2,
        ...options,
        onHistoryChange: (history) => saved.push([...history]),
    });
    editor.activate();
    return { terminal, editor, saved };
}

describe("LineEditor", () => {
    it("edits the line with cursor keys and deletion", () => {
        const { editor } = setup();
        editor.handleData("evnts");
        editor.handleData("\x1b[D");
        editor.handleData("\x1b[D");
        editor.handleData("\x1b[D");
        editor.handleData("e");
        assert.equal(editor.line, "events");
        assert.equal(editor.cursorPosition, 3);
        editor.handleData("\x01");
        editor.handleData("\x1b[3~");
        assert.equal(editor.line, "vents");
        editor.handleData("\x05");
        editor.handleData("\x7f");
        assert.equal(editor.line, "vent");
        editor.handleData(" list");
        editor.handleData("\x17");
        assert.equal(editor.line, "vent ");
        editor.handleData("\x15");
        assert.equal(editor.line, "");
    });

    it("submits on Enter, deactivates and remembers the line", () => {
        const { editor, saved } = setup();
        editor.handleData("events list");
        assert.equal(editor.handleData("\r"), "events list");
        assert.equal(editor.isEditing, false);
        assert.equal(editor.handleData("x"), null);
        assert.deepEqual(saved, [["events list"]]);
    });

    it("browses the history and restores the draft", () => {
        const { editor } = setup({ history: ["one", "two"] });
        editor.handleData("dra");
        editor.handleData("\x1b[A");
        assert.equal(editor.line, "two");
        editor.handleData("\x1b[A");
        editor.handleData("\x1b[A");
        assert.equal(editor.line, "one");
        editor.handleData("\x1b[B");
        editor.handleData("\x1b[B");
        assert.equal(editor.line, "dra");
    });

    it("inserts pasted multi-line text as one line", () => {
        const { editor } = setup();
        assert.equal(editor.handleData("events\r\nlist"), null);
        assert.equal(editor.line, "events list");
    });

    it("cancels the line on Ctrl-C", () => {
        const { editor, terminal } = setup();
        editor.handleData("abc");
        editor.handleData("\x03");
        assert.equal(editor.line, "");
        assert.match(terminal.output, /\^C/);
        assert.equal(editor.isEditing, true);
    });

    it("completes a single proposal, extends a common prefix and lists the rest", () => {
        const candidates = [{ value: "list", description: "List events" }, { value: "list-crons" }];
        const { editor, terminal } = setup({
            complete: (text) => {
                const from = text.lastIndexOf(" ") + 1;
                const word = text.slice(from);
                return { from, candidates: candidates.filter((c) => c.value.startsWith(word)) };
            },
        });
        editor.handleData("events l");
        editor.handleData("\t");
        assert.equal(editor.line, "events list");
        terminal.output = "";
        editor.handleData("\t");
        assert.equal(editor.line, "events list");
        assert.match(terminal.output, /List events/);
        assert.match(terminal.output, /list-crons/);
        editor.handleData("-");
        editor.handleData("\t");
        assert.equal(editor.line, "events list-crons ");
    });

    it("rings the bell without proposals", () => {
        const { editor, terminal } = setup({
            complete: (text) => ({ from: text.length, candidates: [] }),
        });
        terminal.output = "";
        editor.handleData("\t");
        assert.equal(terminal.output, "\x07");
    });

    it("keeps the cursor row across wrapped lines", () => {
        const { editor, terminal } = setup();
        terminal.cols = 10;
        editor.handleData("abcdefghijkl");
        terminal.output = "";
        editor.handleData("\x01");
        // Two rows up from the end (prompt 2 + 12 chars = row 1), back to row 0, column 2.
        assert.equal(terminal.output, "\x1b[1A\r\x1b[J> abcdefghijkl\r\x1b[1A\x1b[2C");
    });
});

describe("splitKeys", () => {
    it("splits escape sequences, control characters and text runs", () => {
        assert.deepEqual(splitKeys("ab\x1b[Ac\x7f\x1bOH\x1bb"), [
            "ab",
            "\x1b[A",
            "c",
            "\x7f",
            "\x1bOH",
            "\x1bb",
        ]);
    });
});
