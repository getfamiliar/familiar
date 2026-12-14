import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { CdpEvent, RawCdp } from "./RawCdp.js";
import {
    asAttachment,
    chromeFullVersion,
    chromeMajorVersion,
    chromeMetadata,
    isFileBlob,
    isInlinePdf,
    TargetPersona,
} from "./TargetPersona.js";

const UA =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36";

/** Records commands, lets tests emit events and fail chosen methods. */
class FakeCdp {
    readonly sent: { method: string; params: Record<string, unknown>; sessionId?: string }[] = [];
    readonly failing = new Set<string>();
    /** What a tab answers for `document.contentType`. */
    contentType = "text/html";
    private readonly listeners = new Set<(event: CdpEvent) => void>();

    async send(method: string, params: Record<string, unknown> = {}, sessionId?: string) {
        this.sent.push({ method, params, ...(sessionId ? { sessionId } : {}) });
        if (this.failing.has(method)) {
            throw new Error(`${method} broke`);
        }
        if (method === "Browser.getVersion") {
            return { userAgent: UA, product: "Chrome/156.0.7712.33" };
        }
        if (method === "Target.getTargets") {
            return { targetInfos: [] };
        }
        if (method === "Runtime.evaluate" && params.expression === "document.contentType") {
            return { result: { value: this.contentType } };
        }
        return {};
    }
    on(listener: (event: CdpEvent) => void) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }
    emit(event: CdpEvent) {
        for (const listener of this.listeners) {
            listener(event);
        }
    }
}

/** Let queued promise callbacks run. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

const silentLog = { info: () => undefined, warn: () => undefined };

describe("TargetPersona", () => {
    it("sets up an attached target and resumes it, even when a step fails", async () => {
        const cdp = new FakeCdp();
        cdp.failing.add("Fetch.enable");
        await TargetPersona.start(cdp as unknown as RawCdp, silentLog);
        cdp.emit({
            method: "Target.attachedToTarget",
            params: { sessionId: "S1", waitingForDebugger: true, targetInfo: { type: "page" } },
        });
        await flush();
        const forS1 = cdp.sent.filter((c) => c.sessionId === "S1").map((c) => c.method);
        assert.deepEqual(forS1, [
            "Emulation.setUserAgentOverride",
            "Page.enable",
            "Page.addScriptToEvaluateOnNewDocument",
            "Fetch.enable",
            "Target.setAutoAttach",
            "Runtime.runIfWaitingForDebugger",
        ]);
        const override = cdp.sent.find((c) => c.method === "Emulation.setUserAgentOverride");
        assert.equal(override?.params.userAgent, UA);
    });

    it("turns an inline PDF into a download and passes HTML through", async () => {
        const cdp = new FakeCdp();
        await TargetPersona.start(cdp as unknown as RawCdp, silentLog);
        cdp.emit({
            method: "Fetch.requestPaused",
            sessionId: "S1",
            params: {
                requestId: "pdf",
                responseStatusCode: 200,
                responseHeaders: [{ name: "Content-Type", value: "application/pdf" }],
            },
        });
        cdp.emit({
            method: "Fetch.requestPaused",
            sessionId: "S1",
            params: {
                requestId: "html",
                responseStatusCode: 200,
                responseHeaders: [{ name: "content-type", value: "text/html; charset=utf-8" }],
            },
        });
        await flush();
        const pdf = cdp.sent.find((c) => c.params.requestId === "pdf");
        assert.equal(pdf?.method, "Fetch.continueResponse");
        assert.deepEqual((pdf?.params.responseHeaders as unknown[]).at(-1), {
            name: "Content-Disposition",
            value: "attachment",
        });
        assert.equal(
            cdp.sent.find((c) => c.params.requestId === "html")?.method,
            "Fetch.continueRequest",
        );
    });
});

describe("files opened as blob documents", () => {
    /** A tab attached with the given opener, navigated to a URL of a MIME type. */
    const navigate = (cdp: FakeCdp, url: string, mimeType: string) =>
        cdp.emit({
            method: "Page.frameNavigated",
            sessionId: "S2",
            params: { frame: { id: "F", url, mimeType } },
        });
    const attach = (cdp: FakeCdp, openerId?: string) =>
        cdp.emit({
            method: "Target.attachedToTarget",
            params: {
                sessionId: "S2",
                waitingForDebugger: false,
                targetInfo: { targetId: "T2", type: "page", ...(openerId ? { openerId } : {}) },
            },
        });

    it("downloads a non-HTML blob in its tab and closes a tab another one opened", async () => {
        const cdp = new FakeCdp();
        await TargetPersona.start(cdp as unknown as RawCdp, silentLog);
        attach(cdp, "T1");
        navigate(cdp, "blob:https://shop.example/1", "application/pdf");
        await new Promise((resolve) => setTimeout(resolve, 1700));
        const evaluate = cdp.sent.find(
            (c) => c.method === "Runtime.evaluate" && c.sessionId === "S2",
        );
        assert.match(String(evaluate?.params.expression), /a\.download = ""/);
        assert.match(String(evaluate?.params.expression), /blob:https:\/\/shop\.example\/1/);
        assert.deepEqual(cdp.sent.at(-1), {
            method: "Target.closeTarget",
            params: { targetId: "T2" },
        });
    });

    it("downloads a blob tab whose navigation event never came, once", async () => {
        const cdp = new FakeCdp();
        cdp.contentType = "application/pdf";
        await TargetPersona.start(cdp as unknown as RawCdp, silentLog);
        attach(cdp, "T1");
        const changed = () =>
            cdp.emit({
                method: "Target.targetInfoChanged",
                params: {
                    targetInfo: {
                        targetId: "T2",
                        type: "page",
                        url: "blob:https://shop.example/9",
                    },
                },
            });
        changed();
        changed();
        await new Promise((resolve) => setTimeout(resolve, 2800));
        const downloads = cdp.sent.filter(
            (c) =>
                c.method === "Runtime.evaluate" &&
                /a\.download = ""/.test(String(c.params.expression)),
        );
        assert.equal(downloads.length, 1);
        assert.deepEqual(cdp.sent.at(-1), {
            method: "Target.closeTarget",
            params: { targetId: "T2" },
        });
    });

    it("leaves a blob tab alone that shows a web page", async () => {
        const cdp = new FakeCdp();
        await TargetPersona.start(cdp as unknown as RawCdp, silentLog);
        attach(cdp, "T1");
        cdp.emit({
            method: "Target.targetInfoChanged",
            params: {
                targetInfo: { targetId: "T2", type: "page", url: "blob:https://shop.example/h" },
            },
        });
        await new Promise((resolve) => setTimeout(resolve, 1200));
        assert.equal(
            cdp.sent.some((c) => c.method === "Target.closeTarget"),
            false,
        );
    });

    it("reopens the page the automation's own tab showed before", async () => {
        const cdp = new FakeCdp();
        await TargetPersona.start(cdp as unknown as RawCdp, silentLog);
        attach(cdp);
        navigate(cdp, "https://shop.example/invoices", "text/html");
        navigate(cdp, "blob:https://shop.example/2", "image/png");
        await new Promise((resolve) => setTimeout(resolve, 1700));
        assert.deepEqual(cdp.sent.at(-1), {
            method: "Page.navigate",
            params: { url: "https://shop.example/invoices" },
            sessionId: "S2",
        });
    });

    it("leaves HTML blobs and ordinary pages alone", () => {
        assert.ok(isFileBlob("blob:https://shop.example/3", "application/pdf"));
        assert.ok(isFileBlob("blob:https://shop.example/3", "text/csv"));
        assert.ok(isFileBlob("blob:https://shop.example/3", ""));
        assert.ok(!isFileBlob("blob:https://shop.example/3", "text/html"));
        assert.ok(!isFileBlob("blob:https://shop.example/3", "application/xhtml+xml"));
        assert.ok(!isFileBlob("https://shop.example/a.pdf", "application/pdf"));
    });
});

