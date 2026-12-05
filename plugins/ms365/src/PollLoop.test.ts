import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { startPollLoop } from "./PollLoop.js";

/** 30 ms expressed in minutes, the loop's interval unit. */
const THIRTY_MS_IN_MINUTES = 30 / 60_000;

/** @returns A promise that resolves after `ms`. */
function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("startPollLoop", () => {
    it("keeps polling on the interval", async () => {
        let polls = 0;
        const stop = startPollLoop({
            label: "test",
            pollOnce: async () => {
                polls += 1;
            },
            intervalMinutes: THIRTY_MS_IN_MINUTES,
            backoffMinutes: THIRTY_MS_IN_MINUTES,
            log: () => {},
        });
        await delay(140);
        stop();
        assert.ok(polls >= 3, `expected ≥3 polls, got ${polls}`);
    });

    it("reports a hanging poll, skips ticks meanwhile and resumes once it settles", async () => {
        const lines: string[] = [];
        let polls = 0;
        let releaseStuckPoll: () => void = () => {};
        const stop = startPollLoop({
            label: "calendar",
            pollOnce: () => {
                polls += 1;
                if (polls === 1) {
                    return new Promise<void>((resolve) => {
                        releaseStuckPoll = resolve;
                    });
                }
                return Promise.resolve();
            },
            intervalMinutes: THIRTY_MS_IN_MINUTES,
            backoffMinutes: THIRTY_MS_IN_MINUTES,
            log: (msg) => lines.push(msg),
            describeCurrentOperation: () => "delta page 3 for Kalender",
            watchdogMs: 40,
        });
        await delay(150);
        assert.equal(polls, 1, "no second poll may start while the first one hangs");
        assert.ok(
            lines.some(
                (line) =>
                    line.startsWith("calendar: poll still running after") &&
                    line.includes("stuck at: delta page 3 for Kalender"),
            ),
            lines.join("\n"),
        );
        assert.ok(
            lines.some((line) =>
                line.startsWith("calendar: poll skipped, previous poll still running"),
            ),
            lines.join("\n"),
        );

        releaseStuckPoll();
        await delay(120);
        stop();
        assert.ok(
            lines.some((line) => line.startsWith("calendar: stuck poll settled after")),
            lines.join("\n"),
        );
        assert.ok(polls >= 2, `expected the loop to resume, got ${polls} polls`);
    });

    it("backs off after a failed poll and logs the error", async () => {
        const lines: string[] = [];
        const stop = startPollLoop({
            label: "mail",
            pollOnce: async () => {
                throw new Error("boom");
            },
            intervalMinutes: THIRTY_MS_IN_MINUTES,
            backoffMinutes: THIRTY_MS_IN_MINUTES,
            log: (msg) => lines.push(msg),
        });
        await delay(20);
        stop();
        assert.match(lines[0] ?? "", /^mail: poll error \(#1\): boom; next try in/);
    });
});
