import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { markLinkFields, unresolvedLinks } from "./ExtractSchema.js";

/** Schema node with nested properties (test access). */
type Node = { format?: string; properties: Record<string, Node>; items: Node };

describe("extract schemas", () => {
    it("marks link fields by name and format, nested in arrays", () => {
        const marked = markLinkFields({
            type: "object",
            properties: {
                articles: {
                    type: "array",
                    items: {
                        type: "object",
                        properties: {
                            headline: { type: "string" },
                            url: { type: "string" },
                            linkUrl: { type: "string" },
                            comments_link: { type: ["string", "null"] },
                            source: { type: "string", format: "url" },
                            count: { type: "number" },
                        },
                    },
                },
                links: { type: "array", items: { type: "string" } },
                title: { type: "string" },
            },
        });
        const item = (marked.properties as Record<string, Node>).articles.items.properties;
        assert.equal(item.url.format, "uri");
        assert.equal(item.linkUrl.format, "uri");
        assert.equal(item.comments_link.format, "uri");
        assert.equal(item.source.format, "uri");
        assert.equal(item.headline.format, undefined);
        assert.equal(item.count.format, undefined);
        assert.equal((marked.properties as Record<string, Node>).links.items.format, "uri");
        assert.equal((marked.properties as Record<string, Node>).title.format, undefined);
    });

    it("finds link fields whose element id was not resolved", () => {
        const schema = markLinkFields({
            type: "object",
            properties: {
                a: {
                    type: "array",
                    items: {
                        type: "object",
                        properties: { url: { type: "string" }, t: { type: "string" } },
                    },
                },
                month: { type: "string" },
            },
        });
        assert.deepEqual(
            unresolvedLinks(
                { a: [{ url: "0-80", t: "1-2" }, { url: "https://x" }], month: "2026-10" },
                schema,
            ),
            ["a[0].url"],
        );
    });
});
