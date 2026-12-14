import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { JsDialog } from "../runtime/JsDialogs.js";
import type { Action, Automation, Step } from "../store/Automation.js";
import { CONSENT_INSTRUCTION, isForbiddenConsentChoice } from "./Consent.js";
import type { BrowserDriver, CompletedDownload } from "./Driver.js";
import { itemIdentity, RESOLVE_ROW_MARKER } from "./LoopRows.js";
import {
    isEmptyList,
    itemVariables,
    type RunEvent,
    runAutomation,
    runLoopTrial,
    toArray,
} from "./Runner.js";
import { GENERATE_MARKER, RESOLVE_MARKER } from "./SelectorGenerator.js";
import type { RunVariables } from "./Variables.js";

/** Scriptable fake browser. */
class FakeDriver implements BrowserDriver {
    currentUrl = "https://example.com/";
    bodyText = "";
    occludedSelectors = new Set<string>();
    failingSelectors = new Set<string>();
    selfHealWorks = false;
    actWorks = false;
    /** act calls that fail before `actWorks` applies. */
    actFailuresLeft = 0;
    consentCandidates: Action[] = [];
    /** URL set when a selector is replayed successfully. */
    navigations = new Map<string, string>();
    replayed: { selector: string; variables: RunVariables }[] = [];
    downloads: CompletedDownload[] = [];
    extractResult: unknown = {};
    /** List rows on the page (row resolve program). */
    rows: { text: string; xpath: string }[] = [];
    /** Results of successive extract calls (the last one repeats); else extractResult. */
    extractSequence: unknown[] = [];
    readonly actInstructions: string[] = [];
    /** What a short selector resolves to (resolve program). */
    cssMatches = new Map<string, { count: number; xpath?: string }>();
    /** Dialogs a replayed selector opens. */
    dialogOpeners = new Map<string, JsDialog>();
    /** The open confirm / prompt. */
    dialog: JsDialog | undefined;
    /** URL after answering the dialog with OK. */
    dialogAcceptUrl: string | undefined;
    readonly dialogAnswers: { accept: boolean; promptText?: string }[] = [];

    async goto(url: string): Promise<void> {
        this.currentUrl = url;
    }
    async url(): Promise<string> {
        return this.currentUrl;
    }
    async evaluate<R, A>(fn: (arg: A) => R, arg: A): Promise<R> {
        const source = fn.toString();
        if (source.includes(RESOLVE_MARKER)) {
            return (this.cssMatches.get(String(arg)) ?? { count: 0 }) as R;
        }
        if (source.includes(RESOLVE_ROW_MARKER)) {
            const request = arg as { texts: string[] };
            const match = this.rows.filter((row) =>
                request.texts.every((t) => row.text.includes(t)),
            );
            return (
                match.length === 1
                    ? { rows: this.rows.length, matching: 1, xpath: match[0]?.xpath }
                    : { rows: this.rows.length, matching: match.length }
            ) as R;
        }
        if (source.includes(GENERATE_MARKER)) {
            return null as R;
        }
        if (source.includes("elementFromPoint")) {
            const occluded = this.occludedSelectors.has(`xpath=${String(arg)}`);
            return { occluded, ...(occluded ? { coveredBy: "div#consent" } : {}) } as R;
        }
        if (arg === undefined) {
            // snapshotPage: document.body.innerText
            return this.bodyText as R;
        }
        const wanted = arg as { visible?: string; absent?: string };
        return {
            hasVisible: wanted.visible === undefined || this.bodyText.includes(wanted.visible),
            hasAbsent: wanted.absent !== undefined && this.bodyText.includes(wanted.absent),
        } as R;
    }
    protected perform(action: Action, variables: RunVariables): void {
        if (this.failingSelectors.has(action.selector)) {
            throw new Error(`Could not find an element for ${action.selector}`);
        }
        this.replayed.push({ selector: action.selector, variables });
        this.dialog = this.dialogOpeners.get(action.selector) ?? this.dialog;
        const target = this.navigations.get(action.selector);
        if (target) {
            this.currentUrl = target;
        }
        if (action.selector === "xpath=/consent/reject") {
            this.occludedSelectors.clear();
        }
    }
    async replay(action: Action, variables: RunVariables) {
        if (this.occludedSelectors.has(action.selector)) {
            // Like Stagehand: the click "succeeds" but lands on the overlay.
            return { performed: [action] };
        }
        this.perform(action, variables);
        return { performed: [action] };
    }
    async replayHealing(action: Action, variables: RunVariables) {
        if (!this.selfHealWorks) {
            throw new Error("selfHeal failed");
        }
        const healed = { ...action, selector: `${action.selector}-healed` };
        this.failingSelectors.delete(healed.selector);
        this.navigations.set(healed.selector, this.navigations.get(action.selector) ?? "");
        this.perform(healed, variables);
        return { performed: [healed] };
    }
    async act(instruction: string) {
        this.actInstructions.push(instruction);
        if (this.actFailuresLeft > 0) {
            this.actFailuresLeft--;
            return { success: false, performed: [], message: "the model found nothing" };
        }
        if (!this.actWorks) {
            return { success: false, performed: [], message: "nothing found" };
        }
        const action = { selector: "xpath=/by-intent", description: instruction, method: "click" };
        this.currentUrl = "https://example.com/done";
        return { success: true, performed: [action], message: "ok" };
    }
    /** Instructions of find searches (not the consent search). */
    readonly searches: string[] = [];
    /** What successive find searches offer (the last repeats); empty = nothing. */
    searchResults: Action[][] = [];
    async observe(instruction: string): Promise<readonly Action[]> {
        if (instruction === CONSENT_INSTRUCTION) {
            return this.consentCandidates;
        }
        this.searches.push(instruction);
        return (
            (this.searchResults.length > 1 ? this.searchResults.shift() : this.searchResults[0]) ??
            []
        );
    }
    readonly extractInstructions: string[] = [];
    /** Whether each extract call asked for a screenshot. */
    readonly extractScreenshots: boolean[] = [];
    async extract(
        instruction: string,
        _schema?: Record<string, unknown>,
        options?: { screenshot?: boolean },
    ): Promise<unknown> {
        this.extractInstructions.push(instruction);
        this.extractScreenshots.push(options?.screenshot === true);
        if (this.extractSequence.length > 0) {
            return this.extractSequence.length > 1
                ? this.extractSequence.shift()
                : this.extractSequence[0];
        }
        return this.extractResult;
    }
    async screenshot(): Promise<Buffer> {
        return Buffer.alloc(0);
    }
    completedDownloads(): readonly CompletedDownload[] {
        return this.downloads;
    }
    openDialog(): JsDialog | undefined {
        return this.dialog;
    }
    async waitForDialog(): Promise<JsDialog | undefined> {
        return this.dialog;
    }
    async answerDialog(accept: boolean, promptText?: string): Promise<JsDialog> {
        const dialog = this.dialog;
        if (dialog === undefined) {
            throw new Error("no dialog is open");
        }
        this.dialog = undefined;
        this.dialogAnswers.push({ accept, ...(promptText === undefined ? {} : { promptText }) });
        if (accept && this.dialogAcceptUrl !== undefined) {
            this.currentUrl = this.dialogAcceptUrl;
        }
        return dialog;
    }
}

