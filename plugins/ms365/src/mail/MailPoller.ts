import path from "node:path";
import {
    DuplicateIdempotencyKeyError,
    type EmitHandle,
    EVENT_PRIORITY,
    type EventFile,
    type HostContext,
    type MailAttachmentMeta,
    type NewEvent,
} from "@getfamiliar/shared";
import { MAIL_NEW_TOPIC } from "../EmittedEvents.js";
import {
    type DeltaPage,
    GraphClient,
    GraphError,
    type GraphMailMessage,
    type GraphAttachment as GraphRawAttachment,
} from "../graph/GraphClient.js";
import { flatAddress, formatAddress } from "./AddressFormat.js";
import { DeltaCursorStore } from "./DeltaCursorStore.js";
import type { MailboxTarget } from "./MailboxMap.js";
import { buildMailHit } from "./MessageShape.js";

/** Graph caps bodyPreview at 255 chars; equals → cap hit, more body upstream. */
const BODY_PREVIEW_TRUNCATION_LENGTH = 255;
/** Hard ceiling on delta pages per (mailbox, poll) so a runaway backlog can't park the loop. */
const MAX_PAGES_PER_POLL = 50;
/**
 * Hard ceiling on pages (50 mails each) per (mailbox, reconciliation
 * scan): a flooded inbox gets its newest 500 mails checked, not all.
 */
const MAX_PAGES_PER_RECONCILE = 10;
/** How often the poller writes its per-mailbox heartbeat line. */
const HEARTBEAT_INTERVAL_MS = 60 * 60_000;

/** Records what a poll is doing right now (or `null` when done), for the watchdog. */
type OperationTracker = (operation: string | null) => void;

/** Poll outcomes per mailbox since the last heartbeat line. */
interface MailboxHealth {
    pollsOk: number;
    pollsFailed: number;
    lastSuccessAt: Date | null;
    lastError: string | null;
}

/** Inputs the daemon hands the poller at construction. */
export interface MailPollerOptions {
    readonly ctx: HostContext;
    readonly log: (msg: string) => void;
    /** Debug-level log sink for benign high-volume lines (tombstones, dedup skips). */
    readonly logDebug: (msg: string) => void;
    /**
     * Event sink, wired to `ctx.mail.emitMailEvent` so the host can drop
     * events on dev instances. Resolves `null` when suppressed.
     */
    readonly emit: (event: NewEvent) => Promise<EmitHandle | null>;
    /**
     * Pre-resolved mailbox map shared with `Ms365MailProvider` so the
     * poller and the search tool agree on which mailboxes ms365
     * considers configured. Built once in `Ms365Daemon` from the
     * mail-config whitelist + the live login store.
     */
    readonly mailboxMap: readonly MailboxTarget[];
}

/**
 * Mail polling worker for Microsoft 365. Owns its own per-mailbox
 * delta cursor store. No interface, no provider abstraction —
 * mail-over-Graph is the only mail this plugin will ever speak.
 *
 * The login → mailboxes map is computed once by `Ms365Daemon` (shared
 * with `Ms365MailProvider`) and passed in via {@link MailPollerOptions}.
 */
export class MailPoller {
    private readonly opts: MailPollerOptions;
    private readonly cursorStore: DeltaCursorStore;
    /** What the poll loop / the reconciliation scan is doing right now. */
    private readonly operations: Record<"poll" | "reconcile", string | null> = {
        poll: null,
        reconcile: null,
    };
    /** Per-mailbox outcomes since the last heartbeat, keyed `${upn}\0${mailbox}`. */
    private readonly health = new Map<string, MailboxHealth>();
    /** Epoch ms of the last heartbeat; 0 → the first poll writes one. */
    private lastHeartbeatAt = 0;

    private constructor(opts: MailPollerOptions, cursorStore: DeltaCursorStore) {
        this.opts = opts;
        this.cursorStore = cursorStore;
    }

