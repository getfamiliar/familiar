import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseTemplate, renderTemplate } from "@getfamiliar/shared";

/** The model prompts the plugin ships in its `prompts/` folder. */
export const PROMPT_NAMES = [
    "recorder",
    "recorder-editing",
    "recorder-importing",
    "bind-parameters",
    "pick",
] as const;
export type PromptName = (typeof PROMPT_NAMES)[number];

/** A prompt was rendered with missing or unknown placeholder values (a bug). */
export class PromptPlaceholderError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "PromptPlaceholderError";
    }
}

/** Loaded prompt files, by name (read once per process). */
const loaded = new Map<PromptName, string>();

/**
 * The plugin's package folder: the nearest folder above this module that
 * holds a `package.json` (the same from `src/` under tsx and from `build/`).
 *
 * @returns Absolute path.
 * @throws Error when there is none.
 */
function packageRoot(): string {
    let dir = path.dirname(fileURLToPath(import.meta.url));
    while (!existsSync(path.join(dir, "package.json"))) {
        const parent = path.dirname(dir);
        if (parent === dir) {
            throw new Error("the browser plugin's package.json was not found above its code");
        }
        dir = parent;
    }
    return dir;
}

/**
 * The text of a prompt file.
 *
 * @param name Prompt name (`prompts/<name>.md`).
 * @returns Its markdown.
 */
export function promptSource(name: PromptName): string {
    const cached = loaded.get(name);
    if (cached !== undefined) {
        return cached;
    }
    const text = readFileSync(path.join(packageRoot(), "prompts", `${name}.md`), "utf8");
    loaded.set(name, text);
    return text;
}

/**
 * The `{NAME}` placeholders a prompt file uses.
 *
 * @param name Prompt name.
 * @returns Distinct names, in order of first use.
 */
export function promptPlaceholders(name: PromptName): string[] {
    const parsed = parseTemplate(promptSource(name), {
        templateName: `prompts/${name}.md`,
        readInclude: () => null,
        templateSources: {},
    });
    return [...new Set(parsed.uses.map((use) => use.name))];
}

/**
 * Render a prompt file with its placeholder values. Values are inserted
 * verbatim (never scanned for placeholders).
 *
 * @param name Prompt name.
 * @param values A value for every placeholder the file uses, and no others.
 * @returns The prompt text.
 * @throws {PromptPlaceholderError} When values and placeholders differ.
 */
export function renderPrompt(name: PromptName, values: Readonly<Record<string, string>>): string {
    const used = promptPlaceholders(name);
    const missing = used.filter((placeholder) => !(placeholder in values));
    const unused = Object.keys(values).filter((placeholder) => !used.includes(placeholder));
    if (missing.length > 0 || unused.length > 0) {
        throw new PromptPlaceholderError(
            `prompts/${name}.md: ${missing.length > 0 ? `no value for ${missing.join(", ")}` : ""}${missing.length > 0 && unused.length > 0 ? "; " : ""}${unused.length > 0 ? `${unused.join(", ")} not used` : ""}`,
        );
    }
    const parsed = parseTemplate(promptSource(name), {
        templateName: `prompts/${name}.md`,
        readInclude: () => null,
        templateSources: {},
    });
    return renderTemplate(parsed, new Map(Object.entries(values))).system;
}
