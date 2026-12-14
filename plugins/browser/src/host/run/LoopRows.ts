import type { BrowserDriver } from "./Driver.js";
import {
    absoluteXPath,
    type CandidateBuilder,
    candidateSelectors,
    crossesFrame,
    describeElement,
    type ElementInfo,
    isStableToken,
    pageProgram,
} from "./SelectorGenerator.js";

/**
 * Loops over lists on a page. A list is usually a set of alike elements
 * (the `li` of a `ul`, the `tr` of a table): its rows. A click in a loop
 * body acts relative to the current item's row, found by the item's
 * texts, so every item clicks its own entry — not the first item's.
 */

/** How the list looked after the loop body ran for the first item. */
export type ListChange = "same" | "consumed" | "changed";

/** Field names that hold links (filled with real hrefs, often with session tokens). */
const LINK_FIELD = /^(url|link|href)$|(url|link|href)$/i;

/** Longest prefix of a text used to find an item's row. */
const MAX_ROW_TEXT = 60;

/**
 * Names of the link fields of an extract schema (`format: uri/url`, or
 * named url / link / href).
 *
 * @param schema Extract JSON Schema.
 * @returns Field names.
 */
export function linkFieldNames(schema: unknown): Set<string> {
    const names = new Set<string>();
    const walk = (node: unknown): void => {
        if (node === null || typeof node !== "object") {
            return;
        }
        const record = node as Record<string, unknown>;
        const properties = record.properties;
        if (properties !== null && typeof properties === "object") {
            for (const [name, property] of Object.entries(properties)) {
                const format = (property as Record<string, unknown> | null)?.format;
                if (format === "uri" || format === "url" || LINK_FIELD.test(name)) {
                    names.add(name);
                }
                walk(property);
            }
        }
        walk(record.items);
    };
    walk(schema);
    return names;
}

/**
 * The fields of an item that identify it on the page: its texts, without
 * links (they may carry a session token that changes on every read).
 *
 * @param item List item.
 * @param linkFields Link field names ({@link linkFieldNames}).
 * @returns Field name → normalised value.
 */
function identifyingFields(item: unknown, linkFields: ReadonlySet<string>): [string, string][] {
    if (item === null || typeof item !== "object") {
        return [["", normalize(String(item))]];
    }
    return Object.entries(item)
        .filter(
            ([name, value]) =>
                !linkFields.has(name) &&
                (typeof value === "string" || typeof value === "number") &&
                !/^https?:\/\//i.test(String(value)),
        )
        .map(([name, value]) => [name, normalize(String(value))] as [string, string])
        .sort(([a], [b]) => a.localeCompare(b));
}

/**
 * A stable identity of a list item across reads.
 *
 * @param item List item.
 * @param linkFields Link field names.
 * @returns Identity string.
 */
export function itemIdentity(item: unknown, linkFields: ReadonlySet<string>): string {
    return JSON.stringify(identifyingFields(item, linkFields));
}

/**
 * The texts an item's row shows (its identifying field values, cut to a
 * prefix the page likely shows unchanged).
 *
 * @param item List item.
 * @param linkFields Link field names.
 * @returns Texts (at least two characters each).
 */