    /**
     * Prepare the delta cursor store and return a poller bound to the
     * shared mailbox map. Returns `null` when the map is empty (no
     * reachable mailboxes) — daemon logs the reason and stays idle.
     */
    static async prepare(opts: MailPollerOptions): Promise<MailPoller | null> {
        const cursorStore = new DeltaCursorStore(
            path.join(opts.ctx.dataDir, "ms365", "mail", "delta.json"),
        );
        await cursorStore.load();
        if (opts.mailboxMap.length === 0) {
            opts.log("mail: no reachable mailboxes for any active login; nothing to poll");
            return null;
        }
        return new MailPoller(opts, cursorStore);
    }

    /**
     * @param activity - The poll loop (default) or the reconciliation scan.
     * @returns What that activity is doing right now, or `null` when idle.
     */
    describeCurrentOperation(activity: "poll" | "reconcile" = "poll"): string | null {
        return this.operations[activity];
    }

    /** Run one poll pass for every mapped mailbox. */
    async pollOnce(): Promise<void> {
        const track: OperationTracker = (operation) => {
            this.operations.poll = operation;
        };
        for (const target of this.opts.mailboxMap) {
            const health = this.healthOf(target);
            try {
                await pollMailbox(this.opts, target, this.cursorStore, track);
                health.pollsOk += 1;
                health.lastSuccessAt = new Date();
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                health.pollsFailed += 1;
                health.lastError = message;
                this.opts.log(
                    `mailbox ${target.mailbox} via ${target.upn}: poll error: ${message}`,
                );
            } finally {
                track(null);
            }
        }
        this.logHeartbeatIfDue();
    }

    /**
     * Reconciliation scan: list every inbox message received within the
     * last `lookbackHours` directly (not via the delta stream) and emit
     * `mail:new:ms365` for each one the bus has never seen. Catches mails
     * the Graph delta stream silently skipped. Known mails cost one
     * indexed lookup each; attachments are only fetched for missing ones.
     *
     * Mails younger than `settleMinutes` are left to the delta poller —
     * it simply may not have polled since they arrived.
     *
     * @param lookbackHours - Window of `receivedDateTime` to check.
     * @param settleMinutes - Skip mails received within this many minutes.
     */
    async reconcileOnce(lookbackHours: number, settleMinutes: number): Promise<void> {
        const now = Date.now();
        const since = new Date(now - lookbackHours * 60 * 60_000).toISOString();
        const settledBefore = now - settleMinutes * 60_000;
        const track: OperationTracker = (operation) => {
            this.operations.reconcile = operation;
        };
        for (const target of this.opts.mailboxMap) {
            try {
                await reconcileMailbox(this.opts, target, since, settledBefore, track);
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                this.opts.log(
                    `mailbox ${target.mailbox} via ${target.upn}: reconcile error: ${message}`,
                );
            } finally {
                track(null);
            }
        }
    }

    /** @returns The (created on first use) health counters of `target`. */
    private healthOf(target: MailboxTarget): MailboxHealth {
        const key = `${target.upn}\0${target.mailbox}`;
        let health = this.health.get(key);
        if (!health) {
            health = { pollsOk: 0, pollsFailed: 0, lastSuccessAt: null, lastError: null };
            this.health.set(key, health);
        }
        return health;
    }

