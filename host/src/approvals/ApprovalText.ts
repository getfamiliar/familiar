import { createHash, randomInt } from "node:crypto";
import type { ApprovalDecision, ApprovalParameter } from "@getfamiliar/shared";
import { renderInZone } from "@getfamiliar/shared";

/** Longest approval request text, so it fits a Telegram message (4,096). */
export const APPROVAL_TEXT_MAX_CHARS = 3500;

/** Characters of each parameter value shown in the chat request. */
export const APPROVAL_PARAMETER_PREVIEW_CHARS = 200;

/** Answers that allow, matched exactly after trimming and lower-casing. */
const ALLOW_WORDS: ReadonlySet<string> = new Set(["ja", "ok", "yes", "👍", "👌"]);

/** Answers that deny without feedback, matched like {@link ALLOW_WORDS}. */
const DENY_WORDS: ReadonlySet<string> = new Set(["nein", "no"]);

/** Alphabet of approval ids: lower-case letters and digits without look-alikes. */
const ID_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

/** Length of an approval id. */
const ID_LENGTH = 6;

/** @returns A fresh short approval id like `k7m2qa`. */
export function generateApprovalId(): string {
    let id = "";
    for (let i = 0; i < ID_LENGTH; i++) {
        id += ID_ALPHABET[randomInt(ID_ALPHABET.length)];
    }
    return id;
}

/**
 * Serialize a JSON value with object keys sorted at every depth, so two
 * argument objects that differ only in key order produce the same text.
 *
 * @param value Any JSON value.
 * @returns The canonical JSON text.
 */
