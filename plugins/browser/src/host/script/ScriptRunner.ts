import { z } from "zod";
import type { Picker } from "../pilot/Pick.js";
import { dismissConsentBanner } from "../run/Consent.js";
import type { BrowserDriver, CompletedDownload } from "../run/Driver.js";
import { checkOcclusion, type PageExpectation, waitForOutcome } from "../run/Outcome.js";
import { redactSecrets, type SecretValue, waitForStablePage } from "../run/PageChange.js";
import { resolveShortSelector, withShortSelectors } from "../run/SelectorGenerator.js";
import { type RunVariables, type TotpParameters, totpCode } from "../run/Variables.js";
import { type Action, type CachedElement, isHostAllowed } from "../store/Automation.js";
import { elementText, lookAlikes } from "./ElementProbes.js";
import { LabelRuleSchema, labelMismatch } from "./LabelGuard.js";
import { helperFunctions } from "./ScriptApi.js";
import {
    type CallSite,
    fromData,
    type HostFunction,
    interpretScript,
    ScriptAborted,
    ScriptFailed,
    ScriptRuntimeError,
    type ScriptValue,
    SecretRef,
    toData,
} from "./ScriptInterpreter.js";
import type { CheckedScript } from "./ScriptLanguage.js";

/** Progress of a script run (run log, live view, recorder report). */
export type ScriptEvent =
    | { readonly type: "call"; readonly line: number; readonly call: string }
    | {
          readonly type: "call-done";
          readonly line: number;
          readonly call: string;
          readonly ms: number;
          /** Short result (texts, counts, the chosen element). */
          readonly result?: string;
          /** The URL after the call, when it changed. */
          readonly url?: string;
      }
    | {
          readonly type: "call-failed";
          readonly line: number;
          readonly call: string;
          readonly reason: string;
      }
    | {
          readonly type: "skipped";
          readonly line: number;
          readonly call: string;
          readonly reason: string;
      }
    | {
          /** An element was taken: from the cache, or by a search. */
          readonly type: "element";
          readonly line: number;
          readonly target: string;
          readonly via: "cache" | "search";
          readonly chose: string;
      }
    | {
          readonly type: "heal";
          readonly line: number;
          readonly target: string;
          readonly stage: "consent" | "search";
          readonly ok: boolean;
          readonly detail: string;
      }
    | {
          readonly type: "consent";
          readonly line: number;
          readonly dismissed: boolean;
          readonly detail: string;
      }
    | { readonly type: "selector-fallback"; readonly line: number; readonly css: string }
    | { readonly type: "extract-retry"; readonly line: number; readonly isEmpty: boolean }
    | {
          readonly type: "pick";
          readonly line: number;
          readonly chosen: number;
          readonly of: number;
          readonly reason: string;
      }
    | {
          readonly type: "intervention";
          readonly line: number;
          readonly status: "asked" | "not-needed" | "done";
          readonly notice: string;
      }
    | {
          readonly type: "dialog";
          readonly line: number;
          readonly dialogType: string;
          readonly message: string;
          readonly accepted: boolean;
          readonly isExpected: boolean;
      }
    | { readonly type: "warning"; readonly line: number; readonly message: string };

/** Decision of the user on an approval or intervention request. */
export type UserDecision =
    | { readonly allowed: true }
    | { readonly allowed: false; readonly feedback?: string };

/** Hooks into the platform. */
export interface ScriptHooks {
    /** Ask the user before an action marked `approval`. */
    readonly approve?: (summary: string) => Promise<UserDecision>;
    /** Ask the user for a one-time code. */
    readonly userCode?: (label: string) => Promise<string>;
    /**
     * Tell the user to do something outside the browser; resolves when the
     * user answers (denied = stop) or when `signal` aborts (the page shows
     * it is done; the notice is withdrawn).
     */
    readonly intervene?: (notice: string, signal: AbortSignal) => Promise<UserDecision>;
    readonly onEvent?: (event: ScriptEvent) => void;
}

/** Input of {@link runScript}. */
export interface ScriptRunInput {
    readonly driver: BrowserDriver;
    readonly script: CheckedScript;
    /** Cached elements by `<method>:<target>`. */
    readonly elements: Readonly<Record<string, CachedElement>>;
    /** Parameter values. */
    readonly params: Readonly<Record<string, string>>;
    /** Secret values by variable name (never shown to the script). */
    readonly secrets: Readonly<Record<string, string>>;
    /** TOTP generators by variable name. */
    readonly totp: Readonly<Record<string, TotpParameters>>;
    /** Domains `open` may load; undefined = any (recording). */
    readonly allowedDomains?: readonly string[];
    readonly hooks: ScriptHooks;
    readonly signal: AbortSignal;
    /** How long an expectation may take. */
    readonly outcomeTimeoutMs?: number;
    readonly interventionTimeoutMs?: number;
    /** Recording: warn about look-alikes of value-built targets. */
    readonly isRecording?: boolean;
    /** Renewal: end successfully right after the first `gate` call worked. */
    readonly stopAfterGate?: boolean;
    /** Coverage: a block was entered. */
    readonly onBranch?: (branchId: string) => void;
    /** Chooses for `pick` (a model); without it `pick` fails. */
    readonly pick?: Picker;
}