const CLICK: Action = {
    selector: "xpath=/html/body/a",
    description: "the link",
    method: "click",
    arguments: [],
};

/** Automation with the given steps. */
function automation(steps: Step[]): Automation {
    return {
        id: "test",
        version: 1,
        description: "",
        startUrl: "https://example.com/",
        domains: ["example.com"],
        parameters: [],
        secrets: [],
        requiresPrivileged: false,
        result: {},
        steps,
        createdAt: "",
        updatedAt: "",
        changeReason: "recorded",
    };
}

const CLICK_STEP: Step = {
    id: "s1",
    intent: "open the link",
    type: "act",
    actions: [CLICK],
    expected: { urlMatches: "/done$" },
};

/** Run with short timeouts and an event log. */
async function run(
    driver: FakeDriver,
    steps: Step[],
    hooks: Parameters<typeof runAutomation>[0]["hooks"] = {},
    timeouts: {
        branchTimeoutMs?: number;
        interventionTimeoutMs?: number;
        stopAfter?: string;
        loopItemLimit?: number;
        variables?: RunVariables;
    } = {},
) {
    const events: RunEvent[] = [];
    const outcome = await runAutomation({
        driver,
        automation: automation(steps),
        variables: timeouts.variables ?? {},
        totp: {},
        hooks: { ...hooks, onEvent: (event) => events.push(event) },
        signal: new AbortController().signal,
        outcomeTimeoutMs: 300,
        branchTimeoutMs: timeouts.branchTimeoutMs ?? 1000,
        interventionTimeoutMs: timeouts.interventionTimeoutMs ?? 2000,
        ...(timeouts.stopAfter === undefined ? {} : { stopAfter: timeouts.stopAfter }),
        ...(timeouts.loopItemLimit === undefined ? {} : { loopItemLimit: timeouts.loopItemLimit }),
    });
    return { outcome, events };
}

