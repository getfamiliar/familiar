import assert from "node:assert/strict";
import { test } from "node:test";
import type {
    HostContext,
    SecretInputCancellation,
    SecretInputSubmission,
    SecretInputView,
} from "@getfamiliar/shared";
import { SecretPrompter } from "./SecretPrompter.js";

/** A pending request of the cli channel. */
function view(id: string, status: SecretInputView["status"] = "pending"): SecretInputView {
    return {
        id,
        secretName: "x/token",
        title: "Example token",
        description: null,
        pattern: "tok-\\d+",
        isOverwrite: false,
        isOneTime: false,
        channel: "cli",
        status,
        createdAt: "2026-12-05T12:00:00.000Z",
        expiresAt: "2026-12-05T18:00:00.000Z",
        settledBy: null,
    };
}

/** Fake host recording submits / cancels; `accept` decides the host's answer. */
function fakeCtx(pending: SecretInputView[], accept: (value: string) => boolean) {
    let onChange: ((view: SecretInputView) => void) | undefined;
    const submissions: SecretInputSubmission[] = [];
    const cancellations: SecretInputCancellation[] = [];
    const ctx = {
        secretInput: {
            subscribe: async (_channel: string, handler: (view: SecretInputView) => void) => {
                onChange = handler;
                return () => {};
            },
            listPending: async () => pending,
            submit: async (submission: SecretInputSubmission) => {
                submissions.push(submission);
                const isAccepted = accept(submission.value);
                if (isAccepted) {
                    pending.splice(0);
                }
                return { isAccepted, message: isAccepted ? "stored" : "wrong format" };
            },
            cancel: async (cancellation: SecretInputCancellation) => {
                cancellations.push(cancellation);
                pending.splice(0);
                return { isAccepted: true, message: "cancelled" };
            },
        },
    } as unknown as HostContext;
    return { ctx, submissions, cancellations, change: (v: SecretInputView) => onChange?.(v) };
}

test("asks a pending request, retries a refused value and never prints it", async () => {
    const host = fakeCtx([view("r1")], (value) => value === "tok-42");
    const answers = ["tok-wrong-SECRET", "tok-42"];
    const output: string[] = [];
    let arrivals = 0;
    const prompter = new SecretPrompter(host.ctx, {
        channelId: "cli",
        onArrival: () => arrivals++,
        ask: async () => answers.shift() ?? null,
        write: (text) => output.push(text),
    });
    await prompter.start();
    assert.equal(arrivals, 1);
    assert.equal(prompter.hasPending(), true);

    let paused = 0;
    let resumed = 0;
    await prompter.drain({ pause: () => paused++, resume: () => resumed++ });

    assert.deepEqual(
        host.submissions.map((s) => [s.id, s.channelId, s.submittedBy]),
        [
            ["r1", "cli", "cli"],
            ["r1", "cli", "cli"],
        ],
    );
    assert.equal([paused, resumed].join(), "1,1");
    assert.equal(prompter.hasPending(), false);
    assert.equal(output.join("").includes("SECRET"), false);
    assert.equal(output.join("").includes("tok-42"), false);
});

test("an empty answer cancels the request", async () => {
    const host = fakeCtx([view("r1")], () => true);
    const prompter = new SecretPrompter(host.ctx, {
        channelId: "cli",
        onArrival: () => {},
        ask: async () => null,
        write: () => {},
    });
    await prompter.start();
    await prompter.drain();
    assert.equal(host.cancellations[0]?.id, "r1");
    assert.equal(host.submissions.length, 0);
});

test("a request settled elsewhere leaves the queue and aborts its prompt", async () => {
    const host = fakeCtx([], () => true);
    const prompter = new SecretPrompter(host.ctx, {
        channelId: "cli",
        onArrival: () => {},
        ask: (_view, signal) =>
            new Promise((_resolve, reject) => {
                signal.addEventListener("abort", () => reject(new Error("aborted")));
            }),
        write: () => {},
    });
    await prompter.start();
    host.change(view("r2"));
    assert.equal(prompter.hasPending(), true);
    const draining = prompter.drain();
    await new Promise((resolve) => setImmediate(resolve));
    host.change(view("r2", "expired"));
    await draining;
    assert.equal(host.submissions.length + host.cancellations.length, 0);
});
