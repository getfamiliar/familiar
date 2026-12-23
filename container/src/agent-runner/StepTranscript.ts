import { unwrapToolCall } from "@getfamiliar/shared";
import type { RecordedStep } from "./StepBudget.js";

/** Cut-offs of {@link renderJudgeTranscript}. */
export interface TranscriptLimits {
    /** Longest reasoning text per step. */
    readonly reasoningChars: number;
    /** Longest step text. */
    readonly textChars: number;
    /** Longest tool argument / result preview. */
    readonly toolChars: number;
    /** Target length of the whole transcript. */
    readonly totalChars: number;
}

/** Default cut-offs for the step-extension judge. */
export const DEFAULT_TRANSCRIPT_LIMITS: TranscriptLimits = {
    reasoningChars: 2000,
    textChars: 2000,
    toolChars: 400,
    totalChars: 200_000,
};

/** Reasoning length of old steps once the transcript is over its total. */
const SHORT_REASONING_CHARS = 200;

/**
 * Render a run's whole transcript for the step-extension judge: every step
 * in order with the model's reasoning, its text and every tool call with
 * arguments and result or error. Only single texts are cut, no step is
 * left out. When the result exceeds `totalChars`, the reasoning of the
 * oldest steps is shortened first (then dropped); the step structure and
 * the tool calls always stay.
 *
 * @param steps The run's finished steps, oldest first.
 * @param limits Cut-offs.
 * @returns Markdown.
 */
export function renderJudgeTranscript(
    steps: readonly RecordedStep[],
    limits: TranscriptLimits = DEFAULT_TRANSCRIPT_LIMITS,
): string {
    const reasoningLimits = steps.map(() => limits.reasoningChars);
    let rendered = renderSteps(steps, reasoningLimits, limits);
    for (const shortened of [SHORT_REASONING_CHARS, 0]) {
        for (let index = 0; index < steps.length && rendered.length > limits.totalChars; index++) {
            if ((reasoningLimits[index] ?? 0) <= shortened) {
                continue;
            }
            reasoningLimits[index] = shortened;
            rendered = renderSteps(steps, reasoningLimits, limits);
        }
    }
    return rendered;
}

/**
 * Render the steps with per-step reasoning cut-offs.
 *
 * @param steps The steps.
 * @param reasoningLimits Reasoning cut-off per step (0 = dropped).
 * @param limits The other cut-offs.
 * @returns Markdown.
 */
function renderSteps(
    steps: readonly RecordedStep[],
    reasoningLimits: readonly number[],
    limits: TranscriptLimits,
): string {
    if (steps.length === 0) {
        return "(no finished steps yet)";
    }
    return steps
        .map((step, index) => renderStep(step, index + 1, reasoningLimits[index] ?? 0, limits))
        .join("\n\n");
}

/**
 * Render one step.
 *
 * @param step The step.
 * @param stepNumber 1-based number.
 * @param reasoningChars Reasoning cut-off (0 = dropped).
 * @param limits The other cut-offs.
 * @returns Markdown.
 */
function renderStep(
    step: RecordedStep,
    stepNumber: number,
    reasoningChars: number,
    limits: TranscriptLimits,
): string {
    const lines = [`## Step ${stepNumber}`];
    const reasoning = step.reasoningText?.trim() ?? "";
    if (reasoning.length > 0) {
        lines.push(
            reasoningChars > 0
                ? `**Reasoning:** ${cut(reasoning, reasoningChars)}`
                : `**Reasoning:** (${reasoning.length} chars, left out for length)`,
        );
    }
    const text = step.text?.trim() ?? "";
    if (text.length > 0) {
        lines.push(`**Text:** ${cut(text, limits.textChars)}`);
    }
    const results = resultsById(step.toolResults, limits.toolChars);
    const calls = asRecords(step.toolCalls);
    if (calls.length === 0) {
        lines.push("**Tool calls:** none");
    }
    for (const call of calls) {
        const { id, name, input } = unwrapToolCall(call);
        const result = id === null ? undefined : results.get(id);
        const outcome =
            result === undefined
                ? "(no result)"
                : `${result.isError ? "ERROR" : "result"}: ${result.text}`;
        lines.push(`- \`${name}\` ${preview(input, limits.toolChars)} → ${outcome}`);
    }
    return lines.join("\n");
}

/**
 * Tool results of a step by tool-call id.
 *
 * @param toolResults Raw results (`tool-result` / `tool-error` entries).
 * @param maxChars Preview cut-off.
 * @returns Preview text and error flag per call id.
 */
function resultsById(
    toolResults: unknown,
    maxChars: number,
): Map<string, { readonly text: string; readonly isError: boolean }> {
    const out = new Map<string, { text: string; isError: boolean }>();
    for (const result of asRecords(toolResults)) {
        if (typeof result.toolCallId !== "string") {
            continue;
        }
        const isError = result.type === "tool-error";
        out.set(result.toolCallId, {
            text: preview(isError ? result.error : result.output, maxChars),
            isError,
        });
    }
    return out;
}

/**
 * The object entries of an unknown array.
 *
 * @param value Raw value.
 * @returns The records (non-objects dropped).
 */
function asRecords(value: unknown): Record<string, unknown>[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return value.filter(
        (entry): entry is Record<string, unknown> => entry !== null && typeof entry === "object",
    );
}

/**
 * A one-line preview of any value (strings as-is, the rest as JSON).
 *
 * @param value The value.
 * @param maxChars Cut-off.
 * @returns The preview.
 */
function preview(value: unknown, maxChars: number): string {
    let text: string;
    if (typeof value === "string") {
        text = value;
    } else {
        try {
            text = JSON.stringify(value) ?? String(value);
        } catch {
            text = String(value);
        }
    }
    return cut(text.replace(/\s+/g, " ").trim(), maxChars);
}

/**
 * Cut a text, marking the cut with its full length.
 *
 * @param text The text.
 * @param maxChars Cut-off.
 * @returns The text, or its start plus a marker.
 */
function cut(text: string, maxChars: number): string {
    return text.length > maxChars ? `${text.slice(0, maxChars)}… [${text.length} chars]` : text;
}