    /**
     * Write one `info` line per mailbox with the poll outcomes since the
     * last heartbeat, at most every {@link HEARTBEAT_INTERVAL_MS} (and
     * after the first poll), so a poller that stopped shows up as the
     * line going missing.
     */
    private logHeartbeatIfDue(): void {
        const now = Date.now();
        if (now - this.lastHeartbeatAt < HEARTBEAT_INTERVAL_MS) {
            return;
        }
        this.lastHeartbeatAt = now;
        for (const target of this.opts.mailboxMap) {
            const health = this.healthOf(target);
            const hasCursor = this.cursorStore.get(target.upn, target.mailbox) !== null;
            const lastSuccess = health.lastSuccessAt?.toISOString() ?? "never";
            const lastError =
                health.pollsFailed > 0 && health.lastError !== null
                    ? `; last error: ${health.lastError}`
                    : "";
            this.opts.log(
                `mailbox ${target.mailbox}: heartbeat — ${health.pollsOk} polls ok, ` +
                    `${health.pollsFailed} failed since last heartbeat; ` +
                    `cursor=${hasCursor ? "present" : "missing"}; last success ${lastSuccess}${lastError}`,
            );
            health.pollsOk = 0;
            health.pollsFailed = 0;
            health.lastError = null;
        }
    }
}

/**
 * {@link MailPoller.reconcileOnce} for one mailbox: page through the
 * inbox messages received since `since` (newest first, capped at
 * {@link MAX_PAGES_PER_RECONCILE} pages) and emit the ones whose
 * idempotency key the bus doesn't know.
 */
async function reconcileMailbox(
    opts: MailPollerOptions,
    target: MailboxTarget,
    since: string,
    settledBefore: number,
    track: OperationTracker,
): Promise<void> {
    const client = new GraphClient(() => target.auth.getAccessTokenSilent());
    let nextLink: string | null = null;
    let pages = 0;
    let checked = 0;
    let emitted = 0;
    do {
        pages += 1;
        track(`reconcile page ${pages} for ${target.mailbox} since ${new Date().toISOString()}`);
        const page = await client.listInboxSince(target.mailbox, since, nextLink);
        for (const message of page.value) {
            if (typeof message.internetMessageId !== "string" || message.internetMessageId === "") {
                continue;
            }
            const receivedAt = Date.parse(message.receivedDateTime);
            if (Number.isFinite(receivedAt) && receivedAt > settledBefore) {
                continue;
            }
            checked += 1;
            if (await opts.ctx.events.hasIdempotencyKey(mailIdempotencyKey(target, message))) {
                continue;
            }
            track(`reconcile: emitting missed message ${message.id} for ${target.mailbox}`);
            let isEmitted: boolean;
            try {
                isEmitted = await emitMailEvent(opts, target, client, message);
            } catch (err) {
                if (err instanceof DuplicateIdempotencyKeyError) {
                    // The delta poller emitted it in the meantime.
                    continue;
                }
                throw err;
            }
            if (!isEmitted) {
                continue;
            }
            emitted += 1;
            opts.log(
                `mailbox ${target.mailbox}: reconcile found a mail the delta stream missed ` +
                    `(received ${message.receivedDateTime}, subject "${message.subject ?? "(no subject)"}"); emitted`,
            );
        }
        nextLink = page.nextLink;
    } while (nextLink !== null && pages < MAX_PAGES_PER_RECONCILE);
    if (nextLink !== null) {
        opts.log(
            `mailbox ${target.mailbox}: reconcile stopped after ${pages} pages (${checked} mails); ` +
                "older mails in the window were not checked",
        );
    }
    const summary =
        `mailbox ${target.mailbox}: reconcile checked ${checked} mails since ${since}, ` +
        `emitted ${emitted} missed`;
    if (emitted > 0) {
        opts.log(summary);
    } else {
        opts.logDebug(summary);
    }
}

/**
 * Bus idempotency key of one mail in one mailbox. Keyed per mailbox:
 * the same mail (same internetMessageId) can land in several polled
 * mailboxes and must be processed once in each.
 *
 * @returns The key `mail:new:ms365:<mailbox>:<internetMessageId>`.
 */
function mailIdempotencyKey(target: MailboxTarget, message: GraphMailMessage): string {
    return `${MAIL_NEW_TOPIC}:${target.mailbox.toLowerCase()}:${message.internetMessageId}`;
}