/** What a script run produced. */
export interface ScriptOutcome {
    readonly ok: boolean;
    /** The script's result text (secrets redacted). */
    readonly result?: string;
    readonly downloads: readonly CompletedDownload[];
    /**
     * Elements found or replaced in this run: new fixed targets (first run)
     * and heals. Persist only after a successful run.
     */
    readonly elements: ReadonlyMap<string, CachedElement>;
    /** Keys of `elements` that replaced a cached element (heals). */
    readonly healed: readonly string[];
    readonly stoppedAtGate?: boolean;
    readonly failure?: {
        readonly line: number;
        readonly reason: string;
        /** A `gate` call failed: what the user unlocked by hand has expired. */
        readonly accessExpired?: boolean;
    };
}

/** Pause before an empty list is read again. */
const EMPTY_LIST_RETRY_MS = 1000;
/** How long an intervention waits for the user. */
export const INTERVENTION_TIMEOUT_MS = 5 * 60_000;
/** Default timeout of wait_for. */
const WAIT_FOR_TIMEOUT_MS = 10_000;
/** Longest wait(ms). */
const MAX_WAIT_MS = 30_000;
/** How long answer_dialog waits for the dialog. */
const DIALOG_TIMEOUT_MS = 10_000;

/** Methods of the element functions. */
const METHODS: Readonly<Record<string, string>> = {
    click: "click",
    fill: "fill",
    select: "selectOptionFromDropdown",
    press: "press",
};

/** Expectation as a script writes it. */
const ExpectSchema = z
    .object({
        text: z.string().optional(),
        absent: z.string().optional(),
        url: z.string().optional(),
        downloads: z.number().int().min(1).optional(),
        dialog: z.string().optional(),
    })
    .strict();

/** Options of the actions and of open. */
const ActionOptionsSchema = z
    .object({
        expect: ExpectSchema.optional(),
        optional: z.boolean().optional(),
        approval: z.boolean().optional(),
        gate: z.boolean().optional(),
        textMayChange: z.boolean().optional(),
        label: LabelRuleSchema.optional(),
    })
    .strict()
    .refine(
        (options) => options.label === undefined || options.textMayChange !== true,
        "label and textMayChange exclude each other (label checks the text, textMayChange turns the check off)",
    );
type ActionOptions = z.infer<typeof ActionOptionsSchema>;

/** A condition of wait_for / request_user_intervention. */
const ConditionSchema = z
    .object({
        text: z.string().optional(),
        absent: z.string().optional(),
        url: z.string().optional(),
        downloads: z.number().int().min(1).optional(),
    })
    .strict()
    .refine(
        (condition) => Object.keys(condition).length > 0,
        "a condition needs text, absent, url or downloads",
    );

/** The access the user unlocked by hand (captcha, login) is gone. */
class AccessExpired extends Error {}

/** Renewal reached its gate. */
class GateReached extends Error {}

/** The user stopped the run (denied an approval / intervention). */
class UserStopped extends Error {}

/**
 * Run a checked automation script against a browser: the interpreter walks
 * the script, the functions here do the browser work — cached elements
 * replayed without a model (with the label guard), value-built targets
 * searched each time, each action checked by its `expect` and healed by
 * the consent fallback and a fresh search.
 *
 * @param input Script, browser, values, hooks.
 * @returns What the run produced, or where it failed.
 */
export async function runScript(input: ScriptRunInput): Promise<ScriptOutcome> {
    const runner = new ScriptBrowser(input);
    try {
        const { result } = await interpretScript({
            script: input.script,
            functions: runner.functions(),
            params: input.params,
            signal: input.signal,
            ...(input.onBranch ? { onBranch: input.onBranch } : {}),
        });
        return runner.outcome(true, result === undefined ? undefined : runner.redact(result));
    } catch (error) {
        const cause = error instanceof ScriptRuntimeError ? error.cause : error;
        if (cause instanceof GateReached) {
            return { ...runner.outcome(true), stoppedAtGate: true };
        }
        const line =
            error instanceof ScriptRuntimeError
                ? error.line
                : error instanceof ScriptFailed
                  ? (error.line ?? runner.currentLine)
                  : runner.currentLine;
        const reason =
            error instanceof ScriptFailed
                ? `the script failed: ${error.message}`
                : error instanceof ScriptAborted
                  ? "stopped"
                  : error instanceof Error
                    ? error.message
                    : String(error);
        return runner.outcome(false, undefined, {
            line,
            reason: runner.redact(reason),
            ...(cause instanceof AccessExpired ? { accessExpired: true } : {}),
        });
    }
}

/** The browser side of one script run. */
class ScriptBrowser {
    /** Line of the call in progress (for failures outside a call). */
    currentLine = 0;
    private readonly found = new Map<string, CachedElement>();
    private readonly healed = new Set<string>();
    /** One-time codes from the user, by variable name. */
    private readonly codes: Record<string, string> = {};
    private consentTried = false;

    constructor(private readonly input: ScriptRunInput) {}

