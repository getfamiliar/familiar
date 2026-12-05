import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { CalendarApi, CalendarRow, HostContext, NewCalendarEvent } from "@getfamiliar/shared";
import type { LoginStore } from "../auth/LoginStore.js";
import type { Ms365CalendarConfig } from "../Config.js";
import type { GraphCalendarEvent } from "../graph/GraphClient.js";
import type { CalendarCursor } from "./CalendarCursorStore.js";
import { CalendarPoller } from "./CalendarPoller.js";

const UPN = "user@example.com";
const GRAPH_CALENDAR_ID = "CAL1";
const NEXT_PREFIX = "https://graph.example/next/";
const DELTA_LINK = "https://graph.example/delta/final";

const originalFetch = globalThis.fetch;

/** One scripted Graph answer: a page body or a bare HTTP status. */
type FakeAnswer = { readonly status: number } | { readonly page: Record<string, unknown> };

/** Records what the poller wrote into the (fake) core calendar API. */
interface CalendarApiRecorder {
    readonly added: NewCalendarEvent[];
    readonly emitted: string[];
    readonly endRefreshCalls: number[];
    nextAddResult: { created: boolean; changed: boolean };
}

let dataDir: string;
let requestedUrls: string[];

beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "ms365-calendar-poller-"));
    requestedUrls = [];
});

afterEach(async () => {
    globalThis.fetch = originalFetch;
    await rm(dataDir, { recursive: true, force: true });
});

/**
 * Route Graph calls: the calendar list always answers with one calendar;
 * every other URL goes to `answer`.
 */
function installFakeGraph(answer: (url: string) => FakeAnswer): void {
    globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/calendars?$select")) {
            return Response.json({
                value: [{ id: GRAPH_CALENDAR_ID, name: "Kalender", isDefaultCalendar: true }],
            });
        }
        requestedUrls.push(url);
        const result = answer(url);
        if ("status" in result) {
            return new Response("{}", { status: result.status });
        }
        return Response.json(result.page);
    }) as typeof fetch;
}

/** @returns A page with one single-instance event and the given links. */
function pageOf(eventId: string, links: { next?: string; delta?: string }): FakeAnswer {
    const event: GraphCalendarEvent = {
        id: eventId,
        subject: `Event ${eventId}`,
        start: { dateTime: "2026-11-27T09:00:00", timeZone: "UTC" },
        end: { dateTime: "2026-11-27T10:00:00", timeZone: "UTC" },
        type: "singleInstance",
        isAllDay: false,
        isCancelled: false,
        isOnlineMeeting: false,
    };
    return {
        page: {
            value: [event],
            ...(links.next ? { "@odata.nextLink": links.next } : {}),
            ...(links.delta ? { "@odata.deltaLink": links.delta } : {}),
        },
    };
}

/**
 * A delta stream of `pageCount` pages: the initial window request is
 * page 1, `next/<n>` is page n, the last page carries the deltaLink.
 */
function chainedWalk(pageCount: number): (url: string) => FakeAnswer {
    return (url) => {
        const pageNumber = url.startsWith(NEXT_PREFIX) ? Number(url.slice(NEXT_PREFIX.length)) : 1;
        if (pageNumber >= pageCount) {
            return pageOf(`E${pageNumber}`, { delta: DELTA_LINK });
        }
        return pageOf(`E${pageNumber}`, { next: `${NEXT_PREFIX}${pageNumber + 1}` });
    };
}

function makeCalendarApi(): { api: CalendarApi; recorder: CalendarApiRecorder } {
    const recorder: CalendarApiRecorder = {
        added: [],
        emitted: [],
        endRefreshCalls: [],
        nextAddResult: { created: false, changed: false },
    };
    const row = {
        id: "1",
        pluginId: "ms365",
        uniqueKey: GRAPH_CALENDAR_ID,
        name: "Kalender",
        type: "own",
        ownerName: null,
        isDefault: true,
        scanGeneration: 0,
    } as unknown as CalendarRow;
    const api = {
        upsertCalendar: async () => row,
        addEvent: async (event: NewCalendarEvent) => {
            recorder.added.push(event);
            return recorder.nextAddResult;
        },
        getEvent: async () => null,
        removeEvent: async () => {},
        emitCalendarEvent: async (topic: string, eventId: string) => {
            recorder.emitted.push(`${topic} ${eventId}`);
        },
        beginRefresh: async () => 1,
        endRefresh: async (_calendarId: string, generation: number) => {
            recorder.endRefreshCalls.push(generation);
            return { removed: 0 };
        },
    } as unknown as CalendarApi;
    return { api, recorder };
}

async function preparePoller(api: CalendarApi, lines: string[]): Promise<CalendarPoller> {
    const logins = {
        validateAll: async () => [
            { ok: true, upn: UPN, auth: { getAccessTokenSilent: async () => "token" } },
        ],
    } as unknown as LoginStore;
    const calendarConfig = {
        enabled: true,
        calendars: [],
        lookbackDays: 30,
        lookaheadDays: 60,
    } as unknown as Ms365CalendarConfig;
    const poller = await CalendarPoller.prepare({
        ctx: { dataDir } as unknown as HostContext,
        calendarConfig,
        logins,
        calendarApi: api,
        log: (msg) => lines.push(msg),
        logDebug: () => {},
        refreshExpression: "every day at 03:00",
    });
    assert.ok(poller, "poller should find the fake calendar");
    return poller;
}

