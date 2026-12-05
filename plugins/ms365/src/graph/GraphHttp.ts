/** Fetches a bearer token for the call. */
export type TokenProvider = () => Promise<string>;

/** Options for {@link graphFetch}. */
export interface GraphFetchOptions {
    /** Extra request headers. */
    readonly headers?: Record<string, string>;
    /** JSON body (serialized, sets Content-Type). */
    readonly jsonBody?: unknown;
    /** Raw body (bytes or a web stream; streams need `duplex: "half"`). */
    readonly body?: BodyInit;
    /** Send `Authorization: Bearer` (default true). Upload-session URLs must not carry it. */
    readonly authenticate?: boolean;
    /** Statuses to hand back instead of throwing (e.g. 404 for "not found → null"). */
    readonly acceptStatuses?: readonly number[];
    /** `redirect` mode for fetch (default "follow"). */
    readonly redirect?: RequestRedirect;
    readonly signal?: AbortSignal;
    /**
     * Per-attempt time limit in ms. Defaults to {@link GRAPH_REQUEST_TIMEOUT_MS};
     * `null` disables it. Streamed bodies default to `null` — an upload's
     * duration depends on its size, the caller bounds it per chunk.
     */
    readonly timeoutMs?: number | null;
    /**
     * Read the whole response body inside the time limit and hand back a
     * buffered copy (default `false`: the limit ends with the response
     * headers, so streamed downloads of large files are not cut off).
     * JSON callers set it, otherwise a body that stalls mid-transfer
     * would park them forever.
     */
    readonly isBodyInTimeout?: boolean;
}

/** Statuses whose `Response` must not carry a body. */
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/** Default per-attempt limit for a Graph call (token + request, optionally the body). */
export const GRAPH_REQUEST_TIMEOUT_MS = 60_000;

/**
 * Thrown when a Graph call or its token refresh did not finish within
 * its time limit. Not a {@link GraphError}: no status, never retried
 * inline — the poll loops treat it as a failed poll and back off.
 */
export class GraphTimeoutError extends Error {
    constructor(what: string, timeoutMs: number) {
        super(`${what} timed out after ${Math.round(timeoutMs / 1000)}s`);
        this.name = "GraphTimeoutError";
    }
}

/** Statuses that mean "try again later" and are safe to retry for any method. */
const RETRYABLE_STATUSES = new Set([429, 503, 504]);
/** Retries after the first attempt. */
const MAX_RETRIES = 3;
/** Upper bound for one wait, whatever `Retry-After` says. */
const MAX_RETRY_DELAY_MS = 60_000;

/**
 * One Microsoft Graph HTTP call with throttling handling: 429 / 503 /
 * 504 are retried up to {@link MAX_RETRIES} times, waiting for
 * `Retry-After` when present (capped) and exponential backoff
 * otherwise. Graph rejects throttled requests without processing them,
 * so retrying non-idempotent methods is safe. Raw bodies can only be
 * retried when they are not streams — callers streaming a body must
 * handle retries themselves (the chunked upload does).
 *
 * Every attempt runs under a time limit ({@link GraphFetchOptions.timeoutMs},
 * covering the token refresh, the request and — with `isBodyInTimeout` —
 * the body), so a stalled socket or token endpoint can never park a
 * caller forever.
 *
 * @param tokenProvider - Supplies the bearer token.
 * @param method - HTTP method.
 * @param url - Absolute URL.
 * @param options - See {@link GraphFetchOptions}.
 * @returns The (ok or accepted) response; the body is not consumed.
 * @throws GraphError on any other non-2xx status (after retries).
 * @throws GraphTimeoutError when an attempt exceeds its time limit.
 */
export async function graphFetch(
    tokenProvider: TokenProvider,
    method: string,
    url: string,
    options: GraphFetchOptions = {},
): Promise<Response> {
    const isStreamBody = options.body instanceof ReadableStream;
    const timeoutMs =
        options.timeoutMs === undefined
            ? isStreamBody
                ? null
                : GRAPH_REQUEST_TIMEOUT_MS
            : options.timeoutMs;
    for (let attempt = 0; ; attempt++) {
        const response = await fetchOnce(tokenProvider, method, url, options, timeoutMs);
        if (response.ok || options.acceptStatuses?.includes(response.status)) {
            return response;
        }
        if (RETRYABLE_STATUSES.has(response.status) && attempt < MAX_RETRIES && !isStreamBody) {
            await response.body?.cancel().catch(() => undefined);
            await sleep(retryDelayMs(response, attempt), options.signal);
            continue;
        }
        const text = await response.text().catch(() => "");
        throw new GraphError(response.status, url, text);
    }
}

/**
 * One attempt of {@link graphFetch}: token, request and — with
 * `isBodyInTimeout` — the buffered body, all under one time limit.
 *
 * @returns The response (buffered when `isBodyInTimeout` is set).
 * @throws GraphTimeoutError when the limit is hit; the caller's abort reason when `options.signal` aborts.
 */