    /**
     * The outcome object.
     *
     * @param ok Success.
     * @param result Result text.
     * @param failure Failure details.
     * @returns Outcome.
     */
    outcome(ok: boolean, result?: string, failure?: ScriptOutcome["failure"]): ScriptOutcome {
        return {
            ok,
            ...(result === undefined ? {} : { result }),
            downloads: this.input.driver.completedDownloads(),
            elements: this.found,
            healed: [...this.healed],
            ...(failure === undefined ? {} : { failure }),
        };
    }

    /**
     * A text with every secret value replaced by its `%name%`.
     *
     * @param text Text.
     * @returns Redacted text.
     */
    redact(text: string): string {
        const secrets: SecretValue[] = [
            ...Object.entries(this.input.secrets),
            ...Object.entries(this.codes),
        ].map(([variable, value]) => ({ variable, value }));
        return redactSecrets(text, secrets);
    }

    /**
     * Every function of the language, bound to this run.
     *
     * @returns Name → implementation.
     */
    functions(): Map<string, HostFunction> {
        const functions = helperFunctions();
        const browser: Record<string, HostFunction> = {
            open: (args, site) => this.logged(site, () => this.open(args, site)),
            url: (_args, site) => this.logged(site, () => this.input.driver.url()),
            shows: (args, site) => this.logged(site, () => this.shows(args)),
            extract: (args, site) => this.logged(site, () => this.extract(args, site)),
            observe: (args, site) => this.logged(site, () => this.observe(args)),
            pick: (args, site) => this.logged(site, () => this.pick(args, site)),
            click: (args, site) => this.logged(site, () => this.element("click", args, site)),
            fill: (args, site) => this.logged(site, () => this.element("fill", args, site)),
            select: (args, site) => this.logged(site, () => this.element("select", args, site)),
            press: (args, site) => this.logged(site, () => this.element("press", args, site)),
            act: (args, site) => this.logged(site, () => this.act(args, site)),
            wait: (args, site) => this.logged(site, () => this.wait(args)),
            wait_for: (args, site) => this.logged(site, () => this.waitFor(args)),
            answer_dialog: (args, site) => this.logged(site, () => this.answerDialog(args, site)),
            request_user_intervention: (args, site) =>
                this.logged(site, () => this.intervention(args, site)),
            secret: async (args) => this.secret(args),
            ask_code: (args, site) => this.logged(site, () => this.askCode(args)),
        };
        for (const [name, fn] of Object.entries(browser)) {
            functions.set(name, fn);
        }
        return functions;
    }

    private emit(event: ScriptEvent): void {
        this.input.hooks.onEvent?.(event);
    }

    /** Wrap a browser call: events with timing, result and URL change. */
    private async logged(site: CallSite, run: () => Promise<ScriptValue>): Promise<ScriptValue> {
        this.currentLine = site.line;
        const call =
            site.fixedTarget === undefined
                ? `${site.name}(…)`
                : `${site.name}("${site.fixedTarget}")`;
        const started = Date.now();
        const urlBefore = await this.input.driver.url().catch(() => "");
        this.emit({ type: "call", line: site.line, call });
        try {
            const value = await run();
            const urlAfter = await this.input.driver.url().catch(() => "");
            this.emit({
                type: "call-done",
                line: site.line,
                call,
                ms: Date.now() - started,
                ...(value === undefined ? {} : { result: this.redact(shortResult(value)) }),
                ...(urlAfter !== urlBefore && urlAfter !== "" ? { url: urlAfter } : {}),
            });
            return value;
        } catch (error) {
            if (!(error instanceof GateReached)) {
                this.emit({
                    type: "call-failed",
                    line: site.line,
                    call,
                    reason: this.redact(error instanceof Error ? error.message : String(error)),
                });
            }
            throw error;
        }
    }

    /** Cancel a confirm / prompt nobody answers (it blocks the page). */
    private async cancelStrayDialog(line: number): Promise<void> {
        const dialog = this.input.driver.openDialog();
        if (dialog === undefined) {
            return;
        }
        await this.input.driver.answerDialog(false);
        this.emit({
            type: "dialog",
            line,
            dialogType: dialog.type,
            message: dialog.message,
            accepted: false,
            isExpected: false,
        });
    }

    private async open(args: readonly ScriptValue[], site: CallSite): Promise<ScriptValue> {
        const url = textArg(args[0], "open: the url");
        const options = parseOptions(args[1], "open");
        const { allowedDomains } = this.input;
        if (allowedDomains !== undefined) {
            let host: string;
            try {
                host = new URL(url).hostname;
            } catch {
                throw new Error(`"${url}" is not a URL`);
            }
            if (!isHostAllowed(host, allowedDomains)) {
                throw new Error(`${host} is not among the automation's domains`);
            }
        }
        await this.cancelStrayDialog(site.line);
        const downloadsBefore = this.input.driver.completedDownloads().length;
        await this.input.driver.goto(url);
        await this.requireOutcome(options, downloadsBefore, site);
        return undefined;
    }

    private async shows(args: readonly ScriptValue[]): Promise<ScriptValue> {
        const text = textArg(args[0], "shows: the text");
        await waitForStablePage(this.input.driver).catch(() => undefined);
        return (await waitForOutcome(this.input.driver, { visibleText: text }, 0, 0)).held;
    }

