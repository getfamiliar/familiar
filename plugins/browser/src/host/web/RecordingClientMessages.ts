import { z } from "zod";
import { MAX_PASTE_LENGTH, type RecordingClientMessage } from "./Protocol.js";

/** Longest chat text accepted on the socket (the recording keeps 4000 characters). */
const MAX_CHAT_LENGTH = 100_000;

/** A fraction of the frame; out-of-range values are clamped, not refused. */
const Fraction = z
    .number()
    .finite()
    .transform((value) => Math.min(1, Math.max(0, value)));

/** CDP modifier bits (Alt=1, Ctrl=2, Meta=4, Shift=8). */
const Modifiers = z.number().int().min(0).max(15);

/** Wheel deltas beyond this are clamped. */
const MAX_WHEEL_DELTA = 10_000;

/** A wheel delta, clamped to {@link MAX_WHEEL_DELTA}. */
const WheelDelta = z
    .number()
    .finite()
    .transform((value) => Math.min(MAX_WHEEL_DELTA, Math.max(-MAX_WHEEL_DELTA, value)));

const ControlInputEventSchema = z.discriminatedUnion("kind", [
    z.object({
        kind: z.literal("mouse"),
        action: z.enum(["move", "down", "up"]),
        x: Fraction,
        y: Fraction,
        button: z.enum(["none", "left", "middle", "right"]),
        clickCount: z.number().int().min(0).max(3),
        modifiers: Modifiers,
    }),
    z.object({
        kind: z.literal("wheel"),
        x: Fraction,
        y: Fraction,
        deltaX: WheelDelta,
        deltaY: WheelDelta,
        modifiers: Modifiers,
    }),
    z.object({
        kind: z.literal("key"),
        action: z.enum(["down", "up"]),
        key: z.string().min(1).max(32),
        code: z.string().max(32),
        keyCode: z.number().int().min(0).max(255),
        modifiers: Modifiers,
    }),
    z.object({ kind: z.literal("paste"), text: z.string().max(MAX_PASTE_LENGTH) }),
]);

const CookieKeySchema = z.object({
    domain: z.string().max(1024),
    name: z.string().max(4096),
    path: z.string().max(4096),
});

const RecordingClientMessageSchema = z.discriminatedUnion("type", [
    z.object({ type: z.literal("attach"), recordingId: z.string().min(1).max(200) }),
    z.object({ type: z.literal("chat"), text: z.string().max(MAX_CHAT_LENGTH) }),
    z.object({ type: z.literal("stop") }),
    z.object({ type: z.literal("control-start") }),
    z.object({ type: z.literal("control-input"), event: ControlInputEventSchema }),
    z.object({ type: z.literal("control-stop") }),
    z.object({
        type: z.literal("control-finish"),
        persistCookies: z.array(CookieKeySchema).max(1000),
    }),
]);

/**
 * Check a message the page sent on the recording socket.
 *
 * @param data The parsed JSON.
 * @returns The message, or undefined when it does not fit the protocol.
 */
export function parseRecordingClientMessage(data: unknown): RecordingClientMessage | undefined {
    const parsed = RecordingClientMessageSchema.safeParse(data);
    return parsed.success ? parsed.data : undefined;
}
