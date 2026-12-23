import { lastStepTextOrReasoning, type SynthesizeInput } from "./synthesizeResultText.js";

/** Longest excerpt of the unfinished output in the message; the steps keep all of it. */
const EXCERPT_CHARS = 2_000;

/**
 * Thrown by {@link AgentRunner.run} when the model's last answer was cut off
 * at the output-token limit (`finishReason === "length"`).
 *
 * For the AI SDK that is a normal end of the loop. The run did not finish its
 * job, though: the answer is incomplete, or missing when the limit went into
 * reasoning. So the Scheduler settles it `failed`, also when part of an
 * answer arrived — a cut-off text must not pass for a result.
 */
export class OutputLimitReachedError extends Error {
    /**
     * @param result The SDK's result.
     * @param maxOutputTokens The limit sent with the request, or `undefined`
     *   when the provider's default applied.
     */
    constructor(result: SynthesizeInput, maxOutputTokens: number | undefined) {
        const limit =
            maxOutputTokens === undefined
                ? "the provider's default output limit"
                : `the output limit of ${maxOutputTokens} tokens per step`;
        const partialText = result.text.trim();
        const output =
            partialText.length > 0
                ? `The unfinished answer: ${excerpt(partialText)}`
                : `No answer had been written. The last thought or utterance of the model was: ${excerpt(lastStepTextOrReasoning(result.steps) ?? "(none)")}`;
        super(
            `The model reached ${limit} (reasoning included) and was cut off before it could finish. ` +
                "Split the task into smaller steps, lower the reasoning level, or raise " +
                `maxOutputTokens in the handler's frontmatter if the model allows more.\n\n${output}`,
        );
        this.name = "OutputLimitReachedError";
    }
}

/** The text, shortened to its end: that is where the model was cut off. */
function excerpt(text: string): string {
    return text.length <= EXCERPT_CHARS ? text : `…${text.slice(-EXCERPT_CHARS)}`;
}
