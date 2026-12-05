import path from "node:path";
import {
    type CalendarApi,
    type CalendarRow,
    type HostContext,
    parseCron,
} from "@getfamiliar/shared";
import { Cron } from "croner";
import type { GraphAuth } from "../auth/GraphAuth.js";
import type { LoginStore } from "../auth/LoginStore.js";
import type { Ms365CalendarConfig } from "../Config.js";
import { CALENDAR_NEW_TOPIC, CALENDAR_UPDATE_TOPIC } from "../EmittedEvents.js";
import {
    type CalendarDeltaPage,
    type GraphCalendar,
    type GraphCalendarEvent,
    GraphClient,
    GraphError,
} from "../graph/GraphClient.js";
import { describeGraphUrl } from "../graph/GraphHttp.js";
import { type CalendarCursor, CalendarCursorStore } from "./CalendarCursorStore.js";
import {
    calendarTypeOf,
    eventFromGraph,
    MS365_PROVIDER_ID,
    mergeWithMaster,
    ownerNameOf,
} from "./Mapping.js";

/**
 * Hard ceiling on pages per (calendar, poll) so a runaway feed can't park
 * the loop. A walk that hits it saves its `nextLink` and continues on the
 * next poll (see {@link CalendarCursor}), so the cap only spreads a large
 * initial walk over several polls.
 */
const MAX_PAGES_PER_POLL = 50;

/**
 * Ceiling for one refresh walk. A refresh can't be resumed (its prune
 * needs the complete window), so it gets a much larger budget; hitting it
 * skips the prune instead of deleting events the walk never reached.
 */
const MAX_PAGES_PER_REFRESH = 500;

/** How often the poller writes its per-calendar heartbeat line. */
const HEARTBEAT_INTERVAL_MS = 60 * 60_000;

/** A refresh still running after this long gets a log line (and blocks the next one). */
const REFRESH_STUCK_LOG_MS = 30 * 60_000;

/**
 * Per-page outcome counters rolled up across all pages of a poll or
 * refresh cycle. Used for the per-cycle summary log line; `unchanged`
 * counts events Graph re-reported on the delta cursor whose stored
 * fields matched bit-for-bit and therefore did not emit
 * `calendar:update:ms365`.
 */
interface PageSummary {
    readonly total: number;
    readonly removed: number;
    readonly created: number;
    readonly updated: number;
    readonly unchanged: number;
    /**
     * Refresh only: existing rows whose stored fields differed from what
     * Graph returned — changes the delta stream never delivered.
     */
    readonly corrected: number;
}

interface MutablePageSummary {
    total: number;
    removed: number;
    created: number;
    updated: number;
    unchanged: number;
    corrected: number;
}

/** @returns A zeroed summary. */
function emptySummary(): MutablePageSummary {
    return { total: 0, removed: 0, created: 0, updated: 0, unchanged: 0, corrected: 0 };
}

function accumulate(target: MutablePageSummary, page: PageSummary): void {
    target.total += page.total;
    target.removed += page.removed;
    target.created += page.created;
    target.updated += page.updated;
    target.unchanged += page.unchanged;
    target.corrected += page.corrected;
}

/** The two walks a poller runs: the incremental poll loop and the periodic refresh. */
type Activity = "poll" | "refresh";

/** Poll outcomes per target since the last heartbeat line. */
interface TargetHealth {
    pollsOk: number;
    pollsFailed: number;
    lastSuccessAt: Date | null;
    lastError: string | null;
}

/**
 * Per-page retry policy for Graph 5xx responses. Graph's
 * `calendarView/delta` returns 502/503/504 with some regularity (Azure
 * front-end gateway hiccups) — propagating those to the watcher's
 * exponential-backoff path would mark the whole poller as failing
 * after a single blip, which is the wrong signal. Retrying twice with
 * short delays converts almost every transient blip into a
 * recovered-quietly poll without significantly slowing down a real
 * outage. Two retries × max 5 s = 10 s extra latency in the worst
 * case, well inside the 15-min default poll interval.
 *
 * `410 Gone` is explicitly excluded: it's the documented "delta cursor
 * expired" signal and is handled separately by dropping the cursor.
 */
const TRANSIENT_RETRY_DELAYS_MS = [2_000, 5_000] as const;

