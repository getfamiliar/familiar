import {
    describe,
    fromData,
    type HostFunction,
    ScriptFailed,
    type ScriptValue,
    SecretRef,
    toData,
} from "./ScriptInterpreter.js";
import type { LanguageApi } from "./ScriptLanguage.js";
import { methodReference } from "./ScriptMethods.js";

/**
 * The functions an automation script can call: one table for the checker
 * (names and roles), the recorder's language reference (signatures and
 * docs) and the runner (which implements the browser functions).
 */

/** One callable function. */
export interface ApiFunction {
    readonly name: string;
    /** How a call looks, e.g. `click(target, opts?)`. */
    readonly usage: string;
    /** One or two sentences with an example. */
    readonly doc: string;
    /** Section of the language reference. */
    readonly group: "page" | "data" | "action" | "wait" | "user" | "end" | "helper";
    /** Clicks / presses: need `expect` or a following wait_for. */
    readonly needsCheck?: boolean;
    /** Acts on an element named by its first argument (cacheable when fixed). */
    readonly targeted?: boolean;
    /** Produces a secret (only usable as fill's value). */
    readonly secretSource?: boolean;
}

/** Options every action takes. */
const ACTION_OPTIONS =
    'opts: { expect?: { text?, absent?, url?, downloads?, dialog? }, optional?: true (skip when the element is missing), approval?: true (ask the user first), gate?: true (access unlocked by hand; see rules), label?: { contains: "text" } | { matches: "regex as text" } (only click/fill/select/press: what the element\'s own label must show, when part of it differs per run; case ignored), textMayChange?: true (no label check at all) }';

/** Every function of the language, in reference order. */
export const API_FUNCTIONS: readonly ApiFunction[] = [
    {
        name: "open",
        usage: "open(url, opts?)",
        doc: 'Load a URL (allowed domains only). opts: { expect?, gate? } as for actions. open(`https://shop.example/orders?month=${params.month}`, { expect: { text: "Bestellungen" } })',
        group: "page",
    },
    { name: "url", usage: "url()", doc: "The current URL as text.", group: "page" },
    {
        name: "shows",
        usage: "shows(text)",
        doc: 'Whether the page shows this text now (case-sensitive substring of the visible text, after the page settled). if (shows("Sign out")) { … }',
        group: "page",
    },
    {
        name: "extract",
        usage: "extract(instruction, schema, opts?)",
        doc: 'Read data from the page with a model, shaped by a JSON Schema (a list schema gives the list itself; link fields named url/link/href get the real URL). An empty list is read once more after a second. opts: { screenshot?: true } (also send a screenshot; needs the vision model). const invoices = extract("all invoices in the table", { type: "array", items: { type: "object", properties: { date: { type: "string" }, amount: { type: "string" } } } })',
        group: "page",
    },
    {
        name: "pick",
        usage: "pick(list, instruction)",
        doc: "Choose entries of a list by meaning (a model call; no browser): returns the chosen entries themselves, unchanged and in list order, or [] when none fits. For selections in the caller's words, instead of own filter code: const chosen = pick(messages, `the messages meant by: ${params.selection}`)",
        group: "data",
    },
    {
        name: "observe",
        usage: "observe(query)",
        doc: 'Descriptions of the elements matching a query (a model call; for decisions, not for acting). observe("an error message in the form").length > 0',
        group: "page",
    },
    {
        name: "click",
        usage: "click(target, opts?)",
        doc: `Click an element. target describes it as the page shows it ("the Sign in button in the header"). A fixed text is searched once and then replayed without a model; a target built from values (\`the course at \${params.start_time} on \${params.day_label}\`) is searched in every run. ${ACTION_OPTIONS}`,
        group: "action",
        needsCheck: true,
        targeted: true,
    },
    {
        name: "fill",
        usage: "fill(target, value, opts?)",
        doc: 'Type a value into a field (replaces its content). value: text, or secret("name") / ask_code("…") for secrets. fill("the user name field", secret("username"))',
        group: "action",
        targeted: true,
    },
    {
        name: "select",
        usage: "select(target, option, opts?)",
        doc: 'Choose an option of a dropdown. select("the month dropdown", params.month)',
        group: "action",
        targeted: true,
    },
    {
        name: "press",
        usage: "press(target, key, opts?)",
        doc: 'Press a key in an element. press("the search field", "Enter", { expect: { url: "/search" } })',
        group: "action",
        needsCheck: true,
        targeted: true,
    },
    {
        name: "act",
        usage: "act(instruction, opts?)",
        doc: 'A free instruction carried out by a model in every run, never cached — for elements that only the run\'s values or the request decide, when click/fill with a value-built target does not fit. act(`open the newest message from ${sender}`, { expect: { text: "Antworten" } })',
        group: "action",
        needsCheck: true,
    },
    {
        name: "wait",
        usage: "wait(ms)",
        doc: "Pause (at most 30000 ms). Prefer wait_for.",
        group: "wait",
    },
    {
        name: "wait_for",
        usage: "wait_for(cond, …, opts?)",
        doc: 'Wait until one of the conditions holds; gives the index of the first that does, fails after the timeout. Conditions: { text } | { absent } | { url } | { downloads }; opts: { timeout: ms } (default 10000). const state = wait_for({ text: "Forgot password?" }, { text: "Sign out" })',
        group: "wait",
    },
    {
        name: "answer_dialog",
        usage: "answer_dialog(accept, promptText?)",
        doc: "Answer the native confirm / prompt the page opened: true = OK, false = Cancel.",
        group: "user",
    },
    {
        name: "request_user_intervention",
        usage: "request_user_intervention(notice, until, opts?)",
        doc: 'Ask the user to do something outside the browser and wait until the page shows it is done (until: a condition as for wait_for; opts: { timeout: ms }, default 5 minutes). Skipped when until already holds. request_user_intervention("Please approve the sign-in in your app", { absent: "Approval required" })',
        group: "user",
    },
    {
        name: "secret",
        usage: 'secret("name")',
        doc: "A stored secret (from request_secret), only as fill's value. Its value never reaches the script.",
        group: "user",
        secretSource: true,
    },
    {
        name: "ask_code",
        usage: 'ask_code("label")',
        doc: 'Ask the user for a one-time code (SMS, letter) in every run; only as fill\'s value. fill("the verification code field", ask_code("SMS code"), …)',
        group: "user",
        secretSource: true,
    },
    {
        name: "fail",
        usage: 'fail("reason")',
        doc: "End the run as failed with this reason.",
        group: "end",
    },
    {
        name: "range",
        usage: "range(n)",
        doc: "The list 0 … n-1 (n ≤ 100), for bounded repetition: for (const i of range(10)) { if (shows(day)) break; click(…) }",
        group: "helper",
    },
    {
        name: "number",
        usage: "number(text)",
        doc: 'A number from a text ("1.234,56 €" → 1234.56, "12.5" → 12.5), null when none.',
        group: "helper",
    },
    {
        name: "json",
        usage: "json(value)",
        doc: "A value as JSON text (for the result).",
        group: "helper",
    },
];

