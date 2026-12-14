import type { CdpEvent, RawCdp } from "./RawCdp.js";

/** Minimal logger (the plugin's or the e2e harness's). */
interface PersonaLog {
    info(message: string): void;
    warn(message: string): void;
}

/** One entry of `navigator.userAgentData` brands. */
export interface UserAgentBrand {
    readonly brand: string;
    readonly version: string;
}

/** `Emulation.UserAgentMetadata` as far as we set it. */
export interface UserAgentMetadata {
    readonly brands: readonly UserAgentBrand[];
    readonly fullVersionList: readonly UserAgentBrand[];
    readonly platform: string;
    readonly platformVersion: string;
    readonly architecture: string;
    readonly model: string;
    readonly mobile: boolean;
    readonly bitness: string;
    readonly wow64: boolean;
}

/** A CDP header entry. */
interface HeaderEntry {
    readonly name: string;
    readonly value: string;
}

/** WebGL identity reported instead of the SwiftShader software renderer. */
export const WEBGL_VENDOR = "Google Inc. (Intel)";
export const WEBGL_RENDERER = "ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)";

/**
 * Runs in every document before the page's own scripts: report a common
 * Intel/Mesa GPU for the unmasked WebGL vendor/renderer (the container
 * has no GPU, and "SwiftShader" is a well-known bot signal). The patched
 * function keeps its name and length and still prints as native code.
 */
export const WEBGL_PATCH_SCRIPT = `(() => {
    const VENDOR = ${JSON.stringify(WEBGL_VENDOR)};
    const RENDERER = ${JSON.stringify(WEBGL_RENDERER)};
    const nativeToString = Function.prototype.toString;
    const originals = new WeakMap();
    const toString = {
        toString() {
            return nativeToString.call(originals.get(this) ?? this);
        },
    }.toString;
    originals.set(toString, nativeToString);
    for (const ctor of [self.WebGLRenderingContext, self.WebGL2RenderingContext]) {
        if (!ctor) continue;
        const original = ctor.prototype.getParameter;
        const getParameter = {
            getParameter(name) {
                if (name === 37445) return VENDOR;
                if (name === 37446) return RENDERER;
                return original.call(this, name);
            },
        }.getParameter;
        originals.set(getParameter, original);
        Object.defineProperty(ctor.prototype, "getParameter", {
            value: getParameter,
            writable: true,
            enumerable: true,
            configurable: true,
        });
    }
    Object.defineProperty(Function.prototype, "toString", {
        value: toString,
        writable: true,
        enumerable: false,
        configurable: true,
    });
})();`;

/** Target types that get the persona (tabs and out-of-process iframes). */
const PERSONA_TARGET_FILTER = [
    { type: "page", exclude: false },
    { type: "iframe", exclude: false },
    { exclude: true },
];

/**
 * What a tab's own session auto-attaches: its out-of-process iframes only.
 * New tabs come through the browser-level auto-attach; attaching them a
 * second time per tab session would make each new tab wait for every one
 * of those sessions.
 */
const TAB_SESSION_TARGET_FILTER = [{ type: "iframe", exclude: false }, { exclude: true }];

/**
 * Make the browser look like an ordinary Linux desktop Chrome in every
 * tab and out-of-process iframe, before the first document runs:
 *
 * - Client hints name "Google Chrome" next to "Chromium" (Debian's
 *   Chromium names only "Chromium");
 * - WebGL reports an Intel/Mesa GPU instead of SwiftShader;
 * - a PDF document is answered with `Content-Disposition: attachment`, so
 *   it downloads instead of opening in the viewer. The viewer itself stays
 *   enabled, so `navigator.plugins` lists the usual PDF plugins.
 * - a tab that shows a `blob:` document other than HTML (a file the page
 *   built in memory and opened — `window.open`, a link, `location = …`)
 *   downloads it from inside that tab; a tab opened just for it is closed
 *   again, the automation's own tab goes back. Nothing is patched in the
 *   page, so sites see no difference.
 *
 * Works on the browser-level connection with auto-attach and
 * `waitForDebuggerOnStart`; every attached target is resumed, even when
 * setting it up failed.
 */
