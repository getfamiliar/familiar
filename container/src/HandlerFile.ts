import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { matchesAnyGlob, resolveHandlerPath } from "@getfamiliar/shared";
import { parse as parseYaml } from "yaml";
import { DEFAULT_MAX_STEPS_PER_RUN } from "./agent-runner/StepBudget.js";
import { PassedConfig } from "./utils/PassedConfig.js";

/**
 * Parsed shape of a handler file's YAML frontmatter.
 *
 * All fields are optional — a handler may omit frontmatter entirely.
 * Frontmatter that *is* present is still type-checked: a `model: 123`
 * is a malformed handler, not an unset one.
 *
 * Fields left undefined by a handler are filled at finalize time from
 * the process-wide defaults registered via
 * {@link HandlerFile.setHeaderDefaults}.
 */
export interface HandlerFileHeader {
    /** Model ref: an `inference.aliases` key (e.g. `fast`) or a provider-specific model id (e.g. `meta-llama/Meta-Llama-3.1-8B-Instruct`), optionally with an `@<level>` reasoning suffix (`smart@high`). */
    readonly model?: string;
    /** Sampling temperature passed to the model. */
    readonly temperature?: number;
    /**
     * Tools exposed to this handler's agent loop, as a list of entries
     * (a comma-separated string or a YAML list). Each entry is an
     * explicit tool name (`send_chat`), a `*`-glob (`atlassian_*`), or
     * a group name (`all`, `mcp`, `none`, curated groups like `core` /
     * `fs` / `reflection`, plus one auto-group per MCP id and per
     * plugin id). Entries resolve independently and are unioned. See
     * `tools/ToolsExpressionParser.ts` for resolution details.
     *
     * Omitted, an empty list, or an empty string ⇒ the implicit `core`
     * default. To expose nothing, use `none`. The built-in group `all` is
     * the escape hatch for handlers that want every available tool.
     *
     * Globs in a YAML list must be quoted (`"cal_*"`) since a leading
     * `*` is a YAML alias indicator; in a comma string they need no
     * quoting (`core, cal_*`).
     */
    readonly tools?: readonly string[];
    /**
     * Maximum number of tokens the model is allowed to generate in any
     * single step of the tool-loop. Bounds worst-case latency and the
     * size of `result_text` rows when a model goes off the rails into
     * a long monologue (e.g. simulating a transcript).
     *
     * When omitted, the cap is derived per-run from the resolved model's
     * metadata: the model's `outputLimit`, else a configurable fraction
     * (default 70%) of `contextLimit` (see `deriveMaxOutputTokens`). When
     * declared, the value is kept but clamped down to that model ceiling,
     * so a handler can never request more output than the model / context
     * allows.
     */
    readonly maxOutputTokens?: number;
    /**
     * Maximum number of retries after the first attempt on retryable
     * inference errors (`APICallError.isRetryable === true` — typically
     * 408/429/5xx, including 504 gateway timeouts). `0` disables retries.
     * Each retry postpones the agentrun by setting a future
     * `not_before` so the watcher can serve other rows in the
     * meantime. When omitted, falls back to the passed config
     * `inference.maxRetries` and finally to the hardcoded default of 10.
     */
    readonly maxRetries?: number;
    /**
     * Hard cap on the agent loop's steps (model calls) per agentrun. A run
     * that still wants to call tools at the cap fails with
     * `StepLimitReachedError`. When omitted, the runner's default of 15
     * applies (`DEFAULT_MAX_STEPS_PER_RUN`).
     */
    readonly maxSteps?: number;
    /**
     * Hard ceiling the run's step budget may grow to through
     * `extend_step_budget` (granted by the step-extension judge). Equal to
     * `maxSteps` turns extensions off. When omitted, the runner's default
     * of 60 applies (`DEFAULT_MAX_STEPS_CEILING`), raised to `maxSteps`
     * when that is higher.
     */
    readonly maxStepsCeiling?: number;
    /**
     * When `true`, the agentrun's final `result_text` is also persisted
     * to the `chatmessages` table as an assistant message on the parent
     * event's channel. Useful for chat handlers running on models that
     * stubbornly emit text instead of calling `send_chat` — the agent's
     * natural reply still reaches the user. Default `false`.
     *
     * Note: if the model ALSO calls `send_chat`, both rows are stored
     * and the user sees duplicates. Choose one or the other per handler.
     */
    readonly outputChat?: boolean;
    /**
     * Cron expression triggering this handler. Honoured by the host's
     * cronjob scheduler — friendly-node-cron grammar (`every monday at
     * 8 am`) or a raw cron expression. The container does not act on
     * this field; it is declared here so the YAML validator accepts it
     * and the schema stays self-documenting.
     */
    readonly cron?: string;
    /**
     * Selects the prompt template the run is rendered from.
     *
     * - `default` (also when absent) — the workspace-root `PROMPT.md`.
     * - `none` — the handler body alone: no workspace framing, no runtime
     *   facts. Use for very fixed tasks where the handler body fully
     *   specifies the work and the "you are an assistant" framing would
     *   only bias the model.
     * - `<path.md>` — a workspace-relative template file, e.g.
     *   `prompts/minimal.md`.
     */
    readonly systemPrompt?: string;
    /**
     * Token cap for inline tool-call results before the runner spills the
     * full result to a scratch file. Used as the upper bound in the
     * effective offload threshold `min(0.25 * model_context_window, cap)`;
     * when set it overrides the passed config `core.toolCallOffloadingLimit`
     * (from `config.yml`), which in turn falls back to
     * `DEFAULT_TOOL_CALL_OFFLOADING_LIMIT` from `@getfamiliar/shared`. Set
     * per handler when a handler is known to
     * produce especially large results and the agent should see more of
     * them inline — or, conversely, to force aggressive offloading on a
     * noisy handler.
     */
    readonly toolCallOffloadingLimit?: number;
    /**
     * Skills preloaded into the prompt, as a list of skill ids (a
     * comma-separated string or a YAML list). Each id names
     * `skills/<id>/SKILL.md`; its body is rendered into the
     * `{PRELOADED_SKILLS}` placeholder and the `tools` declared in its
     * frontmatter are added to this handler's preloaded toolset (see
     * `SkillFile.ts`).
     */
    readonly skills?: readonly string[];
    /**
     * Serializes this handler's agentruns. `true`: at most one run of
     * this handler file at a time. A name (`chat`): at most one run of
     * *all* handlers declaring that name at a time — e.g. every chat
     * handler shares `chat`, because the chat history is one global log
     * and two quick messages must not be answered in parallel from it.
     * Waiting runs start in pick order (priority, then id); a run's own
     * subagents are exempt. Default `false`: runs start immediately. See
     * {@link handlerSerialKey}.
     */
    readonly serial?: boolean | string;
    /**
     * Quarantine mode for handlers that read untrusted content (the
     * research plugin's `system/research/run.md`). `true` gives the run exactly
     * the tools its `tools:` names — no `tool_list` / `tool_call` /
     * `tool_describe`, no heuristic preload, of the container built-ins
     * only `fs_read` and that confined to the run's own
     * `/scratch/<event-id>/` — and no plugin prompt content (appenders,
     * plugin placeholders). Requires an explicit `tools:` and a
     * `systemPrompt` other than `default`, since `PROMPT.md` pulls in
     * `SOUL.md`, banners and other personal context. Default `false`.
     */
    readonly isolated?: boolean;
}

