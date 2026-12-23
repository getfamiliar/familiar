import { createHash } from "node:crypto";
import { type PluginTool, runTextTool, ToolError } from "@getfamiliar/shared";
import { readResearchSettings } from "../Config.js";
import { convertResponse } from "../fetch/PageConverter.js";
import { navigationHeaders } from "../net/BrowserHeaders.js";
import { SafeFetchError, type SafeFetchOptions, safeFetch } from "../net/SafeFetch.js";
import { assertResearchRun } from "../research/RunGuard.js";
import type { ResearcherToolDeps } from "./SearchTool.js";

/**
 * Headers of a desktop Chrome following a link from Google's result
 * page; many sites refuse requests that don't look like a browser.
 */
const FETCH_HEADERS = navigationHeaders({ kind: "google" });

/** Arguments of `research_fetch`. */
interface FetchArgs {
    readonly url: string;
}

/** Metadata in the result's frontmatter. */
interface FetchMeta {
    readonly url: string;
    readonly finalUrl: string;
    readonly title: string;
    readonly chars: number;
    readonly pageViewsLeft: number;
    readonly savedAt?: string;
    readonly truncated?: boolean;
}

/**
 * Render the result: YAML frontmatter with the metadata, then the
 * markdown. String values are JSON-quoted, which YAML reads as
 * double-quoted scalars.
 *
 * @param meta Metadata.
 * @param markdown Page markdown (possibly the inline part only).
 * @returns The text.
 */
export function renderFetchResult(meta: FetchMeta, markdown: string): string {
    const lines = Object.entries(meta)
        .filter(([, value]) => value !== undefined)
        .map(
            ([key, value]) =>
                `${key}: ${typeof value === "string" ? JSON.stringify(value) : String(value)}`,
        );
    return `---\n${lines.join("\n")}\n---\n${markdown}\n`;
}

/**
 * Cut markdown for the inline answer, at a line break near the limit.
 *
 * @param markdown Full markdown.
 * @param maxChars Limit.
 * @returns The head.
 */
function inlineHead(markdown: string, maxChars: number): string {
    const head = markdown.slice(0, maxChars);
    const lineBreak = head.lastIndexOf("\n");
    return lineBreak > maxChars * 0.8 ? head.slice(0, lineBreak) : head;
}

/**
 * `research_fetch` — read one web page as clean markdown, for the
 * quarantined researcher. SSRF-safe (public addresses only, checked per
 * redirect hop), hidden page content removed; long pages are saved to the
 * run's scratch directory with the start returned inline.
 *
 * @param deps Host, store.
 * @param fetchOptions Overrides for tests (resolver, ports).
 * @returns The tool.
 */
export function buildFetchTool(
    deps: ResearcherToolDeps,
    fetchOptions: Partial<SafeFetchOptions> = {},
): PluginTool<FetchArgs, string> {
    return {
        name: "fetch",
        namespaces: ["system:research"],
        description:
            "Read one web page (HTML, plain text, markdown or JSON) as clean markdown. The answer starts with YAML " +
            "frontmatter (url, finalUrl, title, chars, pageViewsLeft); hidden page content, scripts and images are " +
            "removed. When the page is long, only its start is returned and the frontmatter has `truncated: true` and " +
            "`savedAt` — the full page as a file; read the parts you need with fs_read (offset / limit) instead of " +
            "fetching again. Each call uses one page view from your budget, a failed one too. Private and internal " +
            "addresses can't be fetched.",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["url"],
            properties: {
                url: { type: "string", description: "Absolute http(s) URL of the page." },
            },
        },
        execute: async (args, callCtx) => {
            const request = await assertResearchRun(deps.store, deps.host.workspaceDir, callCtx);
            const url = typeof args.url === "string" ? args.url.trim() : "";
            const left = await deps.store.takeBudget(request.id, "fetch");
            if (left === null) {
                throw new ToolError(
                    "BudgetExhausted",
                    "No page views left. Write the report now with what you have found.",
                );
            }
            const settings = readResearchSettings(deps.host.config);
            let page: { title: string; markdown: string; finalUrl: string; bytes: number };
            try {
                const response = await safeFetch(url, {
                    timeoutMs: settings.fetchTimeoutMs,
                    maxBytes: settings.maxFetchBytes,
                    headers: FETCH_HEADERS,
                    ...fetchOptions,
                });
                const converted = convertResponse(response);
                page = { ...converted, finalUrl: response.finalUrl, bytes: response.body.length };
            } catch (err) {
                const code =
                    err instanceof SafeFetchError || err instanceof ToolError
                        ? err.code
                        : "FetchFailed";
                const message = err instanceof Error ? err.message : String(err);
                await deps.store.recordAccess(request.id, {
                    kind: "fetch",
                    target: url,
                    outcome: `${code}: ${message}`,
                });
                throw new ToolError(code, `${message}. Page views left: ${left}.`);
            }
            await deps.store.recordAccess(request.id, {
                kind: "fetch",
                target: page.finalUrl,
                outcome: "ok",
                bytes: page.bytes,
            });
            const meta: FetchMeta = {
                url,
                finalUrl: page.finalUrl,
                title: page.title,
                chars: page.markdown.length,
                pageViewsLeft: left,
            };
            if (page.markdown.length <= settings.inlineFetchChars) {
                return runTextTool(
                    async () => renderFetchResult(meta, page.markdown),
                    callCtx.toolRunContext,
                );
            }
            const name = `research-fetch-${createHash("sha256").update(page.finalUrl).digest("hex").slice(0, 12)}.md`;
            const [savedAt] = await deps.host.scratch.addFiles(callCtx.event.id, [
                { name, contents: Buffer.from(renderFetchResult(meta, page.markdown), "utf8") },
            ]);
            const head = inlineHead(page.markdown, settings.inlineFetchChars);
            return runTextTool(
                async () =>
                    renderFetchResult(
                        { ...meta, savedAt, truncated: true },
                        `${head}\n\n[… continued in savedAt]`,
                    ),
                callCtx.toolRunContext,
            );
        },
    };
}
