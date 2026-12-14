import type { Action } from "../store/Automation.js";
import type { BrowserDriver } from "./Driver.js";

/** What the observe call looks for. */
export const CONSENT_INSTRUCTION =
    "buttons in a cookie or privacy consent banner or dialog that reject optional cookies, save only the necessary cookies, or close the dialog without consenting";

/**
 * Button descriptions the fallback must never click: consenting, or the
 * paid alternative of a consent-or-pay wall. Deterministic guard on top of
 * the model's choice — that decision belongs to the user (made once while
 * recording; the persistent profile keeps it).
 */
const FORBIDDEN_CHOICE =
    /(alle akzeptieren|akzeptieren|\bzustimmen\b|einverstanden|annehmen|accept|agree|allow all|alle erlauben|pur-?abo|abonnieren|abo abschlie|subscribe|kaufen|buy|bestellen|jetzt sichern)/i;

/** Outcome of {@link dismissConsentBanner}. */
export interface ConsentDismissal {
    readonly dismissed: boolean;
    readonly action?: Action;
    readonly reason: string;
}

/**
 * Try to close a consent banner by rejecting optional cookies. Never
 * consents: candidates whose description reads like "accept" / "agree" /
 * a paid option are dropped; if nothing else is offered (consent-or-pay
 * wall), it gives up and says so.
 *
 * @param driver Browser.
 * @returns Whether a banner action was clicked.
 */
export async function dismissConsentBanner(driver: BrowserDriver): Promise<ConsentDismissal> {
    let candidates: readonly Action[];
    try {
        candidates = await driver.observe(CONSENT_INSTRUCTION);
    } catch (error) {
        return {
            dismissed: false,
            reason: `observe failed: ${error instanceof Error ? error.message : String(error)}`,
        };
    }
    const allowed = candidates.filter((candidate) => !FORBIDDEN_CHOICE.test(candidate.description));
    const choice = allowed[0];
    if (choice === undefined) {
        return {
            dismissed: false,
            reason:
                candidates.length === 0
                    ? "no consent banner found"
                    : "the banner only offers consenting or paying (consent-or-pay wall) — the user has to decide this once while recording",
        };
    }
    try {
        await driver.replay(choice, {});
        return { dismissed: true, action: choice, reason: choice.description };
    } catch (error) {
        return {
            dismissed: false,
            reason: `click failed: ${error instanceof Error ? error.message : String(error)}`,
        };
    }
}

/**
 * Whether a button description would consent or buy (exported for tests).
 *
 * @param description Action description.
 * @returns true when the fallback must not click it.
 */
export function isForbiddenConsentChoice(description: string): boolean {
    return FORBIDDEN_CHOICE.test(description);
}
