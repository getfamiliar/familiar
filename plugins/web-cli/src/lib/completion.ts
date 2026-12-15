import type { CliCommandNode, CliOption } from "@getfamiliar/shared";
import { FAMILIAR_COMMAND_NAME, scanCommandLine } from "../host/CommandLine.ts";

/** One completion proposal. */
export interface CompletionCandidate {
    /** Text that replaces the current word. */
    readonly value: string;
    readonly description?: string;
}

/** Proposals for the word at the cursor. */
export interface Completion {
    /** Offset in the line where the current word starts (it is replaced from here to the cursor). */
    readonly from: number;
    /** Matching proposals, in tree order. */
    readonly candidates: readonly CompletionCandidate[];
}

/** The option every command understands. */
const HELP_CANDIDATE: CompletionCandidate = { value: "--help", description: "Show help" };

/**
 * Propose completions for the text before the cursor, from the CLI's
 * command tree: subcommands, then `--options` of the command the line
 * has reached. Values of string options and positionals are free text
 * and get no proposals.
 *
 * @param root The CLI's root command.
 * @param textBeforeCursor The line up to the cursor.
 * @returns Where the current word starts and the proposals (possibly none).
 */
export function completeCommandLine(root: CliCommandNode, textBeforeCursor: string): Completion {
    const scanned = scanCommandLine(textBeforeCursor);
    if (scanned.isQuoteOpen) {
        return { from: textBeforeCursor.length, candidates: [] };
    }
    const tokens = [...scanned.tokens];
    const current = scanned.hasTrailingSpace || tokens.length === 0 ? null : (tokens.pop() ?? null);
    const prefix = current?.value ?? "";
    const from = current?.start ?? textBeforeCursor.length;
    const words = tokens.map((token) => token.value);
    if (words[0] === FAMILIAR_COMMAND_NAME) {
        words.shift();
    }
    const position = walkTree(root, words);
    if (position.isExpectingValue) {
        return { from, candidates: [] };
    }
    const node = position.node;
    if (prefix.startsWith("-")) {
        return {
            from,
            candidates: matchPrefix(optionCandidates(node, position.usedOptions), prefix),
        };
    }
    if (node.subCommands.length > 0) {
        const subCommands = node.subCommands.map((sub) => ({
            value: sub.name,
            ...(sub.description ? { description: sub.description } : {}),
        }));
        return { from, candidates: matchPrefix(subCommands, prefix) };
    }
    if (prefix === "") {
        return { from, candidates: optionCandidates(node, position.usedOptions) };
    }
    return { from, candidates: [] };
}

/**
 * The longest common prefix of the candidates' values.
 *
 * @param candidates The proposals (at least one).
 * @returns Their common prefix.
 */
export function commonPrefix(candidates: readonly CompletionCandidate[]): string {
    const [first, ...rest] = candidates.map((candidate) => candidate.value);
    if (first === undefined) {
        return "";
    }
    let length = first.length;
    for (const value of rest) {
        let index = 0;
        while (
            index < length &&
            index < value.length &&
            value.charAt(index) === first.charAt(index)
        ) {
            index += 1;
        }
        length = index;
    }
    return first.slice(0, length);
}

/** Where the words before the cursor lead in the tree. */
interface TreePosition {
    readonly node: CliCommandNode;
    /** Long names of the options already given to {@link node}. */
    readonly usedOptions: ReadonlySet<string>;
    /** Whether the last word was a string option that still needs its value. */
    readonly isExpectingValue: boolean;
}

/**
 * Follow the finished words through the tree: subcommand names descend,
 * options are noted (a string option without `=` swallows the next word),
 * anything else is a positional value.
 *
 * @param root The root command.
 * @param words The finished words (without `familiar`).
 * @returns The command reached and its state.
 */
function walkTree(root: CliCommandNode, words: readonly string[]): TreePosition {
    let node = root;
    let usedOptions = new Set<string>();
    let isExpectingValue = false;
    for (const word of words) {
        if (isExpectingValue) {
            isExpectingValue = false;
            continue;
        }
        if (word.startsWith("-") && word.length > 1) {
            const option = findOption(node, word);
            if (option !== undefined) {
                usedOptions.add(option.name);
                isExpectingValue = option.type === "string" && !word.includes("=");
            }
            continue;
        }
        const sub = node.subCommands.find((candidate) => candidate.name === word);
        if (sub !== undefined) {
            node = sub;
            usedOptions = new Set();
        }
    }
    return { node, usedOptions, isExpectingValue };
}

/**
 * The option a word names (`--name`, `--name=value`, `-a`).
 *
 * @param node The command.
 * @param word The word.
 * @returns The option, if the command has it.
 */
function findOption(node: CliCommandNode, word: string): CliOption | undefined {
    const name = word.replace(/^-+/, "").split("=")[0] ?? "";
    return node.options.find((option) => option.name === name || option.aliases.includes(name));
}

/**
 * The options of a command not given yet, as `--name` proposals, plus `--help`.
 *
 * @param node The command.
 * @param usedOptions Options already on the line.
 * @returns The proposals.
 */
function optionCandidates(
    node: CliCommandNode,
    usedOptions: ReadonlySet<string>,
): CompletionCandidate[] {
    const candidates: CompletionCandidate[] = node.options
        .filter((option) => !usedOptions.has(option.name))
        .map((option) => ({
            value: `--${option.name}`,
            ...(option.description ? { description: option.description } : {}),
        }));
    return [...candidates, HELP_CANDIDATE];
}

/**
 * The candidates starting with a prefix.
 *
 * @param candidates All proposals.
 * @param prefix The typed start.
 * @returns The matching ones.
 */
function matchPrefix(
    candidates: readonly CompletionCandidate[],
    prefix: string,
): CompletionCandidate[] {
    return candidates.filter((candidate) => candidate.value.startsWith(prefix));
}