export function itemTexts(item: unknown, linkFields: ReadonlySet<string>): string[] {
    if (item === null || typeof item !== "object") {
        const text = String(item).trim();
        return text.length >= 2 ? [text.slice(0, MAX_ROW_TEXT)] : [];
    }
    return Object.entries(item)
        .filter(([name]) => !linkFields.has(name))
        .flatMap(([, value]) =>
            typeof value === "string" || typeof value === "number" ? [String(value).trim()] : [],
        )
        .filter((text) => text.length >= 2 && !/^https?:\/\//i.test(text))
        .map((text) => text.replace(/\s+/g, " ").slice(0, MAX_ROW_TEXT));
}

/**
 * How a list changed while the loop body ran for its first item: `same`
 * (back at the unchanged list), `consumed` (the done item is gone, the
 * rest unchanged: e.g. only unread messages are listed) or `changed`.
 *
 * @param before Items when the loop began.
 * @param after Items now.
 * @param linkFields Link field names.
 * @returns The change.
 */
export function classifyListChange(
    before: readonly unknown[],
    after: readonly unknown[],
    linkFields: ReadonlySet<string>,
): ListChange {
    const ids = (items: readonly unknown[]) =>
        items.map((item) => itemIdentity(item, linkFields)).sort();
    const now = JSON.stringify(ids(after));
    if (now === JSON.stringify(ids(before))) {
        return "same";
    }
    if (before.length > 0 && now === JSON.stringify(ids(before.slice(1)))) {
        return "consumed";
    }
    return "changed";
}

/**
 * Lower-case, whitespace-collapsed text for comparisons.
 *
 * @param text Text.
 * @returns Normalised text.
 */
function normalize(text: string): string {
    return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/** A list's rows and where an action's element sits in a row. */
export interface RowAnchor {
    /** Selector of all rows. */
    readonly row: string;
    /** Selector of the element within its row (`:scope` = the row itself). */
    readonly inRow: string;
    readonly rowCount: number;
}

/** A list on the page: the selector of its rows, found from its entries. */
export interface ListRows {
    /** Selector of all rows. */
    readonly row: string;
    /** Elements the selector matches. */
    readonly rowCount: number;
    /** Entries found in a row of their own. */
    readonly placed: number;
    /**
     * Indexes of entries found on the page, but outside this list (e.g. the
     * newest invoice shown in a box of its own above the archive list).
     */
    readonly outside: readonly number[];
}

/** Input of the list detection program. */
interface DetectListRequest {
    /** Texts per entry ({@link itemTexts}). */
    readonly entries: readonly (readonly string[])[];
}

/** Result of the list detection program. */
type DetectListResult = ListRows | { readonly reason: string };

/** Marker of the list detection program (lets test drivers recognize it). */
export const DETECT_LIST_MARKER = "familiar-detect-list";

/** At most this many entries are looked for on the page. */
const MAX_LIST_ENTRIES = 100;

/**
 * Page program: the rows of the list that shows the given entries. Each
 * entry is placed by the text node that shows one of its texts (the
 * longest first; a text shown more than once does not place it). The
 * list is the lowest common ancestor of the placed entries — so a table
 * nested in a row does not count as the list — and its rows are the
 * children holding an entry, one entry each. Should the common ancestor
 * of all of them mix several lists, the lowest ancestor holding most of
 * the entries is taken instead. The row selector uses only the classes
 * all rows share, so state classes (unread, selected, odd/even) do not
 * matter. Self-contained.
 *
 * @param request The entries' texts.
 * @param isStable {@link isStableToken}.
 * @param candidates {@link candidateSelectors}.
 * @param describe {@link describeElement}.
 * @returns The rows, or why there are none.
 */
function pageDetectList(
    request: DetectListRequest,
    isStable: (token: string) => boolean,
    candidates: CandidateBuilder,
    describe: (element: Element) => ElementInfo,
): DetectListResult {
    const norm = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();
    const textNodes: { readonly parent: Element; readonly text: string }[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const parent = node.parentElement;
        const text = norm(node.nodeValue ?? "");
        if (
            parent !== null &&
            text.length > 0 &&
            !["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"].includes(parent.tagName)
        ) {
            textNodes.push({ parent, text });
        }
    }
    // The element showing one of the entry's texts, if exactly one does.
    const anchorOf = (texts: readonly string[]): Element | undefined => {
        const ordered = texts
            .map(norm)
            .filter((text) => text.length >= 2)
            .sort((a, b) => b.length - a.length);
        for (const text of ordered) {
            const hits = textNodes.filter((node) => node.text.includes(text));
            const parents = Array.from(new Set(hits.map((hit) => hit.parent)));
            if (parents.length === 1) {
                return parents[0];
            }
        }
        return undefined;
    };
    const anchors: Element[] = [];
    const anchorByEntry: (Element | undefined)[] = [];
    for (const texts of request.entries) {
        const anchor = anchorOf(texts);
        anchorByEntry.push(anchor);
        if (anchor !== undefined) {
            anchors.push(anchor);
        }
    }
    if (anchors.length < 2) {
        return {
            reason:
                anchors.length === 0
                    ? "none of the entries' texts was found on the page exactly once"
                    : "only one entry was found on the page; a list needs at least two to tell its rows apart",
        };
    }
    const ancestors = (element: Element): Element[] => {
        const chain: Element[] = [];
        for (let node: Element | null = element; node; node = node.parentElement) {
            chain.push(node);
        }
        return chain;
    };
    // The child of `container` that holds `element`.
    const rowIn = (container: Element, element: Element): Element | undefined => {
        let node: Element | null = element;
        while (node && node.parentElement !== container) {
            node = node.parentElement;
        }
        return node ?? undefined;
    };
    // Rows of a container: one per entry, no row with two.
    const rowsIn = (container: Element): Element[] | undefined => {
        const rows = new Set<Element>();
        for (const anchor of anchors) {
            if (!container.contains(anchor) || anchor === container) {
                continue;
            }
            const row = rowIn(container, anchor);
            if (row === undefined || rows.has(row)) {
                return undefined;
            }
            rows.add(row);
        }
        return rows.size >= 2 ? Array.from(rows) : undefined;
    };
    const common = ancestors(anchors[0] as Element).find((candidate) =>
        anchors.every((anchor) => candidate.contains(anchor)),
    );
    let container = common;
    let rows = common === undefined ? undefined : rowsIn(common);
    if (rows === undefined) {
        // Another place on the page shows an entry too: take the lowest
        // ancestor holding most entries in rows of their own.
        const needed = Math.max(2, Math.ceil(anchors.length * 0.6));
        const counts = new Map<Element, number>();
        for (const anchor of anchors) {
            for (const node of ancestors(anchor)) {
                counts.set(node, (counts.get(node) ?? 0) + 1);
            }
        }
        container = undefined;
        for (const anchor of anchors) {
            const found = ancestors(anchor).find((node) => (counts.get(node) ?? 0) >= needed);
            if (found !== undefined && (container === undefined || container.contains(found))) {
                container = found;
            }
        }
        rows = container === undefined ? undefined : rowsIn(container);
    }
    if (container === undefined || rows === undefined) {
        return {
            reason: "the entries could not be told apart: several of them sit in the same element",
        };
    }
    const first = rows[0] as Element;
    if (!rows.every((row) => row.tagName === first.tagName)) {
        return { reason: "the entries' elements differ in kind (tag), so they form no list" };
    }
    const isIdent = (value: string) => /^[A-Za-z][\w-]*$/.test(value);
    const shared = Array.from(first.classList).filter(
        (c) => isIdent(c) && isStable(c) && rows.every((row) => row.classList.contains(c)),
    );
    const own = `${first.tagName.toLowerCase()}${shared
        .slice(0, 2)
        .map((c) => `.${c}`)
        .join("")}`;
    const parentChain: ElementInfo[] = [];
    for (
        let node: Element | null = container;
        node && node !== document.body && parentChain.length < 4;
        node = node.parentElement
    ) {
        parentChain.push(describe(node));
    }
    for (const option of [...candidates(parentChain, isStable).map((p) => `${p} > ${own}`), own]) {
        let matches: Element[];
        try {
            matches = Array.from(document.querySelectorAll(option));
        } catch {
            continue;
        }
        if (
            rows.every((row) => matches.includes(row)) &&
            matches.every((match) => match.parentElement === container)
        ) {
            const outside = anchorByEntry.flatMap((anchor, index) =>
                anchor !== undefined && !container.contains(anchor) ? [index] : [],
            );
            return { row: option, rowCount: matches.length, placed: rows.length, outside };
        }
    }
    return { reason: "no selector matches exactly the rows of the list" };
}

/**
 * Find the list that shows the given entries (all of them, not only the
 * ones a loop goes through), while it is on the page.
 *
 * @param driver Browser.
 * @param entries Texts per entry ({@link itemTexts}).
 * @returns The list's rows, or why it was not found.
 */
export async function detectList(
    driver: BrowserDriver,
    entries: readonly (readonly string[])[],
): Promise<DetectListResult> {
    const program = pageProgram<DetectListRequest, DetectListResult>(
        DETECT_LIST_MARKER,
        `(${pageDetectList.toString()})(arg, ${isStableToken.toString()}, ${candidateSelectors.toString()}, ${describeElement.toString()})`,
    );
    return driver
        .evaluate(program, {
            entries: entries.slice(0, MAX_LIST_ENTRIES).filter((texts) => texts.length > 0),
        })
        .catch((error: unknown) => ({
            reason: `the page could not be read (${error instanceof Error ? error.message : String(error)})`,
        }));
}

/** Input of the row locate program. */
interface LocateRequest {
    readonly xpath: string;
    readonly row: string;
}

/** Marker of the row locate program (lets test drivers recognize it). */
export const LOCATE_ROW_MARKER = "familiar-locate-row";

/**
 * Page program: the row of a known list the target element sits in, and
 * the element's place in it. Self-contained.
 *
 * @param request Target and the rows selector.
 * @param isStable {@link isStableToken}.
 * @param candidates {@link candidateSelectors}.
 * @param describe {@link describeElement}.
 * @returns The anchor, or why there is none.
 */
function pageLocateInRow(
    request: LocateRequest,
    isStable: (token: string) => boolean,
    candidates: CandidateBuilder,
    describe: (element: Element) => ElementInfo,
): RowAnchor | { readonly reason: string } {
    const target = document.evaluate(
        request.xpath,
        document,
        null,
        XPathResult.FIRST_ORDERED_NODE_TYPE,
        null,
    ).singleNodeValue;
    if (!(target instanceof Element)) {
        return { reason: "the element is no longer on the page" };
    }
    let rows: Element[];
    try {
        rows = Array.from(document.querySelectorAll(request.row));
    } catch {
        return { reason: `the rows selector ${request.row} is invalid` };
    }
    const row = rows.find((candidate) => candidate.contains(target));
    if (row === undefined) {
        return {
            reason: `the element is in none of the ${rows.length} rows of the list (${request.row})`,
        };
    }
    if (row === target) {
        return { row: request.row, inRow: ":scope", rowCount: rows.length };
    }
    const chain: ElementInfo[] = [];
    const path: string[] = [];
    for (let node: Element | null = target; node && node !== row; node = node.parentElement) {
        if (chain.length < 4) {
            chain.push(describe(node));
        }
        let index = 1;
        for (let sibling = node.previousElementSibling; sibling; ) {
            if (sibling.tagName === node.tagName) {
                index++;
            }
            sibling = sibling.previousElementSibling;
        }
        path.unshift(`${node.tagName.toLowerCase()}:nth-of-type(${index})`);
    }
    for (const option of candidates(chain, isStable)) {
        let matches: NodeListOf<Element>;
        try {
            matches = row.querySelectorAll(option);
        } catch {
            continue;
        }
        if (matches.length === 1 && matches[0] === target) {
            return { row: request.row, inRow: option, rowCount: rows.length };
        }
    }
    return { row: request.row, inRow: `:scope > ${path.join(" > ")}`, rowCount: rows.length };
}

/**
 * Where an action's element sits in a known list, while it is still on
 * the page.
 *
 * @param driver Browser.
 * @param row Rows selector ({@link detectList}).
 * @param selector Stagehand selector of the element (`xpath=…`).
 * @returns The element's row anchor, or why there is none.
 */
export async function locateInRow(
    driver: BrowserDriver,
    row: string,
    selector: string,
): Promise<RowAnchor | { readonly reason: string }> {
    if (!selector.startsWith("xpath=") || crossesFrame(selector.slice("xpath=".length))) {
        return { reason: "the element is inside a frame" };
    }
    const program = pageProgram<LocateRequest, RowAnchor | { readonly reason: string }>(
        LOCATE_ROW_MARKER,
        `(${pageLocateInRow.toString()})(arg, ${isStableToken.toString()}, ${candidateSelectors.toString()}, ${describeElement.toString()})`,
    );
    return driver
        .evaluate(program, { xpath: selector.slice("xpath=".length), row })
        .catch((error: unknown) => ({
            reason: `the page could not be read (${error instanceof Error ? error.message : String(error)})`,
        }));
}

/** Input of the row resolve program. */
interface ResolveRequest {
    readonly row: string;
    readonly inRow: string;
    readonly texts: readonly string[];
}

/** Result of the row resolve program. */
interface ResolveResult {
    readonly rows: number;
    /** Rows with the best text match. */
    readonly matching: number;
    readonly xpath?: string;
}

/** Marker of the row resolve program (lets test drivers recognize it). */
export const RESOLVE_ROW_MARKER = "familiar-resolve-row";

/**
 * Page program: the element at `inRow` in the one row that shows the
 * item's texts best (most of them; a tie means no match). Self-contained.
 *
 * @param request Row selectors and the item's texts.
 * @param toXPath {@link absoluteXPath}.
 * @returns Match counts and the element's XPath.
 */
function pageResolveRow(
    request: ResolveRequest,
    toXPath: (element: Element) => string,
): ResolveResult {
    let rows: Element[];
    try {
        rows = Array.from(document.querySelectorAll(request.row));
    } catch {
        return { rows: 0, matching: 0 };
    }
    const norm = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();
    const texts = request.texts.map(norm).filter((text) => text.length > 0);
    const needed = Math.max(1, Math.ceil(texts.length * 0.6));
    let best = 0;
    let bestRows: Element[] = [];
    for (const row of rows) {
        const body = norm((row as HTMLElement).innerText ?? row.textContent ?? "");
        const score = texts.filter((text) => body.includes(text)).length;
        if (score > best) {
            best = score;
            bestRows = [row];
        } else if (score === best && score > 0) {
            bestRows.push(row);
        }
    }
    const match = bestRows[0];
    if (best < needed || bestRows.length !== 1 || match === undefined) {
        return { rows: rows.length, matching: best < needed ? 0 : bestRows.length };
    }
    if (request.inRow === ":scope") {
        return { rows: rows.length, matching: 1, xpath: toXPath(match) };
    }
    let inside: NodeListOf<Element>;
    try {
        inside = match.querySelectorAll(request.inRow);
    } catch {
        return { rows: rows.length, matching: 1 };
    }
    const element = inside[0];
    return inside.length === 1 && element !== undefined
        ? { rows: rows.length, matching: 1, xpath: toXPath(element) }
        : { rows: rows.length, matching: 1 };
}

/**
 * The element an action targets in the current item's row.
 *
 * @param driver Browser.
 * @param row Rows selector (the loop's `row`).
 * @param inRow The action's place in its row.
 * @param texts The item's texts.
 * @returns Stagehand selector (`xpath=…`), or a reason why there is none.
 */
export async function resolveInRow(
    driver: BrowserDriver,
    row: string,
    inRow: string,
    texts: readonly string[],
): Promise<{ readonly selector?: string; readonly reason?: string }> {
    if (texts.length === 0) {
        return { reason: "the item has no text to find its row by" };
    }
    const program = pageProgram<ResolveRequest, ResolveResult>(
        RESOLVE_ROW_MARKER,
        `(${pageResolveRow.toString()})(arg, ${absoluteXPath.toString()})`,
    );
    const result = await driver
        .evaluate(program, { row, inRow, texts })
        .catch(() => ({ rows: 0, matching: 0 }) as ResolveResult);
    if (result.xpath !== undefined) {
        return { selector: `xpath=${result.xpath}` };
    }
    return {
        reason:
            result.rows === 0
                ? `no rows match ${row}`
                : result.matching === 0
                  ? `none of ${result.rows} rows shows the item's texts`
                  : result.matching > 1
                    ? `${result.matching} rows show the item's texts`
                    : `the row has no single element at ${inRow}`,
    };
}
