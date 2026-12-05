import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { EmitHandle, HostContext, NewEvent } from "@getfamiliar/shared";
import type { GraphMailMessage } from "../graph/GraphClient.js";
import type { MailboxTarget } from "./MailboxMap.js";
import { MailPoller } from "./MailPoller.js";

const MAILBOX = "inbox@example.com";
const originalFetch = globalThis.fetch;

let dataDir: string;
let requestedUrls: string[];

beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "ms365-mail-poller-"));
    requestedUrls = [];
});

afterEach(async () => {
    globalThis.fetch = originalFetch;
    await rm(dataDir, { recursive: true, force: true });
});

/** @returns An inbox message received `minutesAgo` minutes ago. */
function message(id: string, minutesAgo: number): GraphMailMessage {
    return {
        id,
        internetMessageId: `<${id}@example.com>`,
        subject: `Subject ${id}`,
        receivedDateTime: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
        bodyPreview: "Hello",
        hasAttachments: true,
        from: { emailAddress: { name: "Sender", address: "sender@example.com" } },
        toRecipients: [],
        ccRecipients: [],
    } as unknown as GraphMailMessage;
}

/** Serve the inbox listing with `messages`; attachment fetches answer empty. */
function installFakeGraph(messages: readonly GraphMailMessage[]): void {
    globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes("/attachments")) {
            return Response.json({ value: [] });
        }
        return Response.json({ value: messages });
    }) as typeof fetch;
}

async function preparePoller(
    knownKeys: ReadonlySet<string>,
    emitted: NewEvent[],
    lines: string[],
): Promise<MailPoller> {
    const target = {
        mailbox: MAILBOX,
        upn: MAILBOX,
        isShared: false,
        auth: { getAccessTokenSilent: async () => "token" },
    } as unknown as MailboxTarget;
    const ctx = {
        dataDir,
        events: { hasIdempotencyKey: async (key: string) => knownKeys.has(key) },
    } as unknown as HostContext;
    const poller = await MailPoller.prepare({
        ctx,
        log: (msg) => lines.push(msg),
        logDebug: () => {},
        emit: async (event) => {
            emitted.push(event);
            return {} as EmitHandle;
        },
        mailboxMap: [target],
    });
    assert.ok(poller);
    return poller;
}

describe("MailPoller.reconcileOnce", () => {
    it("emits only mails the bus has never seen and skips fresh ones", async () => {
        installFakeGraph([message("KNOWN", 120), message("MISSED", 90), message("FRESH", 5)]);
        const knownKey = `mail:new:ms365:${MAILBOX}:<KNOWN@example.com>`;
        const emitted: NewEvent[] = [];
        const lines: string[] = [];
        const poller = await preparePoller(new Set([knownKey]), emitted, lines);

        await poller.reconcileOnce(24, 30);

        assert.deepEqual(
            emitted.map((event) => event.idempotencyKey),
            [`mail:new:ms365:${MAILBOX}:<MISSED@example.com>`],
        );
        const attachmentFetches = requestedUrls.filter((url) => url.includes("/attachments"));
        assert.equal(attachmentFetches.length, 1);
        assert.ok(attachmentFetches[0]?.includes("MISSED"), "only the missed mail's attachments");
        assert.ok(
            lines.some((line) => line.includes("reconcile found a mail the delta stream missed")),
        );
        assert.ok(
            requestedUrls[0]?.includes("receivedDateTime"),
            "listing filters by received time",
        );
    });
});
