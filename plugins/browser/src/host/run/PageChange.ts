import type { ExpectedOutcome } from "../store/Automation.js";
import type { BrowserDriver } from "./Driver.js";

/** What the page shows at one moment: URL and its visible text lines. */
export interface PageSnapshot {
    readonly url: string;
    /** Visible text lines (trimmed, deduplicated, in document order). */
    readonly lines: readonly string[];
    /** All visible text, whitespace collapsed (substring checks). */
    readonly text: string;
}

/** Difference between two snapshots. */
export interface PageChange {
    readonly urlBefore: string;
    readonly urlAfter: string;
    /** Lines visible after but not before. */
    readonly appeared: readonly string[];
    /** Lines visible before but not after. */
    readonly disappeared: readonly string[];
}

/** A secret's value and the variable that stands for it. */
export interface SecretValue {
    readonly variable: string;
    readonly value: string;
}

/** Shortest secret value that is redacted (shorter ones would hit ordinary words). */
const MIN_REDACTED_LENGTH = 3;

/** A `%variable%` placeholder left by {@link redactSnapshot}. */
const PLACEHOLDER_PATTERN = /%[A-Za-z_][A-Za-z0-9_]*%/;

/**
 * Replace secret values the page shows (a login name echoed on the next
 * page, case ignored) by their `%variable%`, in URL, lines and text: the
 * pilot then sees "Logged in as %username%" and no expectation is built
 * on the secret.
 *
 * @param snapshot Snapshot.
 * @param secrets Secret values in this recording.
 * @returns Redacted snapshot.
 */
export function redactSnapshot(
    snapshot: PageSnapshot,
    secrets: readonly SecretValue[],
): PageSnapshot {
    const redact = (text: string) => redactSecrets(text, secrets);
    return {
        url: redact(snapshot.url),
        lines: snapshot.lines.map(redact),
        text: redact(snapshot.text),
    };
}

/**
 * Replace secret values in a text by their `%variable%` (case ignored;
 * longest values first, so a password containing the login name is
 * replaced whole).
 *
 * @param text Text.
 * @param secrets Secret values.
 * @returns Redacted text.
 */
export function redactSecrets(text: string, secrets: readonly SecretValue[]): string {
    return [...secrets]
        .filter((secret) => secret.value.length >= MIN_REDACTED_LENGTH)
        .sort((a, b) => b.value.length - a.value.length)
        .reduce(
            (result, secret) =>
                result.replace(new RegExp(escapeRegex(secret.value), "gi"), `%${secret.variable}%`),
            text,
        );
}

/**
 * Whether a text contains a secret value (case ignored).
 *
 * @param text Text.
 * @param secrets Secret values.
 * @returns True when it would expose one.
 */
export function hasSecret(text: string, secrets: readonly SecretValue[]): boolean {
    return redactSecrets(text, secrets) !== text;
}

/** Longest line kept in a snapshot (long paragraphs are useless as checks). */
const MAX_LINE_LENGTH = 200;
/** Lines kept per snapshot. */
const MAX_LINES = 3000;

/**
 * Read the page's URL and visible text.
 *
 * @param driver Browser.
 * @returns Snapshot.
 * @throws Error when the page cannot be evaluated (e.g. mid-navigation).
 */
export async function snapshotPage(driver: BrowserDriver): Promise<PageSnapshot> {
    const url = await driver.url();
    const raw = await driver.evaluate(() => document.body?.innerText ?? "", undefined);
    return snapshotFromText(url, raw);
}

/**
 * Build a snapshot from raw `innerText`.
 *
 * @param url Page URL.
 * @param raw `document.body.innerText`.
 * @returns Snapshot.
 */
export function snapshotFromText(url: string, raw: string): PageSnapshot {
    const seen = new Set<string>();
    const lines: string[] = [];
    for (const part of raw.split("\n")) {
        const line = part.replace(/\s+/g, " ").trim();
        if (line.length < 2 || line.length > MAX_LINE_LENGTH || seen.has(line)) {
            continue;
        }
        seen.add(line);
        lines.push(line);
        if (lines.length >= MAX_LINES) {
            break;
        }
    }
    return { url, lines, text: raw.replace(/\s+/g, " ") };
}

/**
 * Wait until the page stops changing after an action: two equal snapshots
 * in a row, at least `minMs` after the start, at most `maxMs`.
 *
 * @param driver Browser.
 * @param minMs Minimum wait.
 * @param maxMs Maximum wait.
 * @returns The last snapshot.
 */
export async function waitForStablePage(
    driver: BrowserDriver,
    minMs = 600,
    maxMs = 5000,
): Promise<PageSnapshot> {
    const started = Date.now();
    let previous: PageSnapshot | undefined;
    while (Date.now() - started < maxMs) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        // Mid-navigation the page cannot be evaluated; just try again.
        const current = await snapshotPage(driver).catch(() => undefined);
        if (current === undefined) {
            continue;
        }
        const isStable =
            previous !== undefined &&
            previous.url === current.url &&
            previous.text === current.text;
        if (isStable && Date.now() - started >= minMs) {
            return current;
        }
        previous = current;
    }
    return previous ?? (await snapshotPage(driver));
}

