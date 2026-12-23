import {
    APICallError,
    type LanguageModelV4,
    type LanguageModelV4CallOptions,
    type LanguageModelV4GenerateResult,
    type LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import { LLM_CAPTURE_ID_HEADER } from "@getfamiliar/shared";
import { wrapLanguageModel } from "ai";
import { PassedConfig } from "../utils/PassedConfig.js";
import { StreamCollector } from "./StreamCollector.js";

/** Default for `inference.firstTokenTimeout` (seconds). */
const DEFAULT_FIRST_TOKEN_TIMEOUT_S = 240;
/** Default for `inference.streamIdleTimeout` (seconds). */
const DEFAULT_STREAM_IDLE_TIMEOUT_S = 120;
/** Default for `inference.requestTimeout` (seconds). */
const DEFAULT_REQUEST_TIMEOUT_S = 900;
/** Tries per model call, the first one included. */
const MAX_ATTEMPTS = 2;

/** Time limits of one attempt of a model call. */
export interface ModelCallLimits {
    /** Longest silence before the model has produced any content. */
    readonly firstTokenMs: number;
    /** Longest silence once content is arriving. */
    readonly idleMs: number;
    /** Longest runtime, however busy the stream is. */
    readonly totalMs: number;
}

/**
 * Why an attempt was given up: the stream went `silent`, it ran into the
 * `total` limit although output kept coming, or the connection /
 * provider `interrupted` it.
 */
export type AbortKind = "silent" | "total" | "interrupted";

/** One attempt that was given up, for the log and `inference_events`. */
export interface AbortedModelCall {
    readonly kind: AbortKind;
    /** Self-contained description of what happened. */
    readonly message: string;
    readonly durationMs: number;
    /** Everything the model had produced, readable; empty when nothing arrived. */
    readonly partialOutput: string;
    /** 1-based number of the attempt. */
    readonly attempt: number;
    /** Whether the same step tries again. */
    readonly willRetry: boolean;
    /** Capture pair in `tmp/llm-debug`, when capture is on and the response had started. */
    readonly captureId: string | null;
}

/** Inputs of {@link streamModelCalls}. */
export interface StreamModelCallsOptions {
    /** Model label for messages. */
    readonly label: string;
    /** Called when a model call starts (the caller stops its step timer). */
    readonly onCallStart: () => void;
    /** Called when the call has ended, successfully or not. */
    readonly onCallEnd: () => void;
    /** Called for every attempt that was given up. Must not throw. */
    readonly onAborted: (call: AbortedModelCall) => Promise<void>;
    /** Limits per attempt; read from the passed config when absent. */
    readonly limits?: ModelCallLimits;
}

/** A model call ran into its time limits on its last attempt. */
export class ModelCallTimeoutError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ModelCallTimeoutError";
    }
}

/**
 * The provider or the network broke the stream off on the last attempt.
 * Retryable, so the runner postpones the run like after a 503.
 */
export class StreamInterruptedError extends APICallError {
    constructor(message: string, cause: unknown) {
        super({ message, url: "", requestBodyValues: undefined, cause, isRetryable: true });
    }
}

/**
 * Read the limits from the passed config.
 *
 * @returns The limits in milliseconds.
 */
export function readModelCallLimits(): ModelCallLimits {
    const read = (key: string, fallback: number): number =>
        (PassedConfig.get<number>(key) ?? fallback) * 1000;
    return {
        firstTokenMs: read("inference.firstTokenTimeout", DEFAULT_FIRST_TOKEN_TIMEOUT_S),
        idleMs: read("inference.streamIdleTimeout", DEFAULT_STREAM_IDLE_TIMEOUT_S),
        totalMs: read("inference.requestTimeout", DEFAULT_REQUEST_TIMEOUT_S),
    };
}

/**
 * Make `doGenerate` stream internally, so a model that thinks for minutes
 * can be told from one that hangs. Callers still get one complete result:
 * the tool loop runs tools only after the whole answer arrived, which makes
 * repeating an aborted call within the step safe.
 *
 * An attempt is given up when nothing arrives for a while or when it
 * exceeds its total runtime. Errors before the stream starts (429, 503,
 * 401 …) and aborts by the caller pass through untouched.
 *
 * @param model The provider model.
 * @param options Label, hooks and limits.
 * @returns The wrapped model.
 */
