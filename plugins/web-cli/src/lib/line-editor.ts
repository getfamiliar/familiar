import { type Completion, commonPrefix } from "./completion.ts";

/** Where the editor writes (an xterm `Terminal` fits). */
export interface TerminalSink {
    write(data: string): void;
    readonly cols: number;
}

/** What the editor needs besides the terminal. */
export interface LineEditorOptions {
    /** Prompt text, may contain ANSI styling. */
    readonly prompt: string;
    /** Visible width of the prompt in columns. */
    readonly promptWidth: number;
    /** Previous lines, oldest first. */
    readonly history?: readonly string[];
    /** Longest history kept. */
    readonly maxHistory?: number;
    /** Proposals for Tab; without it Tab rings the bell. */
    readonly complete?: (textBeforeCursor: string) => Completion;
    /** Called with the whole history after a line was added. */
    readonly onHistoryChange?: (history: readonly string[]) => void;
}

/** Key sequences the editor understands. */
const KEY = {
    enter: "\r",
    lineFeed: "\n",
    tab: "\t",
    backspace: "\x7f",
    ctrlH: "\b",
    ctrlA: "\x01",
    ctrlC: "\x03",
    ctrlD: "\x04",
    ctrlE: "\x05",
    ctrlK: "\x0b",
    ctrlL: "\x0c",
    ctrlU: "\x15",
    ctrlW: "\x17",
    up: "\x1b[A",
    down: "\x1b[B",
    right: "\x1b[C",
    left: "\x1b[D",
    delete: "\x1b[3~",
} as const;

/** Home / End in the variants terminals send. */
const HOME_KEYS = new Set(["\x1b[H", "\x1bOH", "\x1b[1~", KEY.ctrlA]);
const END_KEYS = new Set(["\x1b[F", "\x1bOF", "\x1b[4~", KEY.ctrlE]);
const WORD_LEFT_KEYS = new Set(["\x1bb", "\x1b[1;5D", "\x1b[1;3D"]);
const WORD_RIGHT_KEYS = new Set(["\x1bf", "\x1b[1;5C", "\x1b[1;3C"]);

/** Clears screen and scrollback and homes the cursor. */
export const CLEAR_SCREEN = "\x1b[H\x1b[2J\x1b[3J";

/** Longest name column in a completion list. */
const MAX_NAME_COLUMN = 28;

/**
 * A readline-style line editor on top of a terminal: the console's
 * prompt while no command runs. Cursor movement, deletion, history
 * and Tab completion; Enter hands the line to the caller. It only
 * reacts while active ({@link activate} after each command).
 */
export class LineEditor {
    private readonly terminal: TerminalSink;
    private readonly options: LineEditorOptions;
    private readonly history: string[];
    private buffer = "";
    private cursor = 0;
    /** Row of the cursor relative to the prompt's first row, as last rendered. */
    private renderedRow = 0;
    private historyIndex = 0;
    /** The unfinished line while browsing the history. */
    private draft = "";
    private isActive = false;

    /**
     * @param terminal Where to write.
     * @param options Prompt, history, completion.
     */
    constructor(terminal: TerminalSink, options: LineEditorOptions) {
        this.terminal = terminal;
        this.options = options;
        this.history = [...(options.history ?? [])];
        this.historyIndex = this.history.length;
    }

    /** The current line. */
    get line(): string {
        return this.buffer;
    }

    /** Cursor offset in the line. */
    get cursorPosition(): number {
        return this.cursor;
    }

    /** Whether the editor takes keys (a prompt is shown). */
    get isEditing(): boolean {
        return this.isActive;
    }

    /** Show a fresh prompt with an empty line and start taking keys. */
    activate(): void {
        this.buffer = "";
        this.cursor = 0;
        this.renderedRow = 0;
        this.draft = "";
        this.historyIndex = this.history.length;
        this.isActive = true;
        this.render();
    }

    /** Stop taking keys (e.g. while disconnected). The prompt stays on screen. */
    deactivate(): void {
        this.isActive = false;
    }

