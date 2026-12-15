import {
    type ExpectedOutcome,
    normalizeUrlPattern,
    type WaitCondition,
} from "../store/Automation.js";
import type { BrowserDriver } from "./Driver.js";

/** Result of an expected-outcome check. */
export interface OutcomeCheck {
    readonly held: boolean;
    /** What did not hold (for logs and heal prompts). */
    readonly failures: readonly string[];
    readonly afterMs: number;
}

/** Anything {@link waitForOutcome} can check. */
export type PageExpectation = ExpectedOutcome & Pick<WaitCondition, "urlChanges">;

/** Options of {@link waitForOutcome}. */
export interface OutcomeOptions {
    /** URL `urlChanges` compares with (the one the step started on). */
    readonly referenceUrl?: string;
    /** Stop polling early (reported as not held). */
    readonly shouldStop?: () => boolean;
}

/** Methods that click and therefore can be swallowed by an overlay. */
const CLICK_METHODS = new Set(["click", "doubleClick", "dblclick", "tap", "check", "uncheck"]);

/**
 * Check an expectation once.
 *
 * @param driver Browser.
 * @param expected Expectation.
 * @param downloadsBefore Completed downloads before the step.
 * @param referenceUrl URL `urlChanges` compares with.
 * @returns Failed conditions (empty when everything holds).
 */
async function failedConditions(
    driver: BrowserDriver,
    expected: PageExpectation,
    downloadsBefore: number,
    referenceUrl: string | undefined,
): Promise<string[]> {
    const failures: string[] = [];
    if (expected.dialogText !== undefined) {
        // While the dialog is open the page cannot be read: it is the whole check.
        const dialog = driver.openDialog();
        const wanted = expected.dialogText.replace(/\s+/g, " ");
        if (dialog === undefined) {
            failures.push(`no dialog asking "${expected.dialogText}" is open`);
        } else if (!dialog.message.replace(/\s+/g, " ").includes(wanted)) {
            failures.push(`the open dialog asks "${dialog.message}", not "${expected.dialogText}"`);
        }
        if (expected.downloads !== undefined) {
            const got = driver.completedDownloads().length - downloadsBefore;
            if (got < expected.downloads) {
                failures.push(`${got} of ${expected.downloads} expected downloads completed`);
            }
        }
        return failures;
    }
    if (expected.urlMatches !== undefined || expected.urlChanges) {
        const url = await driver.url();
        if (
            expected.urlMatches !== undefined &&
            !new RegExp(normalizeUrlPattern(expected.urlMatches)).test(url)
        ) {
            failures.push(`URL ${url} does not match /${expected.urlMatches}/`);
        }
        if (expected.urlChanges && (referenceUrl === undefined || url === referenceUrl)) {
            failures.push(`URL is still ${url}`);
        }
    }
    if (expected.visibleText !== undefined || expected.absentText !== undefined) {
        const texts = await driver.evaluate(
            (wanted: { visible?: string; absent?: string }) => {
                const body = (document.body?.innerText ?? "").replace(/\s+/g, " ");
                return {
                    hasVisible: wanted.visible === undefined || body.includes(wanted.visible),
                    hasAbsent: wanted.absent !== undefined && body.includes(wanted.absent),
                };
            },
            {
                ...(expected.visibleText === undefined
                    ? {}
                    : { visible: expected.visibleText.replace(/\s+/g, " ") }),
                ...(expected.absentText === undefined
                    ? {}
                    : { absent: expected.absentText.replace(/\s+/g, " ") }),
            },
        );
        if (!texts.hasVisible) {
            failures.push(`text "${expected.visibleText}" is not visible`);
        }
        if (texts.hasAbsent) {
            failures.push(`text "${expected.absentText}" is still visible`);
        }
    }
    if (expected.downloads !== undefined) {
        const got = driver.completedDownloads().length - downloadsBefore;
        if (got < expected.downloads) {
            failures.push(`${got} of ${expected.downloads} expected downloads completed`);
        }
    }
    return failures;
}

/**
 * Poll an expectation until it holds or the timeout passes. Replayed
 * actions skip Stagehand's DOM-settle wait, and `act` reports success for
 * clicks an overlay swallowed — so this check is the step's real verdict.
 *
 * @param driver Browser.
 * @param expected Expectation (no expectation → holds at once).
 * @param downloadsBefore Completed downloads before the step.
 * @param timeoutMs Give up after this long.
 * @param options Reference URL for `urlChanges`, early stop.
 * @returns The verdict.
 */
