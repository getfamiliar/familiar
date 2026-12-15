import type { Page, Stagehand } from "@browserbasehq/stagehand";
import { z } from "zod";
import { DialogGate, DialogOpenError, type JsDialog } from "../runtime/JsDialogs.js";
import type { RawCdp } from "../runtime/RawCdp.js";
import type { Action } from "../store/Automation.js";
import { markLinkFields } from "./ExtractSchema.js";
import { waitForStablePage } from "./PageChange.js";
import type { RunVariables } from "./Variables.js";

/** A finished download in the session's download folder. */
export interface CompletedDownload {
    readonly guid: string;
    readonly suggestedFilename: string;
    readonly url: string;
    readonly bytes: number;
}

/** Options of {@link BrowserDriver.extract}. */
export interface ExtractOptions {
    /** Send a screenshot of the viewport along (content only visible as an image). */
    readonly screenshot?: boolean;
}

/**
 * What the runner needs from a browser. Implemented on Stagehand by
 * {@link StagehandDriver}; tests use a fake.
 */
export interface BrowserDriver {
    goto(url: string): Promise<void>;
    url(): Promise<string>;
    /** Evaluate a function in the page with one serialisable argument. */
    evaluate<R, A>(fn: (arg: A) => R, arg: A): Promise<R>;
    /** Replay one recorded action without inference. */
    replay(
        action: Action,
        variables: RunVariables,
    ): Promise<{ readonly performed: readonly Action[] }>;
    /** Replay with Stagehand's selfHeal (one re-inference if the selector fails). */
    replayHealing(
        action: Action,
        variables: RunVariables,
    ): Promise<{ readonly performed: readonly Action[] }>;
    /** Carry out a natural-language instruction (inference). */
    act(
        instruction: string,
        variables: RunVariables,
    ): Promise<{
        readonly success: boolean;
        readonly performed: readonly Action[];
        readonly message: string;
    }>;
    /**
     * Candidate actions for an instruction, without acting. With
     * `variables`, values appear as `%name%` placeholders in the arguments.
     */
    observe(instruction: string, variables?: RunVariables): Promise<readonly Action[]>;
    /** Structured extraction against a JSON Schema. */
    /**
     * Read structured data; with `screenshot`, a viewport screenshot goes to
     * the model too (routed to the vision model by the model bridge).
     */
    extract(
        instruction: string,
        schema: Record<string, unknown>,
        options?: ExtractOptions,
    ): Promise<unknown>;
    screenshot(): Promise<Buffer>;
    /** Completed downloads since the session started (in order). */
    completedDownloads(): readonly CompletedDownload[];
    /**
     * The `confirm` / `prompt` the page waits on, if any. While it is open
     * the page does nothing: actions return as soon as one opens, page
     * reads fail at once ({@link DialogOpenError}).
     */
    openDialog(): JsDialog | undefined;
    /** Wait up to `timeoutMs` for a `confirm` / `prompt` to open. */
    waitForDialog(timeoutMs: number): Promise<JsDialog | undefined>;
    /** Answer the open dialog: OK (true) or Cancel (false); `promptText` for a prompt. */
    answerDialog(accept: boolean, promptText?: string): Promise<JsDialog>;
}

/** How long a function run in the page may take. */
export const EVALUATE_TIMEOUT_MS = 15_000;

/** How often a long Stagehand call checks that its page still answers. */
export const FREEZE_CHECK_MS = 20_000;

/** How long the page may take to answer that check. */
const LIVENESS_TIMEOUT_MS = 10_000;

/**
 * The page's tab stopped answering (its renderer froze: no script, no
 * DevTools command ran any more) and was reloaded to get it back.
 */
export class PageFrozenError extends Error {
    override readonly name = "PageFrozenError";

    constructor() {
        super(
            "The page stopped responding (its tab froze) and was reloaded. Check where it is now (read_page) and repeat what was interrupted.",
        );
    }
}

/** A call that did not settle before its deadline. */
export class DeadlineError extends Error {
    override readonly name = "DeadlineError";
}

