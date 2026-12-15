import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { parseTemplate, renderTemplate } from "@getfamiliar/shared";
import { isIsolatedHandler } from "./RunGuard.js";

const TEMPLATE_DIR = path.join(import.meta.dirname, "..", "..", "workspace-template");
const HANDLER = readFileSync(path.join(TEMPLATE_DIR, "research", "run.md"), "utf8");
const PROMPT_TEMPLATE = "prompts/research.md";

describe("research/run.md", () => {
    it("is isolated and renders its own template", () => {
        assert.ok(isIsolatedHandler(HANDLER));
        assert.match(HANDLER, new RegExp(`^systemPrompt: ${PROMPT_TEMPLATE}$`, "m"));
    });

    it("tells the researcher the current time, after the cache marker", () => {
        const body = HANDLER.replace(/^---\n[\s\S]*?\n---\n/, "");
        const parsed = parseTemplate(
            readFileSync(path.join(TEMPLATE_DIR, PROMPT_TEMPLATE), "utf8"),
            {
                templateName: PROMPT_TEMPLATE,
                readInclude: () => null,
                templateSources: { HANDLER_CONTENT: body },
            },
        );
        assert.deepEqual(parsed.warnings, []);
        const time = parsed.uses.find((use) => use.name === "CURRENT_TIME");
        assert.ok(time, "uses {CURRENT_TIME}");
        assert.equal(time.isBeforeMarker, false);
        const rendered = renderTemplate(
            parsed,
            new Map([["CURRENT_TIME", "Tuesday, 2026-12-15T18:30:00 in timezone Europe/Berlin"]]),
        );
        assert.match(rendered.userHead, /2026-12-15T18:30:00 in timezone Europe\/Berlin/);
        assert.doesNotMatch(rendered.system, /CURRENT_TIME|2026-12-15/);
        assert.match(rendered.system, /^# Researcher/);
    });
});