export async function waitForOutcome(
    driver: BrowserDriver,
    expected: PageExpectation | undefined,
    downloadsBefore: number,
    timeoutMs = 10_000,
    options: OutcomeOptions = {},
): Promise<OutcomeCheck> {
    const started = Date.now();
    if (expected === undefined || Object.keys(expected).length === 0) {
        return { held: true, failures: [], afterMs: 0 };
    }
    let failures: string[] = [];
    for (;;) {
        failures = await failedConditions(
            driver,
            expected,
            downloadsBefore,
            options.referenceUrl,
        ).catch((error: unknown) => [
            `check failed: ${error instanceof Error ? error.message : String(error)}`,
        ]);
        if (failures.length === 0) {
            return { held: true, failures, afterMs: Date.now() - started };
        }
        if (Date.now() - started >= timeoutMs || options.shouldStop?.() === true) {
            return { held: false, failures, afterMs: Date.now() - started };
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
}

/** Result of {@link checkOcclusion}. */
export interface OcclusionCheck {
    /** The click point is covered by another element. */
    readonly occluded: boolean;
    /** Short description of what covers it. */
    readonly coveredBy?: string;
    /**
     * Visible text of the popup or layer that covers it (a modal saying
     * "Not enough credit … OK"), clipped; absent when it shows none.
     */
    readonly coveredText?: string;
}

/**
 * Deterministic pre-click test: scroll the target into view and check
 * that `elementFromPoint` at its centre is the target (or inside it).
 * Stagehand clicks with real mouse events at that point, so a consent
 * layer there would receive the click while `act` still reports success.
 * Selectors that cross an iframe are not checked (reported as clear).
 *
 * @param driver Browser.
 * @param selector Stagehand selector (`xpath=…`).
 * @param method Action method.
 * @returns Whether the target is covered.
 */
export async function checkOcclusion(
    driver: BrowserDriver,
    selector: string,
    method: string | undefined,
): Promise<OcclusionCheck> {
    if (method === undefined || !CLICK_METHODS.has(method) || !selector.startsWith("xpath=")) {
        return { occluded: false };
    }
    const xpath = selector.slice("xpath=".length);
    if (/\/iframe\[\d+\]\/html/i.test(xpath)) {
        return { occluded: false };
    }
    try {
        return await driver.evaluate((path: string) => {
            const target = document.evaluate(
                path,
                document,
                null,
                XPathResult.FIRST_ORDERED_NODE_TYPE,
                null,
            ).singleNodeValue as Element | null;
            if (target === null) {
                return { occluded: false };
            }
            target.scrollIntoView({ block: "center", inline: "center" });
            const rect = target.getBoundingClientRect();
            const x = Math.min(Math.max(rect.left + rect.width / 2, 0), window.innerWidth - 1);
            const y = Math.min(Math.max(rect.top + rect.height / 2, 0), window.innerHeight - 1);
            const hit = document.elementFromPoint(x, y);
            if (hit === null || hit === target || target.contains(hit) || hit.contains(target)) {
                return { occluded: false };
            }
            // A styled checkbox or radio: the visible box (a span in the same
            // label) lies over the hidden input — clicking it reaches the input.
            const ownLabels = [
                ...("labels" in target && target.labels
                    ? Array.from(target.labels as NodeListOf<HTMLLabelElement>)
                    : []),
                ...(target.closest("label") ? [target.closest("label") as HTMLLabelElement] : []),
            ];
            const hitLabel = hit.closest("label");
            if (
                ownLabels.some((label) => label.contains(hit)) ||
                (hitLabel !== null && hitLabel.control === target)
            ) {
                return { occluded: false };
            }
            // Or the visible box is a textless sibling next to the hidden
            // input (`<input><span class="checkbox"></span><label>…`): it
            // sits in the input's own wrapper and is no control of its own.
            const isToggle =
                target instanceof HTMLInputElement &&
                (target.type === "checkbox" || target.type === "radio");
            const hitText = hit instanceof HTMLElement ? hit.innerText.trim() : "";
            const isHitControl =
                hit.closest(
                    'a, button, input, select, textarea, [role="button"], [role="link"]',
                ) !== null;
            if (isToggle && hitText === "" && !isHitControl) {
                const wrapper = target.parentElement;
                if (
                    wrapper !== null &&
                    (wrapper.contains(hit) || wrapper.parentElement?.contains(hit) === true)
                ) {
                    return { occluded: false };
                }
            }
            const label = `${hit.tagName.toLowerCase()}${hit.id ? `#${hit.id}` : ""}${
                typeof hit.className === "string" && hit.className
                    ? `.${hit.className.split(/\s+/)[0]}`
                    : ""
            }`;
            // The text of what covers it: the covering element's own, else
            // that of the fixed layer or dialog around it, else (a textless
            // backdrop) that of an open dialog elsewhere on the page.
            let coveredText = (hit instanceof HTMLElement ? hit.innerText : "")
                .replace(/\s+/g, " ")
                .trim();
            // A layer that also holds the target is the target's own (the
            // login box around a field), not what covers it: the walk stops there.
            for (
                let node: Element | null = hit.parentElement;
                node !== null &&
                node !== document.body &&
                coveredText === "" &&
                !node.contains(target);
                node = node.parentElement
            ) {
                if (
                    getComputedStyle(node).position === "fixed" ||
                    node.getAttribute("role") === "dialog" ||
                    node.getAttribute("aria-modal") === "true"
                ) {
                    coveredText = (node instanceof HTMLElement ? node.innerText : "")
                        .replace(/\s+/g, " ")
                        .trim();
                }
            }
            if (coveredText === "") {
                for (const dialog of Array.from(
                    document.querySelectorAll(
                        '[role="dialog"], [aria-modal="true"], dialog[open], .modal, .bootbox',
                    ),
                )) {
                    const box = dialog.getBoundingClientRect();
                    const text = (dialog instanceof HTMLElement ? dialog.innerText : "")
                        .replace(/\s+/g, " ")
                        .trim();
                    if (
                        box.width > 0 &&
                        box.height > 0 &&
                        text !== "" &&
                        !dialog.contains(target)
                    ) {
                        coveredText = text;
                        break;
                    }
                }
            }
            return {
                occluded: true,
                coveredBy: label,
                ...(coveredText === ""
                    ? {}
                    : {
                          coveredText:
                              coveredText.length > 160
                                  ? `${coveredText.slice(0, 160)}…`
                                  : coveredText,
                      }),
            };
        }, xpath);
    } catch {
        return { occluded: false };
    }
}
