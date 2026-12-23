import type {
    LanguageModelV4Content,
    LanguageModelV4FinishReason,
    LanguageModelV4GenerateResult,
    LanguageModelV4Reasoning,
    LanguageModelV4ResponseMetadata,
    LanguageModelV4StreamPart,
    LanguageModelV4StreamResult,
    LanguageModelV4Text,
    LanguageModelV4Usage,
    SharedV4ProviderMetadata,
    SharedV4Warning,
} from "@ai-sdk/provider";

/**
 * Kinds of `custom` parts that only announce the stream; `doGenerate` has
 * no counterpart, so they must neither reach the history nor count as output.
 */
const STREAM_BOOKKEEPING_KINDS: ReadonlySet<string> = new Set(["anthropic.message_start"]);

/** Arguments of a tool call as far as they were streamed. */
interface StreamedToolInput {
    readonly toolName: string;
    input: string;
}

/** The stream parts that make up a text or reasoning block. */
type BlockPart = Extract<
    LanguageModelV4StreamPart,
    {
        type:
            | "text-start"
            | "text-delta"
            | "text-end"
            | "reasoning-start"
            | "reasoning-delta"
            | "reasoning-end";
    }
>;

/**
 * Assembles the parts of a model stream into the result a non-streaming
 * `doGenerate` would have returned. What has arrived so far can be read at
 * any time ({@link renderPartial}), so an aborted call stays debuggable.
 */
export class StreamCollector {
    /** Finished and growing blocks, in the order the model started them. */
    private readonly content: LanguageModelV4Content[] = [];
    private readonly openBlocks = new Map<string, LanguageModelV4Text | LanguageModelV4Reasoning>();
    private readonly toolInputs = new Map<string, StreamedToolInput>();
    private warnings: SharedV4Warning[] = [];
    private responseMetadata: LanguageModelV4ResponseMetadata = {};
    private finish:
        | {
              readonly usage: LanguageModelV4Usage;
              readonly finishReason: LanguageModelV4FinishReason;
              readonly providerMetadata?: SharedV4ProviderMetadata;
          }
        | undefined;
    private hasReceivedContent = false;

    /** Whether the model has produced any reasoning, text, tool call or other content. */
    get hasContent(): boolean {
        return this.hasReceivedContent;
    }

    /** The finish reason, once the stream delivered its `finish` part. */
    get finishReason(): LanguageModelV4FinishReason | undefined {
        return this.finish?.finishReason;
    }

    /**
     * Take in one stream part. `error` parts are the caller's business and
     * ignored here, as are parts that carry no content (`raw`, `ping`).
     *
     * @param part The stream part.
     */
    add(part: LanguageModelV4StreamPart): void {
        switch (part.type) {
            case "stream-start":
                this.warnings = part.warnings;
                return;
            case "response-metadata": {
                const { type: _type, ...metadata } = part;
                this.responseMetadata = { ...this.responseMetadata, ...metadata };
                return;
            }
            case "finish":
                this.finish = part;
                return;
            case "raw":
            case "ping":
            case "error":
            case "tool-input-end":
                return;
            case "text-start":
            case "text-delta":
            case "text-end":
            case "reasoning-start":
            case "reasoning-delta":
            case "reasoning-end":
                this.addToBlock(part);
                return;
            case "tool-input-start":
                this.hasReceivedContent = true;
                this.toolInputs.set(part.id, { toolName: part.toolName, input: "" });
                return;
            case "tool-input-delta": {
                const streamed = this.toolInputs.get(part.id);
                if (streamed !== undefined) {
                    streamed.input += part.delta;
                }
                return;
            }
            case "tool-call":
                this.hasReceivedContent = true;
                this.toolInputs.set(part.toolCallId, {
                    toolName: part.toolName,
                    input: part.input,
                });
                this.content.push(part);
                return;
            case "tool-result":
                // A preliminary result is replaced by a later one.
                if (part.preliminary !== true) {
                    this.content.push(part);
                }
                return;
            case "custom":
                if (STREAM_BOOKKEEPING_KINDS.has(part.kind)) {
                    return;
                }
                this.hasReceivedContent = true;
                this.content.push(part);
                return;
            default:
                this.hasReceivedContent = true;
                this.content.push(part);
        }
    }