export function streamModelCalls(
    model: LanguageModelV4,
    options: StreamModelCallsOptions,
): LanguageModelV4 {
    return wrapLanguageModel({
        model,
        middleware: {
            specificationVersion: "v4",
            wrapGenerate: async ({ params, model: inner }) => {
                options.onCallStart();
                try {
                    return await callWithRetry(inner, params, options);
                } finally {
                    options.onCallEnd();
                }
            },
        },
    });
}

/**
 * Run the attempts of one model call.
 *
 * @param model The provider model.
 * @param params The call options.
 * @param options Label, hooks and limits.
 * @returns The first complete result.
 * @throws ModelCallTimeoutError when the last attempt ran into a time limit.
 * @throws StreamInterruptedError when the last attempt was broken off.
 */
async function callWithRetry(
    model: LanguageModelV4,
    params: LanguageModelV4CallOptions,
    options: StreamModelCallsOptions,
): Promise<LanguageModelV4GenerateResult> {
    let attemptParams = params;
    for (let attempt = 1; ; attempt++) {
        const limits = options.limits ?? readModelCallLimits();
        const outcome = await runAttempt(model, attemptParams, limits);
        if (outcome.kind === "done") {
            return outcome.result;
        }
        const willRetry = attempt < MAX_ATTEMPTS;
        await options.onAborted({
            kind: outcome.kind,
            message: outcome.message,
            durationMs: outcome.durationMs,
            partialOutput: outcome.partialOutput,
            captureId: outcome.captureId,
            attempt,
            willRetry,
        });
        if (!willRetry) {
            const message = `model call to ${options.label} failed after ${attempt} attempts: ${outcome.message}`;
            throw outcome.kind === "interrupted"
                ? new StreamInterruptedError(message, outcome.cause)
                : new ModelCallTimeoutError(message);
        }
        if (outcome.kind === "total") {
            attemptParams = withSmallerStepHint(params, outcome.durationMs);
        }
    }
}

/** Result of one attempt. */
type AttemptOutcome =
    | { readonly kind: "done"; readonly result: LanguageModelV4GenerateResult }
    | {
          readonly kind: AbortKind;
          readonly message: string;
          readonly durationMs: number;
          readonly partialOutput: string;
          readonly captureId: string | null;
          readonly cause?: unknown;
      };

/**
 * Stream one attempt to its end or until a limit cuts it off.
 *
 * @param model The provider model.
 * @param params The call options.
 * @param limits The time limits.
 * @returns The complete result, or why and with what partial output it ended.
 * @throws Whatever the call threw before the stream started, a
 *   non-retryable provider error, or the caller's abort.
 */
