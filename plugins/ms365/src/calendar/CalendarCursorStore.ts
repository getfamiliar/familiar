import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Schema version of the JSON cursor file. Bumped whenever the encoded
 * Graph delta link shape changes — e.g. a change to the projection
 * we request in `$select` doesn't strictly invalidate the cursor, but
 * a flip in the window-format definitely does. On version mismatch
 * the store loads as empty and the next poll restarts the delta
 * walk from the configured window.
 *
 * Version history:
 *   1  — initial release (`upn → calendarId → deltaLink`).
 *   2  — entries carry their link kind, so a walk interrupted by the
 *        page cap resumes from its `nextLink` instead of starting over.
 */
const SCHEMA_VERSION = 2;

/**
 * One persisted position in a calendar's `calendarView/delta` stream.
 *
 * - `kind: "delta"` — an `@odata.deltaLink`: the walk is complete, the
 *   next poll asks for changes since then.
 * - `kind: "next"` — an `@odata.nextLink` saved because a walk hit the
 *   per-poll page cap; the next poll continues the same walk.
 *   `isSeedWalk` says whether that walk is the initial (non-emitting)
 *   seed, so the continuation keeps the seed semantics.
 */
export interface CalendarCursor {
    readonly link: string;
    readonly kind: "delta" | "next";
    readonly isSeedWalk: boolean;
}

interface CursorFileShape {
    readonly version: number;
    /** `upn → calendarId → cursor` */
    readonly cursors: Record<string, Record<string, CalendarCursor>>;
}

/**
 * On-disk store of the latest {@link CalendarCursor} per `(upn, calendarId)`.
 * Mirrors the mail-side {@link import("../mail/DeltaCursorStore.js").DeltaCursorStore}
 * structurally: JSON file with atomic tmp+rename writes; schema
 * version guard drops the file on mismatch.
 *
 * Lives at `data/ms365/calendar/delta.json`. Bind-mounted only on
 * the host; the agent container never touches this file.
 */
export class CalendarCursorStore {
    private readonly filePath: string;
    private readonly log: (msg: string) => void;
    private state: Record<string, Record<string, CalendarCursor>> = {};
    private loaded = false;

    /**
     * @param filePath - Location of the JSON file.
     * @param log - Sink for load problems (unreadable file, schema change).
     */
    constructor(filePath: string, log: (msg: string) => void) {
        this.filePath = filePath;
        this.log = log;
    }

    async load(): Promise<void> {
        if (this.loaded) {
            return;
        }
        this.loaded = true;
        if (!existsSync(this.filePath)) {
            return;
        }
        try {
            const raw = await readFile(this.filePath, "utf-8");
            const parsed = JSON.parse(raw) as unknown;
            if (!isCursorFile(parsed)) {
                return;
            }
            if (parsed.version !== SCHEMA_VERSION) {
                this.log(
                    `calendar: cursor file ${this.filePath} has schema v${parsed.version} ` +
                        `(expected v${SCHEMA_VERSION}); starting fresh delta walks`,
                );
                return;
            }
            this.state = { ...parsed.cursors };
        } catch (err) {
            // A corrupt file only costs a fresh walk; never block the boot.
            const reason = err instanceof Error ? err.message : String(err);
            this.log(
                `calendar: cursor file ${this.filePath} unreadable (${reason}); starting fresh delta walks`,
            );
            this.state = {};
        }
    }

    /**
     * @returns The stored cursor, or `null` when the calendar has none
     *   (never walked, or dropped after a 410 / stuck-cursor reset).
     */
    get(upn: string, calendarId: string): CalendarCursor | null {
        return this.state[upn]?.[calendarId] ?? null;
    }

    /** Store `cursor` for the calendar and flush the file. */
    async set(upn: string, calendarId: string, cursor: CalendarCursor): Promise<void> {
        const forUpn = this.state[upn] ?? {};
        forUpn[calendarId] = cursor;
        this.state[upn] = forUpn;
        await this.flush();
    }

    /** Remove the calendar's cursor (no-op when absent) and flush the file. */
    async drop(upn: string, calendarId: string): Promise<void> {
        const forUpn = this.state[upn];
        if (!forUpn) {
            return;
        }
        if (!(calendarId in forUpn)) {
            return;
        }
        delete forUpn[calendarId];
        if (Object.keys(forUpn).length === 0) {
            delete this.state[upn];
        }
        await this.flush();
    }

    private async flush(): Promise<void> {
        await mkdir(dirname(this.filePath), { recursive: true });
        const tmp = `${this.filePath}.tmp`;
        const fileBody: CursorFileShape = {
            version: SCHEMA_VERSION,
            cursors: this.state,
        };
        await writeFile(tmp, JSON.stringify(fileBody, null, 2), "utf-8");
        await rename(tmp, this.filePath);
    }
}

function isCursorFile(value: unknown): value is CursorFileShape {
    if (value === null || typeof value !== "object") {
        return false;
    }
    const candidate = value as { version?: unknown; cursors?: unknown };
    if (typeof candidate.version !== "number") {
        return false;
    }
    if (candidate.cursors === null || typeof candidate.cursors !== "object") {
        return false;
    }
    return true;
}