/**
 * Threshold for self-healing a poisoned delta cursor. Graph occasionally
 * returns 5xx (typically 504) on `/calendarView/delta` for a *specific*
 * persisted `$deltatoken` for reasons that do not trigger a 410 — backend
 * moves, stale snapshots, internal index rebuilds. The inline retry above
 * absorbs single blips; what it does not absorb is a token that fails
 * every poll. After this many consecutive poll cycles fail against the
 * same persisted cursor, we drop it (same path as 410) so the next cycle
 * walks the window from scratch and gets a fresh delta link.
 */
const STUCK_CURSOR_RESET_AFTER_FAILURES = 3;

/** Inputs the daemon hands the poller at construction. */
export interface CalendarPollerOptions {
    readonly ctx: HostContext;
    readonly calendarConfig: Ms365CalendarConfig;
    readonly logins: LoginStore;
    readonly calendarApi: CalendarApi;
    readonly log: (msg: string) => void;
    /** Debug-level sink for quiet-poll summaries. */
    readonly logDebug: (msg: string) => void;
    /** Cron schedule for the full re-walk (parsed elsewhere). */
    readonly refreshExpression: string;
}

/**
 * One concrete `(login, calendar)` pairing the poller iterates over.
 * Owns both the live `GraphAuth` token provider and the local row
 * id used as `calendar_id` in `calendar_events`.
 */
interface PollTarget {
    readonly upn: string;
    readonly auth: GraphAuth;
    readonly graphCalendarId: string;
    readonly row: CalendarRow;
}

/**
 * Calendar polling worker for Microsoft 365. Owns its own delta
 * cursor store at `data/ms365/calendar/delta.json`. Mirrors the mail
 * poller's structure (`prepare` discovery pass, per-cycle `pollOnce`,
 * 410 reset) and additionally schedules a periodic *full re-walk* via
 * the configured friendly-cron expression.
 *
 * The refresh walk uses the core's scan-generation mechanism:
 * `beginRefresh` bumps the generation on the calendar row, we upsert
 * every event in the configured window tagged with the new value, then
 * `endRefresh` deletes everything still tagged with an older
 * generation. Crash mid-walk is safe — the next refresh raises the
 * tag again and cleans up earlier remnants together.
 */
export class CalendarPoller {
    private readonly opts: CalendarPollerOptions;
    private readonly cursorStore: CalendarCursorStore;
    private targets: ReadonlyArray<PollTarget>;
    private refreshJob: Cron | undefined;
    /**
     * Consecutive failed-poll counter per target, keyed by
     * `${upn}\0${graphCalendarId}`. Counts only failures that hit the
     * persisted cursor on the first page (not page-chain noise) so a
     * stuck `$deltatoken` self-heals after
     * `STUCK_CURSOR_RESET_AFTER_FAILURES` cycles.
     */
    private readonly stuckCursorFailures = new Map<string, number>();
    /**
     * What the poll loop and the refresh are doing right now, for the
     * watchdog lines. Kept apart because both can run at the same time.
     */
    private readonly operations: Record<Activity, string | null> = { poll: null, refresh: null };
    /** Per-target outcomes since the last heartbeat, keyed like {@link stuckCursorFailures}. */
    private readonly health = new Map<string, TargetHealth>();
    /** Epoch ms of the last heartbeat; 0 → the first poll writes one. */
    private lastHeartbeatAt = 0;
    /** Epoch ms the running refresh started at; `null` when none runs. */
    private refreshStartedAt: number | null = null;

    private constructor(
        opts: CalendarPollerOptions,
        cursorStore: CalendarCursorStore,
        targets: ReadonlyArray<PollTarget>,
    ) {
        this.opts = opts;
        this.cursorStore = cursorStore;
        this.targets = targets;
    }

