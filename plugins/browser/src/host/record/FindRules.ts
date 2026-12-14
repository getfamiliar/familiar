import type { BrowserDriver } from "../run/Driver.js";
import { crossesFrame, pageProgram } from "../run/SelectorGenerator.js";
import { type RunVariables, referencedVariables } from "../run/Variables.js";

/**
 * Why an `act` instruction cannot be recorded as act: it names a
 * `%variable%` that does not end up in the action's arguments. Then the
 * variable could only pick *which* element to act on — and act replays
 * the one element it recorded, whatever the value. That is a find.
 * Variables typed or chosen as arguments ("type %date% into the date
 * field") are fine.
 *
 * @param instruction The act instruction.
 * @param observedArguments Arguments of the action Stagehand chose.
 * @param variables Non-secret variables in scope (name → value).
 * @returns The refusal, or undefined when act fits.
 */
export function actVariableProblem(
    instruction: string,
    observedArguments: readonly string[],
    variables: RunVariables,
): string | undefined {
    const selecting = referencedVariables(instruction).filter((name) => {
        const value = variables[name]?.value;
        if (value === undefined) {
            return false;
        }
        return !observedArguments.some(
            (argument) => argument.includes(`%${name}%`) || (value !== "" && argument === value),
        );
    });
    if (selecting.length === 0) {
        return undefined;
    }
    const names = selecting.map((name) => `%${name}%`).join(", ");
    return `Not done: the instruction names ${names}, but not as text to type or an option to choose — so the value would pick which element to act on, and act always replays the one element it recorded (next run: the same element, whatever the value). Use find with query = what tells the element apart, naming ${names}, and method = what to do with it. If the element is the same in every run, leave ${names} out of the instruction.`;
}

/**
 * A hint when a find query spells out a value a variable holds ("16:30"
 * instead of %start_time%): every run would then search for that value.
 *
 * @param query The find query.
 * @param variables Non-secret variables in scope (name → value).
 * @returns The hint, or undefined.
 */
export function literalValueHint(query: string, variables: RunVariables): string | undefined {
    const named = new Set(referencedVariables(query));
    const literal = Object.entries(variables)
        .map(([name, variable]) => [name, variable.value.trim()] as const)
        .filter(
            ([name, value]) =>
                !named.has(name) &&
                value.length >= 3 &&
                !/^(true|false|null)$/i.test(value) &&
                query.includes(value),
        );
    if (literal.length === 0) {
        return undefined;
    }
    const pairs = literal.map(([name, value]) => `%${name}% instead of "${value}"`).join(", ");
    return `The query spells out values: did you mean ${pairs}? As written, every run searches for exactly these values. If so, fix the step's query with edit_steps.`;
}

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

/**
 * What the recorder hears about look-alikes of a find's chosen element:
 * a refusal when the element shows every value the query names (so the
 * query cannot tell it from the others), else a note that the choice
 * rests on values the element does not show.
 *
 * @param query The find query as written (with `%variables%`).
 * @param values Non-secret variables in scope (name → value).
 * @param alikes The look-alikes found on the page.
 * @returns The refusal or note, or undefined when the element is the only one.
 */
export function lookAlikeProblem(
    query: string,
    values: RunVariables,
    alikes: LookAlikes | undefined,
): { readonly refuse: boolean; readonly message: string } | undefined {
    if (alikes === undefined || alikes.count === 0) {
        return undefined;
    }
    const named = referencedVariables(query).filter((name) => values[name] !== undefined);
    const isShown = (name: string): boolean =>
        alikes.shown.includes((values[name]?.value ?? "").trim());
    const unshown = named.filter((name) => !isShown(name));
    const shownNames = named.filter(isShown);
    const others = `${alikes.count} other element${alikes.count === 1 ? "" : "s"} like the chosen one show${alikes.count === 1 ? "s" : ""} ${alikes.shown.map((value) => `"${value}"`).join(", ")} too: ${alikes.texts.map((text) => `"${text}"`).join("; ")}${alikes.count > alikes.texts.length ? "; …" : ""}.`;
    if (unshown.length === 0) {
        return {
            refuse: true,
            message: `Not done: the query does not single out one element. ${others} ${shownNames.map((name) => `%${name}%`).join(", ")} alone cannot tell them apart, so a run would take any of them. Name in the query what marks the right one (often another value of the run as a parameter, e.g. the day for a time in a week view), or go to a page where the values are unique (e.g. a view of that one day by URL).`,
        };
    }
    return {
        refuse: false,
        message: `${others} The choice between them rests on ${unshown.map((name) => `%${name}%`).join(", ")}, which the element itself does not show — check that the search picked the right one (it went by the page's layout), and give the step a check that names that value if the page afterwards shows it.`,
    };
}