export class TargetPersona {
    private readonly prepared = new Set<string>();
    /** Page targets by session: target id and whether another tab opened it. */
    private readonly pages = new Map<string, { targetId: string; hasOpener: boolean }>();
    /** Last URL per tab that was not a blob document (where its tab returns to). */
    private readonly lastPageUrls = new Map<string, string>();
    /** Blob URLs already handled (each is downloaded once). */
    private readonly handledBlobs = new Set<string>();
    private off: (() => void) | undefined;

    /**
     * @param cdp Browser-level CDP client.
     * @param userAgent The browser's own user agent (unchanged).
     * @param metadata Client hints to report.
     * @param log Logger for setup failures.
     */
    private constructor(
        private readonly cdp: RawCdp,
        private readonly userAgent: string,
        private readonly metadata: UserAgentMetadata,
        private readonly log: PersonaLog,
    ) {}

    /**
     * Read the browser's identity, then attach to all current and future
     * tabs and iframes.
     *
     * @param cdp Browser-level CDP client.
     * @param log Logger.
     * @returns The running persona.
     */
    static async start(cdp: RawCdp, log: PersonaLog): Promise<TargetPersona> {
        const { userAgent, product } = await cdp.send<{ userAgent: string; product: string }>(
            "Browser.getVersion",
        );
        const persona = new TargetPersona(
            cdp,
            userAgent,
            chromeMetadata(chromeMajorVersion(userAgent), chromeFullVersion(product)),
            log,
        );
        persona.off = cdp.on((event) => persona.handle(event));
        // Target URL changes: a safety net for blob documents whose
        // navigation event did not arrive (see onTargetInfoChanged).
        await cdp.send("Target.setDiscoverTargets", { discover: true });
        await cdp.send("Target.setAutoAttach", {
            autoAttach: true,
            waitForDebuggerOnStart: true,
            flatten: true,
            filter: PERSONA_TARGET_FILTER,
        });
        const { targetInfos } = await cdp.send<{
            targetInfos: { targetId: string; type: string; attached: boolean }[];
        }>("Target.getTargets");
        for (const target of targetInfos.filter((t) => t.type === "page")) {
            const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
                targetId: target.targetId,
                flatten: true,
            });
            persona.pages.set(sessionId, { targetId: target.targetId, hasOpener: false });
            await persona.prepare(sessionId, false);
        }
        return persona;
    }

    /** Stop handling events (the connection's close ends the sessions). */
    stop(): void {
        this.off?.();
        this.off = undefined;
    }

    /**
     * Route CDP events.
     *
     * @param event Event.
     */
    private handle(event: CdpEvent): void {
        if (event.method === "Target.attachedToTarget") {
            const sessionId = String(event.params.sessionId ?? "");
            const waiting = event.params.waitingForDebugger === true;
            const info = event.params.targetInfo as
                | { targetId?: string; type?: string; openerId?: string }
                | undefined;
            if (info?.type === "page" && info.targetId && !this.pages.has(sessionId)) {
                this.log.info(
                    `browser persona: new tab ${info.targetId}${info.openerId ? ` opened by ${info.openerId}` : ""}`,
                );
                this.pages.set(sessionId, {
                    targetId: info.targetId,
                    hasOpener: Boolean(info.openerId),
                });
            }
            // A session our own code attached on purpose (screencast, state
            // reset) is no new target: the target was set up already, and
            // making it auto-attach again would add a second waiter for
            // every tab it opens.
            const isOwnAttach = !waiting && event.sessionId === undefined;
            if (isOwnAttach) {
                return;
            }
            void this.prepare(sessionId, waiting);
            return;
        }
        if (event.method === "Target.targetInfoChanged") {
            void this.onTargetInfoChanged(event.params).catch((error: unknown) =>
                this.log.warn(`browser persona: checking a blob tab failed: ${errorText(error)}`),
            );
            return;
        }
        if (event.method === "Target.detachedFromTarget") {
            const sessionId = String(event.params.sessionId ?? "");
            this.prepared.delete(sessionId);
            this.pages.delete(sessionId);
            this.lastPageUrls.delete(sessionId);
            return;
        }
        if (event.method === "Page.frameNavigated" && event.sessionId !== undefined) {
            const frame = event.params.frame as
                | { parentId?: string; url?: string; mimeType?: string }
                | undefined;
            if (frame === undefined || frame.parentId !== undefined) {
                return;
            }
            if (frame.url?.startsWith("blob:")) {
                this.log.info(
                    `browser persona: a tab navigated to ${frame.url} (${frame.mimeType ?? "no MIME type"})`,
                );
            }
            if (!isFileBlob(frame.url ?? "", frame.mimeType ?? "")) {
                if (frame.url) {
                    this.lastPageUrls.set(event.sessionId, frame.url);
                }
                return;
            }
            if (this.handledBlobs.has(frame.url ?? "")) {
                return;
            }
            this.handledBlobs.add(frame.url ?? "");
            void this.saveBlobDocument(event.sessionId, frame.url ?? "").catch((error: unknown) =>
                this.log.warn(
                    `browser persona: downloading ${frame.url} (${frame.mimeType}) failed: ${errorText(error)}`,
                ),
            );
            return;
        }
        if (event.method === "Fetch.requestPaused" && event.sessionId !== undefined) {
            void this.onRequestPaused(event.sessionId, event.params).catch((error: unknown) =>
                this.log.warn(
                    `browser persona: continuing request ${String(event.params.requestId)} failed: ${errorText(error)}`,
                ),
            );
        }
    }

    /**
     * Set up one target and let it run.
     *
     * @param sessionId Flattened session of the target.
     * @param isWaiting Whether the target waits for the debugger.
     */
    async prepare(sessionId: string, isWaiting: boolean): Promise<void> {
        if (sessionId === "" || this.prepared.has(sessionId)) {
            return;
        }
        this.prepared.add(sessionId);
        const steps: [string, Record<string, unknown>][] = [
            [
                "Emulation.setUserAgentOverride",
                { userAgent: this.userAgent, userAgentMetadata: this.metadata },
            ],
            // Without the Page domain enabled the script is accepted but never runs.
            ["Page.enable", {}],
            ["Page.addScriptToEvaluateOnNewDocument", { source: WEBGL_PATCH_SCRIPT }],
            [
                "Fetch.enable",
                { patterns: [{ resourceType: "Document", requestStage: "Response" }] },
            ],
            [
                "Target.setAutoAttach",
                {
                    autoAttach: true,
                    waitForDebuggerOnStart: true,
                    flatten: true,
                    filter: TAB_SESSION_TARGET_FILTER,
                },
            ],
        ];
        try {
            for (const [method, params] of steps) {
                await this.cdp.send(method, params, sessionId).catch((error: unknown) => {
                    this.log.warn(
                        `browser persona: ${method} on session ${sessionId} failed: ${errorText(error)}`,
                    );
                });
            }
        } finally {
            if (isWaiting) {
                await this.cdp
                    .send("Runtime.runIfWaitingForDebugger", {}, sessionId)
                    .catch((error: unknown) =>
                        this.log.warn(
                            `browser persona: resuming session ${sessionId} failed: ${errorText(error)}`,
                        ),
                    );
            }
        }
    }

    /**
     * A tab's URL changed. When a tab shows a `blob:` URL whose navigation
     * event never arrived (seen with tabs a replayed click opened), ask the
     * tab for its document type and download it like
     * {@link saveBlobDocument} does.
     *
     * @param params `Target.targetInfoChanged` parameters.
     */
    private async onTargetInfoChanged(params: Record<string, unknown>): Promise<void> {
        const info = params.targetInfo as
            | { targetId?: string; type?: string; url?: string }
            | undefined;
        const url = info?.url ?? "";
        if (info?.type !== "page" || !url.startsWith("blob:") || this.handledBlobs.has(url)) {
            return;
        }
        // Give the navigation event the first chance.
        await new Promise((resolve) => setTimeout(resolve, BLOB_EVENT_GRACE_MS));
        if (this.handledBlobs.has(url)) {
            return;
        }
        const sessionId = [...this.pages].find(([, page]) => page.targetId === info.targetId)?.[0];
        if (sessionId === undefined) {
            this.log.warn(
                `browser persona: tab ${info.targetId} shows ${url}, but it is not a known tab; it stays open`,
            );
            return;
        }
        const { result } = await this.cdp.send<{ result: { value?: unknown } }>(
            "Runtime.evaluate",
            { expression: "document.contentType", returnByValue: true },
            sessionId,
        );
        const mimeType = typeof result.value === "string" ? result.value : "";
        this.log.info(
            `browser persona: tab ${info.targetId} shows ${url} (${mimeType || "no MIME type"}) without a navigation event`,
        );
        if (!isFileBlob(url, mimeType) || this.handledBlobs.has(url)) {
            return;
        }
        this.handledBlobs.add(url);
        await this.saveBlobDocument(sessionId, url);
    }

    /**
     * A tab shows a file the page built in memory (`blob:`): download it
     * from inside the tab (the blob URL belongs to its origin), then close
     * the tab when another tab opened it, or reopen the page it showed
     * before when it is the automation's own tab.
     *
     * @param sessionId Session of the tab.
     * @param url The blob URL.
     */
    private async saveBlobDocument(sessionId: string, url: string): Promise<void> {
        const page = this.pages.get(sessionId);
        if (page === undefined) {
            this.log.warn(
                `browser persona: a tab showed the file ${url}, but it is not a known tab; it stays open`,
            );
            return;
        }
        this.log.info(
            `browser persona: a tab showed the file ${url}; downloading it, then ${page.hasOpener ? "closing the tab" : "going back"}`,
        );
        await this.cdp.send(
            "Runtime.evaluate",
            { expression: blobDownloadExpression(url), userGesture: true },
            sessionId,
        );
        // Closing or leaving the tab at once could cut the download off before it began.
        await new Promise((resolve) => setTimeout(resolve, BLOB_TAB_GRACE_MS));
        if (page.hasOpener) {
            await this.cdp.send("Target.closeTarget", { targetId: page.targetId });
            return;
        }
        const previous = this.lastPageUrls.get(sessionId);
        if (previous !== undefined) {
            await this.cdp.send("Page.navigate", { url: previous }, sessionId);
        }
    }

    /**
     * A document response arrived: turn an inline PDF into a download,
     * pass everything else through untouched.
     *
     * @param sessionId Session of the target.
     * @param params `Fetch.requestPaused` parameters.
     */
    private async onRequestPaused(
        sessionId: string,
        params: Record<string, unknown>,
    ): Promise<void> {
        const requestId = String(params.requestId);
        const headers = (params.responseHeaders as HeaderEntry[] | undefined) ?? [];
        const status = params.responseStatusCode as number | undefined;
        if (status !== undefined && status >= 200 && status < 300 && isInlinePdf(headers)) {
            await this.cdp.send(
                "Fetch.continueResponse",
                { requestId, responseCode: status, responseHeaders: asAttachment(headers) },
                sessionId,
            );
            return;
        }
        await this.cdp.send("Fetch.continueRequest", { requestId }, sessionId);
    }
}

