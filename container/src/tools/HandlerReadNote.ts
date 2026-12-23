import path from "node:path";
import { matchesAnyGlob, topicFromHandlerPath } from "@getfamiliar/shared";
import {
    DEFAULT_MAX_STEPS_CEILING,
    DEFAULT_MAX_STEPS_PER_RUN,
} from "../agent-runner/StepBudget.js";
import {
    HANDLER_FRONTMATTER_FIELDS,
    HandlerFile,
    type HandlerFileHeader,
    splitFrontmatter,
} from "../HandlerFile.js";
import { PassedConfig } from "../utils/PassedConfig.js";

/**
 * Largest file `fs_read` inspects for a handler note. Handler files are a
 * few KiB; anything bigger is not worth parsing on every read.
 */
export const HANDLER_NOTE_MAX_BYTES = 64 * 1024;

/** File name of a skill recipe; it lives in a topic-shaped path but is never a handler. */
const SKILL_FILE_NAME = "SKILL.md";

/** The run calling `fs_read`, as far as the note needs it to find its own handler. */
export interface ReadingRun {
    /** The run's topic (`agentruns.topic`). */
    readonly topic: string;
    /** Whether the topic must resolve exactly (`agentruns.is_exact_topic`). */
    readonly isExactTopic: boolean;
}

/**
 * The note `fs_read` puts under its header line when the model reads a
 * handler file other than its own run's handler.
 *
 * Models tend to "test" a freshly written handler by reading it and
 * following its instructions themselves — under their own model, step
 * budget, tools and chat context, so the handler's frontmatter never takes
 * effect. The note names the settings that differ and points to
 * `start_subagent`. When the handler would not load, the note carries the
 * load error instead, which is just as useful while writing one.
 *
 * Only files that are recognizably handlers get a note: a topic-shaped path
 * (`topicFromHandlerPath`), not a skill recipe (`SKILL.md`), not under
 * `core.writablePaths` (never loaded as a handler) and a frontmatter that
 * names at least one handler field — so knowledge files like
 * `people/anna.md` stay quiet.
 *
 * @param relativePath Workspace-relative path of the file read.
 * @param source The whole file content.
 * @param readingRun The calling run; `undefined` when unknown (no comparison, no own-handler check).
 * @returns The note line (ending in a newline), or `null` when none applies.
 */
export function buildHandlerReadNote(
    relativePath: string,
    source: string,
    readingRun: ReadingRun | undefined,
): string | null {
    const topic = topicFromHandlerPath(relativePath);
    if (topic === null || path.posix.basename(relativePath) === SKILL_FILE_NAME) {
        return null;
    }
    if (matchesAnyGlob(PassedConfig.get<string[]>("core.writablePaths") ?? [], relativePath)) {
        return null;
    }

    let handler: HandlerFile;
    try {
        if (!hasHandlerFrontmatter(relativePath, source)) {
            return null;
        }
        handler = HandlerFile.read(relativePath);
    } catch (err) {
        return `<note: this handler (topic \`${topic}\`) would fail to load: ${loadErrorText(err)}. Fix it before running it.>\n`;
    }

    const ownHandler = loadOwnHandler(readingRun);
    if (ownHandler?.relativePath === handler.relativePath) {
        return null;
    }

    const differences =
        ownHandler === null ? [] : listDifferences(handler.header, ownHandler.header);
    const intro = `<note: this is the handler for topic \`${topic}\`. Its frontmatter takes effect only when it runs as its own agentrun, not in this run`;
    const comparison = differences.length > 0 ? `, which differs: ${differences.join(", ")}.` : ".";
    return (
        `${intro}${comparison} To execute or test it, call start_subagent with topic "${topic}" ` +
        "(fresh context, its own model and step budget) instead of following its instructions yourself.>\n"
    );
}

/**
 * Whether the file's frontmatter names at least one handler field.
 *
 * @param relativePath Workspace-relative path (for parse errors).
 * @param source The whole file content.
 * @returns `true` when a known handler field is present.
 * @throws When the YAML frontmatter is malformed or not a mapping.
 */
function hasHandlerFrontmatter(relativePath: string, source: string): boolean {
    const { frontmatter } = splitFrontmatter(relativePath, source);
    if (frontmatter === null) {
        return false;
    }
    return HANDLER_FRONTMATTER_FIELDS.some((field) => field in frontmatter);
}

/**
 * The calling run's own handler file, or `null` when unknown or unloadable.
 *
 * @param readingRun The calling run.
 * @returns The loaded handler.
 */
function loadOwnHandler(readingRun: ReadingRun | undefined): HandlerFile | null {
    if (readingRun === undefined) {
        return null;
    }
    try {
        return HandlerFile.load(readingRun.topic, { isExactTopic: readingRun.isExactTopic });
    } catch {
        // The run's own handler loaded when the run started; if it no longer
        // does (edited meanwhile), the note just leaves out the comparison.
        return null;
    }
}

/**
 * Load error text without the absolute workspace prefix.
 *
 * @param err What `HandlerFile.read` threw.
 * @returns The message.
 */
function loadErrorText(err: unknown): string {
    const message = err instanceof Error ? err.message : String(err);
    return message.replaceAll(`${HandlerFile.getWorkspaceRoot()}/`, "");
}

/**
 * The run settings a handler's frontmatter decides, as display strings with
 * the defaults filled in.
 *
 * @param header A handler header (process-wide defaults already merged).
 * @returns Setting name → effective value.
 */
function effectiveSettings(header: HandlerFileHeader): ReadonlyMap<string, string> {
    const maxSteps = header.maxSteps ?? DEFAULT_MAX_STEPS_PER_RUN;
    const ceiling = Math.max(maxSteps, header.maxStepsCeiling ?? DEFAULT_MAX_STEPS_CEILING);
    return new Map([
        ["model", header.model ?? "default model"],
        ["maxSteps", String(maxSteps)],
        ["maxStepsCeiling", String(ceiling)],
        ["tools", listOrDefault(header.tools, "core")],
        ["skills", listOrDefault(header.skills, "none")],
        ["systemPrompt", header.systemPrompt ?? "default"],
        ["outputChat", String(header.outputChat === true)],
        ["isolated", String(header.isolated === true)],
    ]);
}

/**
 * A frontmatter list as display text.
 *
 * @param entries The list, if declared.
 * @param fallback Text for an omitted or empty list.
 * @returns The comma-joined entries or the fallback.
 */
function listOrDefault(entries: readonly string[] | undefined, fallback: string): string {
    return entries !== undefined && entries.length > 0 ? entries.join(", ") : fallback;
}

/**
 * The settings in which the read handler differs from the calling run's.
 *
 * @param read Header of the handler that was read.
 * @param own Header of the calling run's handler.
 * @returns One `<name> <value> (this run: <value>)` entry per difference.
 */
function listDifferences(read: HandlerFileHeader, own: HandlerFileHeader): string[] {
    const ownSettings = effectiveSettings(own);
    const differences: string[] = [];
    for (const [name, value] of effectiveSettings(read)) {
        const ownValue = ownSettings.get(name);
        if (ownValue !== value) {
            differences.push(`${name} ${value} (this run: ${ownValue})`);
        }
    }
    return differences;
}
