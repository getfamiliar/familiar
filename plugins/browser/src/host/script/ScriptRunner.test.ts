import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { CONSENT_INSTRUCTION } from "../run/Consent.js";
import type { BrowserDriver, CompletedDownload } from "../run/Driver.js";
import { GENERATE_MARKER, RESOLVE_MARKER } from "../run/SelectorGenerator.js";
import type { RunVariables } from "../run/Variables.js";
import type { JsDialog } from "../runtime/JsDialogs.js";
import type { Action, CachedElement } from "../store/Automation.js";
import { ELEMENT_TEXT_MARKER, LOOK_ALIKE_MARKER } from "./ElementProbes.js";
import { LANGUAGE_API } from "./ScriptApi.js";
import { checkScript } from "./ScriptLanguage.js";
import { runScript, type ScriptEvent, type ScriptRunInput, urlPattern } from "./ScriptRunner.js";

/** An element of the fake page. */
interface FakeElement {
    /** Its label (element text program). */
    label?: string;
    /** URL after a click. */
    navigatesTo?: string;
    /** Body text after a click. */
    showsAfter?: string;
    /** A click downloads a file. */
    downloads?: boolean;
    /** Replay fails (element gone). */
    isGone?: boolean;
}

/** A page with elements by selector and search answers by query. */
class FakePage implements BrowserDriver {
    currentUrl = "https://shop.example/";
    bodyText = "";
    readonly elements = new Map<string, FakeElement>();
    /** Query → selectors the search offers (first is taken). */
    readonly searches = new Map<string, string[]>();
    readonly searched: string[] = [];
    readonly replayed: {
        selector: string;
        method?: string;
        arguments?: readonly string[];
        variables: RunVariables;
    }[] = [];
    readonly downloads: CompletedDownload[] = [];
    dialog: JsDialog | undefined;

