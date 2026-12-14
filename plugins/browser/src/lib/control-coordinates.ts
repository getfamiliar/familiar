import type { ControlInputEvent, ControlModifiers } from "@/host/web/Protocol";

/** Where the frame image sits on screen and how big the frame is. */
export interface FrameBox {
    /** The `<img>` element's box (`getBoundingClientRect`). */
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
    /** The frame's own size (`naturalWidth` / `naturalHeight`). */
    readonly naturalWidth: number;
    readonly naturalHeight: number;
}

/**
 * A point on screen as fractions of the frame shown by an `<img>` with
 * `object-contain`: the picture is centered with bars on two sides, and
 * points on the bars are outside the frame.
 *
 * @param clientX Pointer x (viewport pixels).
 * @param clientY Pointer y (viewport pixels).
 * @param box Image box and frame size.
 * @returns Fractions 0..1 of the frame, or undefined outside the picture.
 */
export function framePoint(
    clientX: number,
    clientY: number,
    box: FrameBox,
): { readonly x: number; readonly y: number } | undefined {
    if (box.width <= 0 || box.height <= 0 || box.naturalWidth <= 0 || box.naturalHeight <= 0) {
        return undefined;
    }
    const scale = Math.min(box.width / box.naturalWidth, box.height / box.naturalHeight);
    const shownWidth = box.naturalWidth * scale;
    const shownHeight = box.naturalHeight * scale;
    const left = box.left + (box.width - shownWidth) / 2;
    const top = box.top + (box.height - shownHeight) / 2;
    const x = (clientX - left) / shownWidth;
    const y = (clientY - top) / shownHeight;
    if (x < 0 || x > 1 || y < 0 || y > 1) {
        return undefined;
    }
    return { x, y };
}

/**
 * Keyboard modifiers of a DOM event as CDP counts them.
 *
 * @param event Mouse, wheel or keyboard event.
 * @returns Alt=1, Ctrl=2, Meta=4, Shift=8, added up.
 */
export function controlModifiers(event: {
    readonly altKey: boolean;
    readonly ctrlKey: boolean;
    readonly metaKey: boolean;
    readonly shiftKey: boolean;
}): ControlModifiers {
    return (
        (event.altKey ? 1 : 0) +
        (event.ctrlKey ? 2 : 0) +
        (event.metaKey ? 4 : 0) +
        (event.shiftKey ? 8 : 0)
    );
}

/** A mouse button as CDP names it. */
type ControlButton = Extract<ControlInputEvent, { kind: "mouse" }>["button"];

/**
 * The button a `mousedown` / `mouseup` is about (`MouseEvent.button`).
 *
 * @param button DOM button number.
 * @returns CDP button name.
 */
export function pressedButton(button: number): ControlButton {
    switch (button) {
        case 0:
            return "left";
        case 1:
            return "middle";
        case 2:
            return "right";
        default:
            return "none";
    }
}

/**
 * The button held during a move (`MouseEvent.buttons`), so dragging works.
 *
 * @param buttons DOM button bit mask.
 * @returns CDP button name (`none` when nothing is held).
 */
export function heldButton(buttons: number): ControlButton {
    if ((buttons & 1) !== 0) {
        return "left";
    }
    if ((buttons & 2) !== 0) {
        return "right";
    }
    if ((buttons & 4) !== 0) {
        return "middle";
    }
    return "none";
}

/**
 * A wheel delta in pixels (`WheelEvent.deltaMode`: 0 pixels, 1 lines, 2 pages).
 *
 * @param delta The event's delta.
 * @param deltaMode The event's unit.
 * @param pageHeight Height of a page in pixels.
 * @returns Delta in pixels.
 */
export function wheelPixels(delta: number, deltaMode: number, pageHeight: number): number {
    if (deltaMode === 1) {
        return delta * 40;
    }
    if (deltaMode === 2) {
        return delta * pageHeight;
    }
    return delta;
}
