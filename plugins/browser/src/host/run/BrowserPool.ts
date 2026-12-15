/**
 * Admission control for browser sessions: at most `maxConcurrent`
 * browsers at once (read per acquire, so a config reload applies), and
 * one at a time per automation (its persistent profile can be opened by
 * one Chromium only). Waiters are served in arrival order.
 */
export class BrowserPool {
    private active = 0;
    private readonly busyAutomations = new Set<string>();
    private readonly waiters: { automationId: string; wake: () => void }[] = [];

    /**
     * @param maxConcurrent Current global limit.
     */
    constructor(private readonly maxConcurrent: () => number) {}

    /**
     * Wait for a slot for this automation.
     *
     * @param automationId Automation.
     * @param signal Abort while waiting.
     * @returns Release function (call exactly once).
     * @throws If aborted while waiting.
     */
    async acquire(automationId: string, signal?: AbortSignal): Promise<() => void> {
        while (!this.canStart(automationId)) {
            await new Promise<void>((resolve, reject) => {
                const waiter = { automationId, wake: resolve };
                this.waiters.push(waiter);
                signal?.addEventListener(
                    "abort",
                    () => {
                        const index = this.waiters.indexOf(waiter);
                        if (index >= 0) {
                            this.waiters.splice(index, 1);
                        }
                        reject(new Error("aborted while waiting for a browser slot"));
                    },
                    { once: true },
                );
            });
        }
        this.active++;
        this.busyAutomations.add(automationId);
        let released = false;
        return () => {
            if (released) {
                return;
            }
            released = true;
            this.active--;
            this.busyAutomations.delete(automationId);
            this.wakeAll();
        };
    }

    /**
     * Whether a browser of this automation runs now (it writes the profile).
     *
     * @param automationId Automation id.
     * @returns True while a run or recording holds it.
     */
    isBusy(automationId: string): boolean {
        return this.busyAutomations.has(automationId);
    }

    /** Sessions running now. */
    get running(): number {
        return this.active;
    }

    /**
     * Whether a session for this automation may start now.
     *
     * @param automationId Automation.
     * @returns true when below the limit and the profile is free.
     */
    private canStart(automationId: string): boolean {
        return (
            this.active < Math.max(1, this.maxConcurrent()) &&
            !this.busyAutomations.has(automationId)
        );
    }

    /** Let every waiter re-check (cheap; few waiters). */
    private wakeAll(): void {
        const waiting = this.waiters.splice(0);
        for (const waiter of waiting) {
            waiter.wake();
        }
    }
}
