import { parseHTML } from "linkedom";
import { navigationHeaders } from "../net/BrowserHeaders.js";
import { SafeFetchError, type SafeFetchResponse, safeFetch } from "../net/SafeFetch.js";
import {
    normalizeResults,
    type SearchEngine,
    SearchEngineError,
    type SearchResult,
} from "./SearchEngine.js";

/** DuckDuckGo's script-free result page. */
const DUCKDUCKGO_HTML_URL = "https://html.duckduckgo.com/html/";

/** Page whose search form the request imitates (Referer / Origin). */
const DUCKDUCKGO_HOME_URL = "https://html.duckduckgo.com/";

/** Timeout of one search request. */
const SEARCH_TIMEOUT_MS = 20_000;

/** Largest result page read. */
const MAX_PAGE_BYTES = 2 * 1024 * 1024;

/** Least time between two requests, to stay below DuckDuckGo's rate limits. */
const MIN_REQUEST_GAP_MS = 1000;

/** Minimal element surface used by the parser. */
interface ElementLike {
    getAttribute(name: string): string | null;
    querySelector(selector: string): ElementLike | null;
    textContent: string | null;
    classList: { contains(name: string): boolean };
}

/**
 * Turn a result link into the target URL: DuckDuckGo sometimes links
 * through `//duckduckgo.com/l/?uddg=<target>`.
 *
 * @param href The link's href.
 * @returns The target URL, or `null`.
 */
export function resolveDuckDuckGoLink(href: string): string | null {
    let url: URL;
    try {
        url = new URL(href, "https://duckduckgo.com/");
    } catch {
        return null;
    }
    if (url.hostname.endsWith("duckduckgo.com") && url.pathname === "/l/") {
        return url.searchParams.get("uddg");
    }
    if (url.hostname.endsWith("duckduckgo.com")) {
        return null; // internal links (y.js ads, settings)
    }
    return url.toString();
}

/**
 * Parse DuckDuckGo's HTML result page. Ads (`result--ad`) are skipped.
 *
 * @param html The page.
 * @param maxResults Cap.
 * @returns The hits.
 * @throws {SearchEngineError} When the page is a bot challenge.
 */
export function parseDuckDuckGoResults(html: string, maxResults: number): SearchResult[] {
    const { document } = parseHTML(html);
    const results = [...document.querySelectorAll(".result")] as unknown as ElementLike[];
    if (
        results.length === 0 &&
        (document.querySelector("#challenge-form, .anomaly-modal") ||
            /anomaly|bots use duckduckgo/i.test(html))
    ) {
        throw new SearchEngineError(
            "duckduckgo",
            "duckduckgo answered with a bot challenge instead of results",
        );
    }
    const hits: { title: string; url: string | null; snippet: string }[] = [];
    for (const result of results) {
        if (result.classList.contains("result--ad")) {
            continue;
        }
        const link = result.querySelector("a.result__a");
        const href = link?.getAttribute("href");
        if (!link || !href) {
            continue;
        }
        hits.push({
            title: link.textContent ?? "",
            url: resolveDuckDuckGoLink(href),
            snippet: result.querySelector(".result__snippet")?.textContent ?? "",
        });
    }
    return normalizeResults(hits, maxResults);
}

/**
 * DuckDuckGo search through its HTML endpoint — needs no API key, so it
 * is the default and the fallback. Requests are serialized with at
 * least {@link MIN_REQUEST_GAP_MS} between them.
 *
 * @returns The engine.
 */
export function createDuckDuckGoEngine(): SearchEngine {
    let queue: Promise<unknown> = Promise.resolve();
    let lastRequestAt = 0;
    const searchOnce = async (
        query: string,
        maxResults: number,
        signal: AbortSignal,
    ): Promise<readonly SearchResult[]> => {
        const wait = lastRequestAt + MIN_REQUEST_GAP_MS - Date.now();
        if (wait > 0) {
            await new Promise((resolve) => setTimeout(resolve, wait));
        }
        lastRequestAt = Date.now();
        let response: SafeFetchResponse;
        try {
            // The home page's form: fields q and b, submitted same-origin.
            response = await safeFetch(DUCKDUCKGO_HTML_URL, {
                method: "POST",
                headers: navigationHeaders({
                    kind: "same-origin",
                    referer: DUCKDUCKGO_HOME_URL,
                    isFormPost: true,
                }),
                body: new URLSearchParams({ q: query, b: "" }).toString(),
                timeoutMs: SEARCH_TIMEOUT_MS,
                maxBytes: MAX_PAGE_BYTES,
                signal,
            });
        } catch (err) {
            throw new SearchEngineError(
                "duckduckgo",
                `duckduckgo could not be reached: ${err instanceof SafeFetchError || err instanceof Error ? err.message : String(err)}`,
            );
        }
        if (response.status >= 400) {
            throw new SearchEngineError("duckduckgo", `duckduckgo answered ${response.status}`);
        }
        return parseDuckDuckGoResults(response.body.toString("utf8"), maxResults);
    };
    return {
        id: "duckduckgo",
        search: (query, maxResults, signal) => {
            const next = queue.then(() => searchOnce(query, maxResults, signal));
            queue = next.catch(() => undefined);
            return next;
        },
    };
}
