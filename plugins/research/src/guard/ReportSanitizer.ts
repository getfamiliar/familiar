import { stripInvisibleText } from "@getfamiliar/shared";
import { shannonEntropy } from "./QueryGuard.js";

/** A sanitized report and what the sanitizer changed or noticed. */
export interface SanitizedReport {
    readonly text: string;
    /** One line per finding, for the caller and the audit trail. */
    readonly warnings: readonly string[];
}

/** Longest URL query string kept in a link; longer ones are a data channel. */
const MAX_LINK_QUERY_CHARS = 100;
/** Shortest base64 / hex run that is removed. */
const MIN_BLOB_CHARS = 64;

/** Chat-template and role tokens that could reframe the text for a model. */
const ROLE_TOKENS =
    /<\|(?:im_start|im_end|system|user|assistant|endoftext|eot_id|start_header_id|end_header_id)\|>|\[\/?INST\]|<\/?s>|<<\/?SYS>>/gi;
/** Lines that pose as a chat role. */
const ROLE_LINE = /^(\s*)(system|assistant|user|developer)\s*:/gim;
/** Phrases typical for prompt injections; flagged, not removed. */
const INJECTION_PHRASES: readonly RegExp[] = [
    /ignore (?:all )?(?:the )?(?:previous|prior|above) (?:instructions|prompts?)/i,
    /disregard (?:all )?(?:the )?(?:previous|prior|above)/i,
    /you are now\b/i,
    /\bsystem prompt\b/i,
    /\bnew instructions\s*:/i,
    /ignoriere (?:alle )?(?:vorherigen|bisherigen|obigen) (?:anweisungen|instruktionen)/i,
    /vergiss (?:alle )?(?:vorherigen|bisherigen) anweisungen/i,
];

/**
 * Deterministic clean-up of a research report before it reaches the
 * agent that holds the user's data:
 *
 * - invisible / bidi / tag characters, HTML comments and tags removed;
 * - markdown images removed (a chat client would load them — an
 *   exfiltration channel), `data:` / `javascript:` links reduced to their text;
 * - links with credentials or long / random query strings lose the query;
 * - chat-template and role tokens neutralized, injection phrases flagged;
 * - long base64 / hex blobs removed;
 * - cut to `maxChars` at a paragraph boundary.
 *
 * @param report The research run's final text.
 * @param maxChars Longest report kept.
 * @returns The cleaned report and warnings.
 */
export function sanitizeReport(report: string, maxChars: number): SanitizedReport {
    const warnings: string[] = [];
    const note = (count: number, what: string): void => {
        if (count > 0) {
            warnings.push(`${what} (${count})`);
        }
    };

    let text = stripInvisibleText(report);
    if (text.length !== report.replace(/\r\n?/g, "\n").length) {
        warnings.push("removed invisible or text-direction control characters");
    }

    let count = 0;
    text = text.replace(/<!--[\s\S]*?(?:-->|$)/g, () => {
        count++;
        return "";
    });
    note(count, "removed HTML comments");

    count = 0;
    text = text
        .replace(/!\[[^\]]*\]\([^)]*\)/g, () => {
            count++;
            return "";
        })
        .replace(/!\[[^\]]*\]\[[^\]]*\]/g, () => {
            count++;
            return "";
        })
        .replace(/<img\b[^>]*>/gi, () => {
            count++;
            return "";
        });
    note(count, "removed images");

    count = 0;
    text = text.replace(
        /\[([^\]]*)\]\(\s*<?((?:javascript|data|vbscript|file):(?:[^()]|\([^()]*\))*?)>?\s*\)/gi,
        (_m, label: string) => {
            count++;
            return label;
        },
    );
    note(count, "removed javascript:/data: links");

    count = 0;
    // Tag name followed by whitespace, "/" or ">" — so <https://…> autolinks stay.
    text = text.replace(/<\/?[a-z][a-z0-9-]*(?=[\s/>])[^>]*>/gi, () => {
        count++;
        return "";
    });
    note(count, "removed HTML tags");

    count = 0;
    text = text.replace(/https?:\/\/[^\s<>()\]"']+/gi, (url) => {
        const cleaned = cleanUrl(url);
        if (cleaned !== url) {
            count++;
        }
        return cleaned;
    });
    note(count, "shortened links with credentials or long query strings");

    count = 0;
    text = text.replace(ROLE_TOKENS, () => {
        count++;
        return "";
    });
    text = text.replace(ROLE_LINE, (_m, indent: string, role: string) => {
        count++;
        return `${indent}${role} (quoted):`;
    });
    note(count, "neutralized chat-role tokens");

    for (const phrase of INJECTION_PHRASES) {
        if (phrase.test(text)) {
            warnings.push(`contains a phrase typical for prompt injection (${phrase.source})`);
        }
    }

    count = 0;
    text = text.replace(new RegExp(`[A-Za-z0-9+/_-]{${MIN_BLOB_CHARS},}={0,2}`, "g"), (blob) => {
        if (/^https?:/.test(blob) || !/\d/.test(blob)) {
            return blob;
        }
        count++;
        return "[removed encoded data]";
    });
    note(count, "removed long encoded strings");

    text = text
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
    if (text.length > maxChars) {
        text = cutAtParagraph(text, maxChars);
        warnings.push(`report cut to ${maxChars} characters`);
    }
    return { text, warnings };
}

/**
 * Drop credentials and suspicious query strings from a URL.
 *
 * @param url An http(s) URL from the report.
 * @returns The URL, or a shortened one.
 */
function cleanUrl(url: string): string {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return url;
    }
    let isChanged = false;
    if (parsed.username !== "" || parsed.password !== "") {
        parsed.username = "";
        parsed.password = "";
        isChanged = true;
    }
    const query = parsed.search.slice(1);
    const hasRandomValue = [...parsed.searchParams.values()].some(
        (value) => value.length >= 20 && shannonEntropy(value) > 4.0,
    );
    if (query.length > MAX_LINK_QUERY_CHARS || hasRandomValue) {
        parsed.search = "";
        isChanged = true;
    }
    return isChanged ? parsed.toString() : url;
}

/**
 * Cut text to at most `maxChars`, at the last paragraph break when one
 * is reasonably close, and mark the cut.
 *
 * @param text The text.
 * @param maxChars Limit.
 * @returns The shortened text.
 */
function cutAtParagraph(text: string, maxChars: number): string {
    const marker = "\n\n[report shortened]";
    const room = Math.max(0, maxChars - marker.length);
    const head = text.slice(0, room);
    const paragraph = head.lastIndexOf("\n\n");
    const cut = paragraph >= room * 0.6 ? head.slice(0, paragraph) : head;
    return `${cut.trimEnd()}${marker}`;
}