/**
 * Every frontmatter field a handler file understands, as a set. Typed as a
 * full record over {@link HandlerFileHeader}, so a new header field cannot
 * be forgotten here.
 */
const HANDLER_FRONTMATTER_FIELD_SET: Readonly<Record<keyof HandlerFileHeader, true>> = {
    model: true,
    temperature: true,
    tools: true,
    maxOutputTokens: true,
    maxRetries: true,
    maxSteps: true,
    maxStepsCeiling: true,
    outputChat: true,
    cron: true,
    systemPrompt: true,
    toolCallOffloadingLimit: true,
    skills: true,
    serial: true,
    isolated: true,
};

/**
 * Names of the frontmatter fields a handler file understands (see
 * {@link HandlerFileHeader}). A markdown file whose frontmatter carries none
 * of them is not recognizably a handler.
 */
export const HANDLER_FRONTMATTER_FIELDS: readonly string[] = Object.keys(
    HANDLER_FRONTMATTER_FIELD_SET,
);

/** Pair returned by the parser before defaults are applied. */
interface DeclaredFile {
    readonly header: HandlerFileHeader;
    readonly body: string;
}

/**
 * One parsed handler markdown file.
 *
 * Two ways to construct:
 *
 * - {@link HandlerFile.read} — read and parse one specific file under
 *   the configured workspace root.
 * - {@link HandlerFile.load} — resolve a topic to the one handler file
 *   that runs for it (see `HandlerResolution.ts` in `shared/`).
 *
 * Both paths are synchronous: handler files are small local-disk
 * markdown, so blocking the event loop briefly during construction is
 * preferable to async contagion through every caller.
 *
 * The workspace root and per-field header defaults are process-wide
 * configuration; see {@link HandlerFile.setWorkspaceRoot} and
 * {@link HandlerFile.setHeaderDefaults}.
 */