export function canonicalJson(value: unknown): string {
    if (value === null || typeof value !== "object") {
        return JSON.stringify(value) ?? "null";
    }
    if (Array.isArray(value)) {
        return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
    }
    const entries = Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

/**
 * The hash an approval is bound to: origin event, tool and canonical
 * arguments. A replayed run that makes the same call finds the earlier
 * approval through it; the host recomputes it right before execution.
 *
 * @param originEventId Event the run belongs to.
 * @param tool Agent-facing tool key.
 * @param args Tool arguments.
 * @returns Hex sha256.
 */
export function approvalHash(originEventId: string, tool: string, args: unknown): string {
    return createHash("sha256")
        .update(`${originEventId}\n${tool}\n${canonicalJson(args ?? {})}`)
        .digest("hex");
}

/**
 * Turn tool arguments into display parameters: strings verbatim,
 * everything else as JSON.
 *
 * @param args Tool arguments.
 * @returns One entry per top-level argument, in the arguments' order.
 */
export function toApprovalParameters(args: Record<string, unknown>): ApprovalParameter[] {
    return Object.entries(args).map(([name, value]) => ({
        name,
        value: typeof value === "string" ? value : (JSON.stringify(value) ?? "null"),
    }));
}

/**
 * Cut a value for display; a cut value ends with `…` and names its full length.
 *
 * @param value The full value.
 * @param maxChars Characters to keep.
 * @returns The value, or its head plus `… (N chars)`.
 */
export function previewValue(value: string, maxChars: number): string {
    if (value.length <= maxChars) {
        return value;
    }
    return `${value.slice(0, maxChars)}… (${value.length} chars)`;
}

/** Input of {@link renderApprovalText}. */
export interface ApprovalTextInput {
    readonly id: string;
    readonly summary: string | null;
    readonly parameters: readonly ApprovalParameter[];
    readonly tool: string;
    readonly originType: "chat" | "handler";
    readonly originTopic: string;
    /** UTC ISO-8601 deadline. */
    readonly expiresAt: string;
    /** IANA zone the deadline is shown in. */
    readonly timezone: string;
    /** Whether the user answers with the next chat message (chat origin). */
    readonly isNextMessageAnswer: boolean;
}

/**
 * Render the approval request for a chat message: summary, every
 * parameter (cut to {@link APPROVAL_PARAMETER_PREVIEW_CHARS}), then tool,
 * origin, deadline and how to answer. Stays within
 * {@link APPROVAL_TEXT_MAX_CHARS}: when too long, trailing parameters are
 * dropped and the web interface is named for the full list.
 *
 * The parameter list is rendered from the real arguments; the summary
 * comes from a model and may be skewed by manipulated arguments.
 *
 * @param input What to render.
 * @returns Markdown text.
 */
export function renderApprovalText(input: ApprovalTextInput): string {
    const head = input.summary?.trim() ? `${input.summary.trim()}\n\n` : "";
    const origin =
        input.originType === "chat"
            ? `chat (${input.originTopic})`
            : `handler for event ${input.originTopic}`;
    const answer = input.isNextMessageAnswer
        ? `Reply "yes" to allow; anything else denies (your text goes to the assistant as feedback). Or: /approve ${input.id} allow|deny`
        : `Answer with the buttons, by replying to this message, or with /approve ${input.id} allow|deny`;
    const footer =
        `\n**Tool:** \`${input.tool}\`\n**Origin:** ${origin}\n` +
        `**Expires:** ${renderInZone(input.expiresAt, input.timezone)}\n**Approval:** ${input.id}\n\n${answer}`;
    const lines = input.parameters.map(
        (parameter) =>
            `- **${parameter.name}:** ${previewValue(parameter.value, APPROVAL_PARAMETER_PREVIEW_CHARS)}`,
    );
    const omittedNote = (omitted: number) =>
        `- … ${omitted} more parameter${omitted === 1 ? "" : "s"}, see Approvals in the web interface`;
    const build = (kept: number) => {
        const shown = lines.slice(0, kept);
        if (kept < lines.length) {
            shown.push(omittedNote(lines.length - kept));
        }
        const parameterBlock = shown.length > 0 ? `**Parameters:**\n${shown.join("\n")}\n` : "";
        return `${head}${parameterBlock}${footer}`;
    };
    for (let kept = lines.length; kept >= 0; kept--) {
        const text = build(kept);
        if (text.length <= APPROVAL_TEXT_MAX_CHARS) {
            return text;
        }
    }
    // Even without parameters too long: the summary itself is the culprit.
    return build(0).slice(0, APPROVAL_TEXT_MAX_CHARS);
}

/** A decision read from a chat message. */
export interface ParsedAnswer {
    readonly decision: ApprovalDecision;
    /** The user's text on a free-form denial. */
    readonly feedback: string | null;
}

/**
 * Read a chat answer to a shown request: the allow words, the deny words,
 * and anything else as a denial whose text is the feedback.
 *
 * @param text The user's message.
 * @returns The decision.
 */
export function parseAnswer(text: string): ParsedAnswer {
    const normalized = text.trim().toLowerCase();
    if (ALLOW_WORDS.has(normalized)) {
        return { decision: "allow", feedback: null };
    }
    if (DENY_WORDS.has(normalized)) {
        return { decision: "deny", feedback: null };
    }
    return { decision: "deny", feedback: text.trim() };
}

/** A parsed `/approve <id> allow|deny [feedback]` command. */
export interface ApproveCommand {
    readonly id: string;
    readonly decision: ApprovalDecision;
    readonly feedback: string | null;
}

/**
 * Parse `/approve <id> allow|deny [feedback]`.
 *
 * @param text The user's message.
 * @returns The command, or `null` when the message is no approve command.
 */
export function parseApproveCommand(text: string): ApproveCommand | null {
    const match = /^\/approve\s+([a-z0-9]+)\s+(allow|deny)\b\s*([\s\S]*)$/i.exec(text.trim());
    if (match === null) {
        return null;
    }
    const feedback = match[3].trim();
    return {
        id: match[1].toLowerCase(),
        decision: match[2].toLowerCase() === "allow" ? "allow" : "deny",
        feedback: feedback.length > 0 ? feedback : null,
    };
}

/**
 * Whether the message starts like an approve command, so a malformed one
 * (`/approve abc`) is answered with a hint instead of reaching the agent.
 *
 * @param text The user's message.
 * @returns `true` for `/approve …`.
 */
export function isApproveCommandAttempt(text: string): boolean {
    return /^\/approve(\s|$)/i.test(text.trim());
}