    /** Clear screen and scrollback, then redraw the prompt with the current line. */
    clearScreen(): void {
        this.terminal.write(CLEAR_SCREEN);
        this.renderedRow = 0;
        if (this.isActive) {
            this.render();
        }
    }

    /**
     * Feed terminal input (`onData` of xterm).
     *
     * @param data One key sequence or pasted text.
     * @returns The submitted line, if Enter was pressed.
     */
    handleData(data: string): string | null {
        if (!this.isActive) {
            return null;
        }
        if (isPaste(data)) {
            this.insert(removeControlCharacters(data.replace(/[\r\n]+/g, " ")));
            return null;
        }
        for (const key of splitKeys(data)) {
            const submitted = this.handleKey(key);
            if (submitted !== null) {
                return submitted;
            }
        }
        return null;
    }

    /**
     * Apply one key.
     *
     * @param key A key sequence or a run of printable text.
     * @returns The submitted line on Enter, else `null`.
     */
    private handleKey(key: string): string | null {
        if (key === KEY.enter || key === KEY.lineFeed) {
            return this.submit();
        }
        if (key === KEY.tab) {
            this.complete();
        } else if (key === KEY.backspace || key === KEY.ctrlH) {
            this.deleteRange(this.cursor - 1, this.cursor);
        } else if (key === KEY.delete || (key === KEY.ctrlD && this.buffer !== "")) {
            this.deleteRange(this.cursor, this.cursor + 1);
        } else if (key === KEY.left) {
            this.moveTo(this.cursor - 1);
        } else if (key === KEY.right) {
            this.moveTo(this.cursor + 1);
        } else if (HOME_KEYS.has(key)) {
            this.moveTo(0);
        } else if (END_KEYS.has(key)) {
            this.moveTo(this.buffer.length);
        } else if (WORD_LEFT_KEYS.has(key)) {
            this.moveTo(previousWordStart(this.buffer, this.cursor));
        } else if (WORD_RIGHT_KEYS.has(key)) {
            this.moveTo(nextWordEnd(this.buffer, this.cursor));
        } else if (key === KEY.ctrlU) {
            this.deleteRange(0, this.cursor);
        } else if (key === KEY.ctrlK) {
            this.deleteRange(this.cursor, this.buffer.length);
        } else if (key === KEY.ctrlW) {
            this.deleteRange(previousWordStart(this.buffer, this.cursor), this.cursor);
        } else if (key === KEY.up) {
            this.browseHistory(-1);
        } else if (key === KEY.down) {
            this.browseHistory(1);
        } else if (key === KEY.ctrlC) {
            this.cancelLine();
        } else if (key === KEY.ctrlL) {
            this.clearScreen();
        } else if (isPrintable(key)) {
            this.insert(key);
        }
        return null;
    }

    /**
     * Finish the line: move below it, remember it, stop taking keys.
     *
     * @returns The line.
     */
    private submit(): string {
        const line = this.buffer;
        this.moveTo(this.buffer.length);
        this.terminal.write("\r\n");
        this.isActive = false;
        this.remember(line);
        return line;
    }

    /** Ctrl-C at the prompt: show `^C` and start a new empty line. */
    private cancelLine(): void {
        this.moveTo(this.buffer.length);
        this.terminal.write("^C\r\n");
        this.activate();
    }

    /**
     * Add a line to the history (not empty, not a repeat of the last one).
     *
     * @param line The submitted line.
     */
    private remember(line: string): void {
        if (line.trim() === "" || this.history.at(-1) === line) {
            return;
        }
        this.history.push(line);
        const maxHistory = this.options.maxHistory ?? 500;
        if (this.history.length > maxHistory) {
            this.history.splice(0, this.history.length - maxHistory);
        }
        this.options.onHistoryChange?.(this.history);
    }

