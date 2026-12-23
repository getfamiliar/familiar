import { existsSync, readFileSync } from "node:fs";
import {
    ASSISTANT_AVATAR_CONFIG_KEY,
    ASSISTANT_NAME_CONFIG_KEY,
    findAvatarConfigProblems,
    type Logger,
    splitReasoningSuffix,
} from "@getfamiliar/shared";
import { parse, YAMLParseError } from "yaml";
import {
    DEFAULT_COMPACTION_THRESHOLD_BYTES,
    DEFAULT_KEEP_UNCOMPACTED_BYTES,
} from "../chat/ChatCompactor.js";
import { isSafePipRequirement } from "../container-bridge/PythonPackages.js";
import { UNLOCK_MODES, type UnlockMode } from "../secrets/SecretVault.js";
import { lintStorageStatic } from "../storage/StorageConfig.js";

/**
 * Result of a config lint pass. `errors` are platform-level
 * showstoppers (the daemon refuses to start if any are present);
 * `warnings` are advisory and tolerated at runtime.
 */
export interface ConfigLintResult {
    readonly ok: boolean;
    readonly errors: readonly string[];
    readonly warnings: readonly string[];
}

/**
 * Validate a `config.yml` against the platform-level minimum:
 * file exists, parses as a YAML mapping, and contains the bare keys
 * the daemon needs to start (postgres password, default chat channel,
 * a chosen inference provider with its API key, a default model).
 *
 * **Plugin-specific keys are intentionally not validated here.** The
 * platform doesn't enumerate plugins (no central manifest registry of
 * config schemas), so unknown top-level groups are ignored — they
 * belong to plugins that own their own validation.
 *
 * Pure function: never throws, never logs. Callers decide what to
 * do with the result. See {@link lintOrThrow} for the daemon-boot
 * convenience wrapper.
 */
export function lintConfigFile(path: string): ConfigLintResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (!existsSync(path)) {
        errors.push(`Config file not found at ${path}. Copy config/config.example.yml to start.`);
        return { ok: false, errors, warnings };
    }

    let raw: string;
    try {
        raw = readFileSync(path, "utf-8");
    } catch (err) {
        const cause = err instanceof Error ? err.message : String(err);
        errors.push(`Cannot read ${path}: ${cause}`);
        return { ok: false, errors, warnings };
    }

    let root: unknown;
    try {
        root = parse(raw);
    } catch (err) {
        const msg = err instanceof YAMLParseError ? err.message : String(err);
        errors.push(`YAML parse error in ${path}: ${msg}`);
        return { ok: false, errors, warnings };
    }

    if (root === null || root === undefined) {
        errors.push(`${path} is empty.`);
        return { ok: false, errors, warnings };
    }
    if (typeof root !== "object" || Array.isArray(root)) {
        errors.push(`Config root in ${path} must be a YAML mapping.`);
        return { ok: false, errors, warnings };
    }

    const config = root as Record<string, unknown>;

    requireString(config, "core.postgresPassword", errors);
    requireString(config, "core.defaultChatChannel", errors);
    requireString(config, "inference.defaultProvider", errors);
    requireString(config, "inference.defaultModel", errors);
    lintMovedSecrets(config, errors);
    lintInferenceAliases(config, errors);
    lintInferenceConcurrency(config, errors);

    optionalPositiveInt(config, "core.logRetentionDays", warnings);
    optionalPositiveInt(config, "core.fileReadRetentionDays", warnings);
    optionalPositiveInt(config, "core.agentStepTimeout", warnings);
    optionalPositiveInt(config, "core.maxConcurrentAgentruns", warnings);
    optionalPositiveInt(config, "core.toolCallOffloadingLimit", warnings);
    optionalLogSystemPromptMode(config, "core.logSystemPrompt", warnings);
    optionalIanaTimezone(config, "core.timezone", warnings);
    optionalString(config, "core.defaultCalendar", warnings);
    optionalString(config, ASSISTANT_NAME_CONFIG_KEY, warnings);
    lintAssistantAvatar(config, warnings);
    optionalStringOrStringList(config, "core.writablePaths", warnings);
    lintPluginWhitelist(config, errors);
    optionalPipRequirements(config, "python.packages", errors);
    optionalNonNegativeInt(config, "inference.maxRetries", warnings);
    lintModelCallLimits(config, warnings);
    optionalBool(config, "inference.captureModelHttpRequestBodies", warnings);
    optionalPositiveInt(config, "inference.llmDebugRetentionDays", warnings);
    optionalBool(config, "inference.captureRawStepResultToDatabase", warnings);
    optionalBool(config, "inference.captureInitialMessageHistory", warnings);
    optionalContextThresholdFraction(
        config,
        "inference.contextManagement.thresholdPercentage",
        warnings,
    );
    lintChatCompaction(config, errors);
    lintWebServer(config, errors, warnings);
    lintSecrets(config, errors);
    optionalPositiveInt(config, "secrets.accessLogRetentionDays", warnings);
    // Storage is a core group like `inference`; plugin-aware checks
    // (unknown `plugin:`) need the loaded providers and run separately.
    for (const finding of lintStorageStatic(config.storage)) {
        const text = `storage${finding.alias ? `.mounts.${finding.alias}` : ""}: ${finding.message}`;
        if (finding.severity === "error") {
            errors.push(text);
        } else if (finding.severity === "warning") {
            warnings.push(text);
        }
    }

    return { ok: errors.length === 0, errors, warnings };
}