/**
 * Compare two snapshots.
 *
 * @param before Before the action.
 * @param after After it.
 * @returns The change.
 */
export function diffSnapshots(before: PageSnapshot, after: PageSnapshot): PageChange {
    const beforeLines = new Set(before.lines);
    const afterLines = new Set(after.lines);
    return {
        urlBefore: before.url,
        urlAfter: after.url,
        appeared: after.lines.filter((line) => !beforeLines.has(line)),
        disappeared: before.lines.filter((line) => !afterLines.has(line)),
    };
}

/**
 * Pick an expectation that proves the action worked and will still hold
 * on later runs: a changed URL path first, then a stable text that
 * disappeared (a closed banner or dialog), then a stable text that
 * appeared. Texts with digits (dates, amounts, counts) and texts already
 * present on the other side are never picked. Undefined when nothing
 * stable changed — the next step then serves as the check.
 *
 * @param change What changed.
 * @param before Snapshot before (texts that were already there).
 * @param after Snapshot after.
 * @returns The expectation, or undefined.
 */
export function proposeExpectation(
    change: PageChange,
    before: PageSnapshot,
    after: PageSnapshot,
): ExpectedOutcome | undefined {
    const urlPattern = changedPathPattern(change.urlBefore, change.urlAfter);
    if (urlPattern !== undefined && !PLACEHOLDER_PATTERN.test(urlPattern)) {
        return { urlMatches: urlPattern };
    }
    const gone = change.disappeared.find(
        (line) => isStableText(line) && !after.text.includes(line),
    );
    if (gone !== undefined) {
        return { absentText: gone };
    }
    const shown = change.appeared.find((line) => isStableText(line) && !before.text.includes(line));
    if (shown !== undefined) {
        return { visibleText: shown };
    }
    return undefined;
}

/**
 * Whether a text is likely the same on every run: a few words, letters,
 * no digits, no redacted secret.
 *
 * @param line Text line.
 * @returns Whether it is a good check.
 */
export function isStableText(line: string): boolean {
    if (
        line.length < 4 ||
        line.length > 60 ||
        /\d/.test(line) ||
        !/\p{L}{2}/u.test(line) ||
        PLACEHOLDER_PATTERN.test(line)
    ) {
        return false;
    }
    const words = line.split(" ").length;
    return words >= 1 && words <= 8;
}

/**
 * Regex for a changed URL path (ids generalised), or undefined when the
 * path stayed the same or is just `/`.
 *
 * @param before URL before.
 * @param after URL after.
 * @returns Pattern for `urlMatches`.
 */
export function changedPathPattern(before: string, after: string): string | undefined {
    const pathOf = (value: string): string | undefined => {
        try {
            const url = new URL(value);
            return `${url.host}${url.pathname.replace(/\/$/, "")}`;
        } catch {
            return undefined;
        }
    };
    const from = pathOf(before);
    const to = pathOf(after);
    if (to === undefined || from === to) {
        return undefined;
    }
    const pathname = new URL(after).pathname.replace(/\/$/, "");
    if (pathname.length <= 1) {
        return undefined;
    }
    return pathname
        .split(/(\d+)/)
        .map((part, index) => (index % 2 === 1 ? "\\d+" : escapeRegex(part)))
        .join("");
}

/**
 * Escape a string for use in a regular expression (for the RegExp
 * constructor: `/` stays as it is, so URL patterns read like URLs).
 *
 * @param text Literal text.
 * @returns Escaped text.
 */
function escapeRegex(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Short summary of a change for the pilot (it never sees the page text
 * otherwise).
 *
 * @param change The change.
 * @param limit Lines per list.
 * @returns Compact object.
 */
export function summarizeChange(
    change: PageChange,
    limit = CHANGE_LINE_LIMIT,
): {
    readonly url: string;
    readonly appeared: readonly string[];
    readonly disappeared: readonly string[];
    readonly cut?: string;
} {
    const moreAppeared = Math.max(0, change.appeared.length - limit);
    const moreDisappeared = Math.max(0, change.disappeared.length - limit);
    return {
        url:
            change.urlBefore === change.urlAfter
                ? `unchanged: ${change.urlAfter}`
                : `${change.urlBefore} → ${change.urlAfter}`,
        appeared: change.appeared.slice(0, limit),
        disappeared: change.disappeared.slice(0, limit),
        ...(moreAppeared + moreDisappeared > 0
            ? {
                  cut: `Only the first ${limit} lines of each list are shown: ${moreAppeared} more appeared, ${moreDisappeared} more disappeared. read_page shows the whole page.`,
              }
            : {}),
    };
}

/** Lines per list in a change summary (the pilot's model has a large context). */
export const CHANGE_LINE_LIMIT = 120;
