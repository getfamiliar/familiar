import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { MAX_PASTE_LENGTH } from "./Protocol.js";
import { parseRecordingClientMessage } from "./RecordingClientMessages.js";

describe("parseRecordingClientMessage", () => {
    it("accepts the protocol's messages", () => {
        assert.deepEqual(parseRecordingClientMessage({ type: "attach", recordingId: "rec1" }), {
            type: "attach",
            recordingId: "rec1",
        });
        assert.deepEqual(parseRecordingClientMessage({ type: "control-stop" }), {
            type: "control-stop",
        });
        assert.deepEqual(
            parseRecordingClientMessage({
                type: "control-finish",
                persistCookies: [{ domain: "portal.example", name: "sid", path: "/" }],
            }),
            {
                type: "control-finish",
                persistCookies: [{ domain: "portal.example", name: "sid", path: "/" }],
            },
        );
    });

    it("clamps coordinates of an input to the frame", () => {
        assert.deepEqual(
            parseRecordingClientMessage({
                type: "control-input",
                event: {
                    kind: "mouse",
                    action: "up",
                    x: 1.2,
                    y: -0.1,
                    button: "left",
                    clickCount: 1,
                    modifiers: 0,
                },
            }),
            {
                type: "control-input",
                event: {
                    kind: "mouse",
                    action: "up",
                    x: 1,
                    y: 0,
                    button: "left",
                    clickCount: 1,
                    modifiers: 0,
                },
            },
        );
    });

    it("refuses unknown types, malformed inputs and oversized pastes", () => {
        assert.equal(parseRecordingClientMessage({ type: "eval", code: "1" }), undefined);
        assert.equal(parseRecordingClientMessage("chat"), undefined);
        assert.equal(
            parseRecordingClientMessage({
                type: "control-input",
                event: { kind: "key", action: "down", key: "", code: "", keyCode: 0, modifiers: 0 },
            }),
            undefined,
        );
        assert.equal(
            parseRecordingClientMessage({
                type: "control-input",
                event: { kind: "paste", text: "x".repeat(MAX_PASTE_LENGTH + 1) },
            }),
            undefined,
        );
    });
});
