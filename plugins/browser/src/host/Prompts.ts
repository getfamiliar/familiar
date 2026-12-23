import { readFileSync } from "node:fs";
import * as path from "node:path";
import {
    isSafeIncludePath,
    type Logger,
    type ParsedTemplate,
    parseTemplate,
    renderTemplate,
} from "@getfamiliar/shared";

/** The plugin's model prompts, files in {@link PROMPT_FOLDER}. */
export const PROMPT_NAMES = [
    "recorder",
    "recorder-editing",
    "recorder-importing",
    "bind-parameters",
    "pick",
] as const;
export type PromptName = (typeof PROMPT_NAMES)[number];

/** Workspace folder of the prompts (seeded from `workspace-template/`). */
export const PROMPT_FOLDER = "system/browser";

/** Leading YAML frontmatter block. */
const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;

/** A prompt file does not exist in the workspace. */
export class PromptMissingError extends Error {
    /**
     * @param file Workspace-relative path of the prompt.
     */
    constructor(file: string) {
        super(
            `the prompt workspace/${file} is missing — restore it from the workspace's git history or from the browser plugin's workspace-template/${file}`,
        );
        this.name = "PromptMissingError";
    }
}

/**
 * The model prompts in the workspace folder `system/browser/`. They are
 * read on every use, so an edit applies to the next model call.
 *
 * The files are the user's to edit, so a wrong placeholder does not fail a
 * run: an unknown one stays verbatim, and each problem is logged once.
 */
export class BrowserPrompts {
    private readonly reported = new Set<string>();

    /**
     * @param workspaceDir Host path of the workspace.
     * @param log Logger for template problems.
     */
    constructor(
        private readonly workspaceDir: string,
        private readonly log: Pick<Logger, "warn">,
    ) {}

    /**
     * Render a prompt with its placeholder values. Values are inserted
     * verbatim (never scanned for placeholders).
     *
     * @param name Prompt name.
     * @param values The placeholder values the code provides.
     * @returns The prompt text.
     * @throws {PromptMissingError} When the file does not exist.
     */
    render(name: PromptName, values: Readonly<Record<string, string>>): string {
        const parsed = this.parse(name);
        const used = new Set(parsed.uses.map((use) => use.name));
        const file = `${PROMPT_FOLDER}/${name}.md`;
        const problems = [
            ...parsed.warnings,
            ...[...used]
                .filter((placeholder) => !(placeholder in values))
                .map(
                    (placeholder) => `${file}: unknown placeholder {${placeholder}} kept verbatim`,
                ),
            ...Object.keys(values)
                .filter((placeholder) => !used.has(placeholder))
                .map(
                    (placeholder) =>
                        `${file}: {${placeholder}} is not used, the model doesn't get that information`,
                ),
        ];
        for (const problem of problems) {
            if (!this.reported.has(problem)) {
                this.reported.add(problem);
                this.log.warn(`browser prompt template: ${problem}`);
            }
        }
        const rendered = renderTemplate(parsed, new Map(Object.entries(values)));
        return [rendered.system, rendered.userHead].filter((part) => part !== "").join("\n\n");
    }

    /**
     * The `{NAME}` placeholders a prompt uses.
     *
     * @param name Prompt name.
     * @returns Distinct names, in order of first use.
     * @throws {PromptMissingError} When the file does not exist.
     */
    placeholders(name: PromptName): string[] {
        return [...new Set(this.parse(name).uses.map((use) => use.name))];
    }

    /**
     * Read and parse a prompt file.
     *
     * @param name Prompt name.
     * @returns The parsed template.
     * @throws {PromptMissingError} When the file does not exist.
     */
    private parse(name: PromptName): ParsedTemplate {
        const file = `${PROMPT_FOLDER}/${name}.md`;
        const source = this.read(file);
        if (source === null) {
            throw new PromptMissingError(file);
        }
        return parseTemplate(source, {
            templateName: file,
            readInclude: (relativePath) => this.read(relativePath),
            templateSources: {},
        });
    }

    /**
     * Read a workspace file without its frontmatter.
     *
     * @param relativePath Workspace-relative path.
     * @returns The text, or `null` when the path is unsafe or the file does not exist.
     * @throws {Error} On read errors other than "not found".
     */
    private read(relativePath: string): string | null {
        if (!isSafeIncludePath(relativePath)) {
            return null;
        }
        try {
            const text = readFileSync(path.join(this.workspaceDir, relativePath), "utf8");
            return text.replace(FRONTMATTER, "");
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") {
                return null;
            }
            throw err;
        }
    }
}
