import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { DialogGate } from "./JsDialogs.js";
import type { CdpEvent, RawCdp } from "./RawCdp.js";

/** Fake browser connection: records commands, emits events on demand. */
class FakeCdp {
    readonly sent: { method: string; params: unknown; sessionId?: string }[] = [];
    private readonly listeners = new Set<(event: CdpEvent) => void>();

    async send(method: string, params: unknown, sessionId?: string): Promise<unknown> {
        this.sent.push({ method, params, ...(sessionId === undefined ? {} : { sessionId }) });
        return {};
    }
    on(listener: (event: CdpEvent) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }
    emit(event: CdpEvent): void {
        for (const listener of this.listeners) {
            listener(event);
        }
    }
    opening(type: string, message: string, sessionId = "tab-1"): void {
        this.emit({
            method: "Page.javascriptDialogOpening",
            params: { type, message, url: "https://example.com/" },
            sessionId,
        } as CdpEvent);
    }
}

/** A gate on a fake connection. */
function gate(): { cdp: FakeCdp; dialogs: DialogGate } {
    const cdp = new FakeCdp();
    const dialogs = new DialogGate(cdp as unknown as RawCdp, { info: () => {}, warn: () => {} });
    return { cdp, dialogs };
}

describe("DialogGate", () => {
    it("confirms alerts and 'leave page?' at once and remembers them", () => {
        const { cdp, dialogs } = gate();
        cdp.opening("alert", "Saved");
        cdp.opening("beforeunload", "");
        assert.equal(dialogs.current(), undefined);
        assert.deepEqual(
            cdp.sent.map((command) => [command.method, command.params, command.sessionId]),
            [
                ["Page.handleJavaScriptDialog", { accept: true }, "tab-1"],
                ["Page.handleJavaScriptDialog", { accept: true }, "tab-1"],
            ],
        );
        assert.deepEqual(
            dialogs.takeAutoAnswered().map((dialog) => dialog.type),
            ["alert", "beforeunload"],
        );
        assert.deepEqual(dialogs.takeAutoAnswered(), []);
    });

    it("holds a confirm until it is answered, on the tab that opened it", async () => {
        const { cdp, dialogs } = gate();
        const waiting = dialogs.waitForOpen(1000);
        cdp.opening("confirm", "Really cancel?", "tab-2");
        assert.equal((await waiting)?.message, "Really cancel?");
        assert.equal(cdp.sent.length, 0);
        await dialogs.answer(false);
        assert.deepEqual(cdp.sent, [
            {
                method: "Page.handleJavaScriptDialog",
                params: { accept: false },
                sessionId: "tab-2",
            },
        ]);
        assert.equal(dialogs.current(), undefined);
    });

    it("passes the text only to a prompt", async () => {
        const { cdp, dialogs } = gate();
        cdp.opening("prompt", "Your name?");
        await dialogs.answer(true, "Alex");
        assert.deepEqual(cdp.sent[0]?.params, { accept: true, promptText: "Alex" });
    });

    it("forgets a dialog that closed or whose tab went away", () => {
        const { cdp, dialogs } = gate();
        cdp.opening("confirm", "Sure?");
        cdp.emit({
            method: "Page.javascriptDialogClosed",
            params: {},
            sessionId: "tab-1",
        } as CdpEvent);
        assert.equal(dialogs.current(), undefined);
        cdp.opening("confirm", "Sure?");
        cdp.emit({
            method: "Target.detachedFromTarget",
            params: { sessionId: "tab-1" },
        } as CdpEvent);
        assert.equal(dialogs.current(), undefined);
    });

    it("gives up waiting when no dialog opens", async () => {
        const { dialogs } = gate();
        assert.equal(await dialogs.waitForOpen(10), undefined);
    });

    it("refuses an answer without an open dialog", async () => {
        const { dialogs } = gate();
        await assert.rejects(dialogs.answer(true), /no dialog is open/);
    });
});
