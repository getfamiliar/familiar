import type { CdpEvent, RawCdp } from "../runtime/RawCdp.js";
import type { ControlInputEvent } from "../web/Protocol.js";
import { controlInputCommands, type ViewportSize } from "./ControlInput.js";

/** Drop frames for a viewer whose socket buffer is above this. */
const MAX_BUFFERED_BYTES = 2 * 1024 * 1024;

/** A screencast consumer (a web UI socket). */
export interface FrameSink {
    readonly bufferedAmount: number;
    readonly isOpen: boolean;
    send(data: Uint8Array): void;
}

/**
 * Streams JPEG frames of the page the automation works on to the web UI
 * (`Page.startScreencast` on the browser-level CDP connection, beside
 * Stagehand's). Follows new tabs. Slow viewers lose frames instead of
 * stalling the browser; frames are acked after sending.
 */
export class Screencaster {
    private sessionId: string | undefined;
    private targetId: string | undefined;
    /** Tab to return to when a followed new tab closes. */
    private openerTargetId: string | undefined;
    private readonly sinks = new Set<FrameSink>();
    private lastFrame: Uint8Array | undefined;
    /** Page size (CSS pixels) of the newest frame, from its metadata. */
    private lastViewport: ViewportSize | undefined;
    private readonly unsubscribe: () => void;
    /** Serializes target switches (start, new tabs, explicit {@link show}). */
    private switching: Promise<void> = Promise.resolve();

    /**
     * @param cdp Browser-level CDP client.
     * @param size Max frame size.
     */
    constructor(
        private readonly cdp: RawCdp,
        private readonly size: { readonly width: number; readonly height: number },
    ) {
        this.unsubscribe = cdp.on((event) => this.onEvent(event));
    }

    /**
     * Start streaming and watch for new tabs.
     *
     * @param targetId The page target the automation works on. Without it
     *   the first non-extension page is guessed — `Target.getTargets` has no
     *   defined order, so the guess may hit Chromium's initial blank tab.
     */
    async start(targetId?: string): Promise<void> {
        await this.cdp.send("Target.setDiscoverTargets", { discover: true });
        if (targetId !== undefined) {
            await this.show(targetId);
            return;
        }
        const { targetInfos } = await this.cdp.send<{
            targetInfos: { targetId: string; type: string; url: string }[];
        }>("Target.getTargets");
        const page = targetInfos.find(
            (t) => t.type === "page" && !t.url.startsWith("chrome-extension://"),
        );
        if (page) {
            await this.show(page.targetId);
        }
    }

    /**
     * Stream a page target (no-op if it is already streamed). Switches are
     * serialized, so a new tab and an explicit switch cannot interleave.
     *
     * @param targetId Page target.
     * @returns When the switch is done.
     * @throws Error when CDP refuses to attach or to start the screencast.
     */
    show(targetId: string): Promise<void> {
        const next = this.switching.then(() => this.follow(targetId));
        this.switching = next.catch(() => undefined);
        return next;
    }

    /**
     * Add a viewer; it gets the latest frame at once.
     *
     * @param sink Viewer.
     * @returns Remove function.
     */
    addSink(sink: FrameSink): () => void {
        this.sinks.add(sink);
        if (this.lastFrame) {
            sink.send(this.lastFrame);
        }
        return () => this.sinks.delete(sink);
    }

    /** The newest frame of the streamed page (JPEG), if one arrived yet. */
    get latestFrame(): Uint8Array | undefined {
        return this.lastFrame;
    }

    /** Target id of the streamed tab (the one the user sees). */
    get currentTargetId(): string | undefined {
        return this.targetId;
    }

    /**
     * Replay an input of the user in the streamed tab (direct control).
     * Coordinates refer to the newest frame; before the first frame the
     * configured size stands in for the page size.
     *
     * @param event The user's input.
     * @throws Error when no tab is streamed or CDP refuses the input.
     */
    async dispatchInput(event: ControlInputEvent): Promise<void> {
        const sessionId = this.sessionId;
        if (sessionId === undefined) {
            throw new Error("no tab is streamed right now");
        }
        const viewport = this.lastViewport ?? this.size;
        for (const command of controlInputCommands(event, viewport)) {
            await this.cdp.send(command.method, command.params, sessionId);
        }
    }