    async goto(url: string): Promise<void> {
        this.currentUrl = url;
    }
    async url(): Promise<string> {
        return this.currentUrl;
    }
    async evaluate<R, A>(fn: (arg: A) => R, arg: A): Promise<R> {
        const source = fn.toString();
        if (
            source.includes(RESOLVE_MARKER) ||
            source.includes(GENERATE_MARKER) ||
            source.includes(LOOK_ALIKE_MARKER)
        ) {
            return (source.includes(RESOLVE_MARKER) ? { count: 0 } : null) as R;
        }
        if (source.includes(ELEMENT_TEXT_MARKER)) {
            return (this.elements.get(`xpath=${String(arg)}`)?.label ?? null) as R;
        }
        if (source.includes("elementFromPoint")) {
            return { occluded: false } as R;
        }
        if (arg === undefined) {
            return this.bodyText as R;
        }
        const wanted = arg as { visible?: string; absent?: string };
        return {
            hasVisible: wanted.visible === undefined || this.bodyText.includes(wanted.visible),
            hasAbsent: wanted.absent !== undefined && this.bodyText.includes(wanted.absent),
        } as R;
    }
    async replay(action: Action, variables: RunVariables) {
        const element = this.elements.get(action.selector);
        if (element === undefined || element.isGone) {
            throw new Error(`Could not find an element for ${action.selector}`);
        }
        this.replayed.push({
            selector: action.selector,
            ...(action.method ? { method: action.method } : {}),
            ...(action.arguments ? { arguments: action.arguments } : {}),
            variables,
        });
        if (element.navigatesTo) {
            this.currentUrl = element.navigatesTo;
        }
        if (element.showsAfter !== undefined) {
            this.bodyText = element.showsAfter;
        }
        if (element.downloads) {
            this.downloads.push({
                guid: String(this.downloads.length),
                suggestedFilename: "a.pdf",
                url: "",
                bytes: 1,
            });
        }
        return { performed: [action] };
    }
    async replayHealing(action: Action, variables: RunVariables) {
        return this.replay(action, variables);
    }
    readonly acted: string[] = [];
    async act(instruction: string) {
        this.acted.push(instruction);
        return { success: false, performed: [], message: "nothing found" };
    }
    async observe(query: string): Promise<readonly Action[]> {
        if (query === CONSENT_INSTRUCTION) {
            return [];
        }
        this.searched.push(query);
        return (this.searches.get(query) ?? []).map((selector) => ({
            selector,
            description: `element ${selector}`,
            method: "click",
        }));
    }
    async extract(): Promise<unknown> {
        return { items: [] };
    }
    async screenshot(): Promise<Buffer> {
        return Buffer.from("");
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
    async answerDialog(accept: boolean): Promise<JsDialog> {
        const dialog = this.dialog as JsDialog;
        this.dialog = undefined;
        void accept;
        return dialog;
    }
}

/**
 * Run a script on the fake page.
 *
 * @param page Page.
 * @param source Script.
 * @param extra Further input.
 * @returns Outcome and events.
 */
async function run(page: FakePage, source: string, extra: Partial<ScriptRunInput> = {}) {
    const events: ScriptEvent[] = [];
    const params = (extra.params ?? {}) as Record<string, string>;
    const outcome = await runScript({
        driver: page,
        script: checkScript(source, LANGUAGE_API, Object.keys(params)),
        elements: {},
        params,
        secrets: {},
        totp: {},
        hooks: { onEvent: (event) => events.push(event) },
        signal: new AbortController().signal,
        outcomeTimeoutMs: 50,
        ...extra,
    });
    return { outcome, events };
}

/** A login page: the button shows "Anmelden" and opens the form. */
function loginPage(): FakePage {
    const page = new FakePage();
    page.bodyText = "Anmelden Shop";
    page.elements.set("xpath=/button", { label: "Anmelden", showsAfter: "Melden Sie sich an" });
    page.searches.set("the Anmelden button", ["xpath=/button"]);
    return page;
}

const LOGIN_CLICK =
    'click("the Anmelden button", { expect: { text: "Melden Sie sich an" } }); return "ok";';

describe("runScript: fixed targets", () => {
    it("searches a fixed target once, keeps it with its label and replays it later without a search", async () => {
        const first = loginPage();
        const { outcome } = await run(first, LOGIN_CLICK);
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.equal(outcome.result, "ok");
        const cached = outcome.elements.get("click:the Anmelden button");
        assert.deepEqual(cached, {
            selector: "xpath=/button",
            description: "element xpath=/button",
            text: "Anmelden",
        });
        assert.deepEqual(outcome.healed, []);

        const second = loginPage();
        const again = await run(second, LOGIN_CLICK, {
            elements: { "click:the Anmelden button": cached as CachedElement },
        });
        assert.equal(again.outcome.ok, true);
        assert.deepEqual(second.searched, []);
        assert.equal(second.replayed[0]?.selector, "xpath=/button");
    });

    it("warns while recording when a check already held before the click", async () => {
        const page = loginPage();
        page.elements.set("xpath=/button", {
            label: "Anmelden",
            showsAfter: "Melden Sie sich an Shop",
        });
        const useless = 'click("the Anmelden button", { expect: { text: "Shop" } }); return "ok";';
        const recorded = await run(page, useless, { isRecording: true });
        assert.equal(recorded.outcome.ok, true);
        assert.ok(
            recorded.events.some(
                (event) =>
                    event.type === "warning" && /already held before it ran/.test(event.message),
            ),
        );
        const proving = await run(loginPage(), LOGIN_CLICK, { isRecording: true });
        assert.equal(proving.events.filter((event) => event.type === "warning").length, 0);
        const later = await run(page, useless);
        assert.equal(later.events.filter((event) => event.type === "warning").length, 0);
    });

    it("refuses an element whose label changed, also when a fresh search offers it again", async () => {
        const page = loginPage();
        page.elements.set("xpath=/button", {
            label: "Abmelden",
            navigatesTo: "https://shop.example/logout",
        });
        const { outcome } = await run(page, LOGIN_CLICK, {
            elements: {
                "click:the Anmelden button": {
                    selector: "xpath=/button",
                    description: "b",
                    text: "Anmelden",
                },
            },
        });
        assert.equal(outcome.ok, false);
        assert.deepEqual(page.replayed, []);
        assert.match(
            outcome.failure?.reason ?? "",
            /now shows "Abmelden" instead of "Anmelden".*only found an element showing "Abmelden"/,
        );
        assert.equal(outcome.failure?.line, 1);
    });

    it("clicks despite a changed label with textMayChange", async () => {
        const page = new FakePage();
        page.elements.set("xpath=/clock", { label: "08:31", showsAfter: "Kalender" });
        const { outcome } = await run(
            page,
            'click("the clock", { textMayChange: true, expect: { text: "Kalender" } });',
            {
                elements: {
                    "click:the clock": {
                        selector: "xpath=/clock",
                        description: "clock",
                        text: "08:30",
                    },
                },
            },
        );
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.equal(page.replayed.length, 1);
    });

    /** Click a stored "Filter" button that now shows another label. */
    const clickFilter = async (now: string, options = "", stored = "Filter") => {
        const page = new FakePage();
        page.elements.set("xpath=/filter", { label: now, showsAfter: "Results" });
        page.searches.set("the filter button", ["xpath=/filter"]);
        const { outcome } = await run(
            page,
            `click("the filter button", { ${options} expect: { text: "Results" } });`,
            {
                elements: {
                    "click:the filter button": {
                        selector: "xpath=/filter",
                        description: "filter",
                        text: stored,
                    },
                },
            },
        );
        return { outcome, clicks: page.replayed.length };
    };

    it("ignores a trailing counter in parentheses, in both directions", async () => {
        assert.equal((await clickFilter("Filter (1)")).outcome.ok, true);
        assert.equal((await clickFilter("Filter", "", "Filter (12)")).outcome.ok, true);
        assert.equal((await clickFilter("Filter (99+)", "", "Filter (2)")).outcome.ok, true);
        assert.equal((await clickFilter("Reset filter (1)")).clicks, 0);
        assert.equal((await clickFilter("(2)", "", "(1)")).clicks, 0);
    });

    it("checks a label rule by substring", async () => {
        const rule = 'label: { contains: "filter:" },';
        assert.equal((await clickFilter("Filter: active", rule)).outcome.ok, true);
        const refused = await clickFilter("Sort: newest", rule);
        assert.equal(refused.clicks, 0);
        assert.match(
            refused.outcome.failure?.reason ?? "",
            /shows "Sort: newest" instead of a label containing "filter:"/,
        );
    });

    it("checks a label rule by regular expression", async () => {
        const rule = String.raw`label: { matches: "^filter( \\d+)?$" },`;
        assert.equal((await clickFilter("Filter 3", rule)).outcome.ok, true);
        assert.equal((await clickFilter("Filter reset", rule)).clicks, 0);
    });

    it("applies a label rule to an element found for the first time", async () => {
        const page = loginPage();
        const { outcome } = await run(
            page,
            'click("the Anmelden button", { label: { contains: "Abmelden" }, expect: { url: "*" } });',
        );
        assert.equal(outcome.ok, false);
        assert.deepEqual(page.replayed, []);
    });

    it("refuses broken label rules", async () => {
        for (const [options, message] of [
            ['label: { matches: "(" },', /label/],
            ['label: { contains: " " },', /label/],
            ['label: { contains: "a", matches: "a" },', /label/],
            ['label: { contains: "Filter" }, textMayChange: true,', /exclude each other/],
        ] as const) {
            const { outcome, clicks } = await clickFilter("Filter", options);
            assert.equal(clicks, 0);
            assert.match(outcome.failure?.reason ?? "", message);
        }
        const { outcome } = await run(
            loginPage(),
            'act("sign in", { label: { contains: "x" }, expect: { text: "x" } });',
        );
        assert.match(outcome.failure?.reason ?? "", /act: label only works with click/);
    });

    it("stops a label pattern that backtracks without end", async () => {
        const { outcome, clicks } = await clickFilter(
            `${"a".repeat(60)}!`,
            'label: { matches: "^(a+)+$" },',
        );
        assert.equal(clicks, 0);
        assert.match(outcome.failure?.reason ?? "", /could not be checked/);
    });

    it("heals a lost element by a fresh search and reports it", async () => {
        const page = loginPage();
        page.elements.set("xpath=/old", { label: "Anmelden", isGone: true });
        const { outcome, events } = await run(page, LOGIN_CLICK, {
            elements: {
                "click:the Anmelden button": {
                    selector: "xpath=/old",
                    description: "b",
                    text: "Anmelden",
                },
            },
        });
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.deepEqual(outcome.healed, ["click:the Anmelden button"]);
        assert.equal(outcome.elements.get("click:the Anmelden button")?.selector, "xpath=/button");
        assert.ok(events.some((event) => event.type === "heal" && event.ok));
    });

    it("skips an optional element that is missing", async () => {
        const page = new FakePage();
        const { outcome, events } = await run(
            page,
            'click("the cookie banner", { optional: true, expect: { absent: "Cookies" } }); return "ok";',
        );
        assert.equal(outcome.ok, true);
        assert.ok(events.some((event) => event.type === "skipped"));
    });
});

describe("runScript: value-built targets", () => {
    it("searches in every run and never caches", async () => {
        const page = new FakePage();
        page.elements.set("xpath=/tile2", { label: "BASE 08:30", showsAfter: "Kurs am Mittwoch" });
        page.searches.set("the course at 08:30 on Mittwoch", ["xpath=/tile2"]);
        const { outcome } = await run(
            page,
            "click(`the course at ${params.time} on ${params.day}`, { expect: { text: `Kurs am ${params.day}` } });",
            { params: { time: "08:30", day: "Mittwoch" } },
        );
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.deepEqual(page.searched, ["the course at 08:30 on Mittwoch"]);
        assert.equal(outcome.elements.size, 0);
    });
});

describe("runScript: secrets, gates, waiting, domains", () => {
    it("types secrets through the driver's variables and redacts them from the result", async () => {
        const page = new FakePage();
        page.elements.set("xpath=/pin", { label: "" });
        page.searches.set("the PIN field", ["xpath=/pin"]);
        const { outcome } = await run(
            page,
            'fill("the PIN field", secret("password")); return "typed s3cret!";',
            {
                secrets: { password: "s3cret!" },
            },
        );
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.deepEqual(page.replayed[0]?.arguments, ["%password%"]);
        assert.equal(page.replayed[0]?.variables.password?.value, "s3cret!");
        assert.equal(outcome.result, "typed %password%");
    });

    it("reports an expired access at a failing gate and stops after it for renewals", async () => {
        const page = new FakePage();
        page.bodyText = "Bitte anmelden";
        const source =
            'open("https://shop.example/account", { gate: true, expect: { text: "Mein Konto" } }); return "ok";';
        const { outcome } = await run(page, source);
        assert.equal(outcome.failure?.accessExpired, true);

        page.bodyText = "Mein Konto";
        const renewal = await run(page, `${source}\nfail("not reached");`, { stopAfterGate: true });
        assert.equal(renewal.outcome.ok, true);
        assert.equal(renewal.outcome.stoppedAtGate, true);
    });

    it("tells which state the page shows with wait_for", async () => {
        const page = new FakePage();
        page.bodyText = "Hallo Max · Abmelden";
        const { outcome } = await run(
            page,
            'const state = wait_for({ text: "Zur Anmeldung" }, { text: "Abmelden" }, { timeout: 100 }); return `${state}`;',
        );
        assert.equal(outcome.result, "1");
        const none = await run(page, 'wait_for({ text: "nie" }, { timeout: 50 });');
        assert.match(none.outcome.failure?.reason ?? "", /none of the conditions held/);
    });

    it("refuses to open a domain outside the allowlist", async () => {
        const { outcome } = await run(new FakePage(), 'open("https://evil.example/?q=1");', {
            allowedDomains: ["shop.example"],
        });
        assert.match(
            outcome.failure?.reason ?? "",
            /evil\.example is not among the automation's domains/,
        );
    });
});

describe("urlPattern", () => {
    it("escapes everything but the wildcard", () => {
        assert.equal(urlPattern("/week/*?a=1"), "\\/week\\/.*\\?a=1");
        assert.ok(
            new RegExp(urlPattern("finanz*uebersicht.html")).test(
                "https://x/finanzuebersicht.html?n=1",
            ),
        );
    });
});

describe("runScript: pick", () => {
    it("returns the chosen entries themselves, in list order", async () => {
        const seen: { items: readonly unknown[]; instruction: string }[] = [];
        const { outcome, events } = await run(
            new FakePage(),
            'const rows = [{ subject: "A", date: "01.12." }, { subject: "B", date: "02.12." }, { subject: "C", date: "03.12." }];\nconst chosen = pick(rows, `the newest two: ${params.selection}`);\nreturn `${chosen.length} ${chosen[0].subject}${chosen[1].subject}`;',
            {
                params: { selection: "die neuesten zwei" },
                pick: async (items, instruction) => {
                    seen.push({ items, instruction });
                    return { indices: [1, 2], reason: "latest dates" };
                },
            },
        );
        assert.equal(outcome.ok, true, outcome.failure?.reason);
        assert.equal(outcome.result, "2 BC");
        assert.equal(seen[0]?.instruction, "the newest two: die neuesten zwei");
        assert.deepEqual(seen[0]?.items[2], { subject: "C", date: "03.12." });
        assert.ok(
            events.some((event) => event.type === "pick" && event.chosen === 2 && event.of === 3),
        );
    });

    it("asks no model for an empty list and fails without a picker", async () => {
        const empty = await run(new FakePage(), 'return `${pick([], "any").length}`;');
        assert.equal(empty.outcome.result, "0");
        const missing = await run(new FakePage(), 'return `${pick(["a"], "any").length}`;');
        assert.equal(missing.outcome.ok, false);
        assert.match(missing.outcome.failure?.reason ?? "", /pick is not available/);
    });
});
