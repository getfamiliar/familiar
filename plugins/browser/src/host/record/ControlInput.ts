import type { ControlInputEvent, ControlModifiers } from "../web/Protocol.js";

/** A CDP `Input.*` command for the streamed tab. */
export interface CdpInputCommand {
    readonly method: "Input.dispatchMouseEvent" | "Input.dispatchKeyEvent" | "Input.insertText";
    readonly params: Record<string, unknown>;
}

/** Size of the streamed page in CSS pixels (the screencast frame's metadata). */
export interface ViewportSize {
    readonly width: number;
    readonly height: number;
}

/** CDP's modifier bit for Ctrl. */
const MODIFIER_CTRL = 2;

/** CDP's modifier bit for Meta (Cmd). */
const MODIFIER_META = 4;

/** Mouse actions as `Input.dispatchMouseEvent` names them. */
const MOUSE_TYPES = {
    move: "mouseMoved",
    down: "mousePressed",
    up: "mouseReleased",
} as const;

/** Keys that type a character although their `key` is a name. */
const KEY_TEXTS: Readonly<Record<string, string>> = { Enter: "\r" };

/**
 * Translate one input of the user in direct control into the CDP
 * commands that replay it in the streamed tab: fractions of the frame
 * become CSS pixels of the page, a key that types a character carries its
 * text (else Chromium only sees a raw key), a paste inserts its text.
 *
 * @param event The user's input.
 * @param viewport Size of the page the frame shows.
 * @returns The commands, in order.
 */
export function controlInputCommands(
    event: ControlInputEvent,
    viewport: ViewportSize,
): CdpInputCommand[] {
    switch (event.kind) {
        case "mouse":
            return [
                {
                    method: "Input.dispatchMouseEvent",
                    params: {
                        type: MOUSE_TYPES[event.action],
                        ...toPagePoint(event.x, event.y, viewport),
                        button: event.button,
                        clickCount: event.action === "move" ? 0 : event.clickCount,
                        modifiers: event.modifiers,
                    },
                },
            ];
        case "wheel":
            return [
                {
                    method: "Input.dispatchMouseEvent",
                    params: {
                        type: "mouseWheel",
                        ...toPagePoint(event.x, event.y, viewport),
                        deltaX: event.deltaX,
                        deltaY: event.deltaY,
                        modifiers: event.modifiers,
                    },
                },
            ];
        case "key": {
            const base = {
                key: event.key,
                code: event.code,
                windowsVirtualKeyCode: event.keyCode,
                modifiers: event.modifiers,
            };
            if (event.action === "up") {
                return [{ method: "Input.dispatchKeyEvent", params: { type: "keyUp", ...base } }];
            }
            const text = typedText(event.key, event.modifiers);
            return [
                {
                    method: "Input.dispatchKeyEvent",
                    params:
                        text === undefined
                            ? { type: "rawKeyDown", ...base }
                            : { type: "keyDown", ...base, text, unmodifiedText: text },
                },
            ];
        }
        case "paste":
            return event.text.length === 0
                ? []
                : [{ method: "Input.insertText", params: { text: event.text } }];
    }
}

/**
 * The character a key press types, if any: a single character without
 * Ctrl or Meta (those are shortcuts), or Enter.
 *
 * @param key `KeyboardEvent.key`.
 * @param modifiers CDP modifier bits.
 * @returns The text, or undefined for a key that types nothing.
 */
function typedText(key: string, modifiers: ControlModifiers): string | undefined {
    if ((modifiers & (MODIFIER_CTRL | MODIFIER_META)) !== 0) {
        return undefined;
    }
    if (KEY_TEXTS[key] !== undefined) {
        return KEY_TEXTS[key];
    }
    // One user-perceived character (`[...key]` keeps surrogate pairs together).
    return [...key].length === 1 ? key : undefined;
}

/**
 * A point of the frame (fractions) in CSS pixels of the page.
 *
 * @param x Fraction of the width, clamped to 0..1.
 * @param y Fraction of the height, clamped to 0..1.
 * @param viewport Page size.
 * @returns Page coordinates.
 */
function toPagePoint(
    x: number,
    y: number,
    viewport: ViewportSize,
): { readonly x: number; readonly y: number } {
    return {
        x: Math.round(clamp01(x) * viewport.width),
        y: Math.round(clamp01(y) * viewport.height),
    };
}

/**
 * Clamp to 0..1 (NaN → 0).
 *
 * @param value Number.
 * @returns Clamped value.
 */
function clamp01(value: number): number {
    if (!Number.isFinite(value)) {
        return 0;
    }
    return Math.min(1, Math.max(0, value));
}