/**
 * A promise that fails when the given one has not settled in time.
 *
 * @param promise The work.
 * @param ms Deadline.
 * @param message Error text on timeout.
 * @returns The work's result.
 * @throws DeadlineError(message) on timeout, or the work's own error.
 */
export async function withDeadline<T>(
    promise: Promise<T>,
    ms: number,
    message: string,
): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new DeadlineError(message)), ms);
    });
    try {
        return await Promise.race([promise, deadline]);
    } finally {
        clearTimeout(timer);
    }
}

/** How long a navigation may take until the document is parsed. */
export const GOTO_TIMEOUT_MS = 45_000;

/** Extra time before our own guard gives up on a navigation Stagehand did not end. */
const GOTO_TIMEOUT_GRACE_MS = 5000;

/** Tries of a Stagehand call that fails on a frame swap. */
const FRAME_SWAP_ATTEMPTS = 3;

/**
 * Whether an error comes from the page replacing its frames during the
 * call (navigation, redirect) rather than from the call itself.
 *
 * @param message Error message.
 * @returns Whether a retry after the page settled may work.
 */
export function isFrameSwapError(message: string): boolean {
    return /extension world not ready|frame with the given id was not found|execution context was destroyed|cannot find context with specified id|frame (?:was )?detached|inspected target navigated/i.test(
        message,
    );
}

/** Factory for Stagehand instances with or without selfHeal (same model). */
export type StagehandFactory = (selfHeal: boolean) => Promise<Stagehand>;

/**
 * {@link BrowserDriver} on Stagehand. Keeps one page; switches between a
 * plain and a selfHeal instance on demand (the extension accepts one
 * client, so a switch recreates the instance on the same handle).
 */
export class StagehandDriver implements BrowserDriver {
    private stagehand: Stagehand | undefined;
    private healing = false;
    private page: Page | undefined;
    /** Tab opened for the start page, also when opening it failed. */
    private startTabId: string | undefined;
    /**
     * Serializes {@link ready}: calls that overlap (the live view asking
     * for the tab while the runner starts its first step) would otherwise
     * each open a tab or a Stagehand instance of their own.
     */
    private readying: Promise<unknown> = Promise.resolve();
    private readonly downloads: CompletedDownload[] = [];
    /** Downloads that began and have not completed yet, by guid. */
    private readonly pendingDownloads = new Map<
        string,
        { suggestedFilename: string; url: string }
    >();
    /** Called for every download that completed (e.g. to tell the user at once). */
    onDownloadCompleted: ((download: CompletedDownload) => void) | undefined;
    /** Diagnostics for the log: tab changes and pages that stopped answering. */
    onDiagnostic: ((message: string) => void) | undefined;
    /** The page's native dialogs (alerts confirmed, confirms held). */
    private readonly dialogs: DialogGate;

    /**
     * @param factory Creates a Stagehand instance on the session's handle.
     * @param cdp Browser-level CDP client (download events).
     * @param startUrl Page opened first.
     */
    constructor(
        private readonly factory: StagehandFactory,
        private readonly cdp: RawCdp,
        private readonly startUrl: string,
    ) {
        this.dialogs = new DialogGate(cdp, {
            info: (message) => this.onDiagnostic?.(message),
            warn: (message) => this.onDiagnostic?.(message),
        });
        const pending = this.pendingDownloads;
        cdp.on((event) => {
            if (event.method === "Browser.downloadWillBegin") {
                pending.set(String(event.params.guid), {
                    suggestedFilename: String(event.params.suggestedFilename ?? "download"),
                    url: String(event.params.url ?? ""),
                });
                void this.closeDownloadTab(String(event.params.frameId ?? "")).catch(
                    () => undefined,
                );
            } else if (
                event.method === "Browser.downloadProgress" &&
                event.params.state === "canceled"
            ) {
                pending.delete(String(event.params.guid));
            } else if (
                event.method === "Browser.downloadProgress" &&
                event.params.state === "completed"
            ) {
                const guid = String(event.params.guid);
                const begin = pending.get(guid);
                pending.delete(guid);
                const download: CompletedDownload = {
                    guid,
                    suggestedFilename: begin?.suggestedFilename ?? "download",
                    url: begin?.url ?? "",
                    bytes: Number(event.params.receivedBytes ?? 0),
                };
                this.downloads.push(download);
                this.onDownloadCompleted?.(download);
            } else if (
                event.method === "Target.detachedFromTarget" &&
                this.page !== undefined &&
                event.params.targetId === this.page.pageId
            ) {
                this.onDiagnostic?.(
                    `browser driver: the tab the automation works on (${this.page.pageId}) was closed or detached`,
                );
            }
        });
    }

