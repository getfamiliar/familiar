import type { CdpEvent, RawCdp } from "./RawCdp.js";

/** Native dialog types as CDP names them. */
export type JsDialogType = "alert" | "confirm" | "prompt" | "beforeunload";

/** A native dialog of the page (`alert`, `confirm`, `prompt`, "leave page?"). */
export interface JsDialog {
    readonly type: JsDialogType;
    readonly message: string;
    /** URL of the frame that opened it. */
    readonly url: string;
}

/** A dialog that waits for an answer, with the session to answer on. */
interface HeldDialog extends JsDialog {
    readonly sessionId: string;
}

/** Answered without asking anyone: they only inform or guard leaving the page. */
const AUTO_ACCEPTED_TYPES: ReadonlySet<JsDialogType> = new Set(["alert", "beforeunload"]);

/** Logger of {@link DialogGate}. */
export interface DialogLog {
    info(message: string): void;
    warn(message: string): void;
}

/**
 * The page's native dialogs. While one is open, the page's JavaScript
 * stands still: a click that opened it never returns and every script run
 * in the page hangs. `alert` and "leave page?" are confirmed at once
 * (remembered for {@link takeAutoAnswered}); a `confirm` or `prompt` is a
 * decision — it stays open until {@link answer} is called.
 *
 * Listens on the browser-level connection: `Page.javascriptDialogOpening`
 * arrives on the tab sessions `TargetPersona` enabled the Page domain on.
 */
export class DialogGate {
    private held: HeldDialog | undefined;
    private autoAnswered: JsDialog[] = [];
    private readonly openListeners = new Set<(dialog: JsDialog) => void>();
    private readonly off: () => void;

    /**
     * @param cdp Browser-level CDP client.
     * @param log Logger.
     */
    constructor(
        private readonly cdp: RawCdp,
        private readonly log: DialogLog,
    ) {
        this.off = cdp.on((event) => this.handle(event));
    }

    /** The `confirm` / `prompt` waiting for an answer, if any. */
    current(): JsDialog | undefined {
        return this.held === undefined ? undefined : publicDialog(this.held);
    }

    /**
     * The dialogs confirmed automatically since the last call.
     *
     * @returns Them, oldest first.
     */
    takeAutoAnswered(): JsDialog[] {
        const answered = this.autoAnswered;
        this.autoAnswered = [];
        return answered;
    }

    /**
     * Answer the open `confirm` / `prompt`.
     *
     * @param accept OK (true) or Cancel (false).
     * @param promptText Text for a `prompt` (ignored otherwise).
     * @returns The dialog that was answered.
     * @throws Error when no dialog is open or CDP refuses.
     */
    async answer(accept: boolean, promptText?: string): Promise<JsDialog> {
        const held = this.held;
        if (held === undefined) {
            throw new Error("no dialog is open");
        }
        await this.cdp.send(
            "Page.handleJavaScriptDialog",
            {
                accept,
                ...(held.type === "prompt" && promptText !== undefined ? { promptText } : {}),
            },
            held.sessionId,
        );
        if (this.held === held) {
            this.held = undefined;
        }
        this.log.info(
            `browser dialogs: answered the ${held.type} "${held.message}" with ${accept ? "OK" : "Cancel"}`,
        );
        return publicDialog(held);
    }

    /**
     * Wait until a `confirm` / `prompt` is open.
     *
     * @param timeoutMs Give up after this long.
     * @returns The dialog, or undefined when none opened in time.
     */
    waitForOpen(timeoutMs: number): Promise<JsDialog | undefined> {
        const open = this.current();
        if (open !== undefined) {
            return Promise.resolve(open);
        }
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                this.openListeners.delete(listener);
                resolve(undefined);
            }, timeoutMs);
            const listener = (dialog: JsDialog): void => {
                clearTimeout(timer);
                this.openListeners.delete(listener);
                resolve(dialog);
            };
            this.openListeners.add(listener);
        });
    }

    /**
     * A promise for the next `confirm` / `prompt` that opens (to race an
     * action against, which never returns while the dialog is open).
     *
     * @returns The promise and a function that stops waiting.
     */
    nextOpening(): { readonly opened: Promise<JsDialog>; readonly cancel: () => void } {
        let listener: ((dialog: JsDialog) => void) | undefined;
        const opened = new Promise<JsDialog>((resolve) => {
            listener = (dialog) => {
                if (listener !== undefined) {
                    this.openListeners.delete(listener);
                }
                resolve(dialog);
            };
            this.openListeners.add(listener);
        });
        return {
            opened,
            cancel: () => {
                if (listener !== undefined) {
                    this.openListeners.delete(listener);
                }
            },
        };
    }

    /** Stop listening. */
    stop(): void {
        this.off();
        this.openListeners.clear();
    }

    /**
     * Dialog events.
     *
     * @param event CDP event.
     */
    private handle(event: CdpEvent): void {
        if (event.method === "Page.javascriptDialogOpening" && event.sessionId !== undefined) {
            const dialog: HeldDialog = {
                type: toDialogType(event.params.type),
                message: String(event.params.message ?? ""),
                url: String(event.params.url ?? ""),
                sessionId: event.sessionId,
            };
            if (AUTO_ACCEPTED_TYPES.has(dialog.type)) {
                this.autoAnswered.push(publicDialog(dialog));
                this.log.info(
                    `browser dialogs: confirmed the ${dialog.type} "${dialog.message}" of ${dialog.url} automatically`,
                );
                void this.cdp
                    .send("Page.handleJavaScriptDialog", { accept: true }, dialog.sessionId)
                    .catch((error: unknown) =>
                        this.log.warn(
                            `browser dialogs: confirming the ${dialog.type} "${dialog.message}" failed: ${error instanceof Error ? error.message : String(error)}`,
                        ),
                    );
                return;
            }
            this.held = dialog;
            this.log.info(
                `browser dialogs: the page opened a ${dialog.type} "${dialog.message}" (${dialog.url}); it waits for an answer`,
            );
            for (const listener of [...this.openListeners]) {
                listener(publicDialog(dialog));
            }
            return;
        }
        if (
            (event.method === "Page.javascriptDialogClosed" && event.sessionId !== undefined) ||
            event.method === "Target.detachedFromTarget"
        ) {
            const sessionId =
                event.method === "Page.javascriptDialogClosed"
                    ? event.sessionId
                    : String(event.params.sessionId ?? "");
            if (this.held?.sessionId === sessionId) {
                this.held = undefined;
            }
        }
    }
}

/**
 * A dialog without the session it belongs to.
 *
 * @param dialog Held dialog.
 * @returns What callers see.
 */
function publicDialog(dialog: HeldDialog): JsDialog {
    return { type: dialog.type, message: dialog.message, url: dialog.url };
}

/**
 * CDP's dialog type (unknown values count as `confirm`: they wait for an answer).
 *
 * @param value `Page.javascriptDialogOpening` type.
 * @returns The type.
 */
function toDialogType(value: unknown): JsDialogType {
    return value === "alert" || value === "prompt" || value === "beforeunload" ? value : "confirm";
}

/** A page call refused because a native dialog blocks the page. */
export class DialogOpenError extends Error {
    override readonly name = "DialogOpenError";

    /**
     * @param dialog The open dialog.
     */
    constructor(readonly dialog: JsDialog) {
        super(
            `the page shows a ${dialog.type} dialog ("${dialog.message}") and does nothing until it is answered`,
        );
    }
}