/**
 * Report credentials that moved to the secret store but are still in
 * `config.yml`. There is no automatic migration: each message names the
 * `familiar secrets set` command to run before deleting the key here.
 *
 * @param root Parsed config root.
 * @param errors Error sink.
 */
function lintMovedSecrets(root: Record<string, unknown>, errors: string[]): void {
    const apiKeys = readPath(root, "inference.apiKeys");
    if (apiKeys !== undefined) {
        const ids = isPlainObject(apiKeys) ? Object.keys(apiKeys) : [];
        const commands = ids.map((id) => `"familiar secrets set inference/keys/${id}"`).join(", ");
        errors.push(
            `inference.apiKeys moved to the secret store — store each key (${commands || '"familiar secrets set inference/keys/<provider>"'}), then delete inference.apiKeys from config.yml.`,
        );
    }
    if (readPath(root, "core.bastionToken") !== undefined) {
        errors.push(
            "core.bastionToken is no longer supported (the bastion token is random per start) — delete it from config.yml.",
        );
    }
    const proxies = readPath(root, "webserver.auth.trustedProxies");
    if (isPlainObject(proxies)) {
        for (const [name, proxy] of Object.entries(proxies)) {
            if (isPlainObject(proxy) && proxy.secret !== undefined) {
                errors.push(
                    `webserver.auth.trustedProxies.${name}.secret moved to the secret store — run "familiar secrets set webserver/trusted-proxies/${name}", then delete the secret key from config.yml.`,
                );
            }
        }
    }
}

/**
 * Validate the optional `inference.concurrency` map (limit key →
 * maximum concurrent model requests). A key is a provider id
 * (`deepseek`) or a provider-prefixed model id
 * (`deepseek/deepseek-v4-pro`); values must be positive integers. Whether
 * the provider has a key isn't checked here (keys live in the secret
 * store); a limit for a provider without one simply never applies.
 *
 * @param root The parsed config root.
 * @param errors Collector for error messages.
 */
function lintInferenceConcurrency(root: Record<string, unknown>, errors: string[]): void {
    const concurrency = readPath(root, "inference.concurrency");
    if (concurrency === undefined || concurrency === null) {
        return;
    }
    if (!isPlainObject(concurrency)) {
        errors.push(`inference.concurrency must be a mapping (got ${describe(concurrency)}).`);
        return;
    }
    for (const [key, value] of Object.entries(concurrency)) {
        if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
            errors.push(
                `inference.concurrency."${key}": must be a positive integer (got ${describe(value)}).`,
            );
        }
    }
}

/** Allowed shape of an `inference.aliases` key — no `/`, so an alias can never shadow a provider-prefixed ref. */
const ALIAS_NAME_PATTERN = /^[\w-]+$/;