    private async extract(args: readonly ScriptValue[], site: CallSite): Promise<ScriptValue> {
        const instruction = textArg(args[0], "extract: the instruction");
        const raw = toData(args[1] ?? null);
        if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
            throw new Error("extract needs a JSON Schema object as second argument");
        }
        const schema = raw as Record<string, unknown>;
        const options = z
            .object({ screenshot: z.boolean().optional() })
            .strict()
            .parse(toData(args[2] ?? {}) ?? {});
        const isList = schema.type === "array";
        const wrapped = isList
            ? { type: "object", properties: { items: schema }, required: ["items"] }
            : schema;
        const read = async (): Promise<unknown> => {
            const data = await this.input.driver.extract(
                instruction,
                wrapped,
                options.screenshot ? { screenshot: true } : undefined,
            );
            return isList ? ((data as { items?: unknown } | null)?.items ?? []) : data;
        };
        let data = await read();
        if (isEmptyList(data)) {
            await sleep(EMPTY_LIST_RETRY_MS);
            data = await read();
            this.emit({ type: "extract-retry", line: site.line, isEmpty: isEmptyList(data) });
        }
        return fromData(data);
    }

    /**
     * `pick(list, instruction)`: the model names positions, the entries
     * themselves come from the list — the model never writes data.
     */
    private async pick(args: readonly ScriptValue[], site: CallSite): Promise<ScriptValue> {
        const list = args[0];
        if (!Array.isArray(list)) {
            throw new Error("pick needs a list as first argument");
        }
        const instruction = textArg(args[1], "pick: the instruction");
        if (list.length === 0) {
            return [];
        }
        if (this.input.pick === undefined) {
            throw new Error("pick is not available here");
        }
        const items = list.map((item) => toData(item));
        const decision = await this.input.pick(items, instruction, this.input.signal);
        this.emit({
            type: "pick",
            line: site.line,
            chosen: decision.indices.length,
            of: list.length,
            reason: decision.reason,
        });
        return decision.indices.map((index) => list[index] as ScriptValue);
    }

    private async observe(args: readonly ScriptValue[]): Promise<ScriptValue> {
        const query = textArg(args[0], "observe: the query");
        const candidates = await this.input.driver.observe(query);
        return candidates.map((candidate) => candidate.description);
    }

    /** Variables for the driver: secrets, codes, fresh TOTP codes. */
    private variables(): RunVariables {
        const variables: RunVariables = {};
        for (const [name, value] of Object.entries(this.input.secrets)) {
            variables[name] = { value };
        }
        for (const [name, value] of Object.entries(this.codes)) {
            variables[name] = { value };
        }
        for (const [name, params] of Object.entries(this.input.totp)) {
            variables[name] = { value: totpCode(params) };
        }
        return variables;
    }

    private secret(args: readonly ScriptValue[]): Promise<ScriptValue> {
        const name = textArg(args[0], "secret: the name");
        if (!(name in this.input.secrets) && !(name in this.input.totp)) {
            throw new Error(`there is no secret "${name}" (request it with request_secret)`);
        }
        return Promise.resolve(new SecretRef(name));
    }

    private async askCode(args: readonly ScriptValue[]): Promise<ScriptValue> {
        const label = textArg(args[0], "ask_code: the label");
        if (!this.input.hooks.userCode) {
            throw new Error("a code from the user is needed, but no input channel is available");
        }
        const name = `code_${Object.keys(this.codes).length + 1}`;
        this.codes[name] = await this.input.hooks.userCode(label);
        return new SecretRef(name);
    }

    private async approve(summary: string): Promise<void> {
        if (!this.input.hooks.approve) {
            throw new Error(
                "this action needs the user's approval, but no approval channel is available",
            );
        }
        const decision = await this.input.hooks.approve(summary);
        if (!decision.allowed) {
            throw new UserStopped(
                `the user denied it${decision.feedback ? `: ${decision.feedback}` : ""}`,
            );
        }
    }

    /**
     * click / fill / select / press on an element: cached when the target
     * is a fixed text, searched each time when it is built from values.
     */
    private async element(
        name: string,
        args: readonly ScriptValue[],
        site: CallSite,
    ): Promise<ScriptValue> {
        const target = textArg(args[0], `${name}: the target`);
        const hasValue = name !== "click";
        const value = hasValue ? args[1] : undefined;
        const options = parseOptions(hasValue ? args[2] : args[1], name);
        let argument: string | undefined;
        if (hasValue) {
            if (value instanceof SecretRef) {
                if (name !== "fill") {
                    throw new Error("a secret can only be typed with fill");
                }
                argument = `%${value.variable}%`;
            } else if (typeof value === "string" || typeof value === "number") {
                argument = String(value);
            } else {
                throw new Error(
                    `${name} needs a ${name === "press" ? "key" : "value"} as second argument`,
                );
            }
        }
        if (options.approval) {
            await this.approve(
                `${name} "${target}"${argument && !(value instanceof SecretRef) ? ` with "${argument}"` : ""}`,
            );
        }
        await this.cancelStrayDialog(site.line);
        const method = METHODS[name] ?? name;
        const key = site.fixedTarget === target ? `${name}:${target}` : undefined;
        const expected = expectation(options);
        const downloadsBefore = this.input.driver.completedDownloads().length;
        const isFixed = key !== undefined;
        await this.warnWhenCheckHoldsAlready(expected, site, name);

        const cached =
            key === undefined ? undefined : (this.found.get(key) ?? this.input.elements[key]);
        let element: CachedElement | undefined = cached;
        if (element === undefined) {
            element = await this.search(target, site, options, key);
            if (element === undefined) {
                if (options.optional) {
                    this.emit({
                        type: "skipped",
                        line: site.line,
                        call: name,
                        reason: `nothing matches "${target}"`,
                    });
                    return false;
                }
                if (options.gate) {
                    throw new AccessExpired(
                        `the access unlocked by hand seems to have expired — nothing matches "${target}"`,
                    );
                }
                throw new Error(`nothing on the page matches "${target}"`);
            }
        } else {
            this.emit({
                type: "element",
                line: site.line,
                target,
                via: "cache",
                chose: element.description,
            });
        }

        let problem = await this.attempt(
            element,
            method,
            argument,
            expected,
            downloadsBefore,
            site,
            options,
        );
        if (problem === null) {
            return true;
        }
        if (options.gate) {
            throw new AccessExpired(
                `the access unlocked by hand (captcha, login) seems to have expired — ${problem}`,
            );
        }
        if (!this.consentTried) {
            this.consentTried = true;
            const dismissal = await dismissConsentBanner(this.input.driver);
            this.emit({
                type: "consent",
                line: site.line,
                dismissed: dismissal.dismissed,
                detail: dismissal.reason,
            });
            if (dismissal.dismissed) {
                problem = await this.attempt(
                    element,
                    method,
                    argument,
                    expected,
                    downloadsBefore,
                    site,
                    options,
                );
                this.emit({
                    type: "heal",
                    line: site.line,
                    target,
                    stage: "consent",
                    ok: problem === null,
                    detail: problem ?? "ok",
                });
                if (problem === null) {
                    return true;
                }
            }
        }
        const found = await this.search(target, site, options, undefined);
        // A replacement must pass the label guard too: a search for
        // "the Sign in button" may well offer the "Sign out" one.
        const mismatch =
            found?.text === undefined || options.textMayChange
                ? undefined
                : labelMismatch(found.text, cached?.text, options.label);
        const fresh = mismatch === undefined ? found : undefined;
        if (mismatch !== undefined) {
            problem = `${problem}; a fresh search only found an element showing "${found?.text}" ${mismatch}`;
        }
        if (fresh !== undefined) {
            const retry = await this.attempt(
                fresh,
                method,
                argument,
                expected,
                downloadsBefore,
                site,
                options,
            );
            this.emit({
                type: "heal",
                line: site.line,
                target,
                stage: "search",
                ok: retry === null,
                detail: retry ?? "ok",
            });
            if (retry === null) {
                if (isFixed && key !== undefined) {
                    this.found.set(key, {
                        ...fresh,
                        ...(cached === undefined ? {} : { healedAt: new Date().toISOString() }),
                    });
                    if (cached !== undefined) {
                        this.healed.add(key);
                    }
                }
                return true;
            }
            problem = `${problem}; a fresh search failed too (${retry})`;
        }
        if (options.optional && expected === undefined) {
            this.emit({ type: "skipped", line: site.line, call: name, reason: problem });
            return false;
        }
        throw new Error(problem);
    }

    /**
     * Search an element by its target: the first candidate, with its short
     * selector and label. A fixed target found for the first time is kept.
     */
    private async search(
        target: string,
        site: CallSite,
        options: ActionOptions,
        newKey: string | undefined,
    ): Promise<CachedElement | undefined> {
        const candidates = await this.input.driver.observe(target);
        const chosen = candidates[0];
        if (chosen === undefined) {
            this.emit({
                type: "element",
                line: site.line,
                target,
                via: "search",
                chose: "nothing",
            });
            return undefined;
        }
        const [withCss] = await withShortSelectors(this.input.driver, [chosen]);
        const label = options.textMayChange
            ? undefined
            : await elementText(this.input.driver, chosen.selector);
        const element: CachedElement = {
            selector: chosen.selector,
            ...(withCss?.css === undefined ? {} : { css: withCss.css }),
            description: chosen.description,
            ...(label === undefined ? {} : { text: label }),
        };
        this.emit({
            type: "element",
            line: site.line,
            target,
            via: "search",
            chose: `${chosen.description}${label === undefined ? "" : ` — text: "${label}"`}`,
        });
        if (newKey !== undefined) {
            this.found.set(newKey, element);
        } else if (this.input.isRecording && site.fixedTarget !== target) {
            const alikes = await lookAlikes(this.input.driver, chosen.selector, valuesIn(target));
            if (alikes !== undefined && alikes.count > 0) {
                this.emit({
                    type: "warning",
                    line: site.line,
                    message: `${alikes.count} other element(s) like the chosen one show ${alikes.shown.map((v) => `"${v}"`).join(", ")} too (${alikes.texts.map((t) => `"${t}"`).join("; ")}): the target may not single out one element — name what tells the right one apart`,
                });
            }
        }
        return element;
    }

    /** Do the method on an element once and check the expectation; the problem or null. */
    private async attempt(
        element: CachedElement,
        method: string,
        argument: string | undefined,
        expected: PageExpectation | undefined,
        downloadsBefore: number,
        site: CallSite,
        options: ActionOptions,
    ): Promise<string | null> {
        const { driver } = this.input;
        try {
            let selector = element.selector;
            if (element.css !== undefined) {
                const resolved = await resolveShortSelector(driver, element.css);
                if (resolved === undefined) {
                    this.emit({ type: "selector-fallback", line: site.line, css: element.css });
                } else {
                    selector = resolved;
                }
            }
            if (
                (element.text !== undefined || options.label !== undefined) &&
                !options.textMayChange
            ) {
                const now = await elementText(driver, selector);
                const mismatch =
                    now === undefined ? undefined : labelMismatch(now, element.text, options.label);
                if (mismatch !== undefined) {
                    return `the element now shows "${now}" ${mismatch} (if part of its label changes from run to run, give the call label: { contains: "…" } or label: { matches: "…" } with as much of the constant text as possible, or textMayChange: true when nothing in it is constant; if it means something else now, the page is in another state)`;
                }
                if (now === undefined && options.label !== undefined && this.input.isRecording) {
                    this.emit({
                        type: "warning",
                        line: site.line,
                        message:
                            "the element shows no readable text (an icon, an input or inside a frame), so its label option checks nothing: remove it",
                    });
                }
            }
            const occlusion = await checkOcclusion(driver, selector, method);
            if (occlusion.occluded) {
                return `the element is covered by ${occlusion.coveredBy ?? "another element"}${occlusion.coveredText === undefined ? "" : ` showing "${occlusion.coveredText}" — a popup or layer of the page: close it with a click on its button (it is no native dialog, answer_dialog does not apply)`}`;
            }
            const action: Action = {
                selector,
                description: element.description,
                method,
                arguments: argument === undefined ? [] : [argument],
            };
            await driver.replay(action, this.variables());
        } catch (error) {
            return error instanceof Error ? error.message : String(error);
        }
        if (expected === undefined) {
            await waitForStablePage(driver).catch(() => undefined);
            return null;
        }
        const check = await waitForOutcome(
            driver,
            expected,
            downloadsBefore,
            this.input.outcomeTimeoutMs,
        );
        return check.held ? null : check.failures.join("; ");
    }

    /**
     * While recording: warn when an action's check holds before the action —
     * such a check cannot tell whether the action worked. Downloads and
     * dialogs are left out (they count what happens after the action).
     *
     * @param expected The action's check.
     * @param site Call site.
     * @param name Function name.
     */
    private async warnWhenCheckHoldsAlready(
        expected: PageExpectation | undefined,
        site: CallSite,
        name: string,
    ): Promise<void> {
        if (!this.input.isRecording || expected === undefined) {
            return;
        }
        const { downloads: _downloads, dialogText: _dialog, ...pageState } = expected;
        if (Object.keys(pageState).length === 0) {
            return;
        }
        const before = await waitForOutcome(this.input.driver, pageState, 0, 0).catch(
            () => undefined,
        );
        if (before?.held === true) {
            this.emit({
                type: "warning",
                line: site.line,
                message: `the expect of ${name}(…) already held before it ran, so it cannot tell whether the ${name} worked: expect something only the next state shows (or that goes away)`,
            });
        }
    }

    private async act(args: readonly ScriptValue[], site: CallSite): Promise<ScriptValue> {
        const instruction = textArg(args[0], "act: the instruction");
        const options = parseOptions(args[1], "act");
        if (options.approval) {
            await this.approve(instruction);
        }
        await this.cancelStrayDialog(site.line);
        const expected = expectation(options);
        const downloadsBefore = this.input.driver.completedDownloads().length;
        await this.warnWhenCheckHoldsAlready(expected, site, "act");
        const once = async (): Promise<string | null> => {
            const result = await this.input.driver
                .act(instruction, this.variables())
                .catch((error: unknown) => ({
                    success: false,
                    performed: [] as readonly Action[],
                    message: error instanceof Error ? error.message : String(error),
                }));
            if (result.performed.length === 0) {
                return result.message || "nothing was done";
            }
            this.emit({
                type: "element",
                line: site.line,
                target: instruction,
                via: "search",
                chose: result.performed.map((action) => action.description).join("; "),
            });
            if (expected === undefined) {
                await waitForStablePage(this.input.driver).catch(() => undefined);
                return null;
            }
            const check = await waitForOutcome(
                this.input.driver,
                expected,
                downloadsBefore,
                this.input.outcomeTimeoutMs,
            );
            return check.held ? null : check.failures.join("; ");
        };
        let problem = await once();
        if (problem === null) {
            return true;
        }
        if (options.gate) {
            throw new AccessExpired(
                `the access unlocked by hand seems to have expired — ${problem}`,
            );
        }
        if (!this.consentTried) {
            this.consentTried = true;
            const dismissal = await dismissConsentBanner(this.input.driver);
            this.emit({
                type: "consent",
                line: site.line,
                dismissed: dismissal.dismissed,
                detail: dismissal.reason,
            });
        }
        const retry = await once();
        this.emit({
            type: "heal",
            line: site.line,
            target: instruction,
            stage: "search",
            ok: retry === null,
            detail: retry ?? "ok",
        });
        if (retry === null) {
            return true;
        }
        problem = `${problem}; a second try failed too (${retry})`;
        if (options.optional) {
            this.emit({ type: "skipped", line: site.line, call: "act", reason: problem });
            return false;
        }
        throw new Error(problem);
    }

    /** Check an open's expectation; gate handling. */
    private async requireOutcome(
        options: ActionOptions,
        downloadsBefore: number,
        site: CallSite,
    ): Promise<void> {
        const expected = expectation(options);
        if (expected !== undefined) {
            const check = await waitForOutcome(
                this.input.driver,
                expected,
                downloadsBefore,
                this.input.outcomeTimeoutMs,
            );
            if (!check.held) {
                const reason = check.failures.join("; ");
                if (options.gate) {
                    throw new AccessExpired(
                        `the access unlocked by hand (captcha, login) seems to have expired — ${reason}`,
                    );
                }
                throw new Error(reason);
            }
        } else {
            await waitForStablePage(this.input.driver).catch(() => undefined);
        }
        if (options.gate && this.input.stopAfterGate) {
            this.currentLine = site.line;
            throw new GateReached("gate reached");
        }
    }

    private async wait(args: readonly ScriptValue[]): Promise<ScriptValue> {
        const ms = args[0];
        if (typeof ms !== "number" || ms < 0 || ms > MAX_WAIT_MS) {
            throw new Error(`wait needs milliseconds from 0 to ${MAX_WAIT_MS}`);
        }
        await sleep(ms);
        return undefined;
    }

    private async waitFor(args: readonly ScriptValue[]): Promise<ScriptValue> {
        const values = args.map((arg) => toData(arg));
        const last = values[values.length - 1];
        const hasOptions =
            last !== null &&
            typeof last === "object" &&
            !Array.isArray(last) &&
            Object.keys(last).length === 1 &&
            "timeout" in last;
        const timeout = hasOptions
            ? Number((last as { timeout: unknown }).timeout)
            : WAIT_FOR_TIMEOUT_MS;
        const conditions = (hasOptions ? values.slice(0, -1) : values).map((value, index) => {
            const parsed = ConditionSchema.safeParse(value);
            if (!parsed.success) {
                throw new Error(
                    `wait_for condition ${index + 1}: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`,
                );
            }
            return parsed.data;
        });
        if (conditions.length === 0) {
            throw new Error("wait_for needs at least one condition");
        }
        if (!Number.isFinite(timeout) || timeout < 0 || timeout > INTERVENTION_TIMEOUT_MS) {
            throw new Error("wait_for: timeout in milliseconds, at most 5 minutes");
        }
        const downloadsBefore = this.input.driver.completedDownloads().length;
        const started = Date.now();
        const failures: string[] = [];
        while (true) {
            failures.length = 0;
            for (const [index, condition] of conditions.entries()) {
                const check = await waitForOutcome(
                    this.input.driver,
                    conditionExpectation(condition),
                    downloadsBefore,
                    0,
                );
                if (check.held) {
                    return index;
                }
                failures.push(check.failures.join(", "));
            }
            if (Date.now() - started >= timeout || this.input.signal.aborted) {
                throw new Error(
                    `none of the conditions held after ${timeout} ms (${failures.join(" | ")})`,
                );
            }
            await sleep(300);
        }
    }

    private async answerDialog(args: readonly ScriptValue[], site: CallSite): Promise<ScriptValue> {
        const accept = args[0];
        if (typeof accept !== "boolean") {
            throw new Error("answer_dialog needs true (OK) or false (Cancel)");
        }
        const promptText =
            args[1] === undefined ? undefined : textArg(args[1], "answer_dialog: the prompt text");
        const dialog = await this.input.driver.waitForDialog(
            this.input.outcomeTimeoutMs ?? DIALOG_TIMEOUT_MS,
        );
        if (dialog === undefined) {
            throw new Error("no dialog opened to answer");
        }
        await this.input.driver.answerDialog(accept, promptText);
        this.emit({
            type: "dialog",
            line: site.line,
            dialogType: dialog.type,
            message: dialog.message,
            accepted: accept,
            isExpected: true,
        });
        return dialog.message;
    }

    private async intervention(args: readonly ScriptValue[], site: CallSite): Promise<ScriptValue> {
        const notice = textArg(args[0], "request_user_intervention: the notice");
        const until = ConditionSchema.parse(toData(args[1] ?? null));
        const options = z
            .object({
                timeout: z
                    .number()
                    .int()
                    .min(1000)
                    .max(60 * 60_000)
                    .optional(),
            })
            .strict()
            .parse(toData(args[2] ?? {}) ?? {});
        const { driver, hooks } = this.input;
        await waitForStablePage(driver).catch(() => undefined);
        const expected = conditionExpectation(until);
        if ((await waitForOutcome(driver, expected, 0, 0)).held) {
            this.emit({ type: "intervention", line: site.line, status: "not-needed", notice });
            return undefined;
        }
        if (!hooks.intervene) {
            throw new Error(
                "the user has to do something, but no channel to tell them is available",
            );
        }
        const withdraw = new AbortController();
        const onAbort = () => withdraw.abort();
        this.input.signal.addEventListener("abort", onAbort, { once: true });
        let denial: string | undefined;
        this.emit({ type: "intervention", line: site.line, status: "asked", notice });
        void hooks
            .intervene(notice, withdraw.signal)
            .then((decision) => {
                if (!decision.allowed && !withdraw.signal.aborted) {
                    denial = decision.feedback ?? "denied";
                }
            })
            .catch(() => undefined);
        try {
            const check = await waitForOutcome(
                driver,
                expected,
                0,
                options.timeout ?? this.input.interventionTimeoutMs ?? INTERVENTION_TIMEOUT_MS,
                { shouldStop: () => denial !== undefined || this.input.signal.aborted },
            );
            if (denial !== undefined) {
                throw new UserStopped(`the user stopped the run: ${denial}`);
            }
            if (!check.held) {
                throw new Error(`the user did not finish in time (${check.failures.join("; ")})`);
            }
            this.emit({ type: "intervention", line: site.line, status: "done", notice });
            return undefined;
        } finally {
            withdraw.abort();
            this.input.signal.removeEventListener("abort", onAbort);
        }
    }
}