    /**
     * Discover subscribable calendars on every valid login, upsert
     * them into the core `calendars` table as seeded rows, and return
     * a ready-to-poll worker. Returns `null` when nothing is reachable.
     */
    static async prepare(opts: CalendarPollerOptions): Promise<CalendarPoller | null> {
        const { ctx, logins, log, calendarApi, calendarConfig } = opts;
        const cursorStore = new CalendarCursorStore(
            path.join(ctx.dataDir, "ms365", "calendar", "delta.json"),
            log,
        );
        await cursorStore.load();

        const validations = await logins.validateAll();
        const valid: { upn: string; auth: GraphAuth }[] = [];
        for (const v of validations) {
            if (v.ok) {
                valid.push({ upn: v.upn, auth: v.auth });
            }
        }
        if (valid.length === 0) {
            log("calendar: no usable ms365 logins; not polling calendars");
            return null;
        }

        const targets: PollTarget[] = [];
        for (const login of valid) {
            const client = new GraphClient(() => login.auth.getAccessTokenSilent());
            let calendars: readonly GraphCalendar[];
            try {
                calendars = await client.listCalendars(login.upn);
            } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                log(`calendar: listCalendars failed for ${login.upn}: ${reason}; skipping`);
                continue;
            }
            const selection = selectCalendars(calendars, calendarConfig.calendars);
            for (const graphCalendar of selection) {
                const type = calendarTypeOf(graphCalendar, login.upn);
                const row = await calendarApi.upsertCalendar({
                    pluginId: MS365_PROVIDER_ID,
                    uniqueKey: graphCalendar.id,
                    name: graphCalendar.name,
                    type,
                    ownerName: ownerNameOf(graphCalendar, type),
                    isDefault: graphCalendar.isDefaultCalendar === true,
                });
                targets.push({
                    upn: login.upn,
                    auth: login.auth,
                    graphCalendarId: graphCalendar.id,
                    row,
                });
            }
        }

        if (targets.length === 0) {
            log("calendar: no calendars matched the subscription list; nothing to poll");
            return null;
        }

        log(
            `calendar: subscribed to ${targets.length} calendar${targets.length === 1 ? "" : "s"}: ` +
                targets.map((t) => `${t.row.name} (${t.row.type})`).join(", "),
        );