export class HandlerFile {
    /** Absolute mount path of the workspace. Default `/workspace`. */
    private static workspaceRoot: string = "/workspace";
    /** Defaults applied per-field at finalize time when the YAML omits a field. */
    private static headerDefaults: HandlerFileHeader = {};

    /** Workspace-relative path the file was loaded from (e.g. `chat/telegram.md`). */
    readonly relativePath: string;
    /** Absolute path on disk: `<workspaceRoot> + relativePath` at construction time. */
    readonly path: string;
    /** Parsed YAML header with static defaults applied per-field. */
    readonly header: HandlerFileHeader;
    /** Markdown body following the frontmatter (or the whole file if no frontmatter). */
    readonly body: string;
    /**
     * Workspace-relative path of the folder-form twin that lost against
     * this file (`mail/new/ms365/index.md` when `mail/new/ms365.md` was
     * loaded), or `null`. Only one of the two forms is allowed; the
     * runner warns when this is set.
     */
    readonly shadowedPath: string | null;

    private constructor(
        relativePath: string,
        absolutePath: string,
        header: HandlerFileHeader,
        body: string,
        shadowedPath: string | null = null,
    ) {
        this.relativePath = relativePath;
        this.path = absolutePath;
        this.header = header;
        this.body = body;
        this.shadowedPath = shadowedPath;
    }

    /**
     * Read and parse the file at `<workspaceRoot>/<relativePath>`.
     * Synchronous: blocks while the file is read from disk and the
     * YAML is parsed.
     *
     * @param relativePath Workspace-relative path, with or without a
     *   leading `/`. Used as-is for {@link relativePath}; the absolute
     *   path is resolved against the static workspace root.
     * @throws If the file does not exist, fs read fails, the YAML
     *   frontmatter (if present) is malformed or not a mapping, or any
     *   declared header field has the wrong type.
     */
    static read(relativePath: string): HandlerFile {
        const normalized = relativePath.replace(/^\/+/, "");
        const absolute = path.join(HandlerFile.workspaceRoot, normalized);
        const declared = parseFile(absolute);
        return new HandlerFile(
            normalized,
            absolute,
            mergeDefaults(declared.header, HandlerFile.headerDefaults),
            declared.body,
        );
    }

