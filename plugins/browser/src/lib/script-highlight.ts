/** Kind of a highlighted piece of script text; `plain` gets no color. */
export type ScriptTokenKind =
    | "plain"
    | "keyword"
    | "literal"
    | "string"
    | "number"
    | "comment"
    | "call"
    | "property";

/** A piece of one script line. */
export interface ScriptToken {
    readonly kind: ScriptTokenKind;
    readonly text: string;
}

const KEYWORDS = new Set([
    "const",
    "let",
    "if",
    "else",
    "for",
    "of",
    "break",
    "continue",
    "return",
]);

const LITERALS = new Set(["true", "false", "null", "undefined", "params"]);

/** One pattern per token kind, tried in order at the current position. */
const TOKEN_PATTERNS: ReadonlyArray<readonly [ScriptTokenKind | "word", RegExp]> = [
    ["comment", /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/y],
    ["string", /"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?|`(?:[^`\\]|\\[\s\S])*`?/y],
    ["number", /\d[\d_]*(?:\.\d+)?/y],
    ["word", /[A-Za-z_$][\w$]*/y],
];

/**
 * Splits a script into colored tokens per line — a lightweight lexer for the
 * automation script language (a JavaScript subset), not a parser. Comments and
 * template strings may span lines; they are cut at the line breaks.
 *
 * @param script Script text.
 * @returns One token list per line of the script.
 */
export function highlightScript(script: string): ScriptToken[][] {
    const lines: ScriptToken[][] = [[]];
    const push = (kind: ScriptTokenKind, text: string): void => {
        text.split("\n").forEach((part, index) => {
            if (index > 0) {
                lines.push([]);
            }
            if (part.length === 0) {
                return;
            }
            const line = lines[lines.length - 1] as ScriptToken[];
            const last = line[line.length - 1];
            if (last !== undefined && last.kind === kind) {
                line[line.length - 1] = { kind, text: last.text + part };
                return;
            }
            line.push({ kind, text: part });
        });
    };
    let position = 0;
    while (position < script.length) {
        const match = matchTokenAt(script, position);
        if (match === null) {
            push("plain", script[position] as string);
            position += 1;
            continue;
        }
        const [kind, text] = match;
        push(kind === "word" ? classifyWord(script, position, text) : kind, text);
        position += text.length;
    }
    return lines;
}

/**
 * Finds the token starting at a position.
 *
 * @param script Script text.
 * @param position Start offset.
 * @returns Kind and text of the token, or null for a plain character.
 */
function matchTokenAt(
    script: string,
    position: number,
): readonly [ScriptTokenKind | "word", string] | null {
    for (const [kind, pattern] of TOKEN_PATTERNS) {
        pattern.lastIndex = position;
        const match = pattern.exec(script);
        if (match !== null && match[0].length > 0) {
            return [kind, match[0]];
        }
    }
    return null;
}

/**
 * Tells keywords, literals, calls and properties apart by the word and its
 * neighbors.
 *
 * @param script Script text.
 * @param position Offset of the word.
 * @param word The word.
 * @returns The word's kind.
 */
function classifyWord(script: string, position: number, word: string): ScriptTokenKind {
    const isProperty = /\.\s*$/.test(script.slice(Math.max(0, position - 8), position));
    if (!isProperty && KEYWORDS.has(word)) {
        return "keyword";
    }
    if (/^\s*\(/.test(script.slice(position + word.length, position + word.length + 8))) {
        return "call";
    }
    if (isProperty) {
        return "property";
    }
    return LITERALS.has(word) ? "literal" : "plain";
}