    /**
     * A link with `target="_blank"` that turns into a download (PDFs: `TargetPersona`
     * answers them with `Content-Disposition: attachment` instead of
     * letting the viewer open them) can leave an empty tab behind. Close it, so the
     * automation and the screencast stay on the page they work on. A main
     * frame's id is its target id; downloads from the automation's own tab
     * or from subframes are left alone.
     *
     * @param frameId Frame that started the download.
     */
    private async closeDownloadTab(frameId: string): Promise<void> {
        if (frameId === "" || frameId === this.page?.pageId) {
            return;
        }
        // Chromium closes a tab opened only for a download by itself; give it the chance.
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const { targetInfos } = await this.cdp.send<{
            targetInfos: { targetId: string; type: string; url: string }[];
        }>("Target.getTargets");
        const tab = targetInfos.find((t) => t.targetId === frameId && t.type === "page");
        if (tab && (tab.url === "" || tab.url === "about:blank")) {
            this.onDiagnostic?.(
                `browser driver: closing the empty tab ${tab.targetId} a download left behind`,
            );
            await this.cdp.send("Target.closeTarget", { targetId: tab.targetId });
        }
    }

    /**
     * The instance in the wanted mode, with the page opened. One call at a
     * time (see {@link readying}).
     *
     * @param healing selfHeal on/off.
     * @returns Stagehand and page.
     */
    private ready(healing = false): Promise<{ stagehand: Stagehand; page: Page }> {
        const next = this.readying.then(() => this.readyNow(healing));
        this.readying = next.catch(() => undefined);
        return next;
    }

    /**
     * {@link ready} without the serialization.
     *
     * @param healing selfHeal on/off.
     * @returns Stagehand and page.
     */
    private async readyNow(healing: boolean): Promise<{ stagehand: Stagehand; page: Page }> {
        if (this.stagehand === undefined || this.healing !== healing) {
            const hadPage = this.page !== undefined;
            this.stagehand = await this.factory(healing);
            this.healing = healing;
            if (hadPage) {
                // Page objects belong to the instance that opened them; the
                // previous instance is closed now. Take the same tab over.
                const previousId = this.page?.pageId;
                const context = this.stagehand.browser.context;
                const pages = await context.pages();
                // The same tab by id: the active one may be a tab a click opened.
                this.page =
                    pages.find((page) => page.pageId === previousId) ??
                    (await context.activePage()) ??
                    pages.at(-1);
                this.onDiagnostic?.(
                    `browser driver: switched Stagehand to ${healing ? "self-healing" : "normal"} mode; it took over tab ${this.page?.pageId ?? "none"} (was ${previousId ?? "none"}${this.page?.pageId === previousId ? ", the same" : ", A DIFFERENT ONE"})`,
                );
            }
        }
        if (this.page === undefined) {
            this.page = await this.openStartTab(this.stagehand);
        }
        return { stagehand: this.stagehand, page: this.page };
    }

