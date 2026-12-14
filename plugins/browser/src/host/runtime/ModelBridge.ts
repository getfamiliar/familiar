import type { ClientLLM } from "@browserbasehq/stagehand";
import type { HostLanguageModel } from "@getfamiliar/shared";
import {
    generateText,
    type ImagePart,
    jsonSchema,
    type ModelMessage,
    Output,
    type TextPart,
    type ToolCallPart,
    type ToolSet,
    tool,
} from "ai";

/** Stagehand's generate() parameters and result. */
type GenerateParams = Parameters<ClientLLM["generate"]>[0];
type GenerateResult = Awaited<ReturnType<ClientLLM["generate"]>>;
type ContentBlock = Exclude<GenerateParams["messages"][number]["content"], readonly unknown[]>;

/** One model call made on Stagehand's behalf (usage accounting, logs). */
export interface BridgeCall {
    readonly kind: "structured" | "text" | "tools";
    readonly model: string;
    readonly ms: number;
    readonly ok: boolean;
    readonly error?: string;
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly hadImage: boolean;
    /** System prompt and messages as text (images left out), clipped. */
    readonly prompt?: string;
    /** The model's answer (text, JSON or tool calls), clipped. */
    readonly response?: string;
}

/** Prompts and answers in {@link BridgeCall} are cut to this length. */
const MAX_CALL_TEXT = 30_000;

/** Models for {@link createModelBridge}. */
export interface ModelBridgeOptions {
    /** Model for act / observe / extract. */
    readonly executor: HostLanguageModel;
    /** Model for calls that carry a screenshot; the executor when absent. */
    readonly vision?: HostLanguageModel;
    /** Called after every model call. */
    readonly onCall?: (call: BridgeCall) => void;
    /** Called before every model call (live progress). */
    readonly onCallStart?: (call: Pick<BridgeCall, "kind" | "model" | "hadImage">) => void;
    /**
     * The current-time line appended to every system prompt (see
     * `currentTimeNote`), read per call: extracts read dates off pages.
     */
    readonly currentTime: () => string;
}

/**
 * Build Stagehand's `ClientLLM` on top of host-side models
 * (`ctx.inference.languageModel`, i.e. through the bastion proxy).
 * Routes per call: calls with an image go to the vision model when one
 * is set — the extension accepts one Stagehand client per browser, so
 * the routing happens here instead of by reconnecting. Structured calls
 * carry the JSON schema in the system prompt too, for providers that
 * only offer `json_object`.
 *
 * @param options Models and call hook.
 * @returns The client LLM.
 */
