/**
 * The few methods a script may call on its own lists and texts
 * (`list.push(x)`, `title.includes("…")`). They are the interpreter's own
 * implementations, looked up by name in this table: no JavaScript method is
 * ever reached through a prototype.
 */
import type { ScriptValue } from "./ScriptInterpreter.js";

/** What a method works on. */
type Receiver = "list" | "text";

/** One method of the table. */
export interface ScriptMethod {
    readonly name: string;
    readonly on: Receiver;
    readonly usage: string;
    readonly doc: string;
    /**
     * The implementation.
     *
     * @param receiver The list (mutable for `push`) or text.
     * @param args Arguments (never secrets).
     * @returns The result.
     * @throws {Error} On wrong arguments.
     */
    readonly run: (receiver: never, args: readonly ScriptValue[]) => ScriptValue;
}

/**
 * The argument as a text.
 *
 * @param value Argument.
 * @param what For the message.
 * @returns The text.
 * @throws {Error} When it is no text.
 */
function textArg(value: ScriptValue, what: string): string {
    if (typeof value !== "string") {
        throw new Error(`${what} needs a text`);
    }
    return value;
}

/**
 * An optional whole-number argument.
 *
 * @param value Argument.
 * @param what For the message.
 * @returns The number, or undefined.
 * @throws {Error} When it is set but no whole number.
 */
function indexArg(value: ScriptValue, what: string): number | undefined {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== "number" || !Number.isInteger(value)) {
        throw new Error(`${what} needs a whole number`);
    }
    return value;
}

/** The table. */
export const SCRIPT_METHODS: readonly ScriptMethod[] = [
    {
        name: "push",
        on: "list",
        usage: "list.push(value, …)",
        doc: "Append to a list (also one declared with const); gives the new length. const picked = []; picked.push(item)",
        run: (list: ScriptValue[], args) => list.push(...args),
    },
    {
        name: "includes",
        on: "list",
        usage: "list.includes(value)",
        doc: "Whether a list holds a value (texts, numbers, booleans compared by value).",
        run: (list: readonly ScriptValue[], [value]) => list.includes(value),
    },
    {
        name: "join",
        on: "list",
        usage: "list.join(separator?)",
        doc: 'The entries as one text. lines.join("\\n")',
        run: (list: readonly ScriptValue[], [separator]) =>
            list
                .map((entry) =>
                    typeof entry === "object" && entry !== null
                        ? JSON.stringify(entry)
                        : String(entry ?? ""),
                )
                .join(separator === undefined ? "," : textArg(separator, "join")),
    },
    {
        name: "slice",
        on: "list",
        usage: "list.slice(start, end?)",
        doc: "A part of a list as a new list. items.slice(0, 3)",
        run: (list: readonly ScriptValue[], [start, end]) =>
            list.slice(indexArg(start, "slice"), indexArg(end, "slice")),
    },
    {
        name: "includes",
        on: "text",
        usage: "text.includes(part)",
        doc: "Whether a text contains a part (case-sensitive).",
        run: (text: string, [part]) => text.includes(textArg(part, "includes")),
    },
    {
        name: "startsWith",
        on: "text",
        usage: "text.startsWith(part)",
        doc: "Whether a text starts with a part.",
        run: (text: string, [part]) => text.startsWith(textArg(part, "startsWith")),
    },
    {
        name: "endsWith",
        on: "text",
        usage: "text.endsWith(part)",
        doc: "Whether a text ends with a part.",
        run: (text: string, [part]) => text.endsWith(textArg(part, "endsWith")),
    },
    {
        name: "toLowerCase",
        on: "text",
        usage: "text.toLowerCase()",
        doc: "The text in lower case.",
        run: (text: string) => text.toLowerCase(),
    },
    {
        name: "toUpperCase",
        on: "text",
        usage: "text.toUpperCase()",
        doc: "The text in upper case.",
        run: (text: string) => text.toUpperCase(),
    },
    {
        name: "trim",
        on: "text",
        usage: "text.trim()",
        doc: "The text without surrounding spaces.",
        run: (text: string) => text.trim(),
    },
    {
        name: "split",
        on: "text",
        usage: "text.split(separator)",
        doc: 'The text cut at a separator (a text, no regular expression). "a, b".split(", ")',
        run: (text: string, [separator]) => text.split(textArg(separator, "split")),
    },
    {
        name: "replaceAll",
        on: "text",
        usage: "text.replaceAll(old, new)",
        doc: "The text with every occurrence of a part replaced (texts, no regular expression).",
        run: (text: string, [old, replacement]) =>
            // A function as replacement is impossible (texts only); `$` patterns are kept literal.
            text.split(textArg(old, "replaceAll")).join(textArg(replacement, "replaceAll")),
    },
    {
        name: "slice",
        on: "text",
        usage: "text.slice(start, end?)",
        doc: "A part of a text. date.slice(0, 7)",
        run: (text: string, [start, end]) =>
            text.slice(indexArg(start, "slice"), indexArg(end, "slice")),
    },
];

/** Every method name (for the checker). */
export const METHOD_NAMES: ReadonlySet<string> = new Set(
    SCRIPT_METHODS.map((method) => method.name),
);

/**
 * Call a method on a script value.
 *
 * @param receiver The list or text.
 * @param name Method name.
 * @param args Arguments (the interpreter has refused secrets already).
 * @returns The result.
 * @throws {Error} When the value has no such method.
 */
export function callMethod(
    receiver: ScriptValue,
    name: string,
    args: readonly ScriptValue[],
): ScriptValue {
    const on: Receiver | undefined =
        typeof receiver === "string" ? "text" : Array.isArray(receiver) ? "list" : undefined;
    const method = SCRIPT_METHODS.find((entry) => entry.name === name && entry.on === on);
    if (method === undefined) {
        const available = SCRIPT_METHODS.filter((entry) => entry.on === on).map(
            (entry) => entry.name,
        );
        throw new Error(
            on === undefined
                ? `.${name}() works on lists and texts only, not on ${receiver === null ? "null" : typeof receiver}`
                : `a ${on} has no method ${name} (available: ${available.join(", ")})`,
        );
    }
    return method.run(receiver as never, args);
}

/**
 * The methods for the language reference.
 *
 * @returns Markdown lines.
 */
export function methodReference(): string[] {
    return SCRIPT_METHODS.map((method) => `- \`${method.usage}\` — ${method.doc}`);
}