describe("persona helpers", () => {
    it("recognizes inline PDFs only", () => {
        assert.ok(isInlinePdf([{ name: "Content-Type", value: "application/pdf; qs=1" }]));
        assert.ok(
            !isInlinePdf([
                { name: "Content-Type", value: "application/pdf" },
                { name: "Content-Disposition", value: "attachment; filename=a.pdf" },
            ]),
        );
        assert.ok(!isInlinePdf([{ name: "Content-Type", value: "text/html" }]));
    });

    it("keeps the file name of an inline disposition", () => {
        const headers = asAttachment([
            { name: "content-disposition", value: 'inline; filename="invoice.pdf"' },
            { name: "content-type", value: "application/pdf" },
        ]);
        assert.deepEqual(headers.at(-1), {
            name: "Content-Disposition",
            value: 'attachment; filename="invoice.pdf"',
        });
        assert.equal(headers.filter((h) => /disposition/i.test(h.name)).length, 1);
    });

    it("builds Google Chrome client hints from the browser's version", () => {
        assert.equal(chromeMajorVersion(UA), "156");
        assert.equal(chromeFullVersion("Chrome/156.0.7712.33"), "156.0.7712.33");
        const metadata = chromeMetadata("156", "156.0.7712.33");
        assert.deepEqual(
            metadata.brands.map((b) => b.brand),
            ["Not_A Brand", "Google Chrome", "Chromium"],
        );
        assert.equal(metadata.fullVersionList[1]?.version, "156.0.7712.33");
        assert.equal(metadata.platform, "Linux");
    });
});
