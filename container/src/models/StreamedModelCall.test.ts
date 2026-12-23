import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
    APICallError,
    type LanguageModelV4CallOptions,
    type LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import { jsonSchema, ToolLoopAgent, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { StreamCollector } from "./StreamCollector.js";
import {
    type AbortedModelCall,
    ModelCallTimeoutError,
    StreamInterruptedError,
    streamModelCalls,
} from "./StreamedModelCall.js";

const USAGE = {
    inputTokens: { total: 7, noCache: 7, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 3, text: 3, reasoning: 0 },
};
const STOP: LanguageModelV4StreamPart = {
    type: "finish",
    usage: USAGE,
    finishReason: { unified: "stop", raw: "stop" },
};
const LIMITS = { firstTokenMs: 60, idleMs: 60, totalMs: 2_000 };

/** One scripted element: a part, a pause in ms, a thrown error, or silence forever. */
type Script = readonly (LanguageModelV4StreamPart | number | Error | "hang")[];

/** Play a script as a stream that ignores the abort signal, like a dead connection. */
function play(script: Script): ReadableStream<LanguageModelV4StreamPart> {
    let index = 0;
    return new ReadableStream<LanguageModelV4StreamPart>({
        async pull(controller) {
            while (index < script.length) {
                const item = script[index++];
                if (item === "hang") {
                    await new Promise(() => undefined);
                } else if (typeof item === "number") {
                    await new Promise((resolve) => setTimeout(resolve, item));
                } else if (item instanceof Error) {
                    controller.error(item);
                    return;
                } else if (item !== undefined) {
                    controller.enqueue(item);
                    return;
                }
            }
            controller.close();
        },
    });
}

/** Text block parts. */
function text(value: string): LanguageModelV4StreamPart[] {
    return [
        { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta: value },
        { type: "text-end", id: "t" },
    ];
}

/** A wrapped model that plays one script per request, plus everything it saw. */
function harness(scripts: readonly Script[], limits = LIMITS) {
    const requests: LanguageModelV4CallOptions[] = [];
    const aborted: AbortedModelCall[] = [];
    const holds: string[] = [];
    const inner = new MockLanguageModelV4({
        doStream: async (options) => {
            const script = scripts[requests.length] ?? [];
            requests.push(options);
            const first = script[0];
            if (first instanceof Error) {
                throw first;
            }
            return { stream: play(script) };
        },
    });
    const model = streamModelCalls(inner, {
        label: "p/m",
        limits,
        onCallStart: () => holds.push("start"),
        onCallEnd: () => holds.push("end"),
        onAborted: async (call) => {
            aborted.push(call);
        },
    });
    return { model, requests, aborted, holds };
}

const PROMPT: LanguageModelV4CallOptions = {
    prompt: [{ role: "user", content: [{ type: "text", text: "go" }] }],
};

describe("StreamCollector", () => {
    it("assembles interleaved blocks, tool calls, metadata and usage", () => {
        const collector = new StreamCollector();
        const parts: LanguageModelV4StreamPart[] = [
            { type: "stream-start", warnings: [{ type: "other", message: "w" }] },
            { type: "response-metadata", id: "r1", modelId: "m" },
            { type: "reasoning-start", id: "0" },
            { type: "reasoning-delta", id: "0", delta: "think " },
            { type: "text-start", id: "0" },
            { type: "text-delta", id: "0", delta: "hel" },
            { type: "reasoning-delta", id: "0", delta: "hard" },
            {
                type: "reasoning-delta",
                id: "0",
                delta: "",
                providerMetadata: { anthropic: { signature: "sig" } },
            },
            { type: "reasoning-end", id: "0" },
            { type: "text-delta", id: "0", delta: "lo" },
            { type: "text-end", id: "0" },
            { type: "text-start", id: "1" },
            { type: "text-end", id: "1" },
            { type: "tool-input-start", id: "a", toolName: "one" },
            { type: "tool-input-delta", id: "a", delta: "{}" },
            { type: "tool-call", toolCallId: "a", toolName: "one", input: "{}" },
            { type: "tool-call", toolCallId: "b", toolName: "two", input: '{"x":1}' },
            STOP,
        ];
        for (const part of parts) {
            collector.add(part);
        }
        const result = collector.toGenerateResult({ response: { headers: { h: "1" } } });
        assert.deepEqual(result.content, [
            {
                type: "reasoning",
                text: "think hard",
                providerMetadata: { anthropic: { signature: "sig" } },
            },
            { type: "text", text: "hello" },
            { type: "tool-call", toolCallId: "a", toolName: "one", input: "{}" },
            { type: "tool-call", toolCallId: "b", toolName: "two", input: '{"x":1}' },
        ]);
        assert.deepEqual(result.usage, USAGE);
        assert.equal(result.finishReason.unified, "stop");
        assert.deepEqual(result.response, { id: "r1", modelId: "m", headers: { h: "1" } });
        assert.equal(result.warnings.length, 1);
    });

    it("ignores Anthropic's stream announcement but keeps other custom parts", () => {
        const collector = new StreamCollector();
        collector.add({ type: "custom", kind: "anthropic.message_start" });
        assert.equal(collector.hasContent, false);
        collector.add({ type: "custom", kind: "openai.compaction" });
        collector.add(STOP);
        assert.deepEqual(collector.toGenerateResult({}).content, [
            { type: "custom", kind: "openai.compaction" },
        ]);
    });

    it("renders cut-off tool arguments", () => {
        const collector = new StreamCollector();
        collector.add({ type: "reasoning-delta", id: "0", delta: "hmm" });
        collector.add({ type: "tool-input-start", id: "a", toolName: "bash" });
        collector.add({ type: "tool-input-delta", id: "a", delta: '{"command":"py' });
        assert.equal(
            collector.renderPartial(),
            '[reasoning]\nhmm\n\n[tool call bash]\n{"command":"py',
        );
    });
});

describe("streamModelCalls", () => {
    it("lets a slow but steady stream run far past the silence limit", async () => {
        const script: (LanguageModelV4StreamPart | number)[] = [];
        for (let i = 0; i < 12; i++) {
            script.push(20, { type: "reasoning-delta", id: "r", delta: "." });
        }
        const { model, aborted, holds } = harness([[...script, ...text("done"), STOP]]);
        const result = await model.doGenerate(PROMPT);
        assert.deepEqual(result.content.at(-1), { type: "text", text: "done" });
        assert.equal(aborted.length, 0);
        assert.deepEqual(holds, ["start", "end"]);
    });

    it("counts raw chunks as a sign of life", async () => {
        const raw: LanguageModelV4StreamPart = { type: "raw", rawValue: {} };
        const { model, requests, aborted } = harness([
            [raw, 40, raw, 40, raw, 40, raw, ...text("ok"), STOP],
        ]);
        await model.doGenerate(PROMPT);
        assert.equal(aborted.length, 0);
        assert.equal(requests[0]?.includeRawChunks, true);
    });

    it("repeats a silent call with the same prompt and keeps its partial output", async () => {
        const { model, requests, aborted } = harness([
            [{ type: "reasoning-delta", id: "r", delta: "first thoughts" }, "hang"],
            [...text("ok"), STOP],
        ]);
        const result = await model.doGenerate(PROMPT);
        assert.deepEqual(result.content, [{ type: "text", text: "ok" }]);
        assert.equal(aborted[0]?.kind, "silent");
        assert.equal(aborted[0]?.willRetry, true);
        assert.equal(aborted[0]?.partialOutput, "[reasoning]\nfirst thoughts");
        assert.deepEqual(requests[1]?.prompt, requests[0]?.prompt);
        assert.equal(requests[0]?.abortSignal?.aborted, true);
    });

    it("gives up after the second silent attempt", async () => {
        const { model, aborted, holds } = harness([["hang"], ["hang"]]);
        await assert.rejects(
            async () => model.doGenerate(PROMPT),
            (err: unknown) =>
                err instanceof ModelCallTimeoutError &&
                /p\/m failed after 2 attempts.*did not start answering/.test(err.message),
        );
        assert.deepEqual(
            aborted.map((call) => call.willRetry),
            [true, false],
        );
        assert.deepEqual(holds, ["start", "end"]);
    });

    it("asks for a smaller step after the total limit", async () => {
        const endless: (LanguageModelV4StreamPart | number)[] = [];
        for (let i = 0; i < 50; i++) {
            endless.push(10, { type: "reasoning-delta", id: "r", delta: "." });
        }
        const { model, requests, aborted } = harness([endless, [...text("ok"), STOP]], {
            ...LIMITS,
            totalMs: 100,
        });
        await model.doGenerate(PROMPT);
        assert.equal(aborted[0]?.kind, "total");
        assert.equal(requests[1]?.prompt.length, 2);
        assert.match(JSON.stringify(requests[1]?.prompt.at(-1)), /smaller next step/);
        assert.equal(PROMPT.prompt.length, 1);
    });

    it("turns a stream that keeps breaking off into a retryable API error", async () => {
        const broken: Script = [...text("par"), new Error("terminated")];
        const { model, aborted } = harness([broken, [{ type: "error", error: "overloaded" }]]);
        await assert.rejects(
            async () => model.doGenerate(PROMPT),
            (err: unknown) =>
                err instanceof StreamInterruptedError &&
                APICallError.isInstance(err) &&
                err.isRetryable &&
                /overloaded/.test(err.message),
        );
        assert.match(aborted[0]?.message ?? "", /terminated/);
        assert.equal(aborted[0]?.partialOutput, "[text]\npar");
    });

    it("treats a stream without a finish part as broken off", async () => {
        const { model, aborted } = harness([text("half"), [...text("whole"), STOP]]);
        const result = await model.doGenerate(PROMPT);
        assert.deepEqual(result.content, [{ type: "text", text: "whole" }]);
        assert.equal(aborted[0]?.kind, "interrupted");
    });

    it("passes errors before the stream starts through untouched", async () => {
        const overloaded = new APICallError({
            message: "over capacity",
            url: "u",
            requestBodyValues: {},
            statusCode: 503,
            isRetryable: true,
        });
        const { model, requests, aborted } = harness([[overloaded]]);
        await assert.rejects(async () => model.doGenerate(PROMPT), overloaded);
        assert.equal(requests.length, 1);
        assert.equal(aborted.length, 0);
    });

    it("never repeats a call the caller aborted", async () => {
        const { model, requests, aborted } = harness([["hang"], [STOP]]);
        const controller = new AbortController();
        const reason = new Error("shutdown");
        setTimeout(() => controller.abort(reason), 10);
        await assert.rejects(
            async () => model.doGenerate({ ...PROMPT, abortSignal: controller.signal }),
            reason,
        );
        assert.equal(requests.length, 1);
        assert.equal(aborted.length, 0);
    });

    it("runs each tool once when the answer calling it had to be repeated", async () => {
        const call: LanguageModelV4StreamPart = {
            type: "tool-call",
            toolCallId: "c1",
            toolName: "work",
            input: "{}",
        };
        const { model, aborted } = harness([
            [call, "hang"],
            [call, { ...STOP, finishReason: { unified: "tool-calls", raw: "tool_calls" } }],
            [...text("finished"), STOP],
        ]);
        let runs = 0;
        const agent = new ToolLoopAgent({
            model,
            maxRetries: 0,
            tools: {
                work: tool({
                    inputSchema: jsonSchema<Record<string, never>>({ type: "object" }),
                    execute: async () => {
                        runs++;
                        return "ok";
                    },
                }),
            },
        });
        const result = await agent.generate({ prompt: "go" });
        assert.equal(result.text, "finished");
        assert.equal(result.steps[0]?.usage.inputTokens, 7);
        assert.equal(aborted.length, 1);
        assert.equal(runs, 1);
    });
});