/** How long a blob tab stays after its download was started. */
const BLOB_TAB_GRACE_MS = 1500;

/** How long the URL-change safety net waits for the regular navigation event. */
const BLOB_EVENT_GRACE_MS = 1000;

/**
 * Whether a document is a file the page built in memory and opened, to be
 * downloaded instead: a `blob:` URL whose content is not a web page.
 *
 * @param url The document's URL.
 * @param mimeType Its MIME type as the browser determined it.
 * @returns True for non-HTML blob documents.
 */
export function isFileBlob(url: string, mimeType: string): boolean {
    return (
        url.startsWith("blob:") && !/^(text\/html|application\/xhtml\+xml)\b/i.test(mimeType.trim())
    );
}

/**
 * Script that downloads a blob URL through a temporary link with a
 * `download` attribute.
 *
 * @param url The blob URL.
 * @returns Expression for `Runtime.evaluate`.
 */
export function blobDownloadExpression(url: string): string {
    return `(() => { const a = document.createElement("a"); a.href = ${JSON.stringify(url)}; a.download = ""; (document.body ?? document.documentElement).appendChild(a); a.click(); a.remove(); })()`;
}

/**
 * Whether a response is a PDF the browser would show inline.
 *
 * @param headers Response headers.
 * @returns True for `application/pdf` without `attachment`.
 */