/**
 * A text argument.
 *
 * @param value Argument.
 * @param what For the error.
 * @returns The text.
 */
function textArg(value: ScriptValue, what: string): string {
    if (typeof value !== "string" || value.length === 0) {
        throw new Error(`${what} must be a non-empty text`);
    }
    return value;
}

/**
 * Parse the options of an action.
 *
 * @param value Options argument.
 * @param name Function name (errors).
 * @returns Options.
 */
function parseOptions(value: ScriptValue, name: string): ActionOptions {
    if (value === undefined) {
        return {};
    }
    const parsed = ActionOptionsSchema.safeParse(toData(value));
    if (!parsed.success) {
        throw new Error(
            `${name}: invalid options (${parsed.error.issues.map((issue) => `${issue.path.join(".") || "opts"}: ${issue.message}`).join("; ")})`,
        );
    }
    if (parsed.data.label !== undefined && METHODS[name] === undefined) {
        throw new Error(
            `${name}: label only works with ${Object.keys(METHODS).join(", ")} (they act on one element)`,
        );
    }
    return parsed.data;
}

/**
 * A URL pattern of a script (text with `*` wildcards) as a regex.
 *
 * @param pattern Pattern.
 * @returns Regex source.
 */
export function urlPattern(pattern: string): string {
    return pattern
        .split("*")
        .map((part) => part.replace(/[.+?^${}()|[\]\\/]/g, "\\$&"))
        .join(".*");
}

