import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { MockLogger } from "@getfamiliar/shared/testing";
import { BrowserPrompts, PROMPT_NAMES, PromptMissingError } from "./Prompts.js";

/** The prompts as shipped (the template folder stands in for the workspace). */
const shipped = new BrowserPrompts(
    path.join(import.meta.dirname, "..", "..", "workspace-template"),
    new MockLogger(),
);

/**
 * The placeholders the code fills per prompt file, read from the code that
 * renders it: every `NAME:` key in the object passed to `render`.
 */
const SOURCES: Record<(typeof PROMPT_NAMES)[number], string> = {
    recorder: "record/Recording.ts",
    "recorder-editing": "record/Recording.ts",
    "recorder-importing": "record/Recording.ts",
    "bind-parameters": "pilot/Pilot.ts",
    pick: "pilot/Pick.ts",
};

/**
 * The keys a source file passes to `prompts.render("<name>", { … })`.
 *
 * @param name Prompt name.
 * @returns Placeholder names.
 */
function filledByCode(name: (typeof PROMPT_NAMES)[number]): string[] {
    const source = readFileSync(new URL(SOURCES[name], import.meta.url), "utf8");
    const start = source.indexOf(`prompts.render("${name}", {`);
    assert.ok(start >= 0, `${SOURCES[name]} renders ${name}.md`);
    let depth = 0;
    let end = source.indexOf("{", start);
    for (; end < source.length; end++) {
        depth += source[end] === "{" ? 1 : source[end] === "}" ? -1 : 0;
        if (depth === 0) {
            break;
        }
    }
    const body = source.slice(source.indexOf("{", start), end);
    // Top-level keys only: nested objects and template strings hold no `NAME:` at line start.
    return [...body.matchAll(/^\s{12,16}([A-Z][A-Z0-9_]*):/gm)].map((match) => match[1] ?? "");
}

describe("prompt files", () => {
    for (const name of PROMPT_NAMES) {
        it(`${name}.md gets exactly the placeholders it uses`, () => {
            assert.deepEqual(filledByCode(name).sort(), shipped.placeholders(name).sort());
        });
    }

    it("inserts values verbatim, never as template", () => {
        const text = shipped.render("bind-parameters", { CURRENT_TIME: "{SCHEMA}", SCHEMA: "{}" });
        assert.match(text, /\{SCHEMA\} Use the format/);
    });

    it("reads the user's version on every use and logs template problems once", () => {
        const workspace = mkdtempSync(path.join(tmpdir(), "browser-prompts-"));
        try {
            const warnings: string[] = [];
            const prompts = new BrowserPrompts(workspace, {
                warn: (...args: unknown[]) => void warnings.push(String(args.at(-1))),
            });
            assert.throws(() => prompts.render("pick", {}), PromptMissingError);
            const file = path.join(workspace, "system", "browser", "pick.md");
            mkdirSync(path.dirname(file), { recursive: true });
            writeFileSync(file, "---\ntags: x\n---\nPick at {CURRENT_TIME}.");
            assert.equal(prompts.render("pick", { CURRENT_TIME: "noon" }), "Pick at noon.");
            assert.deepEqual(warnings, []);
            writeFileSync(file, "Pick {TYPO}.");
            for (let i = 0; i < 2; i++) {
                assert.equal(prompts.render("pick", { CURRENT_TIME: "noon" }), "Pick {TYPO}.");
            }
            assert.equal(warnings.length, 2);
            assert.match(warnings.join("\n"), /unknown placeholder \{TYPO\}/);
            assert.match(warnings.join("\n"), /\{CURRENT_TIME\} is not used/);
        } finally {
            rmSync(workspace, { recursive: true, force: true });
        }
    });
});
