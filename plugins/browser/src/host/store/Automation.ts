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

/** Most times a `repeat` step may do its action. */
export const MAX_REPEATS = 50;

/** Step types. */
export const STEP_TYPES = [
    "goto",
    "act",
    "extract",
    "download",
    "forEach",
    "wait",
    "userCode",
    "branch",
    "intervention",
    "repeat",
    "dialog",
    "find",
] as const;
export type StepType = (typeof STEP_TYPES)[number];

/** What a `find` step does to the element it found (Stagehand action methods). */
export const FIND_METHODS = ["click", "fill", "selectOptionFromDropdown", "press"] as const;
export type FindMethod = (typeof FIND_METHODS)[number];

/** Whether a `find` method takes one argument (the text, the option, the key). */
export function isFindMethodWithArgument(method: FindMethod): boolean {
    return method !== "click";
}

/**
 * A `find` step's search: every run looks for the element again and then
 * does `method` on it — for elements a value of the run, the page's
 * content or a loop's entry decides.
 */
export interface FindTarget {
    /** What tells the element apart, the way the page shows it; %variables% for values. */
    readonly query: string;
    readonly method: FindMethod;
    /** fill: the text, selectOptionFromDropdown: the option, press: the key; %variables% allowed. */
    readonly arguments?: readonly string[];
    /**
     * In a loop with rows: the element relative to the entry's row (the
     * loop's `row`, `:scope` = the row itself). Tried before the search.
     */
    readonly inRow?: string;
}

/**
 * One way through a `branch` step. A run takes the first path whose `when`
 * holds; a path without `when` ("otherwise") may only be the last one.
 */
export interface BranchPath {
    /** Unique within its branch, e.g. `p1`. */
    readonly id: string;
    readonly when?: StepCondition;
    /** What this path is for, e.g. "log in". */
    readonly intent?: string;
    /** Mandatory steps of this path (may be empty). */
    readonly steps: readonly Step[];
}

/** A recorded step: the user's intent plus how it is carried out. */
export interface Step {
    readonly id: string;
    /** The user's instruction, straightened (the "intent" strand). */
    readonly intent: string;
    readonly type: StepType;
    /** `goto`: target URL (may contain `%variables%`). */
    readonly url?: string;
    /** `act` / `download` / `repeat`: concrete actions, replayed without LLM. */
    readonly actions?: readonly Action[];
    /** `extract`: instruction + JSON Schema of the result. */
    readonly extract?: {
        readonly instruction: string;
        readonly schema: Record<string, unknown>;
        readonly key: string;
        /** Send a viewport screenshot along (content only visible as an image); goes to the vision model. */
        readonly screenshot?: boolean;
    };
    /** `wait`: milliseconds. */
    readonly waitMs?: number;
    /** `userCode`: variable the user's one-time code is bound to. */
    readonly codeVariable?: string;
    /** `forEach`: iterate the array stored under `source` (an extract key), binding `item`. */
    readonly forEach?: {
        readonly source: string;
        readonly as: string;
        readonly steps: readonly Step[];
        /** CSS selector of the list's rows; actions with `inRow` act in the item's row. */
        readonly row?: string;
        /**
         * The list shrinks as items are done (e.g. only unread messages are
         * listed): re-read it after every item and take the next one not done yet.
         */
        readonly refresh?: boolean;
    };
    /** `find`: the search for the element and what to do with it. */
    readonly find?: FindTarget;
    /** `branch`: the paths, checked in order; `expected` is their common end state. */
    readonly paths?: readonly BranchPath[];
    /** `intervention`: what the user is asked to do (e.g. approve in the banking app). */
    readonly notice?: string;
    /**
     * `intervention`: the run goes on once this holds. `repeat`: the target
     * state; may name `%parameters%` (`urlChanges` does not apply).
     */
    readonly until?: WaitCondition;
    /**
     * `repeat`: do `actions` again and again (e.g. "next week") until
     * `until` holds — not at all when it holds already, at most
     * `maxRepeats` times. `instruction` describes the action for healing.
     */
    readonly repeat?: { readonly instruction: string; readonly maxRepeats: number };
    /**
     * `dialog`: how to answer the native `confirm` / `prompt` the step
     * before opened — OK or Cancel, and the text for a prompt.
     */
    readonly dialog?: { readonly accept: boolean; readonly promptText?: string };
    readonly expected?: ExpectedOutcome;
    /** Run only when this holds; skipped otherwise. */
    readonly onlyIf?: StepCondition;
    /** The user ticked "needs approval": ask before the actions run. */
    readonly approval?: boolean;
    /** Skip silently when the step can't be carried out (e.g. a banner that may not show). */
    readonly optional?: boolean;
    /**
     * The step is reached only through what the user did by hand in direct
     * control (captcha, login), kept in the browser profile. A run that fails
     * here fails at once without healing: the user has to renew the access.
     */
    readonly accessGate?: boolean;
    /** ISO time of the last heal that rewrote `actions`. */
    readonly healedAt?: string | null;
}

