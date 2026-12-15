import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
    PROMPT_NAMES,
    PromptPlaceholderError,
    promptPlaceholders,
    renderPrompt,
} from "./Prompts.js";

/**
 * The placeholders the code fills per prompt file, read from the code that
 * renders it: every `NAME:` key in the object passed to renderPrompt.
 */
const SOURCES: Record<(typeof PROMPT_NAMES)[number], string> = {
    recorder: "record/Recording.ts",
    "recorder-editing": "record/Recording.ts",
    "recorder-importing": "record/Recording.ts",
    "bind-parameters": "pilot/Pilot.ts",
    pick: "pilot/Pick.ts",
};

/**
 * The keys a source file passes to `renderPrompt("<name>", { … })`.
 *
 * @param name Prompt name.
 * @returns Placeholder names.
 */
function filledByCode(name: (typeof PROMPT_NAMES)[number]): string[] {
    const source = readFileSync(new URL(SOURCES[name], import.meta.url), "utf8");
    const start = source.indexOf(`renderPrompt("${name}", {`);
    assert.ok(start >= 0, `${SOURCES[name]} renders prompts/${name}.md`);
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
        it(`prompts/${name}.md gets exactly the placeholders it uses`, () => {
            assert.deepEqual(filledByCode(name).sort(), promptPlaceholders(name).sort());
        });
    }

    it("refuses missing or unknown values", () => {
        assert.throws(
            () => renderPrompt("bind-parameters", { CURRENT_TIME: "now" }),
            PromptPlaceholderError,
        );
        assert.throws(
            () => renderPrompt("bind-parameters", { CURRENT_TIME: "now", SCHEMA: "{}", EXTRA: "" }),
            /EXTRA not used/,
        );
    });

    it("inserts values verbatim, never as template", () => {
        const text = renderPrompt("bind-parameters", { CURRENT_TIME: "{SCHEMA}", SCHEMA: "{}" });
        assert.match(text, /\{SCHEMA\} Use the format/);
    });
});