/**
 * Validate the optional `inference.aliases` map (alias name → model ref).
 * Each key must match {@link ALIAS_NAME_PATTERN}, each value must be a
 * non-empty string, and a value must not name another alias, also not
 * with an `@<level>` reasoning suffix (`fast@high`) — aliases
 * resolve exactly one level deep, so a chain would silently be treated
 * as a bare model id.
 *
 * @param root The parsed config root.
 * @param errors Collector for error messages.
 */
function lintInferenceAliases(root: Record<string, unknown>, errors: string[]): void {
    const aliases = readPath(root, "inference.aliases");
    if (aliases === undefined || aliases === null) {
        return;
    }
    if (!isPlainObject(aliases)) {
        errors.push(`inference.aliases must be a mapping (got ${describe(aliases)}).`);
        return;
    }
    for (const [name, value] of Object.entries(aliases)) {
        if (!ALIAS_NAME_PATTERN.test(name)) {
            errors.push(
                `inference.aliases.${name}: alias names may only contain letters, digits, "_" and "-" (no "/").`,
            );
        }
        if (typeof value !== "string" || value.length === 0) {
            errors.push(
                `inference.aliases.${name}: must be a non-empty model ref string (got ${describe(value)}).`,
            );
            continue;
        }
        if (Object.hasOwn(aliases, splitReasoningSuffix(value).ref)) {
            errors.push(
                `inference.aliases.${name}: value "${value}" is itself an alias; aliases cannot point to other aliases.`,
            );
        }
    }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Validate the plugin whitelist `core.plugins`, when present: a list of
 * non-empty package names. A malformed value is an **error** — the plugin
 * loader would silently skip it, leaving the user's plugins off.
 *
 * @param root Parsed config root.
 * @param errors Error sink.
 */
function lintPluginWhitelist(root: Record<string, unknown>, errors: string[]): void {
    const value = readPath(root, "core.plugins");
    if (value === undefined || value === null) {
        return;
    }
    if (!Array.isArray(value)) {
        errors.push(`core.plugins must be a list of npm package names (got ${describe(value)}).`);
        return;
    }
    for (const entry of value) {
        if (typeof entry !== "string" || entry.trim().length === 0) {
            errors.push(
                `core.plugins: every entry must be a non-empty package name (got ${describe(entry)}).`,
            );
        }
    }
}

/**
 * Lint and either log warnings + return cleanly, or throw with a
 * concatenated error message. Used at daemon boot so a malformed
 * `config.yml` fails fast with one actionable diagnostic instead of a
 * cascade of cryptic per-call failures further down the startup path.
 */
export function lintOrThrow(path: string, log: Logger): void {
    const result = lintConfigFile(path);
    for (const w of result.warnings) {
        log.warn(w);
    }
    if (!result.ok) {
        throw new Error(
            `config.yml has ${result.errors.length} error(s):\n  - ${result.errors.join("\n  - ")}`,
        );
    }
}

/**
 * Verify a dotted-path key resolves to a non-empty string. Pushes a
 * descriptive error and returns `undefined` when the key is missing
 * or the wrong shape; otherwise returns the value so the caller can
 * use it for derived checks (e.g. looking up
 * `inference.apiKeys.<provider>`).
 */
function requireString(
    root: Record<string, unknown>,
    path: string,
    errors: string[],
): string | undefined {
    const value = readPath(root, path);
    if (typeof value === "string" && value.length > 0) {
        return value;
    }
    if (value === undefined) {
        errors.push(`Missing required key ${path}.`);
    } else {
        errors.push(`${path} must be a non-empty string (got ${describe(value)}).`);
    }
    return undefined;
}

/**
 * Verify an optional dotted-path key, when present, is a positive
 * integer. Records a warning if the value is present but malformed —
 * accessors fall back to their default at read time, so this is not
 * a hard error.
 */
function optionalPositiveInt(
    root: Record<string, unknown>,
    path: string,
    warnings: string[],
): void {
    const value = readPath(root, path);
    if (value === undefined) {
        return;
    }
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
        warnings.push(`${path} should be a positive integer (got ${describe(value)}).`);
    }
}