    /**
     * Build the `doGenerate` result of the completed stream.
     *
     * @param stream The `doStream` result the parts came from (request and response info).
     * @returns The assembled result.
     * @throws Error when the stream has not delivered its `finish` part.
     */
    toGenerateResult(
        stream: Pick<LanguageModelV4StreamResult, "request" | "response">,
    ): LanguageModelV4GenerateResult {
        if (this.finish === undefined) {
            throw new Error("the model stream has not finished");
        }
        return {
            content: this.content.filter((block) => !isEmptyBlock(block)),
            finishReason: this.finish.finishReason,
            usage: this.finish.usage,
            ...(this.finish.providerMetadata === undefined
                ? {}
                : { providerMetadata: this.finish.providerMetadata }),
            ...(stream.request === undefined ? {} : { request: stream.request }),
            response: { ...this.responseMetadata, ...stream.response },
            warnings: this.warnings,
        };
    }

    /**
     * Render everything received so far for a human reader: reasoning and
     * text in order, then the tool calls with their (possibly cut off)
     * arguments.
     *
     * @returns The text, empty when nothing arrived.
     */
    renderPartial(): string {
        const sections: string[] = [];
        for (const block of this.content) {
            if ((block.type === "text" || block.type === "reasoning") && block.text.length > 0) {
                sections.push(`[${block.type}]\n${block.text}`);
            }
        }
        for (const { toolName, input } of this.toolInputs.values()) {
            sections.push(`[tool call ${toolName}]\n${input}`);
        }
        return sections.join("\n\n");
    }

    /**
     * Create, extend or complete the text / reasoning block a part belongs to.
     *
     * @param part The block part.
     */
    private addToBlock(part: BlockPart): void {
        const kind = part.type.startsWith("text") ? "text" : "reasoning";
        const key = `${kind}:${part.id}`;
        let block = this.openBlocks.get(key);
        if (block === undefined) {
            block = kind === "text" ? { type: "text", text: "" } : { type: "reasoning", text: "" };
            this.openBlocks.set(key, block);
            this.content.push(block);
        }
        if ("delta" in part) {
            block.text += part.delta;
            this.hasReceivedContent ||= part.delta.length > 0;
        }
        if (part.providerMetadata !== undefined) {
            block.providerMetadata = mergeMetadata(block.providerMetadata, part.providerMetadata);
        }
        if (part.type === "text-end" && part.citations !== undefined && block.type === "text") {
            block.citations = part.citations;
        }
        if (part.type === "text-end" || part.type === "reasoning-end") {
            // The id may be reused by a later block.
            this.openBlocks.delete(key);
        }
    }
}

/**
 * Merge the metadata of a block's parts per provider: a signature may come
 * with a delta, an item id with the start.
 *
 * @param earlier Metadata so far.
 * @param later Metadata of the new part; wins per field.
 * @returns The merged metadata.
 */
function mergeMetadata(
    earlier: SharedV4ProviderMetadata | undefined,
    later: SharedV4ProviderMetadata,
): SharedV4ProviderMetadata {
    const merged: SharedV4ProviderMetadata = { ...earlier };
    for (const [provider, fields] of Object.entries(later)) {
        merged[provider] = { ...merged[provider], ...fields };
    }
    return merged;
}

/**
 * Whether a block carries nothing. Streams open blocks that stay empty; a
 * reasoning block without text still matters when it has metadata
 * (redacted or encrypted thinking).
 *
 * @param block The content block.
 * @returns `true` when it can be dropped.
 */
function isEmptyBlock(block: LanguageModelV4Content): boolean {
    if (block.type === "text") {
        return block.text.length === 0;
    }
    return (
        block.type === "reasoning" &&
        block.text.length === 0 &&
        block.providerMetadata === undefined
    );
}