describe("runAutomation", () => {
    it("replays and verifies by expected outcome", async () => {
        const driver = new FakeDriver();
        driver.navigations.set(CLICK.selector, "https://example.com/done");
        const { outcome } = await run(driver, [CLICK_STEP]);
        assert.equal(outcome.ok, true);
        assert.equal(outcome.healed.size, 0);
    });

    it("does not trust act's success: a click without the outcome fails", async () => {
        const driver = new FakeDriver();
        const { outcome } = await run(driver, [CLICK_STEP]);
        assert.equal(outcome.ok, false);
        assert.equal(outcome.failure?.stepId, "s1");
    });

    it("dismisses a covering consent banner, then retries", async () => {
        const driver = new FakeDriver();
        driver.navigations.set(CLICK.selector, "https://example.com/done");
        driver.occludedSelectors.add(CLICK.selector);
        driver.consentCandidates = [
            {
                selector: "xpath=/consent/accept",
                description: "Alle akzeptieren button",
                method: "click",
            },
            {
                selector: "xpath=/consent/reject",
                description: "Nur notwendige Cookies button",
                method: "click",
            },
        ];
        const { outcome, events } = await run(driver, [CLICK_STEP]);
        assert.equal(outcome.ok, true);
        assert.ok(driver.replayed.some((r) => r.selector === "xpath=/consent/reject"));
        assert.ok(!driver.replayed.some((r) => r.selector === "xpath=/consent/accept"));
        assert.ok(events.some((e) => e.type === "consent" && e.dismissed));
    });

    it("never consents on a consent-or-pay wall", async () => {
        const driver = new FakeDriver();
        driver.occludedSelectors.add(CLICK.selector);
        driver.consentCandidates = [
            { selector: "xpath=/wall/agree", description: "Zustimmen & weiter", method: "click" },
            { selector: "xpath=/wall/pay", description: "PUR-Abo kaufen", method: "click" },
        ];
        const { outcome, events } = await run(driver, [CLICK_STEP]);
        assert.equal(outcome.ok, false);
        assert.equal(driver.replayed.length, 0);
        assert.ok(
            events.some(
                (e) => e.type === "consent" && !e.dismissed && /consent-or-pay/.test(e.detail),
            ),
        );
    });

    it("heals with selfHeal and reports the new actions", async () => {
        const driver = new FakeDriver();
        driver.failingSelectors.add(CLICK.selector);
        driver.navigations.set(CLICK.selector, "https://example.com/done");
        driver.selfHealWorks = true;
        const { outcome } = await run(driver, [CLICK_STEP]);
        assert.equal(outcome.ok, true);
        assert.equal(outcome.healed.get("s1")?.[0]?.selector, `${CLICK.selector}-healed`);
    });

    it("falls back to the intent when selfHeal fails", async () => {
        const driver = new FakeDriver();
        driver.failingSelectors.add(CLICK.selector);
        driver.actWorks = true;
        const { outcome, events } = await run(driver, [CLICK_STEP]);
        assert.equal(outcome.ok, true);
        assert.equal(outcome.healed.get("s1")?.[0]?.selector, "xpath=/by-intent");
        assert.ok(events.some((e) => e.type === "heal" && e.stage === "intent" && e.ok));
    });

    it("redoes an unchecked previous step when the next one cannot be done", async () => {
        const OPEN_MENU: Step = {
            id: "menu",
            intent: "open the menu",
            type: "act",
            actions: [{ ...CLICK, selector: "xpath=/menu" }],
        };
        const PICK: Step = {
            id: "pick",
            intent: "pick the invoices entry",
            type: "act",
            actions: [{ ...CLICK, selector: "xpath=/menu/invoices" }],
        };
        /** The menu click is swallowed on replay; only acting from its intent opens it. */
        class MenuDriver extends FakeDriver {
            override async act(instruction: string) {
                if (!instruction.startsWith("open the menu")) {
                    return { success: false, performed: [], message: "nothing found" };
                }
                this.failingSelectors.delete("xpath=/menu/invoices");
                const action = {
                    selector: "xpath=/menu-by-intent",
                    description: "menu",
                    method: "click",
                };
                return { success: true, performed: [action], message: "ok" };
            }
        }
        const driver = new MenuDriver();
        driver.failingSelectors.add("xpath=/menu/invoices");
        const { outcome, events } = await run(driver, [OPEN_MENU, PICK]);
        assert.equal(outcome.ok, true);
        assert.equal(outcome.healed.get("menu")?.[0]?.selector, "xpath=/menu-by-intent");
        assert.ok(events.some((e) => e.type === "heal" && e.stage === "previous" && e.ok));
    });

    it("does not redo a previous step that has its own check", async () => {
        const driver = new FakeDriver();
        driver.navigations.set(CLICK.selector, "https://example.com/done");
        driver.failingSelectors.add("xpath=/next");
        const { outcome, events } = await run(driver, [
            CLICK_STEP,
            {
                id: "s2",
                intent: "next",
                type: "act",
                actions: [{ ...CLICK, selector: "xpath=/next" }],
            },
        ]);
        assert.equal(outcome.ok, false);
        assert.ok(!events.some((e) => e.type === "heal" && e.stage === "previous"));
    });

    it("skips a step whose condition does not hold, without healing", async () => {
        const driver = new FakeDriver();
        driver.currentUrl = "https://example.com/dashboard";
        driver.failingSelectors.add(CLICK.selector);
        driver.actWorks = true;
        const { outcome, events } = await run(driver, [
            { ...CLICK_STEP, expected: undefined, onlyIf: { urlMatches: "/login" } },
        ]);
        assert.equal(outcome.ok, true);
        assert.equal(driver.replayed.length, 0);
        assert.ok(events.some((e) => e.type === "step-skipped" && /condition/.test(e.reason)));
        assert.ok(!events.some((e) => e.type === "heal"));
    });

    it("runs a step whose condition holds", async () => {
        const driver = new FakeDriver();
        driver.currentUrl = "https://example.com/account/login";
        driver.navigations.set(CLICK.selector, "https://example.com/done");
        const { outcome } = await run(driver, [
            { ...CLICK_STEP, onlyIf: { urlMatches: "/login" } },
        ]);
        assert.equal(outcome.ok, true);
        assert.equal(driver.replayed.length, 1);
    });

    it("skips an optional step that cannot be done", async () => {
        const driver = new FakeDriver();
        const { outcome } = await run(driver, [{ ...CLICK_STEP, optional: true }]);
        assert.equal(outcome.ok, true);
        assert.deepEqual(outcome.skipped, ["s1"]);
    });

    it("stops when the user denies an approval step, even if optional", async () => {
        const driver = new FakeDriver();
        driver.navigations.set(CLICK.selector, "https://example.com/done");
        const { outcome } = await run(driver, [{ ...CLICK_STEP, approval: true, optional: true }], {
            approve: async () => ({ allowed: false, feedback: "not today" }),
        });
        assert.equal(outcome.ok, false);
        assert.match(outcome.failure?.reason ?? "", /not today/);
        assert.equal(driver.replayed.length, 0);
    });

    it("refuses an approval step without an approval channel", async () => {
        const { outcome } = await run(new FakeDriver(), [{ ...CLICK_STEP, approval: true }]);
        assert.equal(outcome.ok, false);
        assert.match(outcome.failure?.reason ?? "", /approval/);
    });

    it("iterates an extracted list with item variables", async () => {
        const driver = new FakeDriver();
        driver.extractResult = { invoices: [{ number: "A1" }, { number: "B2" }] };
        const { outcome } = await run(driver, [
            {
                id: "list",
                intent: "read invoices",
                type: "extract",
                extract: { instruction: "invoices", schema: { type: "object" }, key: "invoices" },
            },
            {
                id: "each",
                intent: "for every invoice",
                type: "forEach",
                forEach: {
                    source: "invoices",
                    as: "invoice",
                    steps: [
                        {
                            id: "open",
                            intent: "open %invoice_number%",
                            type: "act",
                            actions: [CLICK],
                        },
                    ],
                },
            },
        ]);
        assert.equal(outcome.ok, true);
        assert.deepEqual(
            driver.replayed.map((r) => r.variables.invoice_number?.value),
            ["A1", "B2"],
        );
    });

    it("inserts parameters into extract instructions, never secrets", async () => {
        const driver = new FakeDriver();
        driver.extractResult = { invoices: [{ number: "R-1" }] };
        const outcome = await runAutomation({
            driver,
            automation: {
                ...automation([
                    {
                        id: "list",
                        intent: "read the wanted invoices",
                        type: "extract",
                        extract: {
                            instruction: "invoices for: %selection% (login %password%)",
                            schema: { type: "object" },
                            key: "invoices",
                        },
                    },
                ]),
                secrets: [
                    { variable: "password", kind: "password", secret: "browser/test/password" },
                ],
            },
            variables: {
                selection: { value: "all of 2026", description: "which invoices" },
                password: { value: "hunter2", description: "password" },
            },
            totp: {},
            hooks: {},
            signal: new AbortController().signal,
            outcomeTimeoutMs: 300,
        });
        assert.equal(outcome.ok, true);
        assert.deepEqual(driver.extractInstructions, [
            "invoices for: all of 2026 (login %password%)",
        ]);
    });

    it("collects extracts inside a loop into a list", async () => {
        const driver = new FakeDriver();
        driver.extractResult = { rows: [1, 2, 3] };
        const { outcome } = await run(driver, [
            {
                id: "list",
                intent: "rows",
                type: "extract",
                extract: { instruction: "rows", schema: { type: "object" }, key: "rows" },
            },
            {
                id: "each",
                intent: "each row",
                type: "forEach",
                forEach: {
                    source: "rows",
                    as: "row",
                    steps: [
                        {
                            id: "d",
                            intent: "detail",
                            type: "extract",
                            extract: {
                                instruction: "d",
                                schema: { type: "object" },
                                key: "details",
                            },
                        },
                    ],
                },
            },
        ]);
        assert.equal(outcome.ok, true);
        assert.equal((outcome.extracts.details as unknown[]).length, 3);
    });

    it("binds a user code for following steps", async () => {
        const driver = new FakeDriver();
        await run(
            driver,
            [
                {
                    id: "code",
                    intent: "enter the SMS code",
                    type: "userCode",
                    codeVariable: "smsCode",
                },
                {
                    id: "type",
                    intent: "type it",
                    type: "act",
                    actions: [{ ...CLICK, method: "fill", arguments: ["%smsCode%"] }],
                },
            ],
            { userCode: async () => "123456" },
        );
        assert.equal(driver.replayed[0]?.variables.smsCode?.value, "123456");
    });
});