/**
 * Walk one mailbox forward from its current delta cursor, emit one
 * event per message, and persist the new delta link. On a 410 Gone the
 * cursor is dropped and the next poll re-walks from a no-token delta —
 * which Graph serves as a *full sync of the inbox's current contents*,
 * not "from now". Already-emitted messages therefore reappear; the
 * per-message `DuplicateIdempotencyKeyError` catch below absorbs them
 * so the walk still completes and the cursor advances.
 */
async function pollMailbox(
    opts: MailPollerOptions,
    target: MailboxTarget,
    cursorStore: DeltaCursorStore,
    track: OperationTracker,
): Promise<void> {
    const client = new GraphClient(() => target.auth.getAccessTokenSilent());
    let cursor: string | null = cursorStore.get(target.upn, target.mailbox);
    let pages = 0;
    let nextDeltaLink: string | null = null;

    while (pages < MAX_PAGES_PER_POLL) {
        pages += 1;
        let page: DeltaPage;
        track(
            `fetching inbox delta page ${pages} for ${target.mailbox}` +
                (cursor === null ? " (fresh walk)" : "") +
                ` since ${new Date().toISOString()}`,
        );
        try {
            page = await client.listInboxDelta(target.mailbox, cursor);
        } catch (err) {
            if (err instanceof GraphError && err.status === 410) {
                opts.log(
                    `mailbox ${target.mailbox} via ${target.upn}: delta cursor expired (410); ` +
                        `resetting and re-walking the full inbox (already-seen mails are deduped)`,
                );
                await cursorStore.drop(target.upn, target.mailbox);
                cursor = null;
                continue;
            }
            throw err;
        }

        for (const message of page.value) {
            if (message["@removed"]) {
                // Delta tombstone for a message that left the inbox between
                // polls. No body/recipients to emit; just acknowledge and move on.
                // Logged at debug: benign and high-volume during a full sync.
                const reason = message["@removed"].reason ?? "removed";
                opts.logDebug(
                    `mailbox ${target.mailbox}: skipped tombstone ${message.id} (${reason})`,
                );
                continue;
            }
            track(`emitting message ${message.id} for ${target.mailbox}`);
            try {
                await emitMailEvent(opts, target, client, message);
            } catch (err) {
                if (err instanceof DuplicateIdempotencyKeyError) {
                    // Already emitted on an earlier poll. A no-token delta
                    // request is a full inbox sync, so every cursor reset
                    // re-lists messages we've seen; bus dedup makes the
                    // re-emit a no-op. Skip and keep walking so the cursor
                    // still advances at the end of the page loop.
                    opts.logDebug(
                        `mailbox ${target.mailbox}: message ${message.id} already emitted ` +
                            `(duplicate idempotency key); skipping`,
                    );
                    continue;
                }
                throw err;
            }
        }

        if (page.deltaLink !== null) {
            nextDeltaLink = page.deltaLink;
            break;
        }
        if (page.nextLink === null) {
            // No more pages in this poll cycle and no fresh delta link —
            // shouldn't happen for a healthy delta walk, but guard so we
            // don't loop forever.
            break;
        }
        cursor = page.nextLink;
    }

    if (nextDeltaLink !== null) {
        await cursorStore.set(target.upn, target.mailbox, nextDeltaLink);
    }
}

/**
 * Build the NewEvent for one message and hand it to the host.
 *
 * @returns `false` when the host suppressed the event (dev instance), else `true`.
 * @throws DuplicateIdempotencyKeyError when the mail was emitted before.
 */
