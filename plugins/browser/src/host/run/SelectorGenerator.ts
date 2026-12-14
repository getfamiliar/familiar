import type { Action } from "../store/Automation.js";
import type { BrowserDriver } from "./Driver.js";

/**
 * Short, readable CSS selectors for recorded actions. Stagehand records
 * absolute XPaths (`/html[1]/body[1]/div[1]/…/a[1]`) that break with any
 * change above the element; a selector like `li.nav-banking a.nav_messages`
 * survives most of them. Generated right after an action resolved its
 * element: candidates from stable attributes and class names, the shortest
 * that matches exactly this element wins. The XPath stays as fallback.
 *
 * The functions that run in the page are self-contained (no imports, no
 * module constants): they are serialized with `toString()` and put
 * together into one page program, so the pure parts can be tested in node.
 */

/** What a page program learns about one element of the target's chain. */
export interface ElementInfo {
    /** Lower-case tag name. */
    readonly tag: string;
    readonly id?: string;
    readonly classes: readonly string[];
    /** Stable-looking attributes (`data-testid`, `name`, `aria-label`, `href`, …). */
    readonly attrs: Readonly<Record<string, string>>;
    /** 1-based position among siblings with the same tag. */
    readonly nthOfType: number;
}

/**
 * Whether a class name or id looks hand-written (and so likely to survive
 * the site's next deployment) rather than generated: hashes, CSS-in-JS
 * prefixes, utility classes and state classes are refused. Must stay
 * self-contained (serialized into the page).
 *
 * @param token Class name or id.
 * @returns True for names like `nav-banking`, `btn-primary`, `nav_messages`.
 */