/** Seconds of silence after which node's `fetch` gives up on its own. */
const FETCH_SILENCE_LIMIT_SECONDS = 300;

/**
 * Validate the time limits of a model call. The two silence limits have no
 * effect from {@link FETCH_SILENCE_LIMIT_SECONDS} on, because node's
 * `fetch` closes a silent connection by then.
 *
 * @param root Parsed config root.
 * @param warnings Warning sink.
 */
function lintModelCallLimits(root: Record<string, unknown>, warnings: string[]): void {
    optionalPositiveInt(root, "inference.requestTimeout", warnings);
    for (const path of ["inference.firstTokenTimeout", "inference.streamIdleTimeout"]) {
        optionalPositiveInt(root, path, warnings);
        const value = readPath(root, path);
        if (typeof value === "number" && value >= FETCH_SILENCE_LIMIT_SECONDS) {
            warnings.push(
                `${path} should stay below ${FETCH_SILENCE_LIMIT_SECONDS} (got ${value}): a silent connection is closed after ${FETCH_SILENCE_LIMIT_SECONDS} s anyway.`,
            );
        }
    }
}

/**
 * Validate the `chat.compaction.*` byte pair: `keepUncompactedBytes`
 * must stay below `thresholdBytes` (defaults applied for the absent
 * one), otherwise the compactor would compact forever. An error, not a
 * warning — the compactor refuses to run with such a pair.
 */
function lintChatCompaction(root: Record<string, unknown>, errors: string[]): void {
    const threshold = readPath(root, "chat.compaction.thresholdBytes");
    const keep = readPath(root, "chat.compaction.keepUncompactedBytes");
    const thresholdBytes =
        typeof threshold === "number" ? threshold : DEFAULT_COMPACTION_THRESHOLD_BYTES;
    const keepUncompactedBytes = typeof keep === "number" ? keep : DEFAULT_KEEP_UNCOMPACTED_BYTES;
    if (keepUncompactedBytes >= thresholdBytes) {
        errors.push(
            `chat.compaction.keepUncompactedBytes (${keepUncompactedBytes}) must be less than chat.compaction.thresholdBytes (${thresholdBytes}).`,
        );
    }
}

/**
 * Validate that an optional path, when present, is a boolean.
 * Records a warning if malformed; accessors fall back to their
 * default at read time, so this is not a hard error.
 */
function optionalBool(root: Record<string, unknown>, path: string, warnings: string[]): void {
    const value = readPath(root, path);
    if (value === undefined) {
        return;
    }
    if (typeof value !== "boolean") {
        warnings.push(`${path} should be a boolean (got ${describe(value)}).`);
    }
}

/**
 * Validate the `secrets` group: `unlock` must be a known mode, `provider`
 * a non-empty string. Both are optional (defaults `auto` / `builtin`).
 *
 * @param root Parsed config root.
 * @param errors Error sink.
 */
function lintSecrets(root: Record<string, unknown>, errors: string[]): void {
    const unlock = readPath(root, "secrets.unlock");
    if (unlock !== undefined && !UNLOCK_MODES.includes(unlock as UnlockMode)) {
        errors.push(
            `secrets.unlock must be one of ${UNLOCK_MODES.join(", ")} (got ${describe(unlock)}).`,
        );
    }
    const provider = readPath(root, "secrets.provider");
    if (provider !== undefined && (typeof provider !== "string" || provider.trim() === "")) {
        errors.push(`secrets.provider must be a non-empty string (got ${describe(provider)}).`);
    }
}

/**
 * Validate `core.logSystemPrompt`. Accepts `false`, `true`, `"full"`,
 * or `"non-static"`. `true` is an alias for `"full"`; both stamp the
 * resolved system prompt verbatim onto `agentruns.system_prompt`.
 * `"non-static"` stamps it with every `{path.md}` include of the
 * prompt template (e.g. SOUL.md, ARCHITECTURE.md) replaced by placeholders. `false` disables
 * stamping. Anything else warns;
 * `Start.ts` falls back to its dev/prod default in that case.
 */