async function runAttempt(
    model: LanguageModelV4,
    params: LanguageModelV4CallOptions,
    limits: ModelCallLimits,
): Promise<AttemptOutcome> {
    const startedAt = Date.now();
    const collector = new StreamCollector();
    const cutController = new AbortController();
    const signal =
        params.abortSignal === undefined
            ? cutController.signal
            : AbortSignal.any([params.abortSignal, cutController.signal]);
    const cuts: { readonly kind: AbortKind; readonly message: string }[] = [];
    const cutOff = (kind: AbortKind, message: string): void => {
        cuts.push({ kind, message });
        cutController.abort(new Error(message));
    };

    let silenceTimer: ReturnType<typeof setTimeout> | undefined;
    const restartSilenceTimer = (): void => {
        clearTimeout(silenceTimer);
        const hasContent = collector.hasContent;
        const limitMs = hasContent ? limits.idleMs : limits.firstTokenMs;
        const message = hasContent
            ? `the model stopped sending, nothing arrived for ${seconds(limitMs)}`
            : `the model did not start answering, nothing arrived for ${seconds(limitMs)}`;
        silenceTimer = setTimeout(() => cutOff("silent", message), limitMs);
    };
    const totalTimer = setTimeout(
        () =>
            cutOff(
                "total",
                `the answer was not complete after ${seconds(limits.totalMs)}, the limit for one call`,
            ),
        limits.totalMs,
    );

    let captureId: string | null = null;
    let hasStarted = false;
    let reader: ReadableStreamDefaultReader<LanguageModelV4StreamPart> | undefined;
    const abort = rejectOnAbort(signal);
    const aborted = (kind: AbortKind, message: string, cause?: unknown): AttemptOutcome => ({
        kind,
        message,
        durationMs: Date.now() - startedAt,
        partialOutput: collector.renderPartial(),
        captureId,
        cause,
    });

    try {
        restartSilenceTimer();
        // Raw chunks show that the provider is alive even when a chunk
        // yields no content part.
        const stream = await Promise.race([
            model.doStream({ ...params, abortSignal: signal, includeRawChunks: true }),
            abort.promise,
        ]);
        hasStarted = true;
        captureId = stream.response?.headers?.[LLM_CAPTURE_ID_HEADER] ?? null;
        reader = stream.stream.getReader();
        while (collector.finishReason === undefined) {
            const { done, value } = await Promise.race([reader.read(), abort.promise]);
            if (done) {
                return aborted("interrupted", "the stream ended before the answer was complete");
            }
            if (value.type === "error") {
                throw value.error;
            }
            collector.add(value);
            restartSilenceTimer();
        }
        if (collector.finishReason.unified === "interrupted") {
            return aborted("interrupted", "the stream ended without a completion signal");
        }
        return { kind: "done", result: collector.toGenerateResult(stream) };
    } catch (err) {
        if (params.abortSignal?.aborted === true) {
            throw err;
        }
        const cut = cuts[0];
        if (cut !== undefined) {
            return aborted(cut.kind, cut.message);
        }
        if (!hasStarted || (APICallError.isInstance(err) && !err.isRetryable)) {
            throw err;
        }
        return aborted("interrupted", `the stream broke off: ${describeError(err)}`, err);
    } finally {
        clearTimeout(silenceTimer);
        clearTimeout(totalTimer);
        abort.dispose();
        // Best effort: frees the connection of a stream we stopped reading.
        reader?.cancel().catch(() => undefined);
    }
}

/**
 * A promise that rejects when the signal aborts, so waiting on a provider
 * that ignores the signal ends too.
 *
 * @param signal The signal.
 * @returns The promise and a function that removes the listener.
 */
function rejectOnAbort(signal: AbortSignal): {
    readonly promise: Promise<never>;
    readonly dispose: () => void;
} {
    let onAbort: () => void = () => undefined;
    const promise = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason);
        if (signal.aborted) {
            onAbort();
            return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
    });
    // Often nobody is waiting on it when it rejects.
    promise.catch(() => undefined);
    return { promise, dispose: () => signal.removeEventListener("abort", onAbort) };
}

/**
 * Append a note for the retry after the total limit. It exists only in this
 * request, never in the run's history.
 *
 * @param params The original call options.
 * @param durationMs How long the cut-off attempt ran.
 * @returns The options for the retry.
 */
function withSmallerStepHint(
    params: LanguageModelV4CallOptions,
    durationMs: number,
): LanguageModelV4CallOptions {
    const text =
        `System notice: your previous attempt at this step was cut off after ${seconds(durationMs)} because it took too long, and its output is lost. ` +
        "Take a smaller next step now: think briefly, do one part of the work with a tool call, " +
        "save intermediate results to a file, and leave calculations over many records to a script.";
    return {
        ...params,
        prompt: [...params.prompt, { role: "user", content: [{ type: "text", text }] }],
    };
}

/**
 * @param err Anything thrown or sent as a stream error.
 * @returns A readable description.
 */
function describeError(err: unknown): string {
    if (err instanceof Error) {
        return err.message;
    }
    return typeof err === "string" ? err : (JSON.stringify(err) ?? String(err));
}

/**
 * @param ms Milliseconds.
 * @returns The duration in seconds, e.g. `120 s`.
 */
function seconds(ms: number): string {
    return `${Math.round(ms / 100) / 10} s`;
}
