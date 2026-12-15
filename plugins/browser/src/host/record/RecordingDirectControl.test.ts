import { strict as assert } from "node:assert";
import { afterEach, describe, it } from "node:test";
import type { ControlInputEvent } from "../web/Protocol.js";
import { Recording, type RecordingDeps } from "./Recording.js";

/** The page the fake browser shows: its URL and `innerText`. */
interface FakePage {
    url: string;
    text: string;
}

/**
 * A recording whose browser is a fake driver and screencaster, made ready
 * the way `open()` leaves it.
 *
 * @param page The page the browser shows (mutable: the user "navigates").
 * @returns The recording and the inputs the fake screencaster received.
 */
function readyRecording(page: FakePage): {
    readonly recording: Recording;
    readonly inputs: ControlInputEvent[];
} {
    const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
    const deps = {
        ctx: {
            logger,
            config: {
                getNumber: (_key: string, fallback: number) => fallback,
                getString: (_key: string, fallback: string) => fallback,
            },
        },
        // close() keeps a saved automation: nothing to clean up in the test.
        store: { get: async () => ({}) },
    } as unknown as RecordingDeps;
    const recording = new Recording(deps, {
        automationId: "portal-invoices",
        startUrl: "https://portal.example/",
    });
    const inputs: ControlInputEvent[] = [];
    const internals = recording as unknown as Record<string, unknown>;
    internals.status = "ready";
    internals.driver = {
        url: async () => page.url,
        evaluate: async () => page.text,
        pageTargetId: async () => "tab-1",
        switchToTab: async () => true,
        openDialog: () => undefined,
        takeAutoAnsweredDialogs: () => [],
    };
    internals.screencaster = {
        currentTargetId: "tab-1",
        dispatchInput: async (event: ControlInputEvent) => {
            inputs.push(event);
        },
        stop: async () => {},
    };
    return { recording, inputs };
}

/** A key press for the tests. */
const KEY_A: ControlInputEvent = {
    kind: "key",
    action: "down",
    key: "a",
    code: "KeyA",
    keyCode: 65,
    modifiers: 0,
};

describe("direct control of a recording", () => {
    const open: Recording[] = [];
    afterEach(async () => {
        for (const recording of open.splice(0)) {
            await recording.close();
        }
    });

    it("is offered at the start and forwards inputs only while active", async () => {
        const { recording, inputs } = readyRecording({
            url: "https://portal.example/",
            text: "Sign in",
        });
        open.push(recording);
        assert.equal(recording.state().directControl.available, true);
        recording.controlInput(KEY_A);
        await recording.startDirectControl();
        assert.deepEqual(recording.state().directControl, {
            available: false,
            active: true,
            url: "https://portal.example/",
        });
        recording.controlInput(KEY_A);
        await recording.stopDirectControl();
        recording.controlInput(KEY_A);
        assert.deepEqual(inputs, [KEY_A]);
    });

    it("suggests opening the page the user ended on as gate, with the change as check", async () => {
        const page = { url: "https://portal.example/", text: "Sign in\nPassword" };
        const { recording } = readyRecording(page);
        open.push(recording);
        await recording.startDirectControl();
        page.url = "https://portal.example/account/overview";
        page.text = "Welcome back\nInvoices";
        await recording.stopDirectControl();
        const state = recording.state();
        assert.equal(state.directControl.available, false);
        assert.equal(state.directControl.active, false);
        assert.equal(state.script, "", "nothing is written into the script");
        const note = String((recording as unknown as { pilotNote?: string }).pilotNote);
        assert.match(
            note,
            /open\("https:\/\/portal\.example\/account\/overview", \{ expect: \{ url: "\/account\/overview" \}, gate: true \}\);/,
        );
    });

    it("suggests nothing to open when the user stops on the start page", async () => {
        const { recording } = readyRecording({
            url: "https://portal.example/",
            text: "Sign in",
        });
        open.push(recording);
        await recording.startDirectControl();
        await recording.stopDirectControl();
        assert.equal(recording.state().script, "");
        assert.equal(recording.state().directControl.available, false);
        const note = String((recording as unknown as { pilotNote?: string }).pilotNote);
        assert.match(note, /gate: true/);
        assert.doesNotMatch(note, /open\(/);
    });

    it("is gone after the first instruction and ignores a late start", async () => {
        const { recording } = readyRecording({
            url: "https://portal.example/",
            text: "Sign in",
        });
        open.push(recording);
        recording.chat("reject the cookie banner");
        assert.equal(recording.state().directControl.available, false);
        await recording.startDirectControl();
        assert.equal(recording.state().directControl.active, false);
    });

    it("ignores instructions while the user is in control", async () => {
        const { recording } = readyRecording({
            url: "https://portal.example/",
            text: "Sign in",
        });
        open.push(recording);
        await recording.startDirectControl();
        recording.chat("open the invoices");
        assert.equal(
            recording.state().messages.some((message) => message.role === "user"),
            false,
        );
    });
});
