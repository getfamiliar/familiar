import { Loader2, MousePointerClick, Square } from "lucide-react";
import { type KeyboardEvent, type MouseEvent, useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { type ControlInputEvent, MAX_PASTE_LENGTH } from "@/host/web/Protocol";
import {
    controlModifiers,
    framePoint,
    heldButton,
    pressedButton,
    wheelPixels,
} from "@/lib/control-coordinates";

/**
 * The browser in the whole window, steered by the user: mouse moves,
 * clicks, the wheel, keys and pastes go to the browser (`onInput`); only
 * the "Stop direct control" button ends it — Escape goes to the page.
 *
 * @param props.frame Object URL of the latest frame.
 * @param props.url URL of the tab the user sees.
 * @param props.onInput Send one input to the browser.
 * @param props.onStop The user is done.
 */
export function DirectControl({
    frame,
    url,
    onInput,
    onStop,
}: {
    readonly frame: string | null;
    readonly url: string | undefined;
    readonly onInput: (event: ControlInputEvent) => void;
    readonly onStop: () => void;
}) {
    const surfaceRef = useRef<HTMLDivElement | null>(null);
    const imageRef = useRef<HTMLImageElement | null>(null);
    /** Last point on the picture: a release outside it still lets go there. */
    const lastPointRef = useRef<{ x: number; y: number }>({ x: 0.5, y: 0.5 });
    /** The newest move not sent yet (moves go out once per animation frame). */
    const pendingMoveRef = useRef<ControlInputEvent | null>(null);
    const moveFrameRef = useRef<number | null>(null);

    useEffect(() => {
        surfaceRef.current?.focus();
        return () => {
            if (moveFrameRef.current !== null) {
                cancelAnimationFrame(moveFrameRef.current);
            }
        };
    }, []);

    /**
     * Fractions of the frame for a pointer position.
     *
     * @param clientX Pointer x.
     * @param clientY Pointer y.
     * @returns The point, or undefined outside the picture.
     */
    const pointAt = (clientX: number, clientY: number) => {
        const image = imageRef.current;
        if (!image) {
            return undefined;
        }
        const rect = image.getBoundingClientRect();
        const point = framePoint(clientX, clientY, {
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.height,
            naturalWidth: image.naturalWidth,
            naturalHeight: image.naturalHeight,
        });
        if (point) {
            lastPointRef.current = point;
        }
        return point;
    };

    // The wheel needs a non-passive listener, or the window would scroll too.
    useEffect(() => {
        const surface = surfaceRef.current;
        if (!surface) {
            return;
        }
        const onWheel = (event: WheelEvent) => {
            event.preventDefault();
            const point = pointAt(event.clientX, event.clientY);
            if (!point) {
                return;
            }
            const pageHeight = imageRef.current?.naturalHeight ?? 800;
            onInput({
                kind: "wheel",
                ...point,
                deltaX: wheelPixels(event.deltaX, event.deltaMode, pageHeight),
                deltaY: wheelPixels(event.deltaY, event.deltaMode, pageHeight),
                modifiers: controlModifiers(event),
            });
        };
        surface.addEventListener("wheel", onWheel, { passive: false });
        return () => surface.removeEventListener("wheel", onWheel);
    });

    const onMouseMove = (event: MouseEvent<HTMLDivElement>) => {
        const point = pointAt(event.clientX, event.clientY);
        if (!point) {
            return;
        }
        pendingMoveRef.current = {
            kind: "mouse",
            action: "move",
            ...point,
            button: heldButton(event.buttons),
            clickCount: 0,
            modifiers: controlModifiers(event),
        };
        if (moveFrameRef.current === null) {
            moveFrameRef.current = requestAnimationFrame(() => {
                moveFrameRef.current = null;
                const move = pendingMoveRef.current;
                pendingMoveRef.current = null;
                if (move) {
                    onInput(move);
                }
            });
        }
    };

    const onMouseButton = (event: MouseEvent<HTMLDivElement>, action: "down" | "up") => {
        event.preventDefault();
        surfaceRef.current?.focus();
        const point = pointAt(event.clientX, event.clientY);
        if (!point && action === "down") {
            return;
        }
        onInput({
            kind: "mouse",
            action,
            ...(point ?? lastPointRef.current),
            button: pressedButton(event.button),
            clickCount: Math.min(3, Math.max(1, event.detail)),
            modifiers: controlModifiers(event),
        });
    };

    const onKey = (event: KeyboardEvent<HTMLDivElement>, action: "down" | "up") => {
        if (event.nativeEvent.isComposing) {
            return;
        }
        // Ctrl/Cmd+V pastes the user's own clipboard (see onPaste), not the browser's.
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v") {
            return;
        }
        event.preventDefault();
        onInput({
            kind: "key",
            action,
            key: event.key,
            code: event.code,
            keyCode: event.keyCode,
            modifiers: controlModifiers(event),
        });
    };

    return (
        <div className="fixed inset-0 z-[100] flex flex-col bg-black">
            <div className="flex items-center gap-3 border-b border-white/10 bg-neutral-900 px-3 py-2 text-white">
                <span className="flex shrink-0 items-center gap-2 text-sm font-medium">
                    <MousePointerClick className="size-4" /> You control the browser
                </span>
                <span className="min-w-0 flex-1 truncate rounded-md bg-white/10 px-2 py-1 font-mono text-xs text-white/80">
                    {url ?? ""}
                </span>
                <Button type="button" variant="secondary" size="sm" onClick={onStop}>
                    <Square className="fill-current" /> Stop direct control
                </Button>
            </div>
            {/* biome-ignore lint/a11y/noStaticElementInteractions: a remote screen — every pointer and key goes to the browser */}
            <div
                ref={surfaceRef}
                // biome-ignore lint/a11y/noNoninteractiveTabindex: it must hold the focus to receive the keys it forwards
                tabIndex={0}
                className="relative flex min-h-0 flex-1 cursor-default items-center justify-center p-2 outline-none"
                onMouseMove={onMouseMove}
                onMouseDown={(event) => onMouseButton(event, "down")}
                onMouseUp={(event) => onMouseButton(event, "up")}
                onContextMenu={(event) => event.preventDefault()}
                onKeyDown={(event) => onKey(event, "down")}
                onKeyUp={(event) => onKey(event, "up")}
                onPaste={(event) => {
                    event.preventDefault();
                    const text = event.clipboardData.getData("text/plain");
                    if (text) {
                        onInput({ kind: "paste", text: text.slice(0, MAX_PASTE_LENGTH) });
                    }
                }}
            >
                {frame ? (
                    <img
                        ref={imageRef}
                        src={frame}
                        alt="The browser, under your control"
                        draggable={false}
                        className="pointer-events-none h-full w-full select-none object-contain"
                    />
                ) : (
                    <span className="flex items-center gap-2 text-sm text-white/70">
                        <Loader2 className="size-4 animate-spin" /> Waiting for the browser…
                    </span>
                )}
            </div>
        </div>
    );
}