    /**
     * Resolve the handler file for a topic and construct it. The topic
     * is the handler's whole address; for `chat:telegram:group`:
     *
     *   1. `chat/telegram/group.md`, then `chat/telegram/group/index.md`
     *   2. `chat/telegram.md`, then `chat/telegram/index.md`
     *   3. `chat/index.md`
     *
     * With `isExactTopic` only level 1 is tried. The first existing
     * file is the handler — nothing is merged from other levels. When
     * both forms of the winning level exist, the file form wins and the
     * loser is recorded in {@link shadowedPath}.
     *
     * @param topic Colon-separated topic, e.g. `chat:telegram:group`.
     * @param options `isExactTopic` — `true` forbids falling back up the
     *   topic chain (subagents, cron, scheduled wake-ups).
     * @throws If no candidate file exists, the winning file lives under
     *   `core.writablePaths`, or it fails the parsing checks of
     *   {@link read}.
     */
    static load(topic: string, options: { readonly isExactTopic: boolean }): HandlerFile {
        const resolution = resolveHandlerPath(topic, options, (relativePath) =>
            existsSync(path.join(HandlerFile.workspaceRoot, relativePath)),
        );
        if (resolution === null) {
            throw new Error(
                `Handler not found for topic="${topic}"${options.isExactTopic ? " (exact match required)" : ""}`,
            );
        }

        // Security boundary: a handler file living under `core.writablePaths`
        // (e.g. `wiki/**`) must never execute. Those paths are writable by
        // non-privileged runs, so executing one as a handler would let a
        // non-privileged run author its own (potentially privileged) handler.
        // Re-read the env per call so the check needs no module-load ordering
        // and stays test-friendly.
        const relativePath = resolution.relativePath;
        if (matchesAnyGlob(PassedConfig.get<string[]>("core.writablePaths") ?? [], relativePath)) {
            throw new Error(
                `Refusing to load handler "${relativePath}": it lives under a core.writablePaths ` +
                    `location, which non-privileged runs can write. Files in writable paths ` +
                    `(e.g. wiki/**) are never executable as handlers.`,
            );
        }

        const absolute = path.join(HandlerFile.workspaceRoot, relativePath);
        const declared = parseFile(absolute);
        return new HandlerFile(
            relativePath,
            absolute,
            mergeDefaults(declared.header, HandlerFile.headerDefaults),
            declared.body,
            resolution.shadowedPath,
        );
    }

    /**
     * Override the absolute workspace mount path. Process-wide; the
     * change is visible to every subsequent {@link HandlerFile}
     * construction. Tests should call this in their setup; production
     * code keeps the default `/workspace`.
     */
    static setWorkspaceRoot(absoluteDir: string): void {
        HandlerFile.workspaceRoot = absoluteDir;
    }

    /**
     * Read the currently configured workspace root. Other workspace-
     * aware modules (e.g. `buildPromptParts` reading `PROMPT.md` and its
     * includes) use this so the workspace location has a single source
     * of truth.
     */
    static getWorkspaceRoot(): string {
        return HandlerFile.workspaceRoot;
    }

    /**
     * Set defaults applied per-field at finalize time when the YAML
     * header omits a field. Process-wide; the change is visible to
     * every subsequent {@link HandlerFile} construction. Pass `{}` to
     * clear.
     */
    static setHeaderDefaults(defaults: HandlerFileHeader): void {
        HandlerFile.headerDefaults = defaults;
    }
}

/**
 * Read and parse a handler file at the given absolute path. Returns
 * the *declared* header (only fields actually present in YAML) plus
 * the body. Process-wide defaults are applied later.
 *
 * @throws If the file is missing, the YAML is malformed, or any
 *   declared field has the wrong type.
 */
function parseFile(absolute: string): DeclaredFile {
    const source = readFileSync(absolute, "utf8");
    return parseHandler(absolute, source);
}

/**
 * Split a markdown file into its YAML frontmatter mapping (optional) and
 * the trimmed body. Shared by handler files and skill files.
 *
 * @param filePath File path, for error messages.
 * @param source The file text.
 * @returns The parsed frontmatter (`null` when absent or empty) and the body.
 * @throws If the YAML block is present but malformed or not a mapping.
 */
