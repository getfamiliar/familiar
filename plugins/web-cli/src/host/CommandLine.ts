/**
 * Splitting a console line into the argv of a `familiar` call. There is
 * no shell: quotes and backslashes group characters, everything else
 * (`;`, `|`, `$()`, `*`, `~`) is plain text that ends up in an argument.
 *
 * Free of node imports: the page uses the same scanner for completion.
 */

/** Root commands the console refuses (they manage the daemon itself or open a shell). */
export const BLOCKED_COMMANDS: readonly string[] = ["init", "start", "stop", "psql"];

/** The CLI's own name, accepted (and dropped) as first word. */
export const FAMILIAR_COMMAND_NAME = "familiar";

/** A word of a scanned line. */
export interface ScannedToken {
    /** The word with quotes and escapes removed. */
    readonly value: string;
    /** Offset of the word's first character in the line. */
    readonly start: number;
}

/** Result of {@link scanCommandLine}. */
export interface ScannedLine {
    readonly tokens: readonly ScannedToken[];
    /** Whether the line ends inside an open quote. */
    readonly isQuoteOpen: boolean;
    /** Whether the line ends with unquoted whitespace (the last word is finished). */
    readonly hasTrailingSpace: boolean;
}

/** A line that cannot be split (an unclosed quote). */
export class CommandLineError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "CommandLineError";
    }
}

/**
 * Split a line into words: whitespace separates them, `'…'` keeps its
 * content literally, `"…"` keeps it except for the escapes `\"` and `\\`, and an
 * unquoted backslash escapes the next character. Never throws.
 *
 * @param line The text to scan (may be incomplete).
 * @returns The words with their offsets and the state at the end.
 */
export function scanCommandLine(line: string): ScannedLine {
    const tokens: ScannedToken[] = [];
    let value = "";
    let start = -1;
    let quote: "'" | '"' | null = null;
    let index = 0;
    const beginWord = (): void => {
        if (start < 0) {
            start = index;
        }
    };
    while (index < line.length) {
        const char = line.charAt(index);
        if (quote === "'") {
            if (char === "'") {
                quote = null;
            } else {
                value += char;
            }
            index += 1;
            continue;
        }
        if (quote === '"') {
            const next = line.charAt(index + 1);
            if (char === "\\" && (next === '"' || next === "\\")) {
                value += next;
                index += 2;
                continue;
            }
            if (char === '"') {
                quote = null;
            } else {
                value += char;
            }
            index += 1;
            continue;
        }
        if (/\s/.test(char)) {
            if (start >= 0) {
                tokens.push({ value, start });
                value = "";
                start = -1;
            }
            index += 1;
            continue;
        }
        beginWord();
        if (char === "'" || char === '"') {
            quote = char;
            index += 1;
            continue;
        }
        if (char === "\\" && index + 1 < line.length) {
            value += line.charAt(index + 1);
            index += 2;
            continue;
        }
        value += char;
        index += 1;
    }
    const hasTrailingSpace = start < 0 && quote === null && line.length > 0 && /\s$/.test(line);
    if (start >= 0) {
        tokens.push({ value, start });
    }
    return { tokens, isQuoteOpen: quote !== null, hasTrailingSpace };
}

/**
 * Split a complete line into argv.
 *
 * @param line The submitted line.
 * @returns The words.
 * @throws {CommandLineError} When a quote is not closed.
 */
export function tokenizeCommandLine(line: string): string[] {
    const scanned = scanCommandLine(line);
    if (scanned.isQuoteOpen) {
        throw new CommandLineError("unclosed quote");
    }
    return scanned.tokens.map((token) => token.value);
}

/**
 * Drop a leading `familiar`, so `familiar events list` and `events list` mean the same.
 *
 * @param argv The words of the line.
 * @returns The CLI arguments.
 */
export function stripFamiliarPrefix(argv: readonly string[]): string[] {
    return argv[0] === FAMILIAR_COMMAND_NAME ? argv.slice(1) : [...argv];
}

/**
 * The blocked root command an argv would run, if any. Like citty, the
 * first word not starting with `-` selects the root command.
 *
 * @param argv The CLI arguments (without `familiar`).
 * @returns The blocked command's name, or `null` when the call is allowed.
 */
export function findBlockedCommand(argv: readonly string[]): string | null {
    const command = argv.find((word) => !word.startsWith("-"));
    if (command === undefined) {
        return null;
    }
    return BLOCKED_COMMANDS.includes(command) ? command : null;
}