describe("extract steps", () => {
    const READ: Step = {
        id: "s1",
        intent: "read the messages",
        type: "extract",
        extract: { instruction: "the messages", schema: { type: "object" }, key: "messages" },
    };

    it("reads an empty list once more after a pause (the page may still load it)", async () => {
        const driver = new FakeDriver();
        driver.extractSequence = [{ messages: [] }, { messages: [{ subject: "Kontoauszug" }] }];
        const { outcome, events } = await run(driver, [READ]);
        assert.equal(outcome.ok, true);
        assert.deepEqual(outcome.extracts.messages, { messages: [{ subject: "Kontoauszug" }] });
        assert.equal(driver.extractInstructions.length, 2);
        assert.deepEqual(
            events.filter((e) => e.type === "extract-retry"),
            [{ type: "extract-retry", stepId: "s1", isEmpty: false }],
        );
    });

    it("keeps a list that is still empty and does not retry a filled one", async () => {
        const empty = new FakeDriver();
        empty.extractResult = { messages: [] };
        const first = await run(empty, [READ]);
        assert.equal(first.outcome.ok, true);
        assert.equal(empty.extractInstructions.length, 2);
        const filled = new FakeDriver();
        filled.extractResult = { messages: [{ subject: "a" }], count: 0 };
        await run(filled, [READ]);
        assert.equal(filled.extractInstructions.length, 1);
    });

    it("tells empty lists apart", () => {
        assert.equal(isEmptyList([]), true);
        assert.equal(isEmptyList({ a: [], b: [] }), true);
        assert.equal(isEmptyList({ a: [], b: [1] }), false);
        assert.equal(isEmptyList({ total: 0 }), false);
        assert.equal(isEmptyList(null), false);
    });
});

describe("helpers", () => {
    it("normalises extract results to lists", () => {
        assert.deepEqual(toArray([1, 2]), [1, 2]);
        assert.deepEqual(toArray({ items: [1] }), [1]);
        assert.deepEqual(toArray({ a: [1], b: [2] }), []);
        assert.deepEqual(toArray("x"), []);
    });

    it("builds item variables", () => {
        assert.deepEqual(itemVariables("row", { id: 3, name: "x", nested: {} }), {
            row: { value: '{"id":3,"name":"x","nested":{}}' },
            row_id: { value: "3" },
            row_name: { value: "x" },
        });
    });

    it("recognises choices that would consent or buy", () => {
        assert.equal(isForbiddenConsentChoice("Alle akzeptieren"), true);
        assert.equal(isForbiddenConsentChoice("Zustimmen & weiter"), true);
        assert.equal(isForbiddenConsentChoice("PUR-Abo kaufen"), true);
        assert.equal(isForbiddenConsentChoice("Zustimmung widerrufen"), false);
        assert.equal(isForbiddenConsentChoice("Nur notwendige Cookies"), false);
        assert.equal(isForbiddenConsentChoice("Ablehnen"), false);
    });
});

const LOGIN_CLICK: Action = { ...CLICK, selector: "xpath=/login", description: "log in" };

/** A branch: log in when "Anmelden" shows, nothing to do when "Abmelden" shows. */
function loginBranch(expectedText = "Finanzübersicht"): Step {
    return {
        id: "b1",
        intent: "log in if needed",
        type: "branch",
        paths: [
            {
                id: "p1",
                when: { visibleText: "Anmelden" },
                steps: [{ id: "s2", intent: "log in", type: "act", actions: [LOGIN_CLICK] }],
            },
            { id: "p2", when: { visibleText: "Abmelden" }, steps: [] },
        ],
        expected: { visibleText: expectedText },
    };
}

describe("branch steps", () => {
    it("takes the first path whose state shows and checks the common end state", async () => {
        const driver = new FakeDriver();
        driver.bodyText = "Anmelden";
        const original = driver.replay.bind(driver);
        driver.replay = async (action, variables) => {
            driver.bodyText = "Abmelden Finanzübersicht";
            return original(action, variables);
        };
        const { outcome, events } = await run(driver, [loginBranch()]);
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.deepEqual(
            driver.replayed.map((r) => r.selector),
            ["xpath=/login"],
        );
        const taken = events.find((event) => event.type === "branch");
        assert.equal(taken?.type === "branch" && taken.pathId, "p1");
    });

    it("runs an empty path when the logged-in state shows", async () => {
        const driver = new FakeDriver();
        driver.bodyText = "Abmelden Finanzübersicht";
        const { outcome, events } = await run(driver, [loginBranch()]);
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.equal(driver.replayed.length, 0);
        const taken = events.find((event) => event.type === "branch");
        assert.equal(taken?.type === "branch" && taken.pathId, "p2");
    });

    it("waits for a state that appears late", async () => {
        const driver = new FakeDriver();
        driver.bodyText = "Lädt …";
        setTimeout(() => {
            driver.bodyText = "Abmelden Finanzübersicht";
        }, 900);
        const { outcome } = await run(driver, [loginBranch()], {}, { branchTimeoutMs: 3000 });
        assert.equal(outcome.ok, true, outcome.failure?.reason);
    });

    it("fails when no known state shows, and takes an otherwise path if there is one", async () => {
        const driver = new FakeDriver();
        driver.bodyText = "Wartungsarbeiten Finanzübersicht";
        const failed = await run(driver, [loginBranch()]);
        assert.equal(failed.outcome.ok, false);
        assert.match(failed.outcome.failure?.reason ?? "", /none of the known states/);

        const branch = loginBranch();
        const withOtherwise: Step = {
            ...branch,
            paths: [...(branch.paths ?? []), { id: "p3", steps: [] }],
        };
        const taken = await run(driver, [withOtherwise]);
        assert.equal(taken.outcome.ok, true, taken.outcome.failure?.reason);
    });

    it("fails when the path does not reach the branch's end state", async () => {
        const driver = new FakeDriver();
        driver.bodyText = "Abmelden";
        const { outcome } = await run(driver, [loginBranch("Postfach")]);
        assert.equal(outcome.ok, false);
        assert.equal(outcome.failure?.stepId, "b1");
    });

    it("persists heals of steps inside paths like any other step", async () => {
        const driver = new FakeDriver();
        driver.bodyText = "Anmelden";
        driver.failingSelectors.add("xpath=/login");
        driver.selfHealWorks = true;
        const original = driver.replayHealing.bind(driver);
        driver.replayHealing = async (action, variables) => {
            driver.bodyText = "Finanzübersicht";
            return original(action, variables);
        };
        const branch = loginBranch();
        const path = branch.paths?.[0];
        const healing: Step = {
            ...branch,
            paths: [
                {
                    ...(path as NonNullable<typeof path>),
                    steps: [
                        {
                            id: "s2",
                            intent: "log in",
                            type: "act",
                            actions: [LOGIN_CLICK],
                            expected: { visibleText: "Finanzübersicht" },
                        },
                    ],
                },
            ],
        };
        const { outcome } = await run(driver, [healing]);
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.equal(outcome.healed.get("s2")?.[0]?.selector, "xpath=/login-healed");
    });
});