export function splitFrontmatter(
    filePath: string,
    source: string,
): { readonly frontmatter: Record<string, unknown> | null; readonly body: string } {
    const trimmed = source.trim();
    const match = trimmed.match(/^---\r?\n([\s\S]*?)\r?\n?---\r?\n?([\s\S]*)$/);
    if (!match) {
        return { frontmatter: null, body: trimmed };
    }

    let parsed: unknown;
    try {
        parsed = parseYaml(match[1]);
    } catch (err) {
        throw new Error(
            `${filePath}: failed to parse YAML frontmatter: ${err instanceof Error ? err.message : String(err)}`,
        );
    }

    const body = (match[2] ?? "").trim();
    if (parsed === null || parsed === undefined) {
        return { frontmatter: null, body };
    }
    if (typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`${filePath}: YAML frontmatter must be a mapping`);
    }
    return { frontmatter: parsed as Record<string, unknown>, body };
}

/**
 * Split a handler file into YAML frontmatter (optional) and markdown
 * body, validating the header into a {@link HandlerFileHeader}. The
 * returned header reflects only what the YAML declared; defaults are
 * applied by the caller.
 *
 * @throws If the YAML block is present but malformed, or any declared
 *   field has the wrong type.
 */
function parseHandler(filePath: string, source: string): DeclaredFile {
    const { frontmatter: raw, body } = splitFrontmatter(filePath, source);
    if (raw === null) {
        return { header: {}, body };
    }
    const header: HandlerFileHeader = {
        model: optionalString(filePath, raw, "model"),
        temperature: optionalNumber(filePath, raw, "temperature"),
        tools: optionalStringList(filePath, raw, "tools"),
        maxOutputTokens: optionalPositiveInteger(filePath, raw, "maxOutputTokens"),
        maxRetries: optionalNonNegativeInteger(filePath, raw, "maxRetries"),
        maxSteps: optionalPositiveInteger(filePath, raw, "maxSteps"),
        maxStepsCeiling: optionalPositiveInteger(filePath, raw, "maxStepsCeiling"),
        outputChat: optionalBoolean(filePath, raw, "outputChat"),
        cron: optionalString(filePath, raw, "cron"),
        systemPrompt: optionalSystemPrompt(filePath, raw),
        toolCallOffloadingLimit: optionalPositiveInteger(filePath, raw, "toolCallOffloadingLimit"),
        skills: optionalSkillIds(filePath, raw),
        serial: optionalSerial(filePath, raw),
        isolated: optionalBoolean(filePath, raw, "isolated"),
    };
    assertIsolationRequirements(filePath, header);
    assertStepCeiling(filePath, header);

    return { header, body };
}

/**
 * Merge a declared header with process-wide defaults. A declared
 * `undefined` (field not present in YAML) falls through to the
 * default; a declared value always wins.
 */
function mergeDefaults(
    declared: HandlerFileHeader,
    defaults: HandlerFileHeader,
): HandlerFileHeader {
    return {
        model: declared.model ?? defaults.model,
        temperature: declared.temperature ?? defaults.temperature,
        tools: declared.tools ?? defaults.tools,
        maxOutputTokens: declared.maxOutputTokens ?? defaults.maxOutputTokens,
        maxRetries: declared.maxRetries ?? defaults.maxRetries,
        maxSteps: declared.maxSteps ?? defaults.maxSteps,
        maxStepsCeiling: declared.maxStepsCeiling ?? defaults.maxStepsCeiling,
        outputChat: declared.outputChat ?? defaults.outputChat,
        cron: declared.cron ?? defaults.cron,
        systemPrompt: declared.systemPrompt ?? defaults.systemPrompt,
        toolCallOffloadingLimit:
            declared.toolCallOffloadingLimit ?? defaults.toolCallOffloadingLimit,
        skills: declared.skills ?? defaults.skills,
        serial: declared.serial ?? defaults.serial,
        // Never defaulted: isolation is a property of one handler file.
        isolated: declared.isolated,
    };
}

/**
 * Refuse a `maxStepsCeiling` below the run's start budget.
 *
 * @param filePath Handler path (for the error).
 * @param header The parsed header.
 * @throws Error when the ceiling is lower than `maxSteps` (or its default).
 */