    /**
     * Step through the history (-1 older, +1 newer); past the newest the draft returns.
     *
     * @param step Direction.
     */
    private browseHistory(step: -1 | 1): void {
        const target = this.historyIndex + step;
        if (target < 0 || target > this.history.length) {
            return;
        }
        if (this.historyIndex === this.history.length) {
            this.draft = this.buffer;
        }
        this.historyIndex = target;
        this.buffer = target === this.history.length ? this.draft : (this.history[target] ?? "");
        this.cursor = this.buffer.length;
        this.render();
    }

    /**
     * Insert text at the cursor.
     *
     * @param text The text.
     */
    private insert(text: string): void {
        if (text === "") {
            return;
        }
        this.buffer = this.buffer.slice(0, this.cursor) + text + this.buffer.slice(this.cursor);
        this.cursor += text.length;
        this.render();
    }

    /**
     * Delete a range of the line (clamped); the cursor goes to its start.
     *
     * @param from First offset.
     * @param to Offset after the last.
     */
    private deleteRange(from: number, to: number): void {
        const start = Math.max(0, from);
        const end = Math.min(this.buffer.length, to);
        if (end <= start) {
            return;
        }
        this.buffer = this.buffer.slice(0, start) + this.buffer.slice(end);
        this.cursor = start;
        this.render();
    }

    /**
     * Move the cursor (clamped to the line).
     *
     * @param position Target offset.
     */
    private moveTo(position: number): void {
        const clamped = Math.max(0, Math.min(this.buffer.length, position));
        if (clamped === this.cursor) {
            return;
        }
        this.cursor = clamped;
        this.render();
    }

    /**
     * Tab: one proposal is taken (plus a space), several are extended to
     * their common prefix; when nothing can be extended they are listed
     * below the line.
     */
    private complete(): void {
        const before = this.buffer.slice(0, this.cursor);
        const completion = this.options.complete?.(before);
        if (completion === undefined || completion.candidates.length === 0) {
            this.terminal.write("\x07");
            return;
        }
        const current = before.slice(completion.from);
        const [only] = completion.candidates;
        if (completion.candidates.length === 1 && only !== undefined) {
            this.replaceWord(completion.from, `${only.value} `);
            return;
        }
        const prefix = commonPrefix(completion.candidates);
        if (prefix.length > current.length && prefix.startsWith(current)) {
            this.replaceWord(completion.from, prefix);
            return;
        }
        this.listCandidates(completion);
    }

    /**
     * Replace the line from `from` to the cursor.
     *
     * @param from Start of the current word.
     * @param text Its replacement.
     */
    private replaceWord(from: number, text: string): void {
        this.buffer = this.buffer.slice(0, from) + text + this.buffer.slice(this.cursor);
        this.cursor = from + text.length;
        this.render();
    }

    /**
     * Print the proposals below the line, one per line with their
     * description, then redraw the prompt.
     *
     * @param completion The proposals.
     */
    private listCandidates(completion: Completion): void {
        const cursor = this.cursor;
        this.moveTo(this.buffer.length);
        const cols = Math.max(20, this.terminal.cols);
        const nameWidth = Math.min(
            MAX_NAME_COLUMN,
            Math.max(...completion.candidates.map((candidate) => candidate.value.length)),
        );
        const lines = completion.candidates.map((candidate) => {
            const name = candidate.value.padEnd(nameWidth);
            const room = cols - name.length - 4;
            const description = candidate.description ?? "";
            if (description === "" || room < 10) {
                return `  ${name}`;
            }
            const text =
                description.length > room ? `${description.slice(0, room - 1)}…` : description;
            return `  ${name}  \x1b[2m${text}\x1b[22m`;
        });
        this.terminal.write(`\r\n${lines.join("\r\n")}\r\n`);
        this.renderedRow = 0;
        this.cursor = cursor;
        this.render();
    }

