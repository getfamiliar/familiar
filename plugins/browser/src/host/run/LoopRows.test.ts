import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { classifyListChange, itemIdentity, itemTexts, linkFieldNames } from "./LoopRows.js";

const SCHEMA = {
    type: "object",
    properties: {
        messages: {
            type: "array",
            items: {
                type: "object",
                properties: {
                    subject: { type: "string" },
                    date: { type: "string" },
                    open: { type: "string", format: "uri" },
                },
            },
        },
    },
};
const LINKS = linkFieldNames(SCHEMA);

/** A message as the extract returns it (the link carries a session token). */
function message(subject: string, token: string): Record<string, string> {
    return {
        subject,
        date: "08.11.2026",
        open: `https://bank.example/postfach/${subject.length}?session=${token}`,
    };
}

describe("loop list helpers", () => {
    it("finds link fields by format and by name", () => {
        assert.deepEqual([...LINKS], ["open"]);
        assert.ok(linkFieldNames({ properties: { pdfUrl: { type: "string" } } }).has("pdfUrl"));
    });

    it("identifies items by their texts, not by links with session tokens", () => {
        assert.equal(
            itemIdentity(message("Kontoauszug", "a1"), LINKS),
            itemIdentity(message("Kontoauszug", "b2"), LINKS),
        );
        assert.deepEqual(itemTexts(message("Kontoauszug", "a1"), LINKS), [
            "Kontoauszug",
            "08.11.2026",
        ]);
    });

    it("tells an unchanged list, a consumed one and a different one apart", () => {
        const before = [message("Eins", "a"), message("Zwei", "a"), message("Drei", "a")];
        assert.equal(classifyListChange(before, [...before].reverse(), LINKS), "same");
        assert.equal(
            classifyListChange(before, [message("Zwei", "b"), message("Drei", "b")], LINKS),
            "consumed",
        );
        assert.equal(classifyListChange(before, [message("Andere Seite", "b")], LINKS), "changed");
    });
});