    /**
     * Open the automation's tab on the start page — once. When Stagehand
     * fails while opening it (its engine did not come up in the page), the
     * tab stays open: the next attempt takes that tab over instead of
     * opening one more, so failed attempts do not pile up tabs.
     *
     * @param stagehand Stagehand instance.
     * @returns The tab.
     * @throws The opening error, when no tab could be taken over.
     */
    private async openStartTab(stagehand: Stagehand): Promise<Page> {
        const context = stagehand.browser.context;
        if (this.startTabId !== undefined) {
            const pages = await context.pages();
            const opened = pages.find((page) => page.pageId === this.startTabId);
            if (opened !== undefined) {
                this.onDiagnostic?.(
                    `browser driver: took over tab ${opened.pageId}, which an earlier attempt opened`,
                );
                return opened;
            }
        }
        const before = new Set((await context.pages()).map((page) => page.pageId));
        try {
            const page = await context.newPage(this.startUrl);
            this.startTabId = page.pageId;
            this.onDiagnostic?.(`browser driver: opened tab ${page.pageId} for the automation`);
            return page;
        } catch (error) {
            const added = (await context.pages().catch(() => [])).find(
                (page) => !before.has(page.pageId),
            );
            this.startTabId = added?.pageId;
            this.onDiagnostic?.(
                `browser driver: opening the start page ${this.startUrl} failed${added ? ` (tab ${added.pageId} stays and is taken over next time)` : ""}: ${error instanceof Error ? error.message : String(error)}`,
            );
            throw error;
        }
    }

    /**
     * CDP target id of the automation's tab, without opening it (for a
     * viewer, which must not open tabs itself).
     *
     * @returns Target id, or undefined before the tab exists.
     */
    currentTargetId(): string | undefined {
        return this.page?.pageId ?? this.startTabId;
    }

    /**
     * Open a URL and wait until its document is parsed (not for every
     * image or script). A page that never gets there fails after
     * {@link GOTO_TIMEOUT_MS} — also when Stagehand's own timeout does not
     * fire — instead of blocking the run.
     *
     * @param url URL.
     * @throws When the page did not load in time.
     */
    async goto(url: string): Promise<void> {
        const { page } = await this.ready();
        await withDeadline(
            page.goto(url, { waitUntil: "domcontentloaded", timeout: GOTO_TIMEOUT_MS }),
            GOTO_TIMEOUT_MS + GOTO_TIMEOUT_GRACE_MS,
            `${url} did not load within ${GOTO_TIMEOUT_MS / 1000} s (the page may be broken or very slow)`,
        ).catch(async (error: unknown) => {
            if (error instanceof DeadlineError) {
                await this.reportTabs(`opening ${url} did not end`);
            }
            throw error;
        });
    }

