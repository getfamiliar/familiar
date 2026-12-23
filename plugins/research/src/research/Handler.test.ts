import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { parseTemplate, renderTemplate } from "@getfamiliar/shared";
import { isIsolatedHandler } from "./RunGuard.js";

const HANDLER_PATH = "system/research/run.md";
const HANDLER = readFileSync(
    path.join(import.meta.dirname, "..", "..", "workspace-template", HANDLER_PATH),
    "utf8",
);

describe(HANDLER_PATH, () => {
    it("is isolated and renders only its own body", () => {
        assert.ok(isIsolatedHandler(HANDLER));
        assert.match(HANDLER, /^systemPrompt: none$/m);
    });

    it("tells the researcher the current time, after the cache marker", () => {
        const body = HANDLER.replace(/^---\n[\s\S]*?\n---\n/, "");
        const parsed = parseTemplate(body, {
            templateName: HANDLER_PATH,
            readInclude: () => null,
            templateSources: {},
        });
        assert.deepEqual(parsed.warnings, []);
        const rendered = renderTemplate(
            parsed,
            new Map([["CURRENT_TIME", "Tuesday, 2026-12-15T18:30:00 in timezone Europe/Berlin"]]),
        );
        assert.match(rendered.userHead, /2026-12-15T18:30:00 in timezone Europe\/Berlin/);
        assert.doesNotMatch(rendered.system, /CURRENT_TIME|2026-12-15/);
        assert.match(rendered.system, /^# Researcher/);
    });
});
