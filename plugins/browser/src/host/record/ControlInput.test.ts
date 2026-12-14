import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { controlInputCommands } from "./ControlInput.js";

const VIEWPORT = { width: 1440, height: 900 };

describe("controlInputCommands", () => {
    it("places mouse events in page pixels and clamps outside points", () => {
        assert.deepEqual(
            controlInputCommands(
                {
                    kind: "mouse",
                    action: "down",
                    x: 0.5,
                    y: 0.25,
                    button: "left",
                    clickCount: 2,
                    modifiers: 0,
                },
                VIEWPORT,
            ),
            [
                {
                    method: "Input.dispatchMouseEvent",
                    params: {
                        type: "mousePressed",
                        x: 720,
                        y: 225,
                        button: "left",
                        clickCount: 2,
                        modifiers: 0,
                    },
                },
            ],
        );
        const [move] = controlInputCommands(
            {
                kind: "mouse",
                action: "move",
                x: 1.5,
                y: -1,
                button: "none",
                clickCount: 1,
                modifiers: 0,
            },
            VIEWPORT,
        );
        assert.deepEqual(move?.params, {
            type: "mouseMoved",
            x: 1440,
            y: 0,
            button: "none",
            clickCount: 0,
            modifiers: 0,
        });
    });

    it("sends the wheel as mouseWheel", () => {
        const [wheel] = controlInputCommands(
            { kind: "wheel", x: 0, y: 1, deltaX: 0, deltaY: 120, modifiers: 0 },
            VIEWPORT,
        );
        assert.deepEqual(wheel?.params, {
            type: "mouseWheel",
            x: 0,
            y: 900,
            deltaX: 0,
            deltaY: 120,
            modifiers: 0,
        });
    });

    it("gives character keys their text and leaves shortcuts and named keys raw", () => {
        const key = (k: string, code: string, keyCode: number, modifiers = 0) =>
            controlInputCommands(
                { kind: "key", action: "down", key: k, code, keyCode, modifiers },
                VIEWPORT,
            )[0]?.params;
        assert.deepEqual(key("ä", "Quote", 222), {
            type: "keyDown",
            key: "ä",
            code: "Quote",
            windowsVirtualKeyCode: 222,
            modifiers: 0,
            text: "ä",
            unmodifiedText: "ä",
        });
        assert.equal(key("Enter", "Enter", 13)?.text, "\r");
        assert.equal(key("Tab", "Tab", 9)?.type, "rawKeyDown");
        // Ctrl+A selects instead of typing an "a".
        assert.equal(key("a", "KeyA", 65, 2)?.type, "rawKeyDown");
        // Shift only changes the character.
        assert.equal(key("A", "KeyA", 65, 8)?.text, "A");
        assert.deepEqual(
            controlInputCommands(
                { kind: "key", action: "up", key: "a", code: "KeyA", keyCode: 65, modifiers: 0 },
                VIEWPORT,
            )[0]?.params,
            { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 0 },
        );
    });

    it("inserts pasted text and skips an empty paste", () => {
        assert.deepEqual(controlInputCommands({ kind: "paste", text: "s3cret" }, VIEWPORT), [
            { method: "Input.insertText", params: { text: "s3cret" } },
        ]);
        assert.deepEqual(controlInputCommands({ kind: "paste", text: "" }, VIEWPORT), []);
    });
});