function cursorFilePath(): string {
    return path.join(dataDir, "ms365", "calendar", "delta.json");
}

async function readStoredCursor(): Promise<CalendarCursor | null> {
    const raw = JSON.parse(await readFile(cursorFilePath(), "utf-8")) as {
        cursors: Record<string, Record<string, CalendarCursor>>;
    };
    return raw.cursors[UPN]?.[GRAPH_CALENDAR_ID] ?? null;
}

describe("CalendarPoller delta walk", () => {
    it("resumes a seed walk that hits the page cap instead of starting over", async () => {
        installFakeGraph(chainedWalk(60));
        const { api, recorder } = makeCalendarApi();
        const lines: string[] = [];
        const poller = await preparePoller(api, lines);

        await poller.pollOnce();
        assert.equal(requestedUrls.length, 50);
        assert.deepEqual(await readStoredCursor(), {
            link: `${NEXT_PREFIX}51`,
            kind: "next",
            isSeedWalk: true,
        });
        assert.ok(lines.some((line) => line.includes("walk paused after 50 pages")));

        requestedUrls = [];
        recorder.nextAddResult = { created: true, changed: true };
        await poller.pollOnce();
        assert.equal(requestedUrls[0], `${NEXT_PREFIX}51`, "second poll continues the walk");
        assert.deepEqual(await readStoredCursor(), {
            link: DELTA_LINK,
            kind: "delta",
            isSeedWalk: false,
        });
        assert.deepEqual(recorder.emitted, [], "a resumed seed walk must not emit");
        assert.ok(lines.some((line) => line.includes("delta cursor established")));
        assert.ok(lines.some((line) => line.includes("heartbeat")));
    });

    it("emits updates once the walk is complete", async () => {
        installFakeGraph((url) =>
            url === DELTA_LINK
                ? pageOf("MOVED", { delta: DELTA_LINK })
                : pageOf("E1", { delta: DELTA_LINK }),
        );
        const { api, recorder } = makeCalendarApi();
        const poller = await preparePoller(api, []);
        await poller.pollOnce();
        recorder.nextAddResult = { created: false, changed: true };
        await poller.pollOnce();
        assert.deepEqual(recorder.emitted, ["calendar:update:ms365 ms365:MOVED"]);
    });

    it("drops an expired resume link and starts a fresh seed walk", async () => {
        const stored = {
            version: 2,
            cursors: {
                [UPN]: {
                    [GRAPH_CALENDAR_ID]: {
                        link: `${NEXT_PREFIX}7`,
                        kind: "next",
                        isSeedWalk: true,
                    },
                },
            },
        };
        await mkdir(path.dirname(cursorFilePath()), { recursive: true });
        await writeFile(cursorFilePath(), JSON.stringify(stored));
        installFakeGraph((url) =>
            url.startsWith(NEXT_PREFIX) ? { status: 410 } : pageOf("E1", { delta: DELTA_LINK }),
        );
        const { api, recorder } = makeCalendarApi();
        recorder.nextAddResult = { created: true, changed: true };
        const lines: string[] = [];
        const poller = await preparePoller(api, lines);
        await poller.pollOnce();
        assert.ok(requestedUrls[1]?.includes("/calendarView/delta?startDateTime="));
        assert.deepEqual(await readStoredCursor(), {
            link: DELTA_LINK,
            kind: "delta",
            isSeedWalk: false,
        });
        assert.deepEqual(recorder.emitted, [], "the fresh walk is a seed walk");
        assert.ok(lines.some((line) => line.includes("delta cursor expired (410)")));
    });
});

describe("CalendarPoller refresh", () => {
    it("skips the prune when the walk ends without a deltaLink", async () => {
        installFakeGraph(() => pageOf("E1", {}));
        const { api, recorder } = makeCalendarApi();
        const lines: string[] = [];
        const poller = await preparePoller(api, lines);
        await poller.refreshAll();
        assert.deepEqual(recorder.endRefreshCalls, []);
        assert.ok(lines.some((line) => line.includes("refresh incomplete after 1 pages")));
    });

    it("prunes and hands over the delta link after a complete walk", async () => {
        installFakeGraph(chainedWalk(3));
        const { api, recorder } = makeCalendarApi();
        recorder.nextAddResult = { created: false, changed: true };
        const lines: string[] = [];
        const poller = await preparePoller(api, lines);
        await poller.refreshAll();
        assert.deepEqual(recorder.endRefreshCalls, [1]);
        assert.equal((await readStoredCursor())?.link, DELTA_LINK);
        assert.ok(
            lines.some((line) => line.includes("corrected=3")),
            lines.join("\n"),
        );
        assert.deepEqual(recorder.emitted, [], "refresh corrections are silent");
    });
});
