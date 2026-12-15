import { stripInvisibleText } from "@getfamiliar/shared";

/** One search hit. */
export interface SearchResult {
    readonly title: string;
    readonly url: string;
    readonly snippet: string;
}

/** A web search provider. */
export interface SearchEngine {
    /** Provider id (`tavily`, `firecrawl`, `duckduckgo`). */
    readonly id: string;
    /**
     * Search the web.
     *
     * @param query Search query.
     * @param maxResults Most results wanted.
     * @param signal Abort signal (timeout).
     * @returns The hits, best first.
     * @throws {SearchEngineError} When the provider fails.
     */
    search(
        query: string,
        maxResults: number,
        signal: AbortSignal,
    ): Promise<readonly SearchResult[]>;
}

/** A provider failure; the fallback search switches to DuckDuckGo on it. */
export class SearchEngineError extends Error {
    /**
     * @param engine Provider id.
     * @param message Self-contained message.
     */
    constructor(
        readonly engine: string,
        message: string,
    ) {
        super(message);
        this.name = "SearchEngineError";
    }
}

/** Longest title kept. */
const MAX_TITLE_CHARS = 200;
/** Longest snippet kept. */
const MAX_SNIPPET_CHARS = 500;

/**
 * Clean one piece of provider text: invisible characters and markup
 * out, whitespace collapsed, length capped.
 *
 * @param text Untrusted text.
 * @param maxChars Cap.
 * @returns Clean single-line text.
 */
function cleanLine(text: string, maxChars: number): string {
    const clean = stripInvisibleText(text)
        .replace(/<[^>]*>/g, "")
        .replace(/\s+/g, " ")
        .trim();
    return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}

/**
 * Normalize provider hits: only http(s) URLs, cleaned titles and
 * snippets, duplicates (same URL) dropped, at most `maxResults`.
 *
 * @param hits Raw hits.
 * @param maxResults Cap.
 * @returns Clean hits.
 */
export function normalizeResults(
    hits: ReadonlyArray<{ title?: unknown; url?: unknown; snippet?: unknown }>,
    maxResults: number,
): SearchResult[] {
    const seen = new Set<string>();
    const out: SearchResult[] = [];
    for (const hit of hits) {
        if (typeof hit.url !== "string") {
            continue;
        }
        let url: URL;
        try {
            url = new URL(hit.url);
        } catch {
            continue;
        }
        if ((url.protocol !== "http:" && url.protocol !== "https:") || seen.has(url.toString())) {
            continue;
        }
        seen.add(url.toString());
        out.push({
            title: cleanLine(typeof hit.title === "string" ? hit.title : "", MAX_TITLE_CHARS),
            url: url.toString(),
            snippet: cleanLine(
                typeof hit.snippet === "string" ? hit.snippet : "",
                MAX_SNIPPET_CHARS,
            ),
        });
        if (out.length >= maxResults) {
            break;
        }
    }
    return out;
}

/**
 * POST JSON to a provider and return the parsed answer.
 *
 * @param engine Provider id, for errors.
 * @param url Endpoint.
 * @param apiKey Bearer token.
 * @param body Request body.
 * @param signal Abort signal.
 * @returns Parsed JSON.
 * @throws {SearchEngineError} On network errors, non-2xx answers and non-JSON bodies.
 */
export async function postJson(
    engine: string,
    url: string,
    apiKey: string,
    body: object,
    signal: AbortSignal,
): Promise<unknown> {
    let response: Response;
    try {
        response = await fetch(url, {
            method: "POST",
            headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
            body: JSON.stringify(body),
            signal,
        });
    } catch (err) {
        throw new SearchEngineError(
            engine,
            `${engine} could not be reached: ${err instanceof Error ? err.message : String(err)}`,
        );
    }
    const text = await response.text();
    if (!response.ok) {
        throw new SearchEngineError(
            engine,
            `${engine} answered ${response.status} ${response.statusText}: ${text.slice(0, 200)}`,
        );
    }
    try {
        return JSON.parse(text) as unknown;
    } catch {
        throw new SearchEngineError(engine, `${engine} sent no JSON`);
    }
}
