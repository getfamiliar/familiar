import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { hasInvisibleText, stripInvisibleText } from "./ExternalText.js";

describe("stripInvisibleText", () => {
    it("removes zero-width, bidi, BOM and tag characters", () => {
        const tagged = `run${String.fromCodePoint(0xe0041, 0xe0042)}`;
        assert.equal(stripInvisibleText("a​b‮c﻿d⁦e"), "abcde");
        assert.equal(stripInvisibleText(tagged), "run");
    });

    it("keeps tabs and newlines, normalizes CRLF", () => {
        assert.equal(stripInvisibleText("a\tb\r\nc\u0007"), "a\tb\nc");
    });
});

describe("hasInvisibleText", () => {
    it("detects zero-width and tag characters, ignores line endings and tabs", () => {
        assert.equal(hasInvisibleText(`a${String.fromCodePoint(0x200b)}b`), true);
        assert.equal(hasInvisibleText(`x${String.fromCodePoint(0xe0041)}`), true);
        assert.equal(hasInvisibleText("a\tb\r\nc"), false);
        assert.equal(hasInvisibleText("Ärger über Öl"), false);
    });
});
