import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { WorkspaceMergeCoordinator } from "./WorkspaceMergeCoordinator.js";
import { WorkspaceMergeQueue } from "./WorkspaceMergeQueue.js";
import type { SyncReport } from "./WorkspaceUpdater.js";

/** A sync report recognizable by its commit id. */
function report(name: string): SyncReport {
    return {
        applied: [],
        pending: [],
        pendingNotes: [],
        snapshotCommit: null,
        updateCommit: name,
        gitError: null,
    };
}

/** Let pending promise callbacks run. */
function tick(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

describe("WorkspaceMergeQueue", () => {
    it("holds reports until started, then settles them one after another", async () => {
        const queue = new WorkspaceMergeQueue();
        const running: string[] = [];
        const finish: (() => void)[] = [];
        queue.enqueue(report("boot"));
        queue.enqueue(report("plugin"));
        await tick();
        assert.deepEqual(running, []);

        queue.start(
            ({ updateCommit }) =>
                ({
                    run: () => {
                        running.push(String(updateCommit));
                        return new Promise<void>((resolve) => finish.push(resolve));
                    },
                    stop() {},
                }) as unknown as WorkspaceMergeCoordinator,
        );
        await tick();
        assert.deepEqual(running, ["boot"]);
        finish[0]?.();
        await tick();
        assert.deepEqual(running, ["boot", "plugin"]);
        finish[1]?.();
        await tick();
        queue.enqueue(report("later"));
        await tick();
        assert.deepEqual(running, ["boot", "plugin", "later"]);
    });

    it("stops the running coordinator and starts no further one", async () => {
        const queue = new WorkspaceMergeQueue();
        let runs = 0;
        let finish = () => {};
        queue.start(
            () =>
                ({
                    run: () => {
                        runs++;
                        return new Promise<void>((resolve) => {
                            finish = resolve;
                        });
                    },
                    stop: () => finish(),
                }) as unknown as WorkspaceMergeCoordinator,
        );
        queue.enqueue(report("a"));
        queue.enqueue(report("b"));
        queue.stop();
        await tick();
        assert.equal(runs, 1);
    });
});