    /**
     * Redraw prompt and line from the prompt's first row and put the
     * cursor in place; wrapped lines are handled by tracking the row.
     */
    private render(): void {
        const cols = Math.max(1, this.terminal.cols);
        let out = this.renderedRow > 0 ? `\x1b[${this.renderedRow}A` : "";
        out += `\r\x1b[J${this.options.prompt}${this.buffer}`;
        const endPosition = this.options.promptWidth + this.buffer.length;
        const endRow = Math.floor(endPosition / cols);
        if (endPosition > 0 && endPosition % cols === 0) {
            // The cursor waits in the last column for a wrap; move it to the next row.
            out += "\r\n";
        }
        const target = this.options.promptWidth + this.cursor;
        const targetRow = Math.floor(target / cols);
        const targetColumn = target % cols;
        out += "\r";
        if (endRow > targetRow) {
            out += `\x1b[${endRow - targetRow}A`;
        }
        if (targetColumn > 0) {
            out += `\x1b[${targetColumn}C`;
        }
        this.renderedRow = targetRow;
        this.terminal.write(out);
    }
}

/**
 * Split terminal input into keys: escape sequences, single control
 * characters and runs of printable text.
 *
 * @param data Input from the terminal.
 * @returns The keys in order.
 */
export function splitKeys(data: string): string[] {
    const keys: string[] = [];
    let index = 0;
    while (index < data.length) {
        const char = data.charAt(index);
        if (char === "\x1b") {
            const next = data.charAt(index + 1);
            let end = index + 1;
            if (next === "[") {
                end = index + 2;
                while (end < data.length && !/[@-~]/.test(data.charAt(end))) {
                    end += 1;
                }
                end += 1;
            } else if (next === "O") {
                end = index + 3;
            } else if (next !== "") {
                end = index + 2;
            }
            keys.push(data.slice(index, end));
            index = end;
            continue;
        }
        if (!isPrintable(char)) {
            keys.push(char);
            index += 1;
            continue;
        }
        let end = index;
        while (end < data.length && isPrintable(data.charAt(end))) {
            end += 1;
        }
        keys.push(data.slice(index, end));
        index = end;
    }
    return keys;
}

/**
 * Whether input is pasted text rather than a key: longer than one
 * character, no escape sequence, and printable apart from line breaks.
 *
 * @param data Input from the terminal.
 * @returns Whether to insert it as text.
 */
function isPaste(data: string): boolean {
    return (
        data.length > 1 &&
        !data.includes("\x1b") &&
        removeControlCharacters(data) !== "" &&
        /[\r\n]/.test(data)
    );
}

/**
 * Whether a string holds only printable characters.
 *
 * @param text The text.
 * @returns Whether it has no control characters.
 */
function isPrintable(text: string): boolean {
    return text !== "" && [...text].every((char) => !isControlCharacter(char));
}

/**
 * Whether a character is a C0 control character or DEL.
 *
 * @param char One character.
 * @returns Whether it is a control character.
 */
function isControlCharacter(char: string): boolean {
    const code = char.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
}

/**
 * Drop control characters from text.
 *
 * @param text The text.
 * @returns The text without them.
 */
function removeControlCharacters(text: string): string {
    return [...text].filter((char) => !isControlCharacter(char)).join("");
}

/**
 * Offset of the start of the word before the cursor (skipping spaces first).
 *
 * @param text The line.
 * @param cursor The cursor.
 * @returns The offset.
 */
function previousWordStart(text: string, cursor: number): number {
    let index = cursor;
    while (index > 0 && text.charAt(index - 1) === " ") {
        index -= 1;
    }
    while (index > 0 && text.charAt(index - 1) !== " ") {
        index -= 1;
    }
    return index;
}

/**
 * Offset of the end of the word after the cursor (skipping spaces first).
 *
 * @param text The line.
 * @param cursor The cursor.
 * @returns The offset.
 */
function nextWordEnd(text: string, cursor: number): number {
    let index = cursor;
    while (index < text.length && text.charAt(index) === " ") {
        index += 1;
    }
    while (index < text.length && text.charAt(index) !== " ") {
        index += 1;
    }
    return index;
}