export function createModelBridge(options: ModelBridgeOptions): ClientLLM {
    const generate = async (params: GenerateParams): Promise<GenerateResult> => {
        const started = Date.now();
        const messages = params.messages.map(toModelMessage);
        const hadImage = params.messages.some((m) =>
            blocksOf(m.content).some((b) => b.type === "image"),
        );
        const structured =
            params.responseFormat?.type === "json_schema" ? params.responseFormat : undefined;
        const system = params.systemPrompt
            ? `${params.systemPrompt}\n\n${options.currentTime()}`
            : options.currentTime();
        const tools = "tools" in params && params.tools ? toToolSet(params.tools) : undefined;
        const kind = structured ? "structured" : tools ? "tools" : "text";
        const chosen = hadImage && options.vision ? options.vision : options.executor;
        const model = chosen.model;
        options.onCallStart?.({ kind, model: chosen.label, hadImage });
        const report = (
            ok: boolean,
            used?: { inputTokens?: number; outputTokens?: number },
            error?: string,
            response?: string,
        ): void =>
            options.onCall?.({
                ...record(kind, chosen.label, started, ok, used, hadImage),
                ...(error === undefined ? {} : { error }),
                prompt: clipText(
                    [
                        `[system]\n${system}`,
                        ...params.messages.map(
                            (m) =>
                                `[${m.role}]\n${textOf(m.content)}${blocksOf(m.content).some((b) => b.type === "image") ? "\n(image)" : ""}`,
                        ),
                    ]
                        .filter(Boolean)
                        .join("\n\n"),
                ),
                ...(response === undefined ? {} : { response: clipText(response) }),
            });
        try {
            if (structured) {
                // Providers without json_schema support only get `json_object`;
                // the schema has to travel in the prompt then.
                const schemaHint = `\n\nRespond with a single JSON object that validates against this JSON schema (no prose, no code fences):\n${JSON.stringify(structured.schema)}`;
                const result = await generateText({
                    model,
                    system: `${system}${schemaHint}`,
                    messages,
                    ...(params.temperature === undefined
                        ? {}
                        : { temperature: params.temperature }),
                    // JSON mode without a schema parameter: providers that
                    // only offer json_object (DeepSeek, most openai-compatible
                    // ones) would warn on every call; the schema travels in
                    // the system prompt and Stagehand validates the result.
                    output: Output.json(),
                    maxRetries: 2,
                });
                report(true, result.usage, undefined, JSON.stringify(result.output, null, 1));
                return {
                    role: "assistant",
                    content: [{ type: "text", text: JSON.stringify(result.output) }],
                    outputFormat: "json_schema",
                    structuredContent: result.output as GenerateResult extends {
                        structuredContent: infer S;
                    }
                        ? S
                        : never,
                    usage: usage(result.usage),
                };
            }
            const result = await generateText({
                model,
                system,
                messages,
                ...(tools ? { tools } : {}),
                ...(params.temperature === undefined ? {} : { temperature: params.temperature }),
                ...(params.stopSequences ? { stopSequences: params.stopSequences } : {}),
                maxRetries: 2,
            });
            report(
                true,
                result.usage,
                undefined,
                [
                    result.text,
                    ...result.toolCalls.map(
                        (call) => `${call.toolName}(${JSON.stringify(call.input)})`,
                    ),
                ]
                    .filter(Boolean)
                    .join("\n"),
            );
            const content: ContentBlock[] = [];
            if (result.text) {
                content.push({ type: "text", text: result.text });
            }
            for (const call of result.toolCalls) {
                content.push({
                    type: "tool_use",
                    id: call.toolCallId,
                    name: call.toolName,
                    input: call.input as Record<string, never>,
                });
            }
            return {
                role: "assistant",
                content,
                outputFormat: "text",
                stopReason: result.finishReason,
                usage: usage(result.usage),
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            report(false, undefined, message);
            throw error;
        }
    };
    return { generate } as ClientLLM;
}

/**
 * Cut text for the call log.
 *
 * @param text Text.
 * @returns At most {@link MAX_CALL_TEXT} characters, with a note when cut.
 */
function clipText(text: string): string {
    return text.length <= MAX_CALL_TEXT
        ? text
        : `${text.slice(0, MAX_CALL_TEXT)}\n… (${text.length - MAX_CALL_TEXT} more characters)`;
}

/**
 * Normalise Stagehand content to an array of blocks.
 *
 * @param content Single block or array.
 * @returns Block array.
 */
function blocksOf(content: ContentBlock | readonly ContentBlock[]): readonly ContentBlock[] {
    return Array.isArray(content) ? content : [content as ContentBlock];
}

/**
 * Concatenate all text a message carries (incl. tool results).
 *
 * @param content Message content.
 * @returns Plain text.
 */
function textOf(content: ContentBlock | readonly ContentBlock[]): string {
    return blocksOf(content)
        .map((block) => {
            if (block.type === "text") {
                return block.text;
            }
            if (block.type === "tool_use") {
                return JSON.stringify(block.input);
            }
            if (block.type === "tool_result") {
                return block.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
            }
            return "";
        })
        .join("\n");
}

/**
 * Convert one Stagehand message to an AI SDK model message.
 *
 * @param message Stagehand message.
 * @returns AI SDK message.
 */
function toModelMessage(message: GenerateParams["messages"][number]): ModelMessage {
    const blocks = blocksOf(message.content);
    if (message.role === "assistant") {
        return {
            role: "assistant",
            content: blocks.flatMap((block): Array<TextPart | ToolCallPart> => {
                if (block.type === "text") {
                    return [{ type: "text" as const, text: block.text }];
                }
                if (block.type === "tool_use") {
                    return [
                        {
                            type: "tool-call" as const,
                            toolCallId: block.id,
                            toolName: block.name,
                            input: block.input,
                        },
                    ];
                }
                return [];
            }),
        };
    }
    const toolResults = blocks.filter((b) => b.type === "tool_result");
    if (toolResults.length > 0) {
        return {
            role: "tool",
            content: toolResults.map((block) => ({
                type: "tool-result" as const,
                toolCallId: block.toolUseId,
                toolName: "",
                output: { type: "text" as const, value: textOf(block) },
            })),
        };
    }
    return {
        role: "user",
        content: blocks.flatMap((block): Array<TextPart | ImagePart> => {
            if (block.type === "text") {
                return [{ type: "text" as const, text: block.text }];
            }
            if (block.type === "image") {
                return [{ type: "image" as const, image: block.data, mediaType: block.mimeType }];
            }
            return [];
        }),
    };
}

/**
 * Turn Stagehand's tool declarations into AI SDK tools without `execute`
 * (Stagehand runs them and sends the result back as `tool_result`).
 *
 * @param tools Stagehand tool list.
 * @returns AI SDK tool set.
 */
function toToolSet(
    tools: NonNullable<Extract<GenerateParams, { tools?: unknown }>["tools"]>,
): ToolSet {
    const set: ToolSet = {};
    for (const declared of tools) {
        set[declared.name] = tool({
            ...(declared.description ? { description: declared.description } : {}),
            inputSchema: jsonSchema(declared.inputSchema as Parameters<typeof jsonSchema>[0]),
        });
    }
    return set;
}

/**
 * Convert AI SDK usage to Stagehand's shape.
 *
 * @param value AI SDK usage.
 * @returns Stagehand usage or undefined.
 */
function usage(
    value: { inputTokens?: number; outputTokens?: number } | undefined,
): GenerateResult["usage"] {
    if (value?.inputTokens === undefined || value.outputTokens === undefined) {
        return undefined;
    }
    return {
        inputTokens: value.inputTokens,
        outputTokens: value.outputTokens,
        totalTokens: value.inputTokens + value.outputTokens,
    };
}

/**
 * Build a {@link BridgeCall} record.
 *
 * @param kind Call kind.
 * @param model Label of the model used.
 * @param started Start time (ms).
 * @param ok Whether it succeeded.
 * @param used Token usage.
 * @param hadImage Whether the call carried an image.
 * @returns The record.
 */
function record(
    kind: BridgeCall["kind"],
    model: string,
    started: number,
    ok: boolean,
    used: { inputTokens?: number; outputTokens?: number } | undefined,
    hadImage: boolean,
): BridgeCall {
    return {
        kind,
        model,
        ms: Date.now() - started,
        ok,
        ...(used?.inputTokens === undefined ? {} : { inputTokens: used.inputTokens }),
        ...(used?.outputTokens === undefined ? {} : { outputTokens: used.outputTokens }),
        hadImage,
    };
}