/**
 * An action's expectation for {@link waitForOutcome}.
 *
 * @param options Action options.
 * @returns Expectation, or undefined without `expect`.
 */
function expectation(options: ActionOptions): PageExpectation | undefined {
    const expect = options.expect;
    if (expect === undefined || Object.keys(expect).length === 0) {
        return undefined;
    }
    return {
        ...(expect.text === undefined ? {} : { visibleText: expect.text }),
        ...(expect.absent === undefined ? {} : { absentText: expect.absent }),
        ...(expect.url === undefined ? {} : { urlMatches: urlPattern(expect.url) }),
        ...(expect.downloads === undefined ? {} : { downloads: expect.downloads }),
        ...(expect.dialog === undefined ? {} : { dialogText: expect.dialog }),
    };
}

/**
 * A wait condition for {@link waitForOutcome}.
 *
 * @param condition Condition.
 * @returns Expectation.
 */
function conditionExpectation(condition: z.infer<typeof ConditionSchema>): PageExpectation {
    return {
        ...(condition.text === undefined ? {} : { visibleText: condition.text }),
        ...(condition.absent === undefined ? {} : { absentText: condition.absent }),
        ...(condition.url === undefined ? {} : { urlMatches: urlPattern(condition.url) }),
        ...(condition.downloads === undefined ? {} : { downloads: condition.downloads }),
    };
}