/** An intervention: approve in the app, go on once the prompt is gone. */
const APPROVE_STEP: Step = {
    id: "s1",
    intent: "approve the login in the app",
    type: "intervention",
    notice: "Bitte in der App freigeben",
    until: { absentText: "Bitte freigeben" },
};

describe("intervention steps", () => {
    it("tells the user, waits until the prompt is gone and withdraws the notice", async () => {
        const driver = new FakeDriver();
        driver.bodyText = "Bitte freigeben";
        let withdrawn = false;
        const { outcome, events } = await run(driver, [APPROVE_STEP], {
            intervene: async (_step, signal) => {
                setTimeout(() => {
                    driver.bodyText = "Finanzübersicht";
                }, 400);
                await new Promise((resolve) => signal.addEventListener("abort", resolve));
                withdrawn = true;
                return { allowed: false, feedback: "withdrawn" };
            },
        });
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(withdrawn, true);
        assert.deepEqual(
            events
                .filter((e) => e.type === "intervention")
                .map((e) => e.type === "intervention" && e.status),
            ["asked", "done"],
        );
    });

    it("does not ask when the state is already there", async () => {
        const driver = new FakeDriver();
        driver.bodyText = "Finanzübersicht";
        let asked = false;
        const { outcome } = await run(driver, [APPROVE_STEP], {
            intervene: async () => {
                asked = true;
                return { allowed: true };
            },
        });
        assert.equal(outcome.ok, true);
        assert.equal(asked, false);
    });

    it("goes on once the URL changes", async () => {
        const driver = new FakeDriver();
        driver.bodyText = "Bitte freigeben";
        const { outcome } = await run(driver, [{ ...APPROVE_STEP, until: { urlChanges: true } }], {
            intervene: async () => {
                setTimeout(() => {
                    driver.currentUrl = "https://example.com/overview";
                }, 300);
                return { allowed: true };
            },
        });
        assert.equal(outcome.ok, true, outcome.failure?.reason);
    });

    it("stops the run when the user denies", async () => {
        const driver = new FakeDriver();
        driver.bodyText = "Bitte freigeben";
        const { outcome } = await run(driver, [{ ...APPROVE_STEP, optional: true }], {
            intervene: async () => ({ allowed: false, feedback: "not now" }),
        });
        assert.equal(outcome.ok, false);
        assert.match(outcome.failure?.reason ?? "", /not now/);
    });

    it("fails when the user does not finish in time or no channel exists", async () => {
        const driver = new FakeDriver();
        driver.bodyText = "Bitte freigeben";
        const late = await run(driver, [APPROVE_STEP], {
            intervene: async () => ({ allowed: true }),
        });
        assert.equal(late.outcome.ok, false);
        assert.match(late.outcome.failure?.reason ?? "", /in time/);
        const unreachable = await run(driver, [APPROVE_STEP]);
        assert.match(unreachable.outcome.failure?.reason ?? "", /no channel/);
    });
});

describe("repeat steps", () => {
    const NEXT: Action = {
        selector: "xpath=/week/next",
        description: "next week",
        method: "click",
    };

    /** A course calendar showing one week; the next-week arrow moves it on. */
    class WeekDriver extends FakeDriver {
        week = 0;
        /** The arrow does nothing (end of the bookable range). */
        isStuck = false;
        constructor() {
            super();
            this.render();
        }
        render(): void {
            this.bodyText = `Kurse Fr ${5 + 7 * this.week}.12. Yoga`;
        }
        protected override perform(action: Action, variables: RunVariables): void {
            super.perform(action, variables);
            if (action.selector.startsWith(NEXT.selector) && !this.isStuck) {
                this.week++;
                this.render();
            }
        }
    }

    const STEP: Step = {
        id: "s1",
        intent: "go to the week of the course day",
        type: "repeat",
        actions: [NEXT],
        repeat: { instruction: "click the next week arrow", maxRepeats: 5 },
        until: { visibleText: "Fr %day%" },
    };
    const day = (value: string): RunVariables => ({ day: { value } });

    it("clicks until the target with the run's parameter value shows", async () => {
        const driver = new WeekDriver();
        const { outcome, events } = await run(driver, [STEP], {}, { variables: day("19.12.") });
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.equal(driver.week, 2);
        assert.deepEqual(
            events.filter((e) => e.type === "repeat"),
            [{ type: "repeat", stepId: "s1", rounds: 2, reached: true }],
        );
    });

    it("does nothing when the target already shows", async () => {
        const driver = new WeekDriver();
        const { outcome } = await run(driver, [STEP], {}, { variables: day("5.12.") });
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.equal(driver.replayed.length, 0);
    });

    it("fails after maxRepeats actions", async () => {
        const driver = new WeekDriver();
        const step = { ...STEP, repeat: { instruction: "click next", maxRepeats: 2 } };
        const { outcome } = await run(driver, [step], {}, { variables: day("26.12.") });
        assert.equal(outcome.ok, false);
        assert.equal(driver.week, 2);
        assert.match(outcome.failure?.reason ?? "", /after 2 repeats/);
    });

    it("fails when the action no longer changes the page", async () => {
        const driver = new WeekDriver();
        driver.isStuck = true;
        const { outcome } = await run(driver, [STEP], {}, { variables: day("19.12.") });
        assert.equal(outcome.ok, false);
        assert.match(outcome.failure?.reason ?? "", /did not change/);
    });

    it("fails clearly when the target names a value the run lacks", async () => {
        const driver = new WeekDriver();
        const { outcome } = await run(driver, [STEP]);
        assert.equal(outcome.ok, false);
        assert.match(outcome.failure?.reason ?? "", /%day%.*no value/);
    });

    it("heals a lost arrow once and uses the heal for the following repeats", async () => {
        const driver = new WeekDriver();
        driver.failingSelectors.add(NEXT.selector);
        driver.selfHealWorks = true;
        const { outcome } = await run(driver, [STEP], {}, { variables: day("26.12.") });
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.equal(driver.week, 3);
        assert.deepEqual(
            outcome.healed.get("s1")?.map((action) => action.selector),
            [`${NEXT.selector}-healed`],
        );
        assert.deepEqual(
            driver.replayed.map((entry) => entry.selector),
            Array(3).fill(`${NEXT.selector}-healed`),
        );
    });
});