export function isInlinePdf(headers: readonly HeaderEntry[]): boolean {
    const value = (name: string) =>
        headers.find((h) => h.name.toLowerCase() === name)?.value.toLowerCase() ?? "";
    return (
        value("content-type").split(";")[0]?.trim() === "application/pdf" &&
        !value("content-disposition").includes("attachment")
    );
}

/**
 * The headers with the disposition set to `attachment` (an existing
 * `inline; filename=…` keeps its file name).
 *
 * @param headers Response headers.
 * @returns New headers.
 */
export function asAttachment(headers: readonly HeaderEntry[]): HeaderEntry[] {
    const existing = headers.find((h) => h.name.toLowerCase() === "content-disposition");
    const disposition = existing
        ? existing.value.replace(/^\s*inline\s*(;|$)/i, "attachment$1")
        : "attachment";
    return [
        ...headers.filter((h) => h.name.toLowerCase() !== "content-disposition"),
        {
            name: "Content-Disposition",
            value: /^attachment/i.test(disposition) ? disposition : `attachment; ${disposition}`,
        },
    ];
}

/**
 * Client hints of a Linux desktop Google Chrome on x86-64: the GREASE
 * brand, "Google Chrome" and "Chromium", all in the browser's version.
 *
 * @param major Chrome major version.
 * @param fullVersion Full version.
 * @returns Metadata for `Emulation.setUserAgentOverride`.
 */