/**
 * The value-like pieces of a built target (for the look-alike check):
 * digits-bearing words and quoted parts.
 *
 * @param target Target text.
 * @returns Values.
 */
function valuesIn(target: string): string[] {
    const quoted = [...target.matchAll(/["'„“]([^"'„“]{2,})["'“”]/g)].map(
        (match) => match[1] ?? "",
    );
    const withDigits = target.split(/\s+/).filter((word) => /\d/.test(word) && word.length >= 2);
    return [...new Set([...quoted, ...withDigits])].filter((value) => value.length > 0);
}

/**
 * Whether extract data is an empty list.
 *
 * @param value Data.
 * @returns True for [] or an object whose arrays are all empty.
 */
export function isEmptyList(value: unknown): boolean {
    if (Array.isArray(value)) {
        return value.length === 0;
    }
    if (value === null || typeof value !== "object") {
        return false;
    }
    const arrays = Object.values(value).filter(Array.isArray);
    return arrays.length > 0 && arrays.every((array) => array.length === 0);
}

/**
 * A short form of a call's result for events and reports.
 *
 * @param value Result.
 * @returns Text of at most 300 characters.
 */
function shortResult(value: ScriptValue): string {
    if (value instanceof SecretRef) {
        return "(secret)";
    }
    const text = typeof value === "string" ? JSON.stringify(value) : JSON.stringify(toData(value));
    return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

/**
 * Pause.
 *
 * @param ms Milliseconds.
 * @returns After the pause.
 */
function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