describe("short selectors", () => {
    const SHORT: Action = { ...CLICK, css: "li.nav-banking a.nav_messages" };
    const step: Step = { ...CLICK_STEP, actions: [SHORT] };

    it("replays the element the short selector matches now", async () => {
        const driver = new FakeDriver();
        driver.cssMatches.set(SHORT.css as string, {
            count: 1,
            xpath: "/html[1]/body[1]/nav[1]/a[2]",
        });
        driver.navigations.set("xpath=/html[1]/body[1]/nav[1]/a[2]", "https://example.com/done");
        const { outcome, events } = await run(driver, [step]);
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.deepEqual(
            driver.replayed.map((r) => r.selector),
            ["xpath=/html[1]/body[1]/nav[1]/a[2]"],
        );
        assert.equal(
            events.some((e) => e.type === "selector-fallback"),
            false,
        );
    });

    it("falls back to the recorded XPath when the short selector is not unique", async () => {
        const driver = new FakeDriver();
        driver.cssMatches.set(SHORT.css as string, { count: 3 });
        driver.navigations.set(CLICK.selector, "https://example.com/done");
        const { outcome, events } = await run(driver, [step]);
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.deepEqual(
            driver.replayed.map((r) => r.selector),
            [CLICK.selector],
        );
        assert.equal(
            events.some((e) => e.type === "selector-fallback"),
            true,
        );
    });
});

const MSG_SCHEMA = {
    type: "object",
    properties: {
        messages: {
            type: "array",
            items: {
                type: "object",
                properties: { subject: { type: "string" }, date: { type: "string" } },
            },
        },
    },
};
const LIST_STEP: Step = {
    id: "s1",
    intent: "read the messages",
    type: "extract",
    extract: { instruction: "the unread messages", schema: MSG_SCHEMA, key: "messages" },
};
/** What a search for a message offers. */
function found(selector: string, description = "message link"): Action {
    return { selector, description, method: "click" };
}

/** A loop that opens every message in its row. */
function openEach(extra: Partial<NonNullable<Step["forEach"]>> = {}): Step {
    return {
        id: "s2",
        intent: "open every message",
        type: "forEach",
        forEach: {
            source: "messages",
            as: "msg",
            row: "ul.inbox > li",
            steps: [
                {
                    id: "s3",
                    intent: "open the message",
                    type: "find",
                    find: {
                        query: "the subject link of the message %msg_subject%",
                        method: "click",
                        inRow: "a.subject",
                    },
                },
            ],
            ...extra,
        },
    };
}

/** Messages as the extract returns them. */
function messages(...subjects: string[]): { messages: { subject: string; date: string }[] } {
    return { messages: subjects.map((subject) => ({ subject, date: "08.11.2026" })) };
}

describe("loops over list rows", () => {
    it("clicks each item in its own row, found by its texts", async () => {
        const driver = new FakeDriver();
        driver.extractResult = messages("Kontoauszug", "Mitteilung");
        driver.rows = [
            { text: "Werbung 01.11.2026", xpath: "/ul/li[1]/a" },
            { text: "Mitteilung 08.11.2026", xpath: "/ul/li[2]/a" },
            { text: "Kontoauszug 08.11.2026", xpath: "/ul/li[3]/a" },
        ];
        const { outcome } = await run(driver, [LIST_STEP, openEach()]);
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.deepEqual(
            driver.replayed.map((r) => r.selector),
            ["xpath=/ul/li[3]/a", "xpath=/ul/li[2]/a"],
        );
    });

    it("searches with the entry's values when the row gives no element", async () => {
        const driver = new FakeDriver();
        driver.extractResult = messages("Kontoauszug");
        driver.searchResults = [[found("xpath=/main/a[2]")]];
        const { outcome, events } = await run(driver, [LIST_STEP, openEach()]);
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.deepEqual(
            driver.replayed.map((r) => r.selector),
            ["xpath=/main/a[2]"],
        );
        assert.match(driver.searches[0] ?? "", /%msg_subject% = "Kontoauszug"/);
        assert.ok(
            events.some(
                (e) => e.type === "find" && e.via === "search" && e.rowProblem !== undefined,
            ),
        );
        assert.equal(outcome.healed.size, 0);
    });

    it("fails a find in a loop when neither the row nor the search finds the element", async () => {
        const driver = new FakeDriver();
        driver.extractResult = messages("Kontoauszug");
        const { outcome } = await run(driver, [LIST_STEP, openEach()]);
        assert.equal(outcome.ok, false);
        assert.match(outcome.failure?.reason ?? "", /second search failed too/);
    });

    it("reads a shrinking list again after every item until none is left", async () => {
        const driver = new FakeDriver();
        driver.extractSequence = [
            messages("Eins", "Zwei", "Drei"),
            messages("Zwei", "Drei"),
            messages("Drei"),
            messages(),
        ];
        driver.rows = [
            { text: "Eins 08.11.2026", xpath: "/li[1]" },
            { text: "Zwei 08.11.2026", xpath: "/li[2]" },
            { text: "Drei 08.11.2026", xpath: "/li[3]" },
        ];
        const { outcome, events } = await run(driver, [LIST_STEP, openEach({ refresh: true })]);
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.deepEqual(
            driver.replayed.map((r) => r.selector),
            ["xpath=/li[1]", "xpath=/li[2]", "xpath=/li[3]"],
        );
        assert.equal(events.filter((e) => e.type === "loop-refresh").length, 3);
    });

    it("stops a shrinking list that keeps showing new entries", async () => {
        const driver = new FakeDriver();
        let counter = 0;
        driver.extract = async () => messages(`Neu ${counter++}`);
        driver.searchResults = [[found("xpath=/main/a")]];
        const { outcome } = await run(driver, [LIST_STEP, openEach({ refresh: true })]);
        assert.equal(outcome.ok, false);
        assert.match(outcome.failure?.reason ?? "", /endless loop/);
    });

    it("trial-runs a recorded loop for the items after the first one", async () => {
        const driver = new FakeDriver();
        driver.rows = [
            { text: "Eins 08.11.2026", xpath: "/li[1]" },
            { text: "Zwei 08.11.2026", xpath: "/li[2]" },
            { text: "Drei 08.11.2026", xpath: "/li[3]" },
        ];
        const loop = openEach();
        const list = messages("Eins", "Zwei", "Drei");
        const outcome = await runLoopTrial({
            driver,
            automation: automation([LIST_STEP, loop]),
            variables: {},
            totp: {},
            hooks: {},
            signal: new AbortController().signal,
            outcomeTimeoutMs: 300,
            step: loop,
            extracts: { messages: list },
            done: [itemIdentity(list.messages[0], new Set())],
        });
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.equal(outcome.items, 2);
        assert.deepEqual(
            driver.replayed.map((r) => r.selector),
            ["xpath=/li[2]", "xpath=/li[3]"],
        );
    });
});

