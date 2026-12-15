import { ToolError } from "@getfamiliar/shared";
import type { SafeFetchResponse } from "../net/SafeFetch.js";
import { cleanText, htmlToMarkdown, type PageMarkdown } from "./HtmlToMarkdown.js";

/** Media types `research_fetch` converts. */
const HTML_TYPES = new Set(["text/html", "application/xhtml+xml"]);
const TEXT_TYPES = new Set(["text/plain", "text/markdown", "text/x-markdown"]);

/**
 * Whether a media type is JSON (`application/json`, `application/ld+json`, …).
 *
 * @param mediaType Lower-case media type.
 * @returns `true` for JSON.
 */
function isJsonType(mediaType: string): boolean {
    return mediaType === "application/json" || mediaType.endsWith("+json");
}

/**
 * Decode a body with the declared charset, falling back to UTF-8.
 *
 * @param body Bytes.
 * @param charset Declared charset.
 * @returns Text.
 */
function decode(body: Buffer, charset: string | undefined): string {
    try {
        return new TextDecoder(charset ?? "utf-8").decode(body);
    } catch {
        return new TextDecoder("utf-8").decode(body);
    }
}

/**
 * Turn a fetched response into clean markdown, by content type: HTML
 * pages through {@link htmlToMarkdown}, plain text and markdown as text,
 * JSON pretty-printed in a code block. A missing content type is
 * treated as HTML when the body looks like it.
 *
 * @param response The fetched response.
 * @returns Title and markdown.
 * @throws {ToolError} `HttpError` for a non-2xx status, `UnsupportedContent` for other types (PDF, images, …).
 */
export function convertResponse(response: SafeFetchResponse): PageMarkdown {
    if (response.status < 200 || response.status >= 300) {
        throw new ToolError(
            "HttpError",
            `the server answered ${response.status} for ${response.finalUrl}`,
        );
    }
    const text = decode(response.body, response.charset);
    const mediaType =
        response.contentType === "" && /^\s*<(?:!doctype html|html)/i.test(text)
            ? "text/html"
            : response.contentType;
    if (HTML_TYPES.has(mediaType)) {
        return htmlToMarkdown(text, response.finalUrl);
    }
    if (TEXT_TYPES.has(mediaType)) {
        return { title: "", markdown: cleanText(text) };
    }
    if (isJsonType(mediaType)) {
        let pretty = text;
        try {
            pretty = JSON.stringify(JSON.parse(text), null, 2);
        } catch {
            // Keep the raw text when it is not valid JSON.
        }
        return { title: "", markdown: `\`\`\`json\n${cleanText(pretty)}\n\`\`\`` };
    }
    throw new ToolError(
        "UnsupportedContent",
        `${response.finalUrl} is ${mediaType || "of unknown type"}; only HTML, plain text, markdown and JSON pages can be read`,
    );
}