export function chromeMetadata(major: string, fullVersion: string): UserAgentMetadata {
    const brands = (version: string, greaseVersion: string): UserAgentBrand[] => [
        { brand: "Not_A Brand", version: greaseVersion },
        { brand: "Google Chrome", version },
        { brand: "Chromium", version },
    ];
    return {
        brands: brands(major, "24"),
        fullVersionList: brands(fullVersion, "24.0.0.0"),
        platform: "Linux",
        platformVersion: "",
        architecture: "x86",
        model: "",
        mobile: false,
        bitness: "64",
        wow64: false,
    };
}

/**
 * Chrome major version in a user agent.
 *
 * @param userAgent User agent.
 * @returns E.g. "141", or "0" when absent.
 */
export function chromeMajorVersion(userAgent: string): string {
    return /Chrome\/(\d+)/.exec(userAgent)?.[1] ?? "0";
}

/**
 * Chrome full version from `Browser.getVersion().product` ("Chrome/141.0.7390.54"; the
 * reduced user agent only carries `NNN.0.0.0`).
 *
 * @param userAgent Product string or user agent.
 * @returns E.g. "141.0.7390.54".
 */
export function chromeFullVersion(userAgent: string): string {
    return /Chrome\/([\d.]+)/.exec(userAgent)?.[1] ?? "0.0.0.0";
}

/**
 * Message of an unknown error.
 *
 * @param error Error.
 * @returns Text.
 */
function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