export function isStableToken(token: string): boolean {
    if (token.length < 2 || token.length > 40) {
        return false;
    }
    if ((token.match(/\d/g) ?? []).length >= 3) {
        return false;
    }
    // Tailwind variants and arbitrary values, React ids (":r1:").
    if (/[:/[\]!@#%.()]/.test(token)) {
        return false;
    }
    if (
        /^(css|sc|jss|emotion|chakra|tw|svelte|astro|ng-tns|_ngcontent|ember|styled|makeStyles)[-_]/i.test(
            token,
        )
    ) {
        return false;
    }
    // Utility classes describe the look, not the element.
    if (
        /^-?(p|m|px|py|pt|pb|pl|pr|ps|pe|mx|my|mt|mb|ml|mr|ms|me|w|h|size|min-w|max-w|min-h|max-h|gap|gap-x|gap-y|space-x|space-y|text|bg|border|rounded|col|row|col-span|row-span|items|justify|self|place|content|font|leading|tracking|shadow|opacity|z|top|left|right|bottom|inset|overflow|cursor|transition|duration|ease|delay|order|basis|grow|shrink|fill|stroke|ring|outline|divide|line-clamp|aspect|object|translate|scale|rotate|d|col-sm|col-md|col-lg|col-xl|col-xs|mb-sm|float|align)-/.test(
            token,
        )
    ) {
        return false;
    }
    const utilityOrState = [
        "flex",
        "grid",
        "block",
        "inline",
        "inline-block",
        "inline-flex",
        "hidden",
        "relative",
        "absolute",
        "fixed",
        "sticky",
        "static",
        "container",
        "truncate",
        "underline",
        "uppercase",
        "lowercase",
        "capitalize",
        "italic",
        "visible",
        "invisible",
        "grow",
        "shrink",
        "active",
        "is-active",
        "selected",
        "is-selected",
        "current",
        "open",
        "is-open",
        "show",
        "hover",
        "focus",
        "focused",
        "disabled",
        "is-disabled",
        "collapsed",
        "expanded",
        "loading",
        "clearfix",
        "row",
        "col",
    ];
    if (utilityOrState.includes(token.toLowerCase())) {
        return false;
    }
    for (const part of token.split(/[-_]+/)) {
        if (/^[a-f0-9]{6,}$/i.test(part)) {
            return false;
        }
        if (part.length >= 5 && !/[aeiouy]/i.test(part)) {
            return false;
        }
        // Random case mixes ("kXzQpL"); camelCase has fewer switches.
        if ((part.match(/[a-z][A-Z]/g) ?? []).length >= 3) {
            return false;
        }
    }
    return true;
}

/**
 * Candidate selectors for the first element of a chain (the target, then
 * its ancestors), most specific-looking first, then by length. The page
 * keeps the first that matches exactly the target. Must stay
 * self-contained (serialized into the page).
 *
 * @param chain Target and up to three ancestors.
 * @param isStable The class / id check ({@link isStableToken}).
 * @returns Selectors to try in order.
 */
export function candidateSelectors(
    chain: readonly ElementInfo[],
    isStable: (token: string) => boolean,
): string[] {
    const isPlainValue = (value: string): boolean =>
        value.length > 0 && value.length <= 80 && !/["\\\n]/.test(value);
    const isIdent = (value: string): boolean => /^[A-Za-z][\w-]*$/.test(value);
    const own = (info: ElementInfo): string[] => {
        const parts: string[] = [];
        if (info.id && isIdent(info.id) && isStable(info.id)) {
            parts.push(`#${info.id}`);
        }
        const classes = info.classes.filter((c) => isIdent(c) && isStable(c)).slice(0, 2);
        if (classes.length > 0) {
            parts.push(`${info.tag}.${classes.join(".")}`);
            if (classes.length > 1) {
                parts.push(`${info.tag}.${classes[0]}`);
            }
        }
        return parts;
    };
    const target = chain[0];
    if (target === undefined) {
        return [];
    }
    const preferred: string[] = [];
    if (target.id && isIdent(target.id) && isStable(target.id)) {
        preferred.push(`#${target.id}`);
    }
    for (const attr of ["data-testid", "data-test", "data-qa", "data-cy", "name", "aria-label"]) {
        const value = target.attrs[attr];
        if (value !== undefined && isPlainValue(value) && (value.match(/\d/g) ?? []).length < 3) {
            preferred.push(`${target.tag}[${attr}="${value}"]`);
        }
    }
    const href = target.attrs.href;
    if (
        target.tag === "a" &&
        href !== undefined &&
        isPlainValue(href) &&
        !/[?#;]/.test(href) &&
        href.split("/").every((segment) => !/[a-f0-9]{8,}|\d{4,}/i.test(segment))
    ) {
        preferred.push(`a[href="${href}"]`);
    }
    const ownParts = own(target);
    const structural: string[] = [...ownParts];
    for (const ancestor of chain.slice(1)) {
        for (const ancestorPart of own(ancestor)) {
            for (const targetPart of [...ownParts, target.tag]) {
                structural.push(`${ancestorPart} ${targetPart}`);
            }
        }
    }
    const lastResort: string[] = [];
    for (const ancestor of chain.slice(1)) {
        for (const ancestorPart of own(ancestor)) {
            lastResort.push(`${ancestorPart} ${target.tag}:nth-of-type(${target.nthOfType})`);
        }
    }
    const byLength = (list: string[]) => [...list].sort((a, b) => a.length - b.length);
    const ordered = [...preferred, ...byLength(structural), ...byLength(lastResort)];
    return ordered.filter((selector, index) => ordered.indexOf(selector) === index);
}

/** Candidate builder's signature ({@link candidateSelectors}). */
export type CandidateBuilder = (
    chain: readonly ElementInfo[],
    isStable: (token: string) => boolean,
) => string[];

/**
 * Page helper: what the candidate builder needs to know about an element.
 * Self-contained (serialized into the page).
 *
 * @param element Element.
 * @returns Its info.
 */
export function describeElement(element: Element): ElementInfo {
    const attrs: Record<string, string> = {};
    for (const name of [
        "data-testid",
        "data-test",
        "data-qa",
        "data-cy",
        "name",
        "aria-label",
        "href",
    ]) {
        const value = element.getAttribute(name);
        if (value !== null) {
            attrs[name] = value;
        }
    }
    let nthOfType = 1;
    for (let sibling = element.previousElementSibling; sibling; ) {
        if (sibling.tagName === element.tagName) {
            nthOfType++;
        }
        sibling = sibling.previousElementSibling;
    }
    return {
        tag: element.tagName.toLowerCase(),
        ...(element.id ? { id: element.id } : {}),
        classes: Array.from(element.classList),
        attrs,
        nthOfType,
    };
}

/**
 * Page program: the shortest candidate that matches exactly the element
 * at `xpath`. Self-contained; gets its helpers as arguments.
 *
 * @param xpath Absolute XPath of the target.
 * @param isStable {@link isStableToken}.
 * @param candidates {@link candidateSelectors}.
 * @param describe {@link describeElement}.
 * @returns A selector, or null when none is unique.
 */
function pageGenerate(
    xpath: string,
    isStable: (token: string) => boolean,
    candidates: CandidateBuilder,
    describe: (element: Element) => ElementInfo,
): string | null {
    const target = document.evaluate(
        xpath,
        document,
        null,
        XPathResult.FIRST_ORDERED_NODE_TYPE,
        null,
    ).singleNodeValue;
    if (!(target instanceof Element)) {
        return null;
    }
    const chain: ElementInfo[] = [];
    for (
        let element: Element | null = target;
        element && element !== document.body && chain.length < 4;
        element = element.parentElement
    ) {
        chain.push(describe(element));
    }
    for (const selector of candidates(chain, isStable)) {
        let matches: NodeListOf<Element>;
        try {
            matches = document.querySelectorAll(selector);
        } catch {
            continue;
        }
        if (matches.length === 1 && matches[0] === target) {
            return selector;
        }
    }
    return null;
}

/**
 * Page helper: the absolute XPath of an element in Stagehand's form
 * (`/html[1]/body[1]/…`). Self-contained (serialized into the page).
 *
 * @param element Element.
 * @returns XPath.
 */
export function absoluteXPath(element: Element): string {
    const segments: string[] = [];
    for (let node: Element | null = element; node; node = node.parentElement) {
        let index = 1;
        for (let sibling = node.previousElementSibling; sibling; ) {
            if (sibling.tagName === node.tagName) {
                index++;
            }
            sibling = sibling.previousElementSibling;
        }
        segments.unshift(`${node.tagName.toLowerCase()}[${index}]`);
    }
    return `/${segments.join("/")}`;
}

/**
 * Page program: the absolute XPath of the one element a CSS selector
 * matches, in Stagehand's form (`/html[1]/body[1]/…`).
 *
 * @param selector CSS selector.
 * @param toXPath {@link absoluteXPath}.
 * @returns XPath and how many elements matched.
 */
function pageResolve(
    selector: string,
    toXPath: (element: Element) => string,
): { count: number; xpath?: string } {
    let matches: NodeListOf<Element>;
    try {
        matches = document.querySelectorAll(selector);
    } catch {
        return { count: 0 };
    }
    const element = matches[0];
    if (matches.length !== 1 || element === undefined) {
        return { count: matches.length };
    }
    return { count: 1, xpath: toXPath(element) };
}

/** Marker in the page programs' source (lets test drivers recognize them). */
export const GENERATE_MARKER = "familiar-short-selector";
/** Marker of the resolve program. */
export const RESOLVE_MARKER = "familiar-resolve-selector";

/**
 * Build a page program from self-contained functions.
 *
 * @param marker Marker comment.
 * @param body Body calling the functions with `arg`.
 * @returns Function for `driver.evaluate`.
 */
export function pageProgram<A, R>(marker: string, body: string): (arg: A) => R {
    // `__name`: esbuild (tsx: tests, e2e) wraps named inner functions with it.
    return new Function("arg", `/* ${marker} */ const __name = (fn) => fn; return ${body};`) as (
        arg: A,
    ) => R;
}

/**
 * Whether an XPath crosses into an iframe (selectors there stay XPaths).
 *
 * @param xpath XPath.
 * @returns True for frame hops.
 */
export function crossesFrame(xpath: string): boolean {
    return /\/iframe\[\d+\]/i.test(xpath) || xpath.includes(">>");
}

/**
 * The shortest unique selector of the element an action targets.
 *
 * @param driver Browser.
 * @param selector Stagehand selector (`xpath=…`).
 * @returns CSS selector, or undefined when none is unique or the target is in a frame.
 */
export async function shortSelector(
    driver: BrowserDriver,
    selector: string,
): Promise<string | undefined> {
    if (!selector.startsWith("xpath=")) {
        return undefined;
    }
    const xpath = selector.slice("xpath=".length);
    if (crossesFrame(xpath)) {
        return undefined;
    }
    const program = pageProgram<string, string | null>(
        GENERATE_MARKER,
        `(${pageGenerate.toString()})(arg, ${isStableToken.toString()}, ${candidateSelectors.toString()}, ${describeElement.toString()})`,
    );
    const found = await driver.evaluate(program, xpath);
    return typeof found === "string" ? found : undefined;
}

/**
 * Add short selectors (`css`) to actions that target an element. Failures
 * only cost the short selector: the XPath keeps working.
 *
 * @param driver Browser (on the page the actions ran on).
 * @param actions Performed actions.
 * @returns Copies with `css` where one was found.
 */
export async function withShortSelectors(
    driver: BrowserDriver,
    actions: readonly Action[],
): Promise<Action[]> {
    const out: Action[] = [];
    for (const action of actions) {
        const css = await shortSelector(driver, action.selector).catch(() => undefined);
        out.push(css === undefined ? action : { ...action, css });
    }
    return out;
}

/**
 * Resolve an action's short selector on the current page.
 *
 * @param driver Browser.
 * @param css CSS selector.
 * @returns Stagehand selector (`xpath=…`) of the one match, or undefined when 0 or several match.
 */
export async function resolveShortSelector(
    driver: BrowserDriver,
    css: string,
): Promise<string | undefined> {
    const program = pageProgram<string, { count: number; xpath?: string }>(
        RESOLVE_MARKER,
        `(${pageResolve.toString()})(arg, ${absoluteXPath.toString()})`,
    );
    const result = await driver.evaluate(program, css).catch(() => ({ count: 0 }));
    return result.count === 1 && "xpath" in result && result.xpath
        ? `xpath=${result.xpath}`
        : undefined;
}