function assertStepCeiling(filePath: string, header: HandlerFileHeader): void {
    if (header.maxStepsCeiling === undefined) {
        return;
    }
    const start = header.maxSteps ?? DEFAULT_MAX_STEPS_PER_RUN;
    if (header.maxStepsCeiling < start) {
        throw new Error(
            `${filePath}: maxStepsCeiling (${header.maxStepsCeiling}) must not be lower than maxSteps (${start})`,
        );
    }
}

/**
 * Refuse an `isolated: true` handler that would leak context into the
 * quarantined run: without an explicit `tools:` it would get the
 * implicit `core` group, and the default `PROMPT.md` embeds `SOUL.md`,
 * banners and the skill list.
 *
 * @param filePath Handler path, for error messages.
 * @param header The declared header.
 * @throws When an isolated handler lacks `tools:` or uses the default template.
 */
function assertIsolationRequirements(filePath: string, header: HandlerFileHeader): void {
    if (header.isolated !== true) {
        return;
    }
    if (header.tools === undefined || header.tools.length === 0) {
        throw new Error(
            `${filePath}: an isolated handler must list its tools explicitly in "tools:" (it never gets the implicit core group)`,
        );
    }
    if (header.systemPrompt === undefined || header.systemPrompt === DEFAULT_SYSTEM_PROMPT) {
        throw new Error(
            `${filePath}: an isolated handler needs "systemPrompt: none" or its own template — the default PROMPT.md embeds SOUL.md, banners and other personal context`,
        );
    }
}

/** `systemPrompt` value selecting the workspace-root `PROMPT.md`. */
const DEFAULT_SYSTEM_PROMPT = "default";

export function optionalString(
    filePath: string,
    raw: Record<string, unknown>,
    field: string,
): string | undefined {
    if (!(field in raw) || raw[field] === undefined) {
        return undefined;
    }
    const value = raw[field];
    if (typeof value !== "string") {
        throw new Error(`${filePath}: header field "${field}" must be a string`);
    }
    return value;
}

/**
 * Parse a header field that holds a list of strings, accepting either
 * a comma-separated string (`a, b, c`) or a YAML list (`[a, b, c]`).
 * Each entry is trimmed and empties are dropped, so a trailing or
 * doubled comma is harmless and an all-whitespace string yields `[]`.
 *
 * @returns The normalized entries, or `undefined` when the field is
 *   absent (so `??`-based defaults keep working).
 * @throws If the value is neither a string nor an array of strings.
 */
export function optionalStringList(
    filePath: string,
    raw: Record<string, unknown>,
    field: string,
): readonly string[] | undefined {
    if (!(field in raw) || raw[field] === undefined) {
        return undefined;
    }
    const value = raw[field];
    if (typeof value === "string") {
        return value
            .split(",")
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0);
    }
    if (Array.isArray(value)) {
        return value
            .map((entry) => {
                if (typeof entry !== "string") {
                    throw new Error(
                        `${filePath}: header field "${field}" must be a string or a list of strings`,
                    );
                }
                return entry.trim();
            })
            .filter((entry) => entry.length > 0);
    }
    throw new Error(`${filePath}: header field "${field}" must be a string or a list of strings`);
}

/** Valid skill id: the folder name under `skills/` — word characters and dashes. */
const SKILL_ID_PATTERN = /^[\w-]+$/;

/**
 * Validate the `skills` header field: a string list whose entries are
 * plain skill ids (no path separators, no `..`).
 *
 * @param filePath Handler path, for error messages.
 * @param raw Parsed YAML frontmatter.
 * @returns The declared ids, or `undefined` when absent.
 * @throws When the value is not a string list or an id is malformed.
 */