async function fetchOnce(
    tokenProvider: TokenProvider,
    method: string,
    url: string,
    options: GraphFetchOptions,
    timeoutMs: number | null,
): Promise<Response> {
    const timeoutController = new AbortController();
    const timer =
        timeoutMs === null
            ? undefined
            : setTimeout(
                  () =>
                      timeoutController.abort(
                          new GraphTimeoutError(
                              `Graph ${method} ${describeGraphUrl(url)}`,
                              timeoutMs,
                          ),
                      ),
                  timeoutMs,
              );
    timer?.unref();
    const signal =
        options.signal === undefined
            ? timeoutController.signal
            : AbortSignal.any([timeoutController.signal, options.signal]);
    try {
        const headers: Record<string, string> = {
            Accept: "application/json",
            ...(options.headers ?? {}),
        };
        if (options.authenticate !== false) {
            headers.Authorization = `Bearer ${await withAbort(
                tokenProvider(),
                timeoutController.signal,
                () =>
                    timeoutMs === null
                        ? new Error("Graph token refresh aborted")
                        : new GraphTimeoutError("Graph token refresh", timeoutMs),
            )}`;
        }
        let body: BodyInit | undefined = options.body;
        if (options.jsonBody !== undefined) {
            headers["Content-Type"] = "application/json";
            body = JSON.stringify(options.jsonBody);
        }
        const init: RequestInit & { duplex?: "half" } = {
            method,
            headers,
            body,
            redirect: options.redirect ?? "follow",
            signal,
        };
        if (options.body instanceof ReadableStream) {
            init.duplex = "half";
        }
        const response = await fetch(url, init);
        if (options.isBodyInTimeout !== true) {
            return response;
        }
        const buffered = await response.arrayBuffer();
        return new Response(NULL_BODY_STATUSES.has(response.status) ? null : buffered, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
        });
    } catch (err) {
        if (err instanceof GraphTimeoutError) {
            throw err;
        }
        // fetch / body reads reject with an AbortError wrapper on some
        // runtimes; surface our own timeout reason instead.
        if (timeoutController.signal.aborted && timeoutController.signal.reason instanceof Error) {
            throw timeoutController.signal.reason;
        }
        throw err;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Race `promise` against `signal`: rejects with `makeError()` as soon as
 * the signal aborts. The underlying promise keeps running (a token
 * provider can't be cancelled); its eventual outcome is ignored.
 *
 * @returns The promise's value when it settles first.
 * @throws The promise's error, or `makeError()` on abort.
 */
function withAbort<T>(
    promise: Promise<T>,
    signal: AbortSignal,
    makeError: () => Error,
): Promise<T> {
    if (signal.aborted) {
        promise.catch(() => undefined);
        return Promise.reject(makeError());
    }
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(makeError());
        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
            (value) => {
                signal.removeEventListener("abort", onAbort);
                resolve(value);
            },
            (err: unknown) => {
                signal.removeEventListener("abort", onAbort);
                reject(err);
            },
        );
    });
}

/**
 * Shorten a Graph URL for log lines: origin + path, no query (delta
 * links carry kilobyte-long `$deltatoken`s).
 *
 * @returns The URL without its query string.
 */
export function describeGraphUrl(url: string): string {
    const queryStart = url.indexOf("?");
    return queryStart === -1 ? url : `${url.slice(0, queryStart)}?…`;
}

/**
 * Delay before the next attempt: `Retry-After` (seconds or HTTP date)
 * when present and sane, else 1 s, 2 s, 4 s, … Always capped.
 */
export function retryDelayMs(response: Response, attempt: number): number {
    const header = response.headers.get("retry-after");
    if (header !== null) {
        const seconds = Number(header);
        if (Number.isFinite(seconds) && seconds >= 0) {
            return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS);
        }
        const date = Date.parse(header);
        if (!Number.isNaN(date)) {
            return Math.min(Math.max(0, date - Date.now()), MAX_RETRY_DELAY_MS);
        }
    }
    return Math.min(1000 * 2 ** attempt, MAX_RETRY_DELAY_MS);
}

/**
 * Sleep, rejecting early when `signal` aborts.
 *
 * @throws The signal's abort reason.
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason);
            return;
        }
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener(
            "abort",
            () => {
                clearTimeout(timer);
                reject(signal.reason);
            },
            { once: true },
        );
    });
}

/**
 * Thrown when Graph returns a non-2xx response. The host-side log
 * still carries the full URL + raw body for diagnosis; the
 * agent-facing tool layer catches this and converts it into a
 * structured `{ok:false, error:{...}}` payload before returning to
 * the model (see `MailTools.ts`).
 *
 * 410 Gone on a delta URL is the documented "delta link expired,
 * start over" signal — the poll loop catches it and drops the cursor.
 */
export class GraphError extends Error {
    readonly status: number;
    readonly url: string;
    readonly body: string;
    /** Graph's `error.code` if the body decoded as JSON; `null` otherwise. */
    readonly code: string | null;
    /** Graph's `error.message` if the body decoded as JSON; the raw text otherwise. */
    readonly graphMessage: string;

    constructor(status: number, url: string, body: string) {
        const decoded = decodeGraphErrorBody(body);
        super(
            `Graph ${status} ${decoded.code ?? "error"}: ${decoded.message.slice(0, 500)} ` +
                `(${url})`,
        );
        this.status = status;
        this.url = url;
        this.body = body;
        this.code = decoded.code;
        this.graphMessage = decoded.message;
    }
}

/**
 * Pull `{code, message}` out of a Graph error body if possible. Falls
 * back to the raw body string when the response isn't JSON-shaped —
 * Graph occasionally returns HTML on gateway errors.
 */
function decodeGraphErrorBody(body: string): { code: string | null; message: string } {
    try {
        const parsed = JSON.parse(body) as {
            error?: { code?: unknown; message?: unknown };
        };
        const code = typeof parsed.error?.code === "string" ? parsed.error.code : null;
        const message = typeof parsed.error?.message === "string" ? parsed.error.message : body;
        return { code, message };
    } catch {
        return { code: null, message: body };
    }
}
