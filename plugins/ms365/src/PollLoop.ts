/** Lower bound for the watchdog: a poll may legitimately take a while (initial walks). */
const MIN_WATCHDOG_MS = 10 * 60_000;

/** Inputs of {@link startPollLoop}. */
export interface PollLoopOptions {
    /** Prefix for every log line (`mail`, `calendar`, `mail reconcile`). */
    readonly label: string;
    /** One poll pass. A rejection counts as a failed poll (backoff). */
    readonly pollOnce: () => Promise<void>;
    readonly intervalMinutes: number;
    /** Base of the exponential backoff after failures. */
    readonly backoffMinutes: number;
    readonly log: (msg: string) => void;
    /**
     * Optional "where is it right now" probe, quoted in the watchdog
     * line so a hang names its spot (e.g. `delta page 3 for Kalender`).
     */
    readonly describeCurrentOperation?: () => string | null;
    /** Override for the watchdog limit (tests); default `max(interval, 10 min)`. */
    readonly watchdogMs?: number;
}

/**
 * Per-poller setTimeout supervisor: success → poll again after the
 * interval, failure → exponential backoff capped at 4× the interval.
 * Timers are unref'd so an idle poller doesn't keep the daemon alive.
 *
 * A **watchdog** guards against a poll whose promise never settles —
 * without it the next tick is never scheduled and the poller dies
 * silently. When a poll runs longer than the watchdog limit, the loop
 * logs where it is stuck and schedules the next tick anyway; ticks
 * that find the old poll still running are skipped (never two polls in
 * parallel) and logged. When the stuck poll finally settles, the loop
 * logs that and continues normally.
 *
 * @param options - See {@link PollLoopOptions}.
 * @returns A cancel function: clears pending timers and stops a poll in
 *   flight from scheduling the next one.
 */
export function startPollLoop(options: PollLoopOptions): () => void {
    const { label, log } = options;
    const intervalMs = options.intervalMinutes * 60_000;
    const backoffBaseMs = options.backoffMinutes * 60_000;
    const backoffCapMs = intervalMs * 4;
    const watchdogMs = options.watchdogMs ?? Math.max(intervalMs, MIN_WATCHDOG_MS);
    let failures = 0;
    let timer: NodeJS.Timeout | undefined;
    let watchdog: NodeJS.Timeout | undefined;
    let inFlightSince: number | null = null;
    let isStopped = false;

    const describeOperation = (): string => options.describeCurrentOperation?.() ?? "unknown";

    const schedule = (delayMs: number): void => {
        if (isStopped) {
            return;
        }
        timer = setTimeout(tick, delayMs);
        timer.unref();
    };

    const tick = (): void => {
        if (inFlightSince !== null) {
            log(
                `${label}: poll skipped, previous poll still running since ` +
                    `${new Date(inFlightSince).toISOString()} (stuck at: ${describeOperation()})`,
            );
            schedule(intervalMs);
            return;
        }
        const startedAt = Date.now();
        inFlightSince = startedAt;
        let isWatchdogFired = false;
        watchdog = setTimeout(() => {
            isWatchdogFired = true;
            log(
                `${label}: poll still running after ${formatMinutes(watchdogMs)} ` +
                    `(stuck at: ${describeOperation()}); scheduling the next poll anyway`,
            );
            schedule(intervalMs);
        }, watchdogMs);
        watchdog.unref();

        const settle = (): void => {
            clearTimeout(watchdog);
            inFlightSince = null;
            if (isWatchdogFired) {
                log(`${label}: stuck poll settled after ${formatMinutes(Date.now() - startedAt)}`);
            }
        };

        options.pollOnce().then(
            () => {
                settle();
                failures = 0;
                if (!isWatchdogFired) {
                    schedule(intervalMs);
                }
            },
            (err: unknown) => {
                settle();
                failures += 1;
                const message = err instanceof Error ? err.message : String(err);
                const exp = Math.min(2 ** (failures - 1), 1024);
                const delay = Math.min(backoffBaseMs * exp, backoffCapMs);
                if (isWatchdogFired) {
                    log(
                        `${label}: poll error (#${failures}): ${message}; next poll already scheduled`,
                    );
                    return;
                }
                log(
                    `${label}: poll error (#${failures}): ${message}; next try in ${formatMinutes(delay)}`,
                );
                schedule(delay);
            },
        );
    };

    // Kick off the first poll asynchronously so `start(ctx)` returns
    // without doing I/O — host startup isn't blocked on the first
    // Graph round-trip.
    schedule(0);
    return () => {
        isStopped = true;
        clearTimeout(timer);
        clearTimeout(watchdog);
    };
}

/**
 * @returns `ms` as whole minutes for log lines (`"15m"`), `"<1m"` below a minute.
 */
function formatMinutes(ms: number): string {
    const minutes = Math.round(ms / 60_000);
    return minutes < 1 ? "<1m" : `${minutes}m`;
}