function optionalSkillIds(
    filePath: string,
    raw: Record<string, unknown>,
): readonly string[] | undefined {
    const ids = optionalStringList(filePath, raw, "skills");
    for (const id of ids ?? []) {
        if (!SKILL_ID_PATTERN.test(id)) {
            throw new Error(
                `${filePath}: header field "skills" contains "${id}" — entries must be skill ids (the folder name under skills/), not paths`,
            );
        }
    }
    return ids;
}

function optionalNumber(
    filePath: string,
    raw: Record<string, unknown>,
    field: string,
): number | undefined {
    if (!(field in raw) || raw[field] === undefined) {
        return undefined;
    }
    const value = raw[field];
    if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(`${filePath}: header field "${field}" must be a finite number`);
    }
    return value;
}

/** Allowed shape of a named `serial` group (a topic word). */
const SERIAL_GROUP_PATTERN = /^[\w-]+$/;

/**
 * Parse the optional `serial` header field: a boolean or a group name.
 *
 * @returns The value, or `undefined` when absent.
 * @throws If it is neither a boolean nor a name matching `[\w-]+`.
 */
function optionalSerial(
    filePath: string,
    raw: Record<string, unknown>,
): boolean | string | undefined {
    const value = raw.serial;
    if (value === undefined) {
        return undefined;
    }
    if (typeof value === "boolean") {
        return value;
    }
    if (typeof value === "string" && SERIAL_GROUP_PATTERN.test(value)) {
        return value;
    }
    throw new Error(
        `${filePath}: header field "serial" must be true, false or a group name matching [\\w-]+ (got ${JSON.stringify(value)})`,
    );
}

/**
 * Serialization key of a handler for the agentrun scheduler: runs that
 * share a key never overlap.
 *
 * @param handler The loaded handler.
 * @returns `handler:<path>` for `serial: true`, `group:<name>` for a
 *   named group, `null` when the handler may run in parallel.
 */
export function handlerSerialKey(handler: HandlerFile): string | null {
    const serial = handler.header.serial;
    if (serial === true) {
        return `handler:${handler.relativePath}`;
    }
    if (typeof serial === "string") {
        return `group:${serial}`;
    }
    return null;
}

function optionalBoolean(
    filePath: string,
    raw: Record<string, unknown>,
    field: string,
): boolean | undefined {
    if (!(field in raw) || raw[field] === undefined) {
        return undefined;
    }
    const value = raw[field];
    if (typeof value !== "boolean") {
        throw new Error(`${filePath}: header field "${field}" must be a boolean`);
    }
    return value;
}

function optionalPositiveInteger(
    filePath: string,
    raw: Record<string, unknown>,
    field: string,
): number | undefined {
    if (!(field in raw) || raw[field] === undefined) {
        return undefined;
    }
    const value = raw[field];
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
        throw new Error(`${filePath}: header field "${field}" must be a positive integer`);
    }
    return value;
}

function optionalNonNegativeInteger(
    filePath: string,
    raw: Record<string, unknown>,
    field: string,
): number | undefined {
    if (!(field in raw) || raw[field] === undefined) {
        return undefined;
    }
    const value = raw[field];
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
        throw new Error(`${filePath}: header field "${field}" must be a non-negative integer`);
    }
    return value;
}

/**
 * Validate the `systemPrompt` header field: `default`, `none`, or a
 * workspace-relative `.md` path without `..` segments.
 *
 * @param filePath Handler path, for error messages.
 * @param raw Parsed YAML frontmatter.
 * @returns The declared value, or `undefined` when absent.
 * @throws When the value is not one of the accepted forms.
 */
function optionalSystemPrompt(filePath: string, raw: Record<string, unknown>): string | undefined {
    const value = optionalString(filePath, raw, "systemPrompt");
    if (value === undefined || value === "default" || value === "none") {
        return value;
    }
    const isSafePath =
        value.endsWith(".md") &&
        !value.startsWith("/") &&
        value.split("/").every((segment) => segment !== ".." && segment.length > 0);
    if (!isSafePath) {
        throw new Error(
            `${filePath}: header field "systemPrompt" must be "default", "none", or a workspace-relative .md template path (got "${value}")`,
        );
    }
    return value;
}