async function emitMailEvent(
    opts: MailPollerOptions,
    target: MailboxTarget,
    client: GraphClient,
    message: GraphMailMessage,
): Promise<boolean> {
    const fromDisplay = formatAddress(message.from ? flatAddress(message.from) : null);
    const subject = message.subject ?? "(no subject)";
    const preview = message.bodyPreview ?? "";
    const truncated = preview.length === BODY_PREVIEW_TRUNCATION_LENGTH;
    const prompt =
        `A new e-mail was received from ${fromDisplay} with subject "${subject}", see payload for metadata. ` +
        `The body starts with: ${preview}` +
        (truncated ? " Body is truncated. Use the mail_fetch_body tool to get the full body." : "");

    const fetched = await fetchAttachmentsForEvent(opts, target, client, message);

    const payload = buildMailHit({
        message,
        mailbox: target.mailbox,
        isShared: target.isShared,
        attachments: fetched?.metadata ?? null,
        // The poller walks `/mailFolders/inbox/messages/delta` only, so
        // every emitted message is by construction in the inbox.
        folder: "inbox",
    });

    const event: NewEvent = {
        topic: MAIL_NEW_TOPIC,
        prompt,
        priority: EVENT_PRIORITY.ASYNC,
        idempotencyKey: mailIdempotencyKey(target, message),
        payload,
        files: fetched?.files,
    };
    return (await opts.emit(event)) !== null;
}

interface FetchedAttachments {
    readonly metadata: readonly MailAttachmentMeta[];
    readonly files: readonly EventFile[];
}

async function fetchAttachmentsForEvent(
    opts: MailPollerOptions,
    target: MailboxTarget,
    client: GraphClient,
    message: GraphMailMessage,
): Promise<FetchedAttachments | null> {
    if (!message.hasAttachments) {
        return { metadata: [], files: [] };
    }
    try {
        const raw = await client.getAttachments(target.mailbox, message.id);
        return normalizeAttachments(raw);
    } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        opts.log(
            `attachment fetch for ${target.mailbox}/${message.id} failed: ${reason}; ` +
                `emitting with attachments=null`,
        );
        return null;
    }
}

function normalizeAttachments(raw: readonly GraphRawAttachment[]): FetchedAttachments {
    if (raw.length === 0) {
        return { metadata: [], files: [] };
    }
    const meta: MailAttachmentMeta[] = [];
    const files: EventFile[] = [];
    const usedNames = new Set<string>();
    for (const item of raw) {
        if (item.id.length === 0 || item.name.length === 0) {
            continue;
        }
        meta.push({
            id: item.id,
            name: item.name,
            contentType: item.contentType,
            size: item.size,
            isInline: item.isInline,
        });
        if (item.isInline) {
            continue;
        }
        if (typeof item.contentBytes !== "string" || item.contentBytes.length === 0) {
            continue;
        }
        const safeName = sanitizeAttachmentName(item.name, item.id, usedNames);
        files.push({ name: safeName, contents: Buffer.from(item.contentBytes, "base64") });
    }
    return { metadata: meta, files };
}

/**
 * Make an attachment filename safe to land at `/scratch/<event-id>/`.
 * The host's emit guard rejects any name containing `/`, `\`, or `..`
 * outright. We replace separators with `_` and strip hidden-file
 * leading dots; empty results fall back to `attachment-<id>`.
 * Collisions get a `(2)`/`(3)`/… suffix before the extension.
 */
function sanitizeAttachmentName(name: string, id: string, used: Set<string>): string {
    let cleaned = name.replace(/[/\\]/g, "_").replace(/^\.+/, "");
    if (cleaned === "." || cleaned === "..") {
        cleaned = "";
    }
    if (cleaned.length === 0) {
        cleaned = `attachment-${id.replace(/[/\\]/g, "_")}`;
    }
    if (!used.has(cleaned)) {
        used.add(cleaned);
        return cleaned;
    }
    const dot = cleaned.lastIndexOf(".");
    const stem = dot > 0 ? cleaned.slice(0, dot) : cleaned;
    const ext = dot > 0 ? cleaned.slice(dot) : "";
    for (let i = 2; i < 1000; i++) {
        const candidate = `${stem} (${i})${ext}`;
        if (!used.has(candidate)) {
            used.add(candidate);
            return candidate;
        }
    }
    const fallback = `${stem}-${id.replace(/[/\\]/g, "_")}${ext}`;
    used.add(fallback);
    return fallback;
}