    /** Stop streaming. */
    async stop(): Promise<void> {
        this.unsubscribe();
        if (this.sessionId) {
            await this.cdp.send("Page.stopScreencast", {}, this.sessionId).catch(() => undefined);
            await this.detach(this.sessionId);
            this.sessionId = undefined;
        }
        this.sinks.clear();
    }

    /**
     * Leave a session (gone already when its tab closed).
     *
     * @param sessionId Session.
     */
    private async detach(sessionId: string): Promise<void> {
        await this.cdp.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
    }

    /**
     * Switch the stream to a target.
     *
     * @param targetId Page target.
     */
    private async follow(targetId: string): Promise<void> {
        if (this.targetId === targetId) {
            return;
        }
        if (this.sessionId) {
            await this.cdp.send("Page.stopScreencast", {}, this.sessionId).catch(() => undefined);
            // Every session left behind stays attached to its tab for good.
            await this.detach(this.sessionId);
        }
        const { sessionId } = await this.cdp.send<{ sessionId: string }>("Target.attachToTarget", {
            targetId,
            flatten: true,
        });
        this.sessionId = sessionId;
        this.targetId = targetId;
        this.lastFrame = undefined;
        this.lastViewport = undefined;
        await this.cdp.send(
            "Page.startScreencast",
            {
                format: "jpeg",
                quality: 60,
                maxWidth: this.size.width,
                maxHeight: this.size.height,
                everyNthFrame: 1,
            },
            sessionId,
        );
    }

    /**
     * Frames and new tabs.
     *
     * @param event CDP event.
     */
    private onEvent(event: CdpEvent): void {
        if (event.method === "Page.screencastFrame" && event.sessionId === this.sessionId) {
            const frame = Buffer.from(String(event.params.data), "base64");
            this.lastFrame = frame;
            this.lastViewport = frameViewport(event.params.metadata) ?? this.lastViewport;
            for (const sink of this.sinks) {
                if (!sink.isOpen) {
                    this.sinks.delete(sink);
                    continue;
                }
                if (sink.bufferedAmount < MAX_BUFFERED_BYTES) {
                    sink.send(frame);
                }
            }
            void this.cdp
                .send(
                    "Page.screencastFrameAck",
                    { sessionId: event.params.sessionId },
                    this.sessionId,
                )
                .catch(() => undefined);
            return;
        }
        if (event.method === "Target.targetCreated") {
            const info = event.params.targetInfo as {
                targetId: string;
                type: string;
                url: string;
                openerId?: string;
            };
            if (
                info.type === "page" &&
                info.openerId !== undefined &&
                !info.url.startsWith("chrome-extension://")
            ) {
                const opener = this.targetId;
                void this.show(info.targetId)
                    .then(() => {
                        this.openerTargetId = opener;
                    })
                    .catch(() => undefined);
            }
            return;
        }
        if (
            event.method === "Target.targetDestroyed" &&
            event.params.targetId === this.targetId &&
            this.openerTargetId !== undefined
        ) {
            // The streamed tab is gone (e.g. closed after a download): back to the opener.
            const opener = this.openerTargetId;
            this.openerTargetId = undefined;
            this.sessionId = undefined;
            this.targetId = undefined;
            void this.show(opener).catch(() => undefined);
        }
    }
}

/**
 * Page size of a screencast frame (`Page.ScreencastFrameMetadata`).
 *
 * @param metadata The frame's metadata.
 * @returns Width and height in CSS pixels, or undefined when missing.
 */
function frameViewport(metadata: unknown): ViewportSize | undefined {
    const { deviceWidth, deviceHeight } = (metadata ?? {}) as {
        deviceWidth?: unknown;
        deviceHeight?: unknown;
    };
    if (
        typeof deviceWidth !== "number" ||
        typeof deviceHeight !== "number" ||
        deviceWidth <= 0 ||
        deviceHeight <= 0
    ) {
        return undefined;
    }
    return { width: deviceWidth, height: deviceHeight };
}
