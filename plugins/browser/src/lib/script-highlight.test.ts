import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { highlightScript, type ScriptTokenKind } from "./script-highlight.js";

/**
 * Shortens the tokens of a script to `kind:text` pairs per line.
 *
 * @param script Script text.
 * @returns The non-plain tokens per line.
 */
function colored(script: string): string[][] {
    return highlightScript(script).map((line) =>
        line
            .filter((token) => token.kind !== "plain")
            .map((token) => `${token.kind}:${token.text}`),
    );
}

describe("highlightScript", () => {
    it("colors keywords, calls, strings, numbers and properties", () => {
        assert.deepEqual(colored('const rows = extract("the orders", { limit: 5 });'), [
            ["keyword:const", "call:extract", 'string:"the orders"', "number:5"],
        ]);
        assert.deepEqual(colored("if (rows.length > 0) { return rows.join(`, `); }"), [
            [
                "keyword:if",
                "property:length",
                "number:0",
                "keyword:return",
                "call:join",
                "string:`, `",
            ],
        ]);
        assert.deepEqual(colored("open(params.url);"), [
            ["call:open", "literal:params", "property:url"],
        ]);
    });

    it("cuts multi-line comments and template strings at line breaks", () => {
        const lines = highlightScript("/* one\ntwo */ fill(`a\nb`)");
        const kinds = lines.map((line) => line.map((token) => token.kind));
        assert.deepEqual(kinds, [
            ["comment"],
            ["comment", "plain", "call", "plain", "string"],
            ["string", "plain"],
        ] satisfies ScriptTokenKind[][]);
    });

    it("keeps the text intact", () => {
        const script =
            'for (const x of range(3)) {\n  // note\n  click("Next", { expect: { text: "Page" } });\n}';
        const rebuilt = highlightScript(script)
            .map((line) => line.map((token) => token.text).join(""))
            .join("\n");
        assert.equal(rebuilt, script);
    });
});
