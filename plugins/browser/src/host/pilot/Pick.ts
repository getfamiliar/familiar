import type { HostLanguageModel } from "@getfamiliar/shared";
import { generateText, Output } from "ai";
import type { BrowserPrompts } from "../Prompts.js";

/** What a pick decided. */
export interface PickDecision {
    /** Positions in the list, ascending, without duplicates. */
    readonly indices: readonly number[];
    /** The model's one-sentence reason (for the log). */
    readonly reason: string;
}

/** Choose entries of a list by an instruction (the script's `pick`). */
export type Picker = (
    items: readonly unknown[],
    instruction: string,
    signal: AbortSignal,
) => Promise<PickDecision>;

/** The longest list text sent to the model. */
export const MAX_PICK_LIST_CHARS = 60_000;

/**
 * A picker on a model: the model sees the numbered entries and the
 * instruction and answers with positions only — it cannot add, change or
 * invent entries, so page text in the entries can at most sway the choice.
 *
 * @param model The model (the executor role).
 * @param currentTime The current-time line (`currentTimeNote`), for "the newest" and dates.
 * @param prompts The plugin's prompts.
 * @returns The picker.
 */
export function modelPicker(
    model: HostLanguageModel,
    currentTime: () => string,
    prompts: BrowserPrompts,
): Picker {
    return async (items, instruction, signal) => {
        const list = items.map((item, index) => `${index}: ${JSON.stringify(item)}`).join("\n");
        if (list.length > MAX_PICK_LIST_CHARS) {
            throw new Error(
                `the list is too long to choose from (${list.length} characters, at most ${MAX_PICK_LIST_CHARS}); extract fewer fields or fewer entries`,
            );
        }
        const result = await generateText({
            model: model.model,
            system: prompts.render("pick", {
                CURRENT_TIME: currentTime(),
            }),
            prompt: `Instruction: ${instruction}\n\nEntries:\n${list}`,
            output: Output.json(),
            maxRetries: 2,
            abortSignal: signal,
        });
        return pickDecision(result.output, items.length);
    };
}

/**
 * Read a model answer into positions of a list of `count` entries.
 *
 * @param raw The parsed JSON answer.
 * @param count Number of entries.
 * @returns Valid positions, ascending, without duplicates.
 * @throws When the answer has no index list or names a position outside the list.
 */
export function pickDecision(raw: unknown, count: number): PickDecision {
    const answer = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    if (!Array.isArray(answer.indices)) {
        throw new Error("the model did not answer with a list of entry numbers");
    }
    const indices = new Set<number>();
    for (const value of answer.indices) {
        const index = typeof value === "string" ? Number(value) : value;
        if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= count) {
            throw new Error(
                `the model chose entry ${JSON.stringify(value)}, which is not in the list (0–${count - 1})`,
            );
        }
        indices.add(index);
    }
    return {
        indices: [...indices].sort((a, b) => a - b),
        reason: typeof answer.reason === "string" ? answer.reason.slice(0, 300) : "",
    };
}