describe("test runs", () => {
    it("stops after the given step, even inside a path", async () => {
        const driver = new FakeDriver();
        driver.bodyText = "Anmelden";
        const { outcome } = await run(driver, [loginBranch(), CLICK_STEP], {}, { stopAfter: "s2" });
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.equal(outcome.stoppedAfter, "s2");
        assert.deepEqual(
            driver.replayed.map((r) => r.selector),
            ["xpath=/login"],
        );
    });

    it("stops after a step that was skipped", async () => {
        const driver = new FakeDriver();
        const skipped: Step = { ...CLICK_STEP, id: "s0", onlyIf: { visibleText: "Banner" } };
        const { outcome } = await run(driver, [skipped, CLICK_STEP], {}, { stopAfter: "s0" });
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.equal(outcome.stoppedAfter, "s0");
        assert.equal(driver.replayed.length, 0);
    });

    it("fails when the branch takes a path that cannot reach the step to stop after", async () => {
        const driver = new FakeDriver();
        driver.bodyText = "Abmelden Finanzübersicht";
        const { outcome } = await run(driver, [loginBranch()], {}, { stopAfter: "s2" });
        assert.equal(outcome.ok, false);
        assert.equal(outcome.failure?.stepId, "b1");
        assert.match(outcome.failure?.reason ?? "", /path p2.*s2.*path p1/);
    });

    it("runs every loop for at most the given number of entries", async () => {
        const driver = new FakeDriver();
        driver.extractResult = messages("Kontoauszug", "Mitteilung", "Werbung");
        driver.rows = [
            { text: "Werbung 08.11.2026", xpath: "/ul/li[1]/a" },
            { text: "Mitteilung 08.11.2026", xpath: "/ul/li[2]/a" },
            { text: "Kontoauszug 08.11.2026", xpath: "/ul/li[3]/a" },
        ];
        const { outcome } = await run(driver, [LIST_STEP, openEach()], {}, { loopItemLimit: 2 });
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.deepEqual(
            driver.replayed.map((r) => r.selector),
            ["xpath=/ul/li[3]/a", "xpath=/ul/li[2]/a"],
        );
    });
});

describe("native dialogs", () => {
    const CANCEL_CLICK: Action = {
        selector: "xpath=/html/body/button",
        description: "Cancel booking",
        method: "click",
    };
    const CONFIRM: JsDialog = {
        type: "confirm",
        message: "Möchten Sie die Buchung am 16.12. wirklich stornieren?",
        url: "https://example.com/",
    };

    it("checks the dialog the action opened, then answers it as recorded", async () => {
        const driver = new FakeDriver();
        driver.dialogOpeners.set(CANCEL_CLICK.selector, CONFIRM);
        driver.dialogAcceptUrl = "https://example.com/cancelled";
        const { outcome, events } = await run(driver, [
            {
                id: "s1",
                intent: "Cancel the booking",
                type: "act",
                actions: [CANCEL_CLICK],
                expected: { dialogText: "wirklich stornieren?" },
            },
            {
                id: "s2",
                intent: "Confirm the cancellation",
                type: "dialog",
                dialog: { accept: true },
                expected: { urlMatches: "/cancelled$" },
            },
        ]);
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.deepEqual(driver.dialogAnswers, [{ accept: true }]);
        assert.ok(
            events.some((event) => event.type === "dialog" && event.isExpected && event.accepted),
        );
    });

    it("fails an action whose dialog asks something else", async () => {
        const driver = new FakeDriver();
        driver.dialogOpeners.set(CANCEL_CLICK.selector, { ...CONFIRM, message: "Delete account?" });
        const { outcome } = await run(driver, [
            {
                id: "s1",
                intent: "Cancel the booking",
                type: "act",
                actions: [CANCEL_CLICK],
                expected: { dialogText: "wirklich stornieren?" },
            },
        ]);
        assert.equal(outcome.ok, false);
        assert.match(outcome.failure?.reason ?? "", /Delete account\?/);
    });

    it("fails a dialog step when no dialog opened", async () => {
        const driver = new FakeDriver();
        const { outcome } = await run(driver, [
            { id: "s1", intent: "Confirm", type: "dialog", dialog: { accept: true } },
        ]);
        assert.equal(outcome.ok, false);
        assert.match(outcome.failure?.reason ?? "", /no dialog opened/);
    });

    it("cancels a dialog no step answers before the next step", async () => {
        const driver = new FakeDriver();
        driver.dialog = CONFIRM;
        driver.dialogAcceptUrl = "https://example.com/cancelled";
        const { outcome, events } = await run(driver, [
            {
                id: "s1",
                intent: "Go on",
                type: "goto",
                url: "https://example.com/next",
                expected: { urlMatches: "/next$" },
            },
        ]);
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.deepEqual(driver.dialogAnswers, [{ accept: false }]);
        assert.ok(events.some((event) => event.type === "dialog" && !event.isExpected));
    });
});

describe("runAutomation with an access gate", () => {
    const GATE: Step = {
        id: "s1",
        intent: "Open the page the user reached by hand",
        type: "goto",
        url: "https://example.com/account",
        expected: { urlMatches: "/account$" },
        accessGate: true,
    };

    it("fails at once as expired access when the gate's page is not reached", async () => {
        const driver = new FakeDriver();
        // The site sends the run back to its captcha page.
        driver.goto = async () => {
            driver.currentUrl = "https://example.com/captcha";
        };
        const { outcome, events } = await run(driver, [GATE, CLICK_STEP]);
        assert.equal(outcome.ok, false);
        assert.equal(outcome.failure?.stepId, "s1");
        assert.equal(outcome.failure?.accessExpired, true);
        assert.match(outcome.failure?.reason ?? "", /expired/);
        assert.ok(!events.some((e) => e.type === "heal"));
    });

    it("never heals or skips a gate, even an optional act that selfHeal could fix", async () => {
        const driver = new FakeDriver();
        driver.failingSelectors.add(CLICK.selector);
        driver.navigations.set(CLICK.selector, "https://example.com/done");
        driver.selfHealWorks = true;
        const { outcome, events } = await run(driver, [
            { ...CLICK_STEP, accessGate: true, optional: true },
        ]);
        assert.equal(outcome.ok, false);
        assert.equal(outcome.failure?.accessExpired, true);
        assert.equal(outcome.healed.size, 0);
        assert.ok(!events.some((e) => e.type === "heal" || e.type === "step-skipped"));
    });

    it("passes when the access still works, and other failures are not expired access", async () => {
        const driver = new FakeDriver();
        const passed = await run(driver, [GATE], {}, { stopAfter: "s1" });
        assert.equal(passed.outcome.ok, true);
        assert.equal(passed.outcome.stoppedAfter, "s1");

        const failed = await run(new FakeDriver(), [CLICK_STEP]);
        assert.equal(failed.outcome.failure?.accessExpired, undefined);
    });
});