        const poller = new CalendarPoller(opts, cursorStore, targets);
        // Install the refresh cron immediately. Croner's constructor
        // schedules its first fire; we don't want refresh to fire
        // during the initial seed walk that happens in `pollOnce`, so
        // we install it AFTER the daemon's first tick — `start()` is
        // called separately by the daemon.
        return poller;
    }

    /** Stop the refresh cron started by {@link startRefreshCron}, if any. */
    stopRefreshCron(): void {
        this.refreshJob?.stop();
        this.refreshJob = undefined;
    }

    /**
     * Install the configured friendly-cron expression as a refresh
     * job. Refresh runs the full re-walk with scan-generation tagging
     * for every target calendar. The job is unref'd so it does not
     * keep the daemon alive on its own.
     */
    startRefreshCron(log: (msg: string) => void): void {
        if (this.refreshJob) {
            return;
        }
        // Route through the same `parseCron` the handler-frontmatter
        // path uses so friendly-cron expressions ("every sunday at 03:00")
        // get translated before they reach croner; otherwise croner's
        // own timezone parser bails with "Invalid ISO8601 passed to
        // timezone parser" on anything non-cron-shaped.
        const parsed = parseCron(this.opts.refreshExpression);
        if (parsed === null) {
            log(
                `calendar: invalid refresh expression "${this.opts.refreshExpression}" ` +
                    "(neither friendly-cron nor raw cron parsed it)",
            );
            return;
        }
        try {
            this.refreshJob = new Cron(parsed.expression, () => {
                this.runGuardedRefresh(log);
            });
            const tail = parsed.source === "friendly" ? ` → ${parsed.expression}` : "";
            log(`calendar: refresh cron scheduled (${this.opts.refreshExpression}${tail})`);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            log(`calendar: refresh cron failed to register: ${message}`);
        }
    }

    /**
     * Start {@link refreshAll} from the cron unless one is still running.
     * A refresh that never settles would otherwise pile up a new walk
     * every day; instead the next firing is skipped and, past
     * {@link REFRESH_STUCK_LOG_MS}, logged with where it is stuck.
     */
    private runGuardedRefresh(log: (msg: string) => void): void {
        if (this.refreshStartedAt !== null) {
            log(
                `calendar: refresh skipped, previous refresh still running since ` +
                    `${new Date(this.refreshStartedAt).toISOString()} ` +
                    `(stuck at: ${this.describeCurrentOperation("refresh") ?? "unknown"})`,
            );
            return;
        }
        this.refreshStartedAt = Date.now();
        const stuckTimer = setTimeout(() => {
            log(
                `calendar: refresh still running after ${Math.round(REFRESH_STUCK_LOG_MS / 60_000)}m ` +
                    `(stuck at: ${this.describeCurrentOperation("refresh") ?? "unknown"})`,
            );
        }, REFRESH_STUCK_LOG_MS);
        stuckTimer.unref();
        this.refreshAll()
            .catch((err: unknown) => {
                const message = err instanceof Error ? err.message : String(err);
                log(`calendar: refresh job error: ${message}`);
            })
            .finally(() => {
                clearTimeout(stuckTimer);
                this.refreshStartedAt = null;
            });
    }

    /**
     * What the poll loop (or the refresh) is doing right now — the
     * current Graph page or persistence step — for the watchdog lines.
     *
     * @param activity - Which of the two to describe (default `poll`).
     * @returns A short description, or `null` when idle.
     */
    describeCurrentOperation(activity: Activity = "poll"): string | null {
        return this.operations[activity];
    }

    /** Run one poll pass for every target calendar (delta-incremental). */
    async pollOnce(): Promise<void> {
        for (const target of this.targets) {
            const health = this.healthOf(target);
            try {
                await this.pollOneIncremental(target);
                health.pollsOk += 1;
                health.lastSuccessAt = new Date();
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                health.pollsFailed += 1;
                health.lastError = message;
                this.opts.log(
                    `calendar ${target.row.name} via ${target.upn}: poll error: ${message}`,
                );
            } finally {
                this.operations.poll = null;
            }
        }
        this.logHeartbeatIfDue();
    }

    /** @returns The (created on first use) health counters of `target`. */
    private healthOf(target: PollTarget): TargetHealth {
        const key = this.stuckKey(target);
        let health = this.health.get(key);
        if (!health) {
            health = { pollsOk: 0, pollsFailed: 0, lastSuccessAt: null, lastError: null };
            this.health.set(key, health);
        }
        return health;
    }

    /**
     * Write one `info` line per calendar with the poll outcomes since the
     * last heartbeat, at most every {@link HEARTBEAT_INTERVAL_MS} (and
     * after the first poll). A poller that stopped polling shows up as
     * these lines going missing — quiet polls are otherwise silent.
     */
    private logHeartbeatIfDue(): void {
        const now = Date.now();
        if (now - this.lastHeartbeatAt < HEARTBEAT_INTERVAL_MS) {
            return;
        }
        this.lastHeartbeatAt = now;
        for (const target of this.targets) {
            const health = this.healthOf(target);
            const cursor = this.cursorStore.get(target.upn, target.graphCalendarId);
            const lastSuccess = health.lastSuccessAt?.toISOString() ?? "never";
            const lastError =
                health.pollsFailed > 0 && health.lastError !== null
                    ? `; last error: ${health.lastError}`
                    : "";
            this.opts.log(
                `calendar ${target.row.name}: heartbeat — ${health.pollsOk} polls ok, ` +
                    `${health.pollsFailed} failed since last heartbeat; ` +
                    `cursor=${describeCursor(cursor)}; last success ${lastSuccess}${lastError}`,
            );
            health.pollsOk = 0;
            health.pollsFailed = 0;
            health.lastError = null;
        }
    }

    /**
     * Full re-walk of every target calendar against the configured
     * window. Bumps `scan_generation`, upserts every event with the
     * new value (NOT seeded — so genuinely new events still emit
     * `calendar:new`), then deletes anything still on an older
     * generation.
     */
    async refreshAll(): Promise<void> {
        for (const target of this.targets) {
            try {
                await this.refreshOne(target);
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                this.opts.log(
                    `calendar ${target.row.name} via ${target.upn}: refresh error: ${message}`,
                );
            } finally {
                this.operations.refresh = null;
            }
        }
    }

    /**
     * Walk one calendar forward from its stored cursor:
     *
     * - no cursor → a fresh seed walk over the configured window (no
     *   emits; the cache is being filled);
     * - `kind: "next"` → continue a walk the page cap interrupted, with
     *   the seed flag it started with;
     * - `kind: "delta"` → an incremental poll that emits new / changed
     *   events.
     *
     * Ends by storing the deltaLink (walk complete) or, when the page cap
     * cut the walk short, the nextLink to resume from. A 410 on any link
     * drops the cursor and starts a fresh seed walk within the same poll.
     */
    private async pollOneIncremental(target: PollTarget): Promise<void> {
        const client = new GraphClient(() => target.auth.getAccessTokenSilent());
        const stored: CalendarCursor | null = this.cursorStore.get(
            target.upn,
            target.graphCalendarId,
        );
        let cursor: string | null = stored?.link ?? null;
        let isSeedWalk = stored === null || stored.isSeedWalk;
        // The window is only needed when there's no cursor yet (initial walk or
        // post-410 reset). On subsequent pages the next/delta link carries the
        // window it was minted with.
        let window: { startDateTime: string; endDateTime: string } | undefined =
            stored === null ? this.windowIso() : undefined;
        let nextDeltaLink: string | null = null;
        let isWalkEnded = false;
        let pages = 0;
        const totals = emptySummary();
        while (pages < MAX_PAGES_PER_POLL) {
            pages += 1;
            let page: CalendarDeltaPage;
            try {
                page = await this.fetchDeltaPage(client, target, cursor, window, pages, "poll");
            } catch (err) {
                if (err instanceof GraphError && err.status === 410) {
                    this.opts.log(
                        `calendar ${target.row.name}: delta cursor expired (410) on page ${pages}; ` +
                            "dropped it, starting a fresh seed walk",
                    );
                    await this.cursorStore.drop(target.upn, target.graphCalendarId);
                    this.stuckCursorFailures.delete(this.stuckKey(target));
                    cursor = null;
                    isSeedWalk = true;
                    window = this.windowIso();
                    continue;
                }
                // Only the first-page failure against a persisted cursor counts
                // as a "stuck cursor" candidate. Failures on a page-chain
                // continuation (cursor came from page.nextLink) are transient
                // mid-walk noise, not a poisoned starting token.
                if (pages === 1 && stored !== null) {
                    await this.handleStuckCursorFailure(target, err);
                }
                throw err;
            }
            this.operations.poll = `persisting delta page ${pages} for ${target.row.name}`;
            const pageSummary = await this.persistPage(target, page.value, {
                seed: isSeedWalk,
                scanGeneration: target.row.scanGeneration,
                emitUpdates: true,
            });
            accumulate(totals, pageSummary);
            if (page.deltaLink !== null) {
                nextDeltaLink = page.deltaLink;
                isWalkEnded = true;
                break;
            }
            if (page.nextLink === null) {
                isWalkEnded = true;
                break;
            }
            cursor = page.nextLink;
        }
        if (nextDeltaLink !== null) {
            await this.cursorStore.set(target.upn, target.graphCalendarId, {
                link: nextDeltaLink,
                kind: "delta",
                isSeedWalk: false,
            });
            if (stored?.kind !== "delta") {
                this.opts.log(
                    `calendar ${target.row.name}: delta cursor established ` +
                        `(${stored === null ? "fresh walk" : "resumed walk"}, ${pages} pages this poll)`,
                );
            }
        } else if (!isWalkEnded && cursor !== null) {
            await this.cursorStore.set(target.upn, target.graphCalendarId, {
                link: cursor,
                kind: "next",
                isSeedWalk,
            });
            this.opts.log(
                `calendar ${target.row.name}: walk paused after ${pages} pages ` +
                    `(${totals.total} items, seed=${isSeedWalk}); resuming on the next poll`,
            );
        } else if (nextDeltaLink === null) {
            this.opts.log(
                `calendar ${target.row.name}: delta walk ended without a deltaLink ` +
                    `after ${pages} pages; cursor left unchanged`,
            );
        }
        // Reaching here means the poll completed without throwing — clear any
        // accumulated stuck-cursor failures for this target.
        this.stuckCursorFailures.delete(this.stuckKey(target));
        const summary =
            `calendar ${target.row.name}: poll summary — total=${totals.total} ` +
            `new=${totals.created} updated=${totals.updated} ` +
            `unchanged=${totals.unchanged} removed=${totals.removed} ` +
            `(pages=${pages}, seed=${isSeedWalk})`;
        // Quiet polls (the common case) go to debug; the hourly heartbeat
        // proves liveness at info level.
        if (totals.total > 0) {
            this.opts.log(summary);
        } else {
            this.opts.logDebug(summary);
        }
    }

    /** Stable map key shared with `CalendarCursorStore` semantics. */
    private stuckKey(target: PollTarget): string {
        return `${target.upn}\0${target.graphCalendarId}`;
    }

    /**
     * Increment the consecutive-failure counter for a persisted cursor and,
     * once `STUCK_CURSOR_RESET_AFTER_FAILURES` is reached, drop the cursor so
     * the next poll cycle does a fresh walk. The error is still rethrown by
     * the caller — this only ensures the *next* cycle self-heals.
     */
    private async handleStuckCursorFailure(target: PollTarget, err: unknown): Promise<void> {
        const key = this.stuckKey(target);
        const next = (this.stuckCursorFailures.get(key) ?? 0) + 1;
        if (next >= STUCK_CURSOR_RESET_AFTER_FAILURES) {
            const reason = err instanceof Error ? err.message : String(err);
            this.opts.log(
                `calendar ${target.row.name}: delta cursor stuck after ${next} consecutive ` +
                    `failures (${reason}); resetting`,
            );
            await this.cursorStore.drop(target.upn, target.graphCalendarId);
            this.stuckCursorFailures.delete(key);
            return;
        }
        this.stuckCursorFailures.set(key, next);
    }

    /**
     * Full re-walk of one calendar over a fresh window, tagged with a new
     * scan generation. Only a complete walk (ending in a deltaLink) prunes
     * older generations and replaces the incremental cursor; a walk cut
     * short by {@link MAX_PAGES_PER_REFRESH} or a missing deltaLink keeps
     * everything, because pruning would delete the events it never reached.
     */
    private async refreshOne(target: PollTarget): Promise<void> {
        const client = new GraphClient(() => target.auth.getAccessTokenSilent());
        const gen = await this.opts.calendarApi.beginRefresh(target.row.id);
        const window = this.windowIso();
        // Refresh ignores the per-calendar delta cursor — it walks
        // the whole window from scratch. New events still emit
        // `calendar:new` (the PK doesn't exist yet); known events
        // are upserted into the new generation in place.
        let pages = 0;
        let cursor: string | null = null;
        let deltaLink: string | null = null;
        const totals = emptySummary();
        while (pages < MAX_PAGES_PER_REFRESH) {
            pages += 1;
            const page = await this.fetchDeltaPage(
                client,
                target,
                cursor,
                window,
                pages,
                "refresh",
            );
            // Refresh deletes by generation, not by tombstone — drop
            // @removed items here and let `persistPage` handle the
            // master-first ordering for the rest.
            const items = page.value.filter((item) => !item["@removed"]);
            this.operations.refresh = `persisting refresh page ${pages} for ${target.row.name}`;
            const pageSummary = await this.persistPage(target, items, {
                seed: false,
                scanGeneration: gen,
                emitUpdates: false,
            });
            accumulate(totals, pageSummary);
            if (page.deltaLink !== null) {
                deltaLink = page.deltaLink;
                break;
            }
            if (page.nextLink === null) {
                break;
            }
            cursor = page.nextLink;
        }
        if (deltaLink === null) {
            this.opts.log(
                `calendar ${target.row.name}: refresh incomplete after ${pages} pages ` +
                    `(no deltaLink); skipped the prune — total=${totals.total} ` +
                    `new=${totals.created} corrected=${totals.corrected}`,
            );
            return;
        }
        // Hand the fresh delta link to the incremental loop so the next
        // pollOnce picks up after the refresh window.
        await this.cursorStore.set(target.upn, target.graphCalendarId, {
            link: deltaLink,
            kind: "delta",
            isSeedWalk: false,
        });
        this.operations.refresh = `pruning old generations of ${target.row.name}`;
        const removed = await this.opts.calendarApi.endRefresh(target.row.id, gen);
        this.opts.log(
            `calendar ${target.row.name}: refresh summary — total=${totals.total} ` +
                `new=${totals.created} corrected=${totals.corrected} ` +
                `unchanged=${totals.unchanged} pruned=${removed.removed} (pages=${pages})`,
        );
    }

    /**
     * Fetch one delta page with a small retry loop around transient
     * 5xx responses. 410 (expired cursor) and 4xx (auth, bad request)
     * propagate immediately so the calling site can recover or fail
     * loud as appropriate.
     *
     * `window` is only consulted when `cursor` is null (an initial
     * walk); on subsequent pages the persisted next/delta link already
     * encodes the window it was minted with.
     *
     * @param pageNumber - 1-based page index within the walk (for the watchdog description).
     * @param activity - Which operation slot to record the request in.
     * @returns The page.
     * @throws GraphError on a non-transient status or after the retries.
     */
    private async fetchDeltaPage(
        client: GraphClient,
        target: PollTarget,
        cursor: string | null,
        window: { startDateTime: string; endDateTime: string } | undefined,
        pageNumber: number,
        activity: Activity,
    ): Promise<CalendarDeltaPage> {
        let attempt = 0;
        for (;;) {
            this.operations[activity] =
                `fetching delta page ${pageNumber} for ${target.row.name}` +
                (cursor === null ? " (fresh walk)" : `: GET ${describeGraphUrl(cursor)}`) +
                (attempt > 0 ? ` (retry ${attempt})` : "") +
                ` since ${new Date().toISOString()}`;
            try {
                return await client.listCalendarViewDelta(
                    target.upn,
                    target.graphCalendarId,
                    cursor,
                    window,
                );
            } catch (err) {
                if (!isTransientGraphError(err) || attempt >= TRANSIENT_RETRY_DELAYS_MS.length) {
                    throw err;
                }
                const delayMs = TRANSIENT_RETRY_DELAYS_MS[attempt];
                attempt += 1;
                const message = err instanceof Error ? err.message : String(err);
                this.opts.log(
                    `calendar ${target.row.name}: transient Graph error (${message}); ` +
                        `retry ${attempt}/${TRANSIENT_RETRY_DELAYS_MS.length} in ${delayMs}ms`,
                );
                await new Promise<void>((resolve) => {
                    setTimeout(resolve, delayMs).unref();
                });
            }
        }
    }

    /**
     * Persist one delta page in two passes so occurrences can inherit
     * fields from their series master:
     *
     *   1. Tombstones (`@removed`) → emit `calendar:delete:ms365`
     *      (best-effort) → removeEvent.
     *   2. Masters (`type === 'seriesMaster'`) → addEvent → emit
     *      new/update based on `{created, changed}` and
     *      `opts.emitUpdates`. Done before pass 3 so the cache lookup
     *      in pass 3 succeeds for any master present in this very
     *      page (Graph usually orders master-first but we don't rely
     *      on it).
     *   3. Everything else (`singleInstance`, `occurrence`,
     *      `exception`) → mergeWithMaster from the local cache when
     *      `seriesMasterId` is set, then addEvent → emit.
     *
     * Emission policy:
     *   - `opts.seed === true` (very first walk, no cursor) → never
     *     emit; the cache is being seeded.
     *   - new row (`created === true`) → emit `calendar:new:ms365`.
     *   - existing row + substantive field changed + `opts.emitUpdates
     *     === true` (incremental poll) → emit `calendar:update:ms365`.
     *   - existing row + no substantive change (`changed === false`)
     *     → no emit; Graph's `lastModifiedDateTime` bumps for non-user
     *     reasons (free/busy reindex, online-meeting link refresh,
     *     attendee response status from others) and replays the event
     *     on the delta cursor without anything in our stored shape
     *     differing. Most visible failure mode of an earlier always-
     *     emit policy: the first poll after a multi-day daemon
     *     downtime flooded handlers with phantom updates.
     *   - existing row + `opts.emitUpdates === false` (refresh
     *     re-walk) → no emit; refresh isn't a change-detection path.
     *
     * A missing master (cross-calendar reference, race with deletion)
     * leaves the occurrence as-is — better to surface partial data
     * than to drop the row entirely.
     *
     * Returns a summary so the caller can log a per-poll roll-up.
     */
    private async persistPage(
        target: PollTarget,
        items: readonly GraphCalendarEvent[],
        opts: {
            readonly seed: boolean;
            readonly scanGeneration: number;
            readonly emitUpdates: boolean;
        },
    ): Promise<PageSummary> {
        const summary = emptySummary();
        summary.total = items.length;
        for (const item of items) {
            if (item["@removed"]) {
                summary.removed += 1;
                const eventId = `${MS365_PROVIDER_ID}:${item.id}`;
                // Emit before removing so the helper can still fetch
                // the row. Tombstones for unknown ids (cursor drift,
                // shared-calendar quirks) cause the helper to throw —
                // swallow and still proceed to removeEvent so the
                // cache converges.
                try {
                    await this.opts.calendarApi.emitCalendarEvent("calendar:delete:ms365", eventId);
                } catch (err) {
                    const message = err instanceof Error ? err.message : String(err);
                    this.opts.log(
                        `calendar ${target.row.name}: emit-before-delete failed for ${eventId}: ${message}`,
                    );
                }
                await this.opts.calendarApi.removeEvent(eventId);
            }
        }

        const masters: GraphCalendarEvent[] = [];
        const others: GraphCalendarEvent[] = [];
        for (const item of items) {
            if (item["@removed"]) {
                continue;
            }
            if (item.type === "seriesMaster") {
                masters.push(item);
            } else {
                others.push(item);
            }
        }

        for (const item of masters) {
            const row = eventFromGraph(item, {
                calendarId: target.row.id,
                scanGeneration: opts.scanGeneration,
            });
            const { created, changed } = await this.opts.calendarApi.addEvent(row, {
                seed: opts.seed,
            });
            await this.emitChange(target, row.id, created, changed, opts, summary);
        }

        for (const item of others) {
            let row = eventFromGraph(item, {
                calendarId: target.row.id,
                scanGeneration: opts.scanGeneration,
            });
            if (row.seriesMasterId) {
                const master = await this.opts.calendarApi.getEvent(row.seriesMasterId);
                if (master) {
                    row = mergeWithMaster(row, master);
                }
            }
            const { created, changed } = await this.opts.calendarApi.addEvent(row, {
                seed: opts.seed,
            });
            await this.emitChange(target, row.id, created, changed, opts, summary);
        }

        return summary;
    }

    /**
     * Pick the right `calendar:new|update:ms365` topic per the policy
     * documented on {@link persistPage} and post via the standardized
     * helper. Errors are logged and swallowed so a single emit failure
     * doesn't park the whole poll. Records the outcome on `summary` so
     * the caller can log a per-poll roll-up.
     */
    private async emitChange(
        target: PollTarget,
        eventId: string,
        created: boolean,
        changed: boolean,
        opts: { readonly seed: boolean; readonly emitUpdates: boolean },
        summary: MutablePageSummary,
    ): Promise<void> {
        if (opts.seed) {
            summary.unchanged += 1;
            return;
        }
        let topic: string | null = null;
        if (created) {
            topic = CALENDAR_NEW_TOPIC;
            summary.created += 1;
        } else if (changed && opts.emitUpdates) {
            topic = CALENDAR_UPDATE_TOPIC;
            summary.updated += 1;
        } else if (changed) {
            summary.corrected += 1;
            return;
        } else {
            summary.unchanged += 1;
            return;
        }
        try {
            await this.opts.calendarApi.emitCalendarEvent(topic, eventId);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            this.opts.log(
                `calendar ${target.row.name}: emit ${topic} failed for ${eventId}: ${message}`,
            );
        }
    }

    /**
     * Compute the calendar-view window relative to *now*. This is consulted
     * only when minting a fresh `@odata.deltaLink`: the initial walk in
     * `pollOneIncremental`, the post-410 reset, and the weekly `refreshOne`.
     * Incremental polls follow the persisted deltaLink instead — its window
     * is frozen at the moment it was minted. See `refreshOne` for the
     * periodic window-slide that keeps the lookahead frontier from going
     * stale.
     */
    private windowIso(): { startDateTime: string; endDateTime: string } {
        const now = new Date();
        const lookback = this.opts.calendarConfig.lookbackDays;
        const lookahead = this.opts.calendarConfig.lookaheadDays;
        const start = new Date(now.getTime() - lookback * 24 * 60 * 60 * 1000);
        const end = new Date(now.getTime() + lookahead * 24 * 60 * 60 * 1000);
        return {
            startDateTime: start.toISOString(),
            endDateTime: end.toISOString(),
        };
    }
}

