import { stripInvisibleText } from "@getfamiliar/shared";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";

/** A page converted to markdown. */
export interface PageMarkdown {
    /** Page title (from Readability, else `<title>`), `""` when unknown. */
    readonly title: string;
    /** The cleaned markdown. */
    readonly markdown: string;
}

/** Elements that never carry readable content (or carry hidden content). */
const DROPPED_ELEMENTS =
    "script, style, noscript, template, iframe, object, embed, svg, canvas, form, input, button, select, textarea, link, meta, [hidden], [aria-hidden='true']";

/** Inline styles that hide text from a human reader. */
const HIDING_STYLE =
    /(?:display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0(?![.\d])|opacity\s*:\s*0(?![.\d])|(?:left|top|text-indent)\s*:\s*-\d{3,}|clip\s*:\s*rect\(\s*0)/i;

/** Minimal DOM surface this module uses (linkedom's types are loose). */
interface ElementLike {
    getAttribute(name: string): string | null;
    remove(): void;
    textContent: string | null;
}

/**
 * Remove every element a reader would not see: scripts, styles, forms,
 * embedded content, `hidden` / `aria-hidden` elements and elements hidden
 * by inline styles (`display:none`, `font-size:0`, off-screen, …) — the
 * classic places for prompt injections aimed at a model.
 *
 * @param document Parsed document.
 */
function removeHiddenContent(document: {
    querySelectorAll(selector: string): Iterable<unknown>;
}): void {
    for (const element of [...document.querySelectorAll(DROPPED_ELEMENTS)] as ElementLike[]) {
        element.remove();
    }
    for (const element of [...document.querySelectorAll("[style]")] as ElementLike[]) {
        if (HIDING_STYLE.test(element.getAttribute("style") ?? "")) {
            element.remove();
        }
    }
}

/**
 * Build the turndown converter: GFM tables, images as their alt text,
 * links absolute and only for http(s) targets (others keep their text).
 *
 * @param baseUrl Page URL for relative links.
 * @returns The converter.
 */
function buildConverter(baseUrl: string): TurndownService {
    const service = new TurndownService({
        headingStyle: "atx",
        codeBlockStyle: "fenced",
        bulletListMarker: "-",
    });
    service.use(gfm);
    service.addRule("imageAsAlt", {
        filter: "img",
        replacement: (_content, node) => {
            const alt = ((node as unknown as ElementLike).getAttribute("alt") ?? "").trim();
            return alt === "" ? "" : `[image: ${alt}]`;
        },
    });
    service.addRule("safeLinks", {
        filter: "a",
        replacement: (content, node) => {
            const href = ((node as unknown as ElementLike).getAttribute("href") ?? "").trim();
            const text = content.trim();
            const target = absoluteHttpUrl(href, baseUrl);
            if (target === null || text === "") {
                return text;
            }
            return `[${text}](${target})`;
        },
    });
    return service;
}

/**
 * Resolve a link against the page URL; only http(s) results survive.
 *
 * @param href Link target.
 * @param baseUrl Page URL.
 * @returns The absolute URL, or `null`.
 */
function absoluteHttpUrl(href: string, baseUrl: string): string | null {
    if (href === "" || href.startsWith("#")) {
        return null;
    }
    try {
        const url = new URL(href, baseUrl);
        return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
    } catch {
        return null;
    }
}

/**
 * Final text clean-up shared by every content type: invisible
 * characters and HTML comments out, non-breaking spaces and whitespace
 * normalized.
 *
 * @param text Text.
 * @returns Clean text.
 */
export function cleanText(text: string): string {
    return stripInvisibleText(text)
        .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
        .replace(/\xa0/g, " ")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

/**
 * Convert an HTML page to clean, safe markdown: hidden content removed,
 * main content extracted with Readability (falling back to `<body>`),
 * converted with turndown, images reduced to alt text, links absolute
 * and http(s) only, invisible characters and comments removed.
 *
 * @param html The page.
 * @param baseUrl The page's URL (after redirects).
 * @returns Title and markdown.
 */
export function htmlToMarkdown(html: string, baseUrl: string): PageMarkdown {
    const { document } = parseHTML(html);
    removeHiddenContent(document);
    const fallbackTitle = cleanText(document.querySelector("title")?.textContent ?? "");
    const bodyHtml = document.body?.innerHTML ?? "";
    let contentHtml = bodyHtml;
    let title = fallbackTitle;
    try {
        const article = new Readability(document as unknown as Document, {
            keepClasses: false,
        }).parse();
        if (article?.content && (article.textContent ?? "").trim().length > 200) {
            contentHtml = article.content;
            title = cleanText(article.title ?? "") || fallbackTitle;
        }
    } catch {
        contentHtml = bodyHtml;
    }
    const markdown = cleanText(buildConverter(baseUrl).turndown(contentHtml));
    return { title, markdown };
}
