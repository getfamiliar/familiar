import { z } from "zod";

/** Automation ids: lower-case letters, digits, `_` and `-`. */
export const AUTOMATION_ID_PATTERN = /^[a-z0-9_-]+$/;

/** Variable names usable as `%name%` in actions. */
export const VARIABLE_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]*$/;

/** Schema text of `urlMatches` (conditions and checks). */
const URL_MATCHES_DESCRIPTION =
    "JavaScript regex searched anywhere in the URL; alternatives with |. '/' needs no escaping; a literal dot or question mark gets one backslash in the regex (\\. \\?).";

/** Schema text of `visibleText` (conditions and checks). */
const VISIBLE_TEXT_DESCRIPTION = "Case-sensitive substring anywhere in the page's visible text.";

/**
 * A `urlMatches` pattern as meant: models often escape `/` (needless in a
 * RegExp) or even escape the backslash too (`\\/` in the regex, which
 * would demand a literal backslash no URL has). Both become a plain `/`.
 *
 * @param pattern Regex source.
 * @returns The pattern with escaped slashes unescaped.
 */
export function normalizeUrlPattern(pattern: string): string {
    return pattern.replace(/\\+\//g, "/");
}

/**
 * One concrete Stagehand action (as `observe()` / `act()` return it), plus
 * a short selector we generate for it.
 */
export const ActionSchema = z.object({
    /** Stagehand's selector (an absolute `xpath=…`); the fallback. */
    selector: z
        .string()
        .min(1)
        .describe("Recorded element (absolute xpath=…). Never write one yourself."),
    description: z.string().describe("What the action does, for humans."),
    method: z.string().optional().describe("click, fill, type, press, selectOptionFromDropdown, …"),
    arguments: z.array(z.string()).optional().describe("Method arguments; %variables% allowed."),
    /** Short CSS selector of the same element, tried first (see SelectorGenerator). */
    css: z.string().optional().describe("Short selector of the same element, tried first."),
});
export type Action = z.infer<typeof ActionSchema>;

/**
 * What must hold after a step. Every set field is checked; a step with no
 * expectation counts as successful once its actions ran.
 */
export const ExpectedOutcomeSchema = z.object({
    /** Regular expression searched in the page URL. */
    urlMatches: z.string().optional().describe(URL_MATCHES_DESCRIPTION),
    /** Substring of the page's visible text (case-sensitive). */
    visibleText: z.string().optional().describe(VISIBLE_TEXT_DESCRIPTION),
    /** Substring that must no longer be in the visible text (e.g. a closed dialog). */
    absentText: z
        .string()
        .optional()
        .describe("Case-sensitive substring the page no longer shows."),
    /** For downloads: at least this many completed downloads in the step. */
    downloads: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("Download steps: files the step downloads."),
    /**
     * A native `confirm` / `prompt` dialog is open and its message contains
     * this text. The page does nothing while it is open, so no other field
     * can be checked then.
     */
    dialogText: z
        .string()
        .optional()
        .describe(
            "A native confirm/prompt dialog is open whose message contains this case-sensitive text (set when an action opened one; the next step answers it).",
        ),
});
export type ExpectedOutcome = z.infer<typeof ExpectedOutcomeSchema>;

/**
 * A state of the page. As `onlyIf`: when a step runs at all (every set
 * field must hold when the step's turn comes, otherwise it is skipped at
 * once, without healing) — for steps that depend on the browser's state,
 * e.g. a cookie banner that was already answered. As a branch path's
 * `when`: which path a run takes.
 */
export const StepConditionSchema = z.object({
    /** Regular expression searched in the page URL. */
    urlMatches: z.string().optional().describe(URL_MATCHES_DESCRIPTION),
    /** Substring of the page's visible text (case-sensitive). */
    visibleText: z.string().optional().describe(VISIBLE_TEXT_DESCRIPTION),
    /** Substring the visible text must not contain (case-sensitive). */
    absentText: z.string().optional().describe("Case-sensitive substring the page does not show."),
});
export type StepCondition = z.infer<typeof StepConditionSchema>;

/**
 * What an `intervention` step waits for: a page state, or that the URL is
 * no longer the one the step started on. Can be negative (`absentText`):
 * the pilot often only knows what has to go away ("please approve in your
 * app"), not what comes next.
 */
export const WaitConditionSchema = StepConditionSchema.extend({
    /** The URL differs from the one the step started on. */
    urlChanges: z
        .boolean()
        .optional()
        .describe("The URL is no longer the one the step started on."),
});
export type WaitCondition = z.infer<typeof WaitConditionSchema>;

/**
 * The element a fixed script target (`click("the Sign in button")`)
 * found: replayed without a model in later runs. Key in
 * `Automation.elements`: `<method>:<target>`.
 */
export const CachedElementSchema = z.object({
    /** Absolute XPath (`xpath=…`), the fallback. */
    selector: z.string().min(1),
    /** Short CSS selector of the same element, tried first. */
    css: z.string().optional(),
    /** What the search said it found. */
    description: z.string(),
    /**
     * The element's visible text when it was found: a replay refuses an
     * element that now shows something else ("Sign out" where "Sign in"
     * was), a trailing counter like "(3)" aside. Not compared when the
     * call has its own `label` rule. Absent with `textMayChange`.
     */
    text: z.string().optional(),
    /** Set when a run replaced the element (healing). */
    healedAt: z.string().optional(),
});
export type CachedElement = z.infer<typeof CachedElementSchema>;

/** A small inline image: `data:image/<jpeg|png|webp>;base64,…`. */
export const IMAGE_DATA_URL_PATTERN = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

/** A secret the automation types into the page. */
export const AutomationSecretSchema = z.object({
    variable: z.string().regex(VARIABLE_NAME_PATTERN),
    kind: z.enum(["username", "password", "totp", "other"]),
    /** Secret store name, `browser/<id>/<variable>`. */
    secret: z.string().min(1),
    description: z.string().optional(),
});
export type AutomationSecret = z.infer<typeof AutomationSecretSchema>;

/** A value the caller's prompt supplies per run. */
/** Kinds of parameter values: free text, a number, or one of fixed options. */
export const PARAMETER_TYPES = ["text", "number", "choice"] as const;

export const AutomationParameterSchema = z.object({
    name: z.string().regex(VARIABLE_NAME_PATTERN),
    description: z.string(),
    example: z.string().optional(),
    /** Kind of value (absent: text). The run's model must fill it in this form. */
    type: z.enum(PARAMETER_TYPES).optional(),
    /** For `choice`: the values the script distinguishes. */
    options: z.array(z.string()).optional(),
});
export type AutomationParameter = z.infer<typeof AutomationParameterSchema>;

/**
 * Bring a value into its parameter's form: a choice to its option's exact
 * spelling, a number to its plain digits.
 *
 * @param parameter The parameter.
 * @param value Value as given.
 * @returns The value in its form, or a problem naming what is allowed.
 */
export function normalizeParameterValue(
    parameter: AutomationParameter,
    value: string,
): { readonly value: string } | { readonly problem: string } {
    const trimmed = value.trim();
    if (parameter.type === "number") {
        const number = Number(trimmed.replace(",", "."));
        return Number.isFinite(number) && trimmed !== ""
            ? { value: String(number) }
            : { problem: `${parameter.name} must be a number, not "${value}"` };
    }
    if (parameter.type === "choice") {
        const options = parameter.options ?? [];
        const option = options.find(
            (candidate) => candidate.toLowerCase() === trimmed.toLowerCase(),
        );
        return option !== undefined
            ? { value: option }
            : {
                  problem: `${parameter.name} must be one of ${options.map((o) => `"${o}"`).join(", ")}, not "${value}"`,
              };
    }
    return { value };
}

/**
 * The whole stored automation (`automation.json`). Unknown fields — here and
 * in every nested object — are ignored on load (zod's default `strip`), so
 * files shared between installations of different versions stay readable.
 * Never switch these objects to `strictObject`.
 */
export const AutomationSchema = z.object({
    id: z.string().regex(AUTOMATION_ID_PATTERN),
    version: z.number().int().min(1),
    description: z.string(),
    /**
     * Preview of the start page for the automation list, a small JPEG as
     * data URL. A missing or broken value loads as absent (the list shows a
     * placeholder) instead of making the automation invalid.
     */
    thumbnail: z.string().regex(IMAGE_DATA_URL_PATTERN).optional().catch(undefined),
    startUrl: z.url(),
    /** Allowed hosts: `example.com` (exact) or `*.example.com` (subdomains). */
    domains: z.array(z.string().min(1)),
    parameters: z.array(AutomationParameterSchema),
    secrets: z.array(AutomationSecretSchema),
    /** Only privileged agent runs may start it. */
    requiresPrivileged: z.boolean(),
    /**
     * The automation as a script (see script/ScriptLanguage.ts): checked
     * and interpreted, never executed as JavaScript.
     */
    script: z.string(),
    /** Elements the script's fixed targets found, by `<method>:<target>`. */
    elements: z.record(z.string(), CachedElementSchema),
    createdAt: z.string(),
    updatedAt: z.string(),
    /** Why this version exists: recorded, edited in the UI, healed in a run, imported from an export. */
    changeReason: z.enum(["recorded", "edited", "healed", "imported", "copied"]),
});
export type Automation = z.infer<typeof AutomationSchema>;

/**
 * Whether a domain pattern is well-formed (`host`, `*.host`, or `*`).
 *
 * @param pattern Pattern.
 * @returns true when usable in the allowlist.
 */
export function isValidDomainPattern(pattern: string): boolean {
    if (pattern === "*") {
        return true;
    }
    const host = pattern.startsWith("*.") ? pattern.slice(2) : pattern;
    return /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/i.test(host);
}

/**
 * Whether a host matches an allowlist (`example.com` exact, `*.example.com`
 * subdomains only, `*` anything). Same semantics as Stagehand's domain
 * policy and the egress proxy.
 *
 * @param host Hostname.
 * @param patterns Allowlist.
 * @returns true when allowed.
 */
export function isHostAllowed(host: string, patterns: readonly string[]): boolean {
    const name = host.toLowerCase().replace(/\.$/, "");
    return patterns.some((raw) => {
        const pattern = raw.toLowerCase();
        if (pattern === "*") {
            return true;
        }
        if (pattern.startsWith("*.")) {
            return name.endsWith(pattern.slice(1));
        }
        return name === pattern;
    });
}
