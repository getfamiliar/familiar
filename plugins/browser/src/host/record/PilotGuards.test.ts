import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
    asObjectSchema,
    decideNowNote,
    dialogCheckText,
    hasChangedPage,
    withoutToolMarkup,
} from "./Recording.js";

describe("withoutToolMarkup", () => {
    it("removes a tool call DeepSeek wrote as text and keeps the prose", () => {
        const text =
            'Ich bin auf der Detailseite. Ich suche dort den PDF-Download.\n\n<｜｜DSML｜｜tool_calls> <｜｜DSML｜｜invoke name="observe"> <｜｜DSML｜｜parameter name="instruction" string="true">Find the PDF download button</｜｜DSML｜｜parameter> </｜｜DSML｜｜invoke> </｜｜DSML｜｜tool_calls>';
        assert.equal(
            withoutToolMarkup(text).trim(),
            "Ich bin auf der Detailseite. Ich suche dort den PDF-Download.",
        );
    });

    it("removes an unterminated call and stray tags, leaves other text alone", () => {
        assert.equal(
            withoutToolMarkup("Done. <｜DSML｜tool_calls> <｜DSML｜invoke").trim(),
            "Done.",
        );
        assert.equal(withoutToolMarkup("a </｜｜DSML｜｜invoke> b"), "a  b");
        assert.equal(withoutToolMarkup("Use <b>bold</b> | pipes"), "Use <b>bold</b> | pipes");
    });
});

describe("hasChangedPage", () => {
    it("counts another URL or changed lines as progress", () => {
        const same = "unchanged: https://shop.example/orders";
        assert.equal(
            hasChangedPage({
                change: {
                    url: "https://a.example → https://b.example",
                    appeared: [],
                    disappeared: [],
                },
            }),
            true,
        );
        assert.equal(
            hasChangedPage({ change: { url: same, appeared: ["Orders"], disappeared: [] } }),
            true,
        );
        assert.equal(
            hasChangedPage({ change: { url: same, appeared: [], disappeared: ["Banner"] } }),
            true,
        );
    });

    it("does not count an unchanged page or a result without a change", () => {
        assert.equal(
            hasChangedPage({
                change: { url: "unchanged: https://shop.example", appeared: [], disappeared: [] },
            }),
            false,
        );
        assert.equal(hasChangedPage({ ok: false, error: "no element" }), false);
        assert.equal(hasChangedPage(undefined), false);
    });
});

describe("asObjectSchema", () => {
    it("keeps an object schema and wraps an array schema as items", () => {
        const object = { type: "object", properties: { invoices: { type: "array" } } };
        assert.equal(asObjectSchema(object), object);
        const array = { type: "array", items: { type: "object" } };
        assert.deepEqual(asObjectSchema(array), {
            type: "object",
            properties: { items: array },
            required: ["items"],
        });
        assert.equal(asObjectSchema({ type: "string" }), undefined);
    });
});

describe("decideNowNote", () => {
    it("asks for a decision and hands back the cut-off thought", () => {
        const note = decideNowNote("The week URL works. I will use a goto with %datum%.");
        assert.match(note, /^\[Recorder note\] You thought until the output limit/);
        assert.match(
            note,
            /build on it, do not start over:\nThe week URL works\. I will use a goto/,
        );
    });

    it("keeps only the end of a long thought, and nothing for an empty one", () => {
        const note = decideNowNote(`${"x".repeat(10_000)}CONCLUSION`);
        assert.match(note, /\(earlier part omitted\) …x+CONCLUSION$/);
        assert.ok(note.length < 6300);
        assert.doesNotMatch(decideNowNote("  "), /cut off/);
    });
});

describe("dialogCheckText", () => {
    it("takes the longest part without digits", () => {
        assert.equal(
            dialogCheckText("Möchten Sie die Buchung am 16.12.2026 um 18:00 wirklich stornieren?"),
            "Möchten Sie die Buchung am",
        );
    });

    it("falls back to the first line when every part is short", () => {
        assert.equal(dialogCheckText("OK 1?\nmore"), "OK 1?");
    });

    it("cuts long messages", () => {
        assert.equal(dialogCheckText("x".repeat(200)).length, 80);
    });
});