    /**
     * Wait for downloads a click may have started: up to `beginMs` for one
     * to begin, then until every begun download completed (at most
     * `completeMs`). Lets a slow download count for the click that
     * started it instead of surprising the next step.
     *
     * @param beginMs How long to wait for a download to begin.
     * @param completeMs How long to wait for begun downloads to complete.
     */
    async settleDownloads(beginMs: number, completeMs = 30_000): Promise<void> {
        const started = Date.now();
        while (this.pendingDownloads.size === 0 && Date.now() - started < beginMs) {
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const completeStarted = Date.now();
        while (this.pendingDownloads.size > 0 && Date.now() - completeStarted < completeMs) {
            await new Promise((resolve) => setTimeout(resolve, 200));
        }
    }

    /** How often a long Stagehand call checks its page (tests shorten it). */
    freezeCheckMs = FREEZE_CHECK_MS;

    /** How long the page may take to answer that check (tests shorten it). */
    livenessTimeoutMs = LIVENESS_TIMEOUT_MS;

    /**
     * Wait for a Stagehand call, checking every {@link FREEZE_CHECK_MS}
     * that its page still answers: a frozen tab never lets the call end.
     *
     * @param call The running call.
     * @returns Its result.
     * @throws {PageFrozenError} When the page froze (it was reloaded).
     * @throws The call's own error.
     */
    private async watchForFreeze<T>(call: Promise<T>): Promise<T> {
        const settled = call.then(
            (value) => ({ value }),
            (error: unknown) => ({ error }),
        );
        for (;;) {
            let timer: NodeJS.Timeout | undefined;
            const tick = new Promise<"tick">((resolve) => {
                timer = setTimeout(() => resolve("tick"), this.freezeCheckMs);
            });
            const outcome = await Promise.race([settled, tick]);
            clearTimeout(timer);
            if (outcome !== "tick") {
                if ("error" in outcome) {
                    throw outcome.error;
                }
                return outcome.value;
            }
            if (await this.reloadIfFrozen()) {
                throw new PageFrozenError();
            }
        }
    }

    /**
     * Ask the tab for a trivial value over a DevTools session of our own;
     * reload it when it does not answer. A reload revives a frozen tab, and
     * the calls hanging on it then end.
     *
     * @returns Whether the tab was frozen (and reloaded).
     */
    private async reloadIfFrozen(): Promise<boolean> {
        const targetId = this.page?.pageId;
        if (targetId === undefined) {
            return false;
        }
        let sessionId: string | undefined;
        try {
            ({ sessionId } = await withDeadline(
                this.cdp.send<{ sessionId: string }>("Target.attachToTarget", {
                    targetId,
                    flatten: true,
                }),
                this.livenessTimeoutMs,
                "attaching to the tab did not answer",
            ));
            const isAnswering = await withDeadline(
                this.cdp.send("Runtime.evaluate", { expression: "1" }, sessionId),
                this.livenessTimeoutMs,
                "the tab did not answer",
            ).then(
                () => true,
                (error: unknown) => {
                    if (error instanceof DeadlineError) {
                        return false;
                    }
                    throw error;
                },
            );
            if (isAnswering) {
                return false;
            }
            await this.reportTabs(
                `the tab did not answer within ${this.livenessTimeoutMs / 1000} s (frozen); reloading it`,
            );
            await withDeadline(
                this.cdp.send("Page.reload", {}, sessionId),
                this.livenessTimeoutMs * 2,
                "reloading the frozen tab did not answer",
            );
            return true;
        } catch (error) {
            this.onDiagnostic?.(
                `browser driver: checking whether tab ${targetId} froze failed: ${error instanceof Error ? error.message : String(error)}`,
            );
            return false;
        } finally {
            if (sessionId !== undefined) {
                this.cdp.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
            }
        }
    }

    /**
     * Log the browser's tabs and which one Stagehand works on, after a call
     * hung (to tell a broken page from a lost or wrong tab).
     *
     * @param what What hung.
     */
    private async reportTabs(what: string): Promise<void> {
        const pageId = this.page?.pageId;
        try {
            const { targetInfos } = await withDeadline(
                this.cdp.send<{
                    targetInfos: {
                        targetId: string;
                        type: string;
                        url: string;
                        attached: boolean;
                    }[];
                }>("Target.getTargets"),
                5000,
                "Target.getTargets did not answer",
            );
            const tabs = targetInfos
                .filter((target) => target.type === "page")
                .map(
                    (target) =>
                        `${target.targetId === pageId ? "* " : ""}${target.targetId} ${target.url}${target.attached ? "" : " (not attached)"}`,
                );
            const isKnown = targetInfos.some((target) => target.targetId === pageId);
            this.onDiagnostic?.(
                `browser driver: ${what}. Stagehand works on tab ${pageId ?? "none"}${isKnown ? "" : ", WHICH NO LONGER EXISTS"}. Tabs (* = Stagehand's): ${tabs.join(" | ")}`,
            );
        } catch (error) {
            this.onDiagnostic?.(
                `browser driver: ${what}; listing the tabs failed too: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    async url(): Promise<string> {
        const { page } = await this.ready();
        return page.url();
    }

    /**
     * CDP target id of the tab Stagehand works on (Stagehand's `pageId` is
     * the target id), for the screencast.
     *
     * @returns Target id.
     */
    async pageTargetId(): Promise<string> {
        const { page } = await this.ready();
        return page.pageId;
    }

    /**
     * Work on another tab from now on (the one the user ended up on in
     * direct control, e.g. a tab a link opened).
     *
     * @param targetId CDP target id of the tab.
     * @returns Whether Stagehand knows that tab (false: it stays on its own).
     */
    async switchToTab(targetId: string): Promise<boolean> {
        const { stagehand, page } = await this.ready();
        if (page.pageId === targetId) {
            return true;
        }
        const pages = await stagehand.browser.context.pages();
        const tab = pages.find((candidate) => candidate.pageId === targetId);
        if (tab === undefined) {
            return false;
        }
        this.page = tab;
        this.onDiagnostic?.(
            `browser driver: switched to tab ${targetId} (was ${page.pageId}) to follow the user`,
        );
        return true;
    }

    /**
     * Run a function in the page. Fails after {@link EVALUATE_TIMEOUT_MS}
     * instead of waiting forever when the page (or Stagehand's link to it)
     * never answers, e.g. after a navigation that left a broken document.
     *
     * @param fn Page function.
     * @param arg Its argument.
     * @returns Its result.
     * @throws When the page did not answer in time.
     */
    async evaluate<R, A>(fn: (arg: A) => R, arg: A): Promise<R> {
        this.refuseWhileDialog();
        const { page } = await this.ready();
        return withDeadline(
            page.evaluate(fn, arg),
            EVALUATE_TIMEOUT_MS,
            `the page did not answer within ${EVALUATE_TIMEOUT_MS / 1000} s (it may be broken or still loading)`,
        ).catch(async (error: unknown) => {
            if (error instanceof DeadlineError) {
                await this.reportTabs(
                    `a function in the page did not answer within ${EVALUATE_TIMEOUT_MS / 1000} s`,
                );
                if (await this.reloadIfFrozen()) {
                    throw new PageFrozenError();
                }
            }
            throw error;
        });
    }

    async replay(
        action: Action,
        variables: RunVariables,
    ): Promise<{ readonly performed: readonly Action[] }> {
        this.refuseWhileDialog();
        return this.withFrameRetry(async () => {
            const { stagehand, page } = await this.ready(false);
            const result = await this.untilDialog(
                stagehand.act(stagehandAction(action), { page, variables }),
            );
            if (result === "dialog") {
                // The click opened a dialog: it was done, the page now waits for an answer.
                return { performed: [action] };
            }
            if (!result.data.success) {
                throw new Error(result.data.message);
            }
            return { performed: result.data.actions };
        });
    }

    async replayHealing(
        action: Action,
        variables: RunVariables,
    ): Promise<{ readonly performed: readonly Action[] }> {
        this.refuseWhileDialog();
        return this.withFrameRetry(async () => {
            const { stagehand, page } = await this.ready(true);
            const result = await this.untilDialog(
                stagehand.act(stagehandAction(action), { page, variables }),
            );
            if (result === "dialog") {
                // The click opened a dialog: it was done, the page now waits for an answer.
                return { performed: [action] };
            }
            if (!result.data.success) {
                throw new Error(result.data.message);
            }
            return { performed: result.data.actions };
        });
    }

    async act(
        instruction: string,
        variables: RunVariables,
    ): Promise<{
        readonly success: boolean;
        readonly performed: readonly Action[];
        readonly message: string;
    }> {
        this.refuseWhileDialog();
        return this.withFrameRetry(async () => {
            const { stagehand, page } = await this.ready(false);
            const result = await this.untilDialog(stagehand.act(instruction, { page, variables }));
            if (result === "dialog") {
                // Which element was clicked is unknown: the call never returned.
                return {
                    success: true,
                    performed: [],
                    message:
                        "the action opened a dialog the page now waits on, but which element it clicked is unknown, so it could not be recorded: answer the dialog with Cancel and record=false, then do the action again",
                };
            }
            if (!result.data.success && isFrameSwapError(result.data.message)) {
                // Nothing was done yet: the locator could not reach the page.
                throw new Error(result.data.message);
            }
            return {
                success: result.data.success,
                performed: result.data.actions,
                message: result.data.message,
            };
        });
    }

    async observe(instruction: string, variables?: RunVariables): Promise<readonly Action[]> {
        this.refuseWhileDialog();
        return this.withFrameRetry(async () => {
            const { stagehand, page } = await this.ready(false);
            return (
                await stagehand.observe(instruction, {
                    page,
                    ...(variables === undefined ? {} : { variables }),
                })
            ).data;
        });
    }

    async extract(
        instruction: string,
        schema: Record<string, unknown>,
        options?: ExtractOptions,
    ): Promise<unknown> {
        this.refuseWhileDialog();
        return this.withFrameRetry(() => this.extractOnce(instruction, schema, options));
    }

    openDialog(): JsDialog | undefined {
        return this.dialogs.current();
    }

    waitForDialog(timeoutMs: number): Promise<JsDialog | undefined> {
        return this.dialogs.waitForOpen(timeoutMs);
    }

    answerDialog(accept: boolean, promptText?: string): Promise<JsDialog> {
        return this.dialogs.answer(accept, promptText);
    }

    /**
     * The alerts and "leave page?" dialogs confirmed automatically since
     * the last call (for the recording's pilot).
     *
     * @returns Them, oldest first.
     */
    takeAutoAnsweredDialogs(): JsDialog[] {
        return this.dialogs.takeAutoAnswered();
    }

    /**
     * Refuse a page call while a dialog blocks the page (it would hang
     * until the call's deadline).
     *
     * @throws {DialogOpenError} When a `confirm` / `prompt` is open.
     */
    private refuseWhileDialog(): void {
        const open = this.dialogs.current();
        if (open !== undefined) {
            throw new DialogOpenError(open);
        }
    }

    /**
     * Wait for an action, or for a dialog it opens — whichever comes first:
     * the action itself never returns while the dialog is open. When the
     * dialog wins, the action's late result or error is dropped.
     *
     * @param action The running action.
     * @returns Its result, or `"dialog"` when a dialog opened first.
     * @throws {DialogOpenError} When a dialog was open before the action.
     * @throws The action's error.
     */
    private async untilDialog<T>(action: Promise<T>): Promise<T | "dialog"> {
        const open = this.dialogs.current();
        if (open !== undefined) {
            action.catch(() => undefined);
            throw new DialogOpenError(open);
        }
        const next = this.dialogs.nextOpening();
        try {
            const winner = await Promise.race([
                action.then((value) => ({ value })),
                next.opened.then(() => "dialog" as const),
            ]);
            if (winner === "dialog") {
                action.catch(() => undefined);
                return "dialog";
            }
            return winner.value;
        } finally {
            next.cancel();
        }
    }

    /**
     * Run a Stagehand call again when it failed because the page swapped
     * its frames underneath it (a navigation or client-side redirect: the
     * new frame's Stagehand content script is not loaded yet). Waits for the
     * page to settle before each retry. Other errors pass through.
     *
     * @param operation The call.
     * @returns Its result.
     * @throws The last error when it still fails after the retries.
     */
    private async withFrameRetry<T>(operation: () => Promise<T>): Promise<T> {
        for (let attempt = 1; ; attempt++) {
            try {
                return await this.watchForFreeze(operation());
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                if (attempt >= FRAME_SWAP_ATTEMPTS || !isFrameSwapError(message)) {
                    throw error;
                }
                await waitForStablePage(this, 800, 8000).catch(() => undefined);
            }
        }
    }

    /**
     * One extract call.
     *
     * @param instruction What to read.
     * @param schema JSON Schema of the result.
     * @param options Whether to send a screenshot along.
     * @returns The data.
     */
    private async extractOnce(
        instruction: string,
        schema: Record<string, unknown>,
        options?: ExtractOptions,
    ): Promise<unknown> {
        const { stagehand, page } = await this.ready(false);
        // Link fields must be marked, or Stagehand returns element ids for them.
        const zodSchema = z.fromJSONSchema(
            markLinkFields(schema) as Parameters<typeof z.fromJSONSchema>[0],
        );
        // Stagehand pins its own zod copy; schemas from ours work at runtime
        // (structural), only the nominal types differ.
        return (
            await stagehand.extract(instruction, zodSchema as never, {
                page,
                ...(options?.screenshot ? { screenshot: true } : {}),
            })
        ).data;
    }

    /**
     * URLs of the open tabs other than the one the automation works on
     * (tabs a click opened, e.g. a document shown in a new tab).
     *
     * @returns URLs.
     */
    async otherTabUrls(): Promise<string[]> {
        const { page } = await this.ready();
        const { targetInfos } = await this.cdp.send<{
            targetInfos: { targetId: string; type: string; url: string }[];
        }>("Target.getTargets");
        return targetInfos
            .filter((target) => target.type === "page" && target.targetId !== page.pageId)
            .map((target) => target.url);
    }

    /**
     * Put the browser into the state a later run starts from, for test
     * runs during a recording. `restarted`: the session cookies are gone
     * and the tab's session storage is empty, as after the browser
     * restarts with the kept profile (persistent cookies and site storage
     * stay — a remembered device stays remembered). `fresh`: every cookie
     * and the given origins' storage are gone, as on a first run.
     *
     * @param mode Which state.
     * @param origins Origins whose storage `fresh` clears (e.g. `https://bank.example`).
     * @returns How many cookies were removed.
     */
    async resetBrowserState(
        mode: "restarted" | "fresh",
        origins: readonly string[],
    ): Promise<{ readonly cookiesRemoved: number }> {
        // Session storage lives per tab; a later run opens a new one.
        await this.evaluate(() => {
            sessionStorage.clear();
        }, undefined).catch(() => undefined);
        const { page } = await this.ready();
        const { cookies } = await this.cdp.send<{ cookies: Record<string, unknown>[] }>(
            "Storage.getCookies",
        );
        await this.cdp.send("Storage.clearCookies");
        if (mode === "fresh") {
            // Site data is cleared through the tab: on the browser target it fails.
            const { sessionId } = await this.cdp.send<{ sessionId: string }>(
                "Target.attachToTarget",
                { targetId: page.pageId, flatten: true },
            );
            try {
                for (const origin of origins) {
                    await this.cdp.send(
                        "Storage.clearDataForOrigin",
                        { origin, storageTypes: FRESH_STORAGE_TYPES },
                        sessionId,
                    );
                }
            } finally {
                await this.cdp
                    .send("Target.detachFromTarget", { sessionId })
                    .catch(() => undefined);
            }
            return { cookiesRemoved: cookies.length };
        }
        const kept = cookies.filter((cookie) => cookie.session !== true);
        if (kept.length > 0) {
            await this.cdp.send("Storage.setCookies", { cookies: kept.map(toCookieParam) });
        }
        return { cookiesRemoved: cookies.length - kept.length };
    }

    async screenshot(): Promise<Buffer> {
        const { page } = await this.ready();
        return Buffer.from(await page.screenshot({ type: "png" } as never));
    }

    completedDownloads(): readonly CompletedDownload[] {
        return this.downloads;
    }
}

/**
 * An action as Stagehand knows it: without our own fields (`css`, `inRow`).
 *
 * @param action Recorded action.
 * @returns Selector, description, method and arguments only.
 */
function stagehandAction(action: Action): Action {
    return {
        selector: action.selector,
        description: action.description,
        ...(action.method === undefined ? {} : { method: action.method }),
        ...(action.arguments === undefined ? {} : { arguments: action.arguments }),
    };
}

/** Site data `fresh` clears per origin (cookies are cleared separately). */
const FRESH_STORAGE_TYPES =
    "local_storage,indexeddb,cache_storage,service_workers,file_systems,websql";

/** Fields of a CDP `Network.Cookie` that `Network.CookieParam` accepts. */
const COOKIE_PARAM_FIELDS = [
    "name",
    "value",
    "domain",
    "path",
    "secure",
    "httpOnly",
    "sameSite",
    "expires",
    "priority",
    "sourceScheme",
    "sourcePort",
    "partitionKey",
] as const;

/**
 * A cookie as read by `Storage.getCookies`, in the shape `Storage.setCookies` takes.
 *
 * @param cookie Cookie read from the browser.
 * @returns Cookie to set.
 */
export function toCookieParam(cookie: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(
        COOKIE_PARAM_FIELDS.filter((field) => cookie[field] !== undefined).map((field) => [
            field,
            cookie[field],
        ]),
    );
}