/** The checker's view of the API. */
export const LANGUAGE_API: LanguageApi = {
    names: new Set(API_FUNCTIONS.map((fn) => fn.name)),
    needsCheck: new Set(API_FUNCTIONS.filter((fn) => fn.needsCheck).map((fn) => fn.name)),
    targeted: new Set(API_FUNCTIONS.filter((fn) => fn.targeted).map((fn) => fn.name)),
    secretSources: new Set(API_FUNCTIONS.filter((fn) => fn.secretSource).map((fn) => fn.name)),
    browserCalls: new Set(
        API_FUNCTIONS.filter(
            (fn) => fn.group !== "helper" && fn.group !== "end" && !fn.secretSource,
        ).map((fn) => fn.name),
    ),
};

/** Group headings of the reference. */
const GROUP_TITLES: Readonly<Record<ApiFunction["group"], string>> = {
    page: "Page",
    data: "Choosing from data (a model, no browser)",
    action: "Actions",
    wait: "Waiting",
    user: "Dialogs, user, secrets",
    end: "Ending",
    helper: "Helpers (no browser)",
};

/**
 * The language reference for the recorder's prompt.
 *
 * @returns Markdown.
 */
export function languageReference(): string {
    const groups = Object.keys(GROUP_TITLES) as ApiFunction["group"][];
    return [
        ...groups.map((group) =>
            [
                `### ${GROUP_TITLES[group]}`,
                ...API_FUNCTIONS.filter((fn) => fn.group === group).map(
                    (fn) => `- \`${fn.usage}\` — ${fn.doc}`,
                ),
            ].join("\n"),
        ),
        ["### Methods of lists and texts (no others)", ...methodReference()].join("\n"),
    ].join("\n\n");
}

/** Largest n for range(n). */
export const MAX_RANGE = 100;

/**
 * The browser-free functions.
 *
 * @returns Name → implementation.
 */
export function helperFunctions(): Map<string, HostFunction> {
    const text = (value: ScriptValue, name: string): string => {
        if (typeof value !== "string") {
            throw new Error(`${name} needs a text, got ${describe(value)}`);
        }
        return value;
    };
    return new Map<string, HostFunction>([
        [
            "range",
            async ([n]) => {
                if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > MAX_RANGE) {
                    throw new Error(`range needs a whole number from 0 to ${MAX_RANGE}`);
                }
                return Array.from({ length: n }, (_, index) => index);
            },
        ],
        ["number", async ([value]) => parseNumber(text(value, "number"))],
        [
            "json",
            async ([value]) => {
                if (value instanceof SecretRef) {
                    throw new Error("a secret cannot be written out");
                }
                return JSON.stringify(toData(value));
            },
        ],
        [
            "fail",
            async ([reason]) => {
                throw new ScriptFailed(typeof reason === "string" ? reason : "the script failed");
            },
        ],
    ]);
}

/**
 * Read a number from a text: the first number in it, German ("1.234,56")
 * or English ("1,234.56") grouping.
 *
 * @param input Text.
 * @returns The number, or null when the text has none.
 */
export function parseNumber(input: string): number | null {
    const match = input.match(/-?\d[\d.,' ]*/);
    if (!match) {
        return null;
    }
    let digits = match[0].replace(/[' ]/g, "").replace(/[.,]$/, "");
    const lastComma = digits.lastIndexOf(",");
    const lastDot = digits.lastIndexOf(".");
    if (lastComma > lastDot) {
        digits = digits.replace(/\./g, "").replace(",", ".");
    } else if (lastDot > lastComma && lastComma >= 0) {
        digits = digits.replace(/,/g, "");
    } else if (lastComma < 0 && (digits.match(/\./g)?.length ?? 0) > 1) {
        digits = digits.replace(/\./g, "");
    }
    const value = Number(digits);
    return Number.isFinite(value) ? value : null;
}

/** Re-exported for the runner: data into script values. */
export { fromData };
