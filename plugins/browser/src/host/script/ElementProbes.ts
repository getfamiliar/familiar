import type { BrowserDriver } from "../run/Driver.js";
import { crossesFrame, pageProgram } from "../run/SelectorGenerator.js";

/** Marker of the element text program. */
export const ELEMENT_TEXT_MARKER = "familiar-element-text";

/**
 * The visible text of the element a selector points at, shortened — so
 * the recorder can see what a search chose.
 *
 * @param driver Browser.
 * @param selector Stagehand selector (`xpath=…`).
 * @returns Text (at most 200 characters), or undefined when it cannot be read.
 */
export async function elementText(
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
        ELEMENT_TEXT_MARKER,
        `((xpath) => {
            const node = document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
            if (!(node instanceof HTMLElement)) return null;
            return (node.innerText || node.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 200);
        })(arg)`,
    );
    const text = await driver.evaluate(program, xpath).catch(() => null);
    return typeof text === "string" && text.length > 0 ? text : undefined;
}

/** Marker of the look-alike program. */
export const LOOK_ALIKE_MARKER = "familiar-look-alikes";

/** Elements elsewhere on the page that show the same values as the chosen one. */
export interface LookAlikes {
    /** The values the chosen element shows itself. */
    readonly shown: readonly string[];
    /** How many other elements of the same place in the page show them all too. */
    readonly count: number;
    /** Text of the first few of them. */
    readonly texts: readonly string[];
}

/**
 * Other elements on the page that show every value the chosen element
 * shows — the course tile at 08:30 on the other days of a week view. The
 * holders of the values are the lowest visible elements whose text has
 * them all; each holder outside the chosen element is lifted as many
 * levels as the holder inside it lies below the chosen element, so the
 * texts compare like with like (tile with tile).
 *
 * @param driver Browser.
 * @param selector Stagehand selector (`xpath=…`) of the chosen element.
 * @param values Values of the query's variables (non-secret).
 * @returns The look-alikes, or undefined when the element shows none of the values or cannot be read.
 */
export async function lookAlikes(
    driver: BrowserDriver,
    selector: string,
    values: readonly string[],
): Promise<LookAlikes | undefined> {
    const wanted = values.map((value) => value.trim()).filter((value) => value.length > 0);
    if (!selector.startsWith("xpath=") || wanted.length === 0) {
        return undefined;
    }
    const xpath = selector.slice("xpath=".length);
    if (crossesFrame(xpath)) {
        return undefined;
    }
    const program = pageProgram<{ xpath: string; values: string[] }, LookAlikes | null>(
        LOOK_ALIKE_MARKER,
        `((arg) => {
            const flat = (text) => (text || "").replace(/\\s+/g, " ").trim();
            const chosen = document.evaluate(arg.xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
            if (!(chosen instanceof HTMLElement)) return null;
            const shown = arg.values.filter((value) => flat(chosen.innerText).includes(value));
            if (shown.length === 0) return null;
            const hasAll = (element) => {
                const text = flat(element.textContent);
                return shown.every((value) => text.includes(value));
            };
            const isVisible = (element) =>
                !element.closest("select, option, datalist, script, style, template, noscript") &&
                (typeof element.checkVisibility !== "function" || element.checkVisibility());
            const holders = Array.from(document.body.querySelectorAll("*")).filter(
                (element) =>
                    hasAll(element) &&
                    !Array.from(element.children).some(hasAll) &&
                    isVisible(element) &&
                    shown.every((value) => flat(element.innerText).includes(value)),
            );
            const inner = holders.find((holder) => chosen.contains(holder));
            if (inner === undefined) return null;
            let depth = 0;
            for (let node = inner; node !== chosen; node = node.parentElement) depth += 1;
            const others = [];
            for (const holder of holders) {
                if (chosen.contains(holder)) continue;
                let container = holder;
                for (let step = 0; step < depth && container.parentElement; step += 1) {
                    container = container.parentElement;
                }
                if (container.contains(chosen) || others.includes(container)) continue;
                others.push(container);
            }
            return {
                shown,
                count: others.length,
                texts: others.slice(0, 5).map((element) => flat(element.innerText).slice(0, 120)),
            };
        })(arg)`,
    );
    const result = await driver.evaluate(program, { xpath, values: wanted }).catch(() => null);
    return result ?? undefined;
}