function optionalLogSystemPromptMode(
    root: Record<string, unknown>,
    path: string,
    warnings: string[],
): void {
    const value = readPath(root, path);
    if (value === undefined) {
        return;
    }
    if (typeof value === "boolean") {
        return;
    }
    if (value === "full" || value === "non-static") {
        return;
    }
    warnings.push(
        `${path} should be a boolean or one of "full" / "non-static" (got ${describe(value)}).`,
    );
}

/**
 * Validate the `avatar` group: unknown options or values are
 * warnings, because rendering falls back to the default per option.
 *
 * @param root Parsed config root.
 * @param warnings Warning sink.
 */
function lintAssistantAvatar(root: Record<string, unknown>, warnings: string[]): void {
    for (const problem of findAvatarConfigProblems(readPath(root, ASSISTANT_AVATAR_CONFIG_KEY))) {
        warnings.push(`${ASSISTANT_AVATAR_CONFIG_KEY}: ${problem}.`);
    }
}

/**
 * Validate that an optional path, when present, is a non-empty
 * string. Records a warning if malformed; accessors fall back to
 * their default at read time, so this is not a hard error.
 */
function optionalString(root: Record<string, unknown>, path: string, warnings: string[]): void {
    const value = readPath(root, path);
    if (value === undefined) {
        return;
    }
    if (typeof value !== "string" || value.length === 0) {
        warnings.push(`${path} should be a non-empty string (got ${describe(value)}).`);
    }
}

/** Lowest port a non-root process can bind without `cap_net_bind_service`. */
const FIRST_UNPRIVILEGED_PORT = 1024;

/**
 * Validate the optional `webserver` group: `enabled` must be a boolean,
 * `port` an integer in 1–65535, `host` a non-empty string, and an
 * enabled server needs a usable `auth` subtree (see {@link lintWebAuth}).
 * Wrong types
 * are errors (the server could not start with them); a port below
 * {@link FIRST_UNPRIVILEGED_PORT} is a warning because familiar never
 * runs as root, so binding it fails with EACCES unless the node binary
 * has `cap_net_bind_service`.
 *
 * @param root Parsed config root.
 * @param errors Error sink.
 * @param warnings Warning sink.
 */
function lintWebServer(root: Record<string, unknown>, errors: string[], warnings: string[]): void {
    const group = readPath(root, "webserver");
    if (group === undefined || group === null) {
        return;
    }
    if (!isPlainObject(group)) {
        errors.push(`webserver must be a mapping (got ${describe(group)}).`);
        return;
    }
    if (group.enabled !== undefined && typeof group.enabled !== "boolean") {
        errors.push(`webserver.enabled must be true or false (got ${describe(group.enabled)}).`);
    }
    const port = group.port;
    if (port !== undefined) {
        if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
            errors.push(
                `webserver.port must be an integer between 1 and 65535 (got ${String(port)}).`,
            );
        } else if (port < FIRST_UNPRIVILEGED_PORT) {
            warnings.push(
                `webserver.port ${port} is below ${FIRST_UNPRIVILEGED_PORT}: familiar never runs as root, so binding fails with EACCES unless node has cap_net_bind_service.`,
            );
        }
    }
    if (group.host !== undefined && (typeof group.host !== "string" || group.host.length === 0)) {
        errors.push(`webserver.host must be a non-empty string (got ${describe(group.host)}).`);
    }
    if (group.lanUrls !== undefined) {
        const urls = typeof group.lanUrls === "string" ? [group.lanUrls] : group.lanUrls;
        const isValid =
            Array.isArray(urls) &&
            urls.every((url) => typeof url === "string" && /^https?:\/\/\S+$/.test(url));
        if (!isValid) {
            errors.push(
                `webserver.lanUrls must be an http(s) URL or a list of them (got ${describe(group.lanUrls)}).`,
            );
        }
    }
    if (group.enabled === true || group.auth !== undefined) {
        lintWebAuth(group.auth, group.enabled === true, errors);
    }
}