export const StepSchema: z.ZodType<Step> = z.lazy(() =>
    z
        .object({
            id: z.string().min(1).describe("Unique in the plan, e.g. s7."),
            intent: z.string().min(1).describe("The instruction as a short, general imperative."),
            type: z
                .enum(STEP_TYPES)
                .describe(
                    "goto: url. act / download: actions (recorded, never invented) on an element that is the same in every run. find: find (a search every run does again, for an element a value, the page's content or a loop entry decides). extract: extract. forEach: forEach. wait: waitMs. userCode: codeVariable. branch: paths (+ expected = their common end state). intervention: notice + until. repeat: actions + repeat + until (the target state). dialog: dialog (answers the native confirm/prompt the step before opened).",
                ),
            url: z.string().optional().describe("goto: target URL; %variables% allowed."),
            actions: z
                .array(ActionSchema)
                .optional()
                .describe("act / download / repeat: the recorded actions."),
            extract: z
                .object({
                    instruction: z.string().min(1),
                    schema: z.record(z.string(), z.unknown()),
                    key: z.string().min(1),
                    screenshot: z
                        .boolean()
                        .optional()
                        .describe(
                            "Also send a screenshot of the viewport to the model, for content that exists only as an image (charts, scanned documents, canvas, numbers in graphics). Needs browser.models.vision.",
                        ),
                })
                .optional(),
            waitMs: z.number().int().min(0).max(120_000).optional().describe("wait: milliseconds."),
            codeVariable: z
                .string()
                .regex(VARIABLE_NAME_PATTERN)
                .optional()
                .describe("userCode: the variable the user's one-time code is bound to."),
            forEach: z
                .object({
                    source: z
                        .string()
                        .min(1)
                        .describe("Key of the extract whose list is iterated."),
                    as: z
                        .string()
                        .regex(VARIABLE_NAME_PATTERN)
                        .describe("Entry variable: %as_field% per field."),
                    steps: z.array(StepSchema).describe("Steps per entry."),
                    row: z
                        .string()
                        .optional()
                        .describe("Selector of the list's rows (set by begin_loop)."),
                    refresh: z
                        .boolean()
                        .optional()
                        .describe(
                            "The list shrinks as entries are done: read it again after each.",
                        ),
                })
                .optional(),
            find: z
                .object({
                    query: z
                        .string()
                        .min(1)
                        .describe(
                            "What tells the element apart, the way the page shows it (never its position); %variables% for values of the run or the loop entry, e.g. 'the course tile starting at %start_time%', 'the song with the most plays'.",
                        ),
                    method: z.enum(FIND_METHODS).describe("What to do with the element found."),
                    arguments: z
                        .array(z.string())
                        .max(1)
                        .optional()
                        .describe(
                            "fill: the text, selectOptionFromDropdown: the option, press: the key; %variables% allowed. None for click.",
                        ),
                    inRow: z
                        .string()
                        .optional()
                        .describe(
                            "In a loop with rows: the element relative to the entry's row (set by the find tool; tried before the search).",
                        ),
                })
                .superRefine((find, ctx) => {
                    const count = find.arguments?.length ?? 0;
                    if (isFindMethodWithArgument(find.method) && count !== 1) {
                        ctx.addIssue({
                            code: "custom",
                            message: `${find.method} needs one argument`,
                            path: ["arguments"],
                        });
                    }
                    if (!isFindMethodWithArgument(find.method) && count > 0) {
                        ctx.addIssue({
                            code: "custom",
                            message: "click takes no argument",
                            path: ["arguments"],
                        });
                    }
                })
                .optional()
                .describe(
                    "find: the search every run does again, then the method on the element found. Set by the find tool; never by hand for a step that has actions.",
                ),
            paths: z
                .array(
                    z.object({
                        id: z.string().min(1).describe("Unique in its branch, e.g. p1."),
                        when: StepConditionSchema.optional().describe(
                            "The page state this path starts from; none = otherwise (last path only).",
                        ),
                        intent: z.string().optional(),
                        steps: z.array(StepSchema),
                    }),
                )
                .min(1)
                .superRefine((paths, ctx) => {
                    paths.forEach((path, index) => {
                        if (path.when === undefined && index < paths.length - 1) {
                            ctx.addIssue({
                                code: "custom",
                                message: `path ${path.id} has no condition ("otherwise"), so it must be the last path`,
                                path: [index, "when"],
                            });
                        }
                    });
                    const ids = paths.map((path) => path.id);
                    if (new Set(ids).size !== ids.length) {
                        ctx.addIssue({ code: "custom", message: "path ids must be unique" });
                    }
                })
                .optional(),
            notice: z.string().optional().describe("intervention: what the user has to do."),
            until: WaitConditionSchema.optional().describe(
                "intervention: the run goes on once this holds. repeat: the target state the actions are repeated until; %parameters% allowed (no urlChanges).",
            ),
            repeat: z
                .object({
                    instruction: z
                        .string()
                        .min(1)
                        .describe(
                            "The repeated action in words, e.g. 'click the next week arrow'.",
                        ),
                    maxRepeats: z
                        .number()
                        .int()
                        .min(1)
                        .max(MAX_REPEATS)
                        .describe("Most times the action is done before the run fails."),
                })
                .optional()
                .describe(
                    "repeat: do the actions again until `until` holds (none when it already does). Set by the repeat tool.",
                ),
            dialog: z
                .object({
                    accept: z.boolean().describe("true = OK, false = Cancel."),
                    promptText: z
                        .string()
                        .optional()
                        .describe("Text typed into a prompt dialog; %variables% allowed."),
                })
                .optional()
                .describe("dialog: the answer to the open confirm/prompt. Set by answer_dialog."),
            expected: ExpectedOutcomeSchema.optional().describe(
                "Checked after the step (branch: the common end state of its paths).",
            ),
            onlyIf: StepConditionSchema.optional().describe(
                "The step runs only when this holds before it; skipped otherwise.",
            ),
            approval: z.boolean().optional().describe("Set by the user only."),
            optional: z.boolean().optional().describe("Skip the step when it cannot be done."),
            accessGate: z
                .boolean()
                .optional()
                .describe(
                    "The step works only thanks to what the user did by hand in direct control (captcha, login), kept in the browser profile. A run failing here needs the user to renew the access; it is not healed.",
                ),
            healedAt: z.string().nullable().optional().describe("Set by runs only."),
        })
        .superRefine((step, ctx) => {
            if (step.type === "find" && step.find === undefined) {
                ctx.addIssue({
                    code: "custom",
                    message: "a find step needs `find` (query and method)",
                    path: ["find"],
                });
            }
        }),
);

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
export const AutomationParameterSchema = z.object({
    name: z.string().regex(VARIABLE_NAME_PATTERN),
    description: z.string(),
    example: z.string().optional(),
});
export type AutomationParameter = z.infer<typeof AutomationParameterSchema>;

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
    result: z.object({
        /** Optional control check, verified against the page after the steps. */
        check: z.string().optional(),
    }),
    steps: z.array(StepSchema),
    createdAt: z.string(),
    updatedAt: z.string(),
    /** Why this version exists: recorded, edited in the UI, healed in a run, imported from an export. */
    changeReason: z.enum(["recorded", "edited", "healed", "imported"]),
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