describe("runAutomation with a screenshot extract", () => {
    it("asks the driver for a screenshot only for steps that want one", async () => {
        const driver = new FakeDriver();
        driver.extractResult = { total: "42" };
        const schema = { type: "object", properties: { total: { type: "string" } } };
        const { outcome } = await run(driver, [
            {
                id: "s1",
                intent: "read the chart",
                type: "extract",
                extract: {
                    instruction: "the total in the chart",
                    schema,
                    key: "chart",
                    screenshot: true,
                },
            },
            {
                id: "s2",
                intent: "read the table",
                type: "extract",
                extract: { instruction: "the total in the table", schema, key: "table" },
            },
        ]);
        assert.equal(outcome.ok, true);
        assert.deepEqual(driver.extractScreenshots, [true, false]);
    });
});

describe("find steps", () => {
    const COURSE_STEP: Step = {
        id: "s1",
        intent: "Open the course starting at %start_time%",
        type: "find",
        find: { query: "the course tile starting at %start_time%", method: "click" },
        expected: { visibleText: "Kurs um %start_time% Uhr" },
    };
    const values: RunVariables = { start_time: { value: "08:30" } };

    it("searches with the run's values and acts with the step's method", async () => {
        const driver = new FakeDriver();
        driver.searchResults = [[found("xpath=/grid/div[7]", "BASE 08:30 - 09:30")]];
        driver.navigations.set("xpath=/grid/div[7]", "https://example.com/course");
        driver.bodyText = "Kurs um 08:30 Uhr";
        const { outcome, events } = await run(driver, [COURSE_STEP], {}, { variables: values });
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.match(driver.searches[0] ?? "", /starting at %start_time%.*%start_time% = "08:30"/);
        assert.deepEqual(
            driver.replayed.map((r) => r.selector),
            ["xpath=/grid/div[7]"],
        );
        assert.ok(
            events.some(
                (e) => e.type === "find" && e.via === "search" && e.chose === "BASE 08:30 - 09:30",
            ),
        );
        assert.equal(outcome.healed.size, 0);
    });

    it("passes a query without variables as it is", async () => {
        const driver = new FakeDriver();
        driver.searchResults = [[found("xpath=/chart/tr[1]/a")]];
        const { outcome } = await run(driver, [
            {
                id: "s1",
                intent: "Open the most played song",
                type: "find",
                find: { query: "the song with the most plays", method: "click" },
            },
        ]);
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.deepEqual(driver.searches, ["the song with the most plays"]);
    });

    it("types the step's argument into the element found", async () => {
        const driver = new FakeDriver();
        const replayedActions: Action[] = [];
        const original = driver.replay.bind(driver);
        driver.replay = async (action, variables) => {
            replayedActions.push(action);
            return original(action, variables);
        };
        driver.searchResults = [[{ ...found("xpath=/form/input[3]"), method: "click" }]];
        const { outcome } = await run(
            driver,
            [
                {
                    id: "s1",
                    intent: "Enter the amount for %account%",
                    type: "find",
                    find: {
                        query: "the amount field of the account %account%",
                        method: "fill",
                        arguments: ["%amount%"],
                    },
                },
            ],
            {},
            { variables: { account: { value: "Giro" }, amount: { value: "12" } } },
        );
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.equal(replayedActions[0]?.method, "fill");
        assert.deepEqual(replayedActions[0]?.arguments, ["%amount%"]);
    });

    it("searches once more when the check fails, and fails without storing anything", async () => {
        const driver = new FakeDriver();
        driver.searchResults = [[found("xpath=/grid/div[2]", "BASE 16:30 - 17:30")]];
        driver.bodyText = "Kurs um 16:30 Uhr";
        const { outcome, events } = await run(driver, [COURSE_STEP], {}, { variables: values });
        assert.equal(outcome.ok, false);
        assert.match(outcome.failure?.reason ?? "", /Kurs um 08:30 Uhr/);
        assert.match(outcome.failure?.reason ?? "", /second search failed too/);
        assert.deepEqual(
            events.filter((e) => e.type === "find").map((e) => e.type === "find" && e.attempt),
            [1, 2],
        );
        assert.equal(outcome.healed.size, 0);
    });

    it("works on the second search when the first picked a wrong element", async () => {
        const driver = new FakeDriver();
        driver.searchResults = [[found("xpath=/grid/div[2]")], [found("xpath=/grid/div[7]")]];
        driver.replay = async (action) => {
            driver.bodyText =
                action.selector === "xpath=/grid/div[7]"
                    ? "Kurs um 08:30 Uhr"
                    : "Kurs um 16:30 Uhr";
            return { performed: [action] };
        };
        const { outcome } = await run(driver, [COURSE_STEP], {}, { variables: values });
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.equal(outcome.healed.size, 0);
    });

    it("searches again for an unchecked find when the next step fails", async () => {
        const driver = new FakeDriver();
        driver.searchResults = [[found("xpath=/grid/div[2]")], [found("xpath=/grid/div[7]")]];
        driver.navigations.set("xpath=/grid/div[7]", "https://example.com/course/7");
        const { outcome, events } = await run(
            driver,
            [
                { ...COURSE_STEP, expected: undefined },
                {
                    id: "s2",
                    intent: "Read the course",
                    type: "extract",
                    extract: { instruction: "the course", schema: { type: "object" }, key: "c" },
                    expected: { urlMatches: "/course/" },
                },
            ],
            {},
            { variables: values },
        );
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.ok(
            events.some(
                (e) => e.type === "heal" && e.stage === "previous" && e.stepId === "s1" && e.ok,
            ),
        );
        assert.equal(outcome.healed.size, 0);
    });
});