/**
 * Validate `webserver.auth`. An enabled webserver without allowed users
 * is an error: it refuses to start rather than run open. Every
 * `trustedProxies.<name>` entry needs a `userHeader`; its shared secret
 * lives in the secret store (`webserver/trusted-proxies/<name>`).
 *
 * @param auth Raw `webserver.auth` value.
 * @param isEnabled Whether `webserver.enabled` is true.
 * @param errors Error sink.
 */
function lintWebAuth(auth: unknown, isEnabled: boolean, errors: string[]): void {
    if (auth !== undefined && !isPlainObject(auth)) {
        errors.push(`webserver.auth must be a mapping (got ${describe(auth)}).`);
        return;
    }
    const group = (auth ?? {}) as Record<string, unknown>;
    const users = typeof group.users === "string" ? [group.users] : group.users;
    const hasUsers =
        Array.isArray(users) &&
        users.some((user) => typeof user === "string" && user.trim() !== "");
    if (isEnabled && !hasUsers) {
        errors.push(
            "webserver.auth.users must list at least one login allowed to use the web UI (e.g. your Tailscale login / e-mail); the webserver does not start without it.",
        );
    }
    const days = group.sessionDays;
    if (days !== undefined && (typeof days !== "number" || !(days > 0))) {
        errors.push(
            `webserver.auth.sessionDays must be a positive number (got ${describe(days)}).`,
        );
    }
    const proxies = group.trustedProxies;
    if (proxies === undefined) {
        return;
    }
    if (!isPlainObject(proxies)) {
        errors.push(`webserver.auth.trustedProxies must be a mapping (got ${describe(proxies)}).`);
        return;
    }
    for (const [name, entry] of Object.entries(proxies)) {
        const key = `webserver.auth.trustedProxies.${name}`;
        if (!isPlainObject(entry)) {
            errors.push(`${key} must be a mapping with userHeader (got ${describe(entry)}).`);
            continue;
        }
        if (typeof entry.userHeader !== "string" || entry.userHeader.trim() === "") {
            errors.push(
                `${key}.userHeader must be a non-empty header name (got ${describe(entry.userHeader)}).`,
            );
        }
        if (
            entry.publicUrl !== undefined &&
            (typeof entry.publicUrl !== "string" || !/^https?:\/\/\S+$/.test(entry.publicUrl))
        ) {
            errors.push(
                `${key}.publicUrl must be an http(s) URL (got ${describe(entry.publicUrl)}).`,
            );
        }
        if (entry.hasBuiltInAuth !== undefined && typeof entry.hasBuiltInAuth !== "boolean") {
            errors.push(
                `${key}.hasBuiltInAuth must be true or false (got ${describe(entry.hasBuiltInAuth)}).`,
            );
        }
    }
}

/**
 * Validate that an optional path, when present, is either a non-empty
 * string or an array of non-empty strings ("string or list of strings"
 * shape, e.g. `core.writablePaths`). Records a warning if malformed;
 * `getStringList` falls back to its default at read time, so this is
 * not a hard error.
 */
function optionalStringOrStringList(
    root: Record<string, unknown>,
    path: string,
    warnings: string[],
): void {
    const value = readPath(root, path);
    if (value === undefined) {
        return;
    }
    if (typeof value === "string") {
        if (value.length === 0) {
            warnings.push(`${path} should be a non-empty string or a list of strings.`);
        }
        return;
    }
    if (Array.isArray(value)) {
        if (!value.every((entry) => typeof entry === "string" && entry.length > 0)) {
            warnings.push(`${path}: every list entry must be a non-empty string.`);
        }
        return;
    }
    warnings.push(
        `${path} should be a non-empty string or a list of strings (got ${describe(value)}).`,
    );
}

/**
 * Validate `python.packages`, when present: it must be a string or an
 * array of strings, and every entry must be a plain pip requirement
 * (name, optional `[extras]`, optional version specifier) with no shell
 * metacharacters or whitespace. A bad entry is an **error** — it would
 * hard-fail the agent image build (`buildPythonPackagesArg` interpolates
 * the value unquoted into `pip install`), so catching it at lint / boot
 * time is strictly better than a buried docker build failure. This is a
 * purely structural, offline check; the networked "does it exist on
 * PyPI" pass lives in the `config lint` command.
 */