/**
 * The step lists nested in a step: a loop's body, each branch path's steps.
 *
 * @param step Step.
 * @returns Nested lists (empty for plain steps).
 */
export function childStepLists(step: Step): readonly (readonly Step[])[] {
    return [
        ...(step.forEach ? [step.forEach.steps] : []),
        ...(step.paths ?? []).map((path) => path.steps),
    ];
}

/**
 * Copy a step with each nested step list (loop body, branch paths) mapped.
 *
 * @param step Step.
 * @param map Maps one nested list.
 * @returns The step with its nested lists replaced (the same step when it has none).
 */
export function mapChildSteps(step: Step, map: (steps: readonly Step[]) => Step[]): Step {
    if (step.forEach === undefined && step.paths === undefined) {
        return step;
    }
    return {
        ...step,
        ...(step.forEach ? { forEach: { ...step.forEach, steps: map(step.forEach.steps) } } : {}),
        ...(step.paths
            ? { paths: step.paths.map((path) => ({ ...path, steps: map(path.steps) })) }
            : {}),
    };
}

/**
 * Flatten steps including nested loop bodies and branch paths.
 *
 * @param steps Top-level steps.
 * @returns All steps, depth first.
 */
export function allSteps(steps: readonly Step[]): Step[] {
    return steps.flatMap((step) => [step, ...childStepLists(step).flatMap(allSteps)]);
}