/**
 * True when a Graph response should be re-attempted before bubbling
 * up. Any 5xx counts; 410 (cursor expired) is *not* transient
 * because it has a documented recovery path (drop + restart) the
 * caller handles separately, and 429 should be respected verbatim
 * once we plumb Retry-After through.
 */
function isTransientGraphError(err: unknown): boolean {
    if (!(err instanceof GraphError)) {
        return false;
    }
    return err.status >= 500 && err.status <= 599;
}

/**
 * Reconcile the configured calendar list against what `/me/calendars`
 * returned for one login. Empty config → just the default calendar.
 * Non-empty config → match by `name` (case-insensitive); unmatched
 * names are silently skipped (logged elsewhere).
 */
function selectCalendars(
    available: readonly GraphCalendar[],
    configured: readonly string[],
): readonly GraphCalendar[] {
    if (configured.length === 0) {
        const def = available.find((c) => c.isDefaultCalendar);
        if (def) {
            return [def];
        }
        return available.slice(0, 1);
    }
    const wanted = new Set(configured.map((n) => n.toLowerCase()));
    return available.filter((c) => typeof c.name === "string" && wanted.has(c.name.toLowerCase()));
}

/**
 * @returns The cursor state for the heartbeat line: `missing`,
 *   `resuming (seed walk)` / `resuming`, or `present`.
 */
function describeCursor(cursor: CalendarCursor | null): string {
    if (cursor === null) {
        return "missing";
    }
    if (cursor.kind === "next") {
        return cursor.isSeedWalk ? "resuming (seed walk)" : "resuming";
    }
    return "present";
}