function optionalPipRequirements(
    root: Record<string, unknown>,
    path: string,
    errors: string[],
): void {
    const value = readPath(root, path);
    if (value === undefined) {
        return;
    }
    const entries = typeof value === "string" ? [value] : Array.isArray(value) ? value : undefined;
    if (entries === undefined) {
        errors.push(`${path} must be a string or a list of strings (got ${describe(value)}).`);
        return;
    }
    for (const entry of entries) {
        if (typeof entry !== "string" || entry.length === 0) {
            errors.push(
                `${path}: every entry must be a non-empty string (got ${describe(entry)}).`,
            );
            continue;
        }
        if (!isSafePipRequirement(entry)) {
            errors.push(
                `${path}: ${JSON.stringify(entry)} is not a valid pip requirement (name, optional ` +
                    "[extras], optional version specifier) — no whitespace or shell metacharacters.",
            );
        }
    }
}

/**
 * Validate that an optional path, when present, is a string accepted
 * by `Intl.DateTimeFormat` as an IANA timezone. Catches typos
 * (`Europe/Berln`, `UTC+1`) at lint time so the daemon starts with a
 * predictable timezone for calendar tooling.
 */
function optionalIanaTimezone(
    root: Record<string, unknown>,
    path: string,
    warnings: string[],
): void {
    const value = readPath(root, path);
    if (value === undefined) {
        return;
    }
    if (typeof value !== "string" || value.length === 0) {
        warnings.push(
            `${path} should be a non-empty IANA timezone string (got ${describe(value)}).`,
        );
        return;
    }
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: value });
    } catch {
        warnings.push(
            `${path}: "${value}" is not a recognised IANA timezone (e.g. "Europe/Berlin").`,
        );
    }
}

/**
 * Like {@link optionalPositiveInt} but allows `0` (e.g. for
 * `inference.maxRetries: 0` to disable retries entirely).
 */
function optionalNonNegativeInt(
    root: Record<string, unknown>,
    path: string,
    warnings: string[],
): void {
    const value = readPath(root, path);
    if (value === undefined) {
        return;
    }
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
        warnings.push(`${path} should be a non-negative integer (got ${describe(value)}).`);
    }
}

/**
 * Validate the context-management threshold fraction: when present it
 * must be a finite number strictly inside `(0.3, 1.0)`. Out-of-range
 * values are clamped to the default at runtime, so this is a warning
 * rather than an error.
 *
 * @param root The parsed config root.
 * @param path Dotted path of the key to check.
 * @param warnings Collector the warning is appended to.
 */
function optionalContextThresholdFraction(
    root: Record<string, unknown>,
    path: string,
    warnings: string[],
): void {
    const value = readPath(root, path);
    if (value === undefined) {
        return;
    }
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0.3 || value >= 1.0) {
        warnings.push(
            `${path} should be a number strictly between 0.3 and 1.0 (got ${describe(value)}); falling back to 0.7.`,
        );
    }
}

/**
 * Walk a dotted path; returns `undefined` for any missing or
 * non-object intermediate. Mirror of the helper in
 * {@link ./ConfigService}; duplicated here so the linter doesn't
 * depend on the runtime service.
 */
function readPath(root: Record<string, unknown>, path: string): unknown {
    let cursor: unknown = root;
    for (const seg of path.split(".")) {
        if (cursor === null || cursor === undefined) {
            return undefined;
        }
        if (typeof cursor !== "object" || Array.isArray(cursor)) {
            return undefined;
        }
        cursor = (cursor as Record<string, unknown>)[seg];
    }
    return cursor;
}

/** Compact, log-friendly description of a value's actual runtime shape. */
function describe(value: unknown): string {
    if (value === null) {
        return "null";
    }
    if (Array.isArray(value)) {
        return "array";
    }
    return typeof value;
}
