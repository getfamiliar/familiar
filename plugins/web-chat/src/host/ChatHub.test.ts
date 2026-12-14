import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type {
    AgentRunRow,
    ApprovalChannel,
    ApprovalDecisionRequest,
    ApprovalView,
    ChatHandler,
    ChatHistoryQuery,
    ChatMessage,
    EmitOptions,
    NewEvent,
    SecretInputCancellation,
    SecretInputChannel,
    SecretInputSubmission,
    SecretInputView,
    StepResultRow,
    WebUiEnv,
} from "@getfamiliar/shared";
import { MockLogger } from "@getfamiliar/shared/testing";
import { Hono } from "hono";
import { buildChatController } from "./ChatController.js";
import { ChatHub, ChatInputError } from "./ChatHub.js";
import type { ChatServerEvent } from "./ChatProtocol.js";

/** A pending `settled` the test resolves or rejects. */
interface Deferred {
    resolve(text: string): void;
    reject(err: unknown): void;
}

/** Fake host services recording what the hub does. */
function fakeHost(history: ChatMessage[] = []) {
    const emitted: { event: NewEvent; options: EmitOptions | undefined; settle: Deferred }[] = [];
    const appended: { eventId: string; text: string }[] = [];
    const queries: ChatHistoryQuery[] = [];
    let handler: ChatHandler | null = null;
    let nextEventId = 100;
    const scratchDir = mkdtempSync(path.join(tmpdir(), "web-chat-scratch-"));
    const approvalChannels = new Map<string, ApprovalChannel>();
    const decisions: ApprovalDecisionRequest[] = [];
    const pendingApprovals: ApprovalView[] = [];
    const secretChannels = new Map<string, SecretInputChannel>();
    const pendingSecrets: SecretInputView[] = [];
    const secretSubmissions: SecretInputSubmission[] = [];
    const secretCancellations: SecretInputCancellation[] = [];
    /** Write a file into an event's scratch folder, as emit / the agent would. */
    const writeScratch = (eventId: string, name: string, contents: string | Buffer) => {
        mkdirSync(path.join(scratchDir, eventId), { recursive: true });
        writeFileSync(path.join(scratchDir, eventId, name), contents);
    };
    const deps = {
        chat: {
            subscribe: async (_filter: unknown, h: ChatHandler) => {
                handler = h;
                return async () => {
                    handler = null;
                };
            },
            appendAssistantMessage: async (eventId: string, text: string) => {
                appended.push({ eventId, text });
            },
            listMessages: async (query: ChatHistoryQuery) => {
                queries.push(query);
                return history.slice(-query.limit);
            },
        },
        events: {
            emit: async (event: NewEvent, options?: EmitOptions) => {
                let settle: Deferred = { resolve: () => {}, reject: () => {} };
                const settled = new Promise<string>((resolve, reject) => {
                    settle = { resolve, reject };
                });
                settled.catch(() => {});
                emitted.push({ event, options, settle });
                return { id: String(nextEventId++), settled };
            },
        },
        approvals: {
            registerChannel: (channelId: string, channel: ApprovalChannel) => {
                approvalChannels.set(channelId, channel);
            },
            listPending: async () => pendingApprovals,
            decide: async (request: ApprovalDecisionRequest) => {
                decisions.push(request);
                return { isRecorded: true, message: `Approval ${request.id} recorded.` };
            },
        },
        secretInput: {
            registerChannel: (channelId: string, channel: SecretInputChannel) => {
                secretChannels.set(channelId, channel);
            },
            listPending: async () => pendingSecrets,
            submit: async (submission: SecretInputSubmission) => {
                secretSubmissions.push(submission);
                return submission.value.startsWith("sk-")
                    ? { isAccepted: true, message: "Secret `x/token` stored." }
                    : {
                          isAccepted: false,
                          message: "The value does not have the expected format.",
                      };
            },
            cancel: async (cancellation: SecretInputCancellation) => {
                secretCancellations.push(cancellation);
                return { isAccepted: true, message: "Cancelled; nothing was stored." };
            },
        },
        handlers: {
            list: async () => [{ slashPath: "/chat/web" }, { slashPath: "/mail/draft" }],
            resolve: async (topic: string) => (topic === "mail:draft" ? {} : null),
        },
        scratch: {
            listFiles: async (eventId: string) => {
                const dir = path.join(scratchDir, eventId);
                try {
                    return readdirSync(dir)
                        .sort()
                        .map((name) => ({
                            name,
                            size: statSync(path.join(dir, name)).size,
                            modifiedAt: new Date(),
                        }));
                } catch {
                    return [];
                }
            },
            resolveFile: (eventId: string, name: string) => path.join(scratchDir, eventId, name),
        },
        apiBase: "/plugins/web-chat/api",
        log: new MockLogger(),
    };
    return {
        deps: deps as unknown as ConstructorParameters<typeof ChatHub>[0],
        emitted,
        appended,
        queries,
        writeScratch,
        approvalChannels,
        decisions,
        pendingApprovals,
        secretChannels,
        pendingSecrets,
        secretSubmissions,
        secretCancellations,
        deliver: (message: ChatMessage) => {
            if (handler === null) {
                throw new Error("not subscribed");
            }
            return handler(message);
        },
    };
}

/**
 * A stored message.
 *
 * @param id Message id.
 * @param eventId Event id.
 * @param role Role.
 * @returns The message.
 */
function message(id: string, eventId: string, role: "user" | "assistant"): ChatMessage {
    return {
        id,
        eventId,
        role,
        textContent: `${role} ${id}`,
        createdAt: new Date("2026-11-05T10:00:00Z"),
        deliveredAt: null,
    };
}

/**
 * The controller below a stand-in for the core auth middleware.
 *
 * @param hub The hub.
 * @returns The app.
 */
function mountController(hub: ChatHub) {
    const app = new Hono<WebUiEnv>();
    app.use(async (c, next) => {
        c.set("principal", { login: "me@example.com", displayName: "Me", via: "session" });
        await next();
    });
    app.route(
        "/",
        buildChatController(() => hub, { handle: async (c) => c.text("page") }),
    );
    return app;
}

/**
 * An open approval as the gate hands it to a channel.
 *
 * @param id Approval id.
 * @param status Status.
 * @returns The view.
 */
function approvalView(id: string, status: ApprovalView["status"] = "pending"): ApprovalView {
    return {
        id,
        status,
        tool: "mail_send",
        originType: "chat",
        originTopic: "chat:web",
        originEventId: "100",
        summary: "Sends a mail.",
        parameters: [{ name: "to", value: "colleague@example.com" }],
        text: "Sends a mail.",
        channel: "web",
        createdAt: "2026-12-05T12:00:00.000Z",
        expiresAt: "2026-12-05T18:00:00.000Z",
        decidedAt: null,
        decidedBy: null,
        feedback: null,
    };
}

/** Let pending promise callbacks run. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("ChatHub", () => {
    it("sends plain messages as chat events and direct calls as exact-topic runs", async () => {
        const host = fakeHost();
        const hub = new ChatHub(host.deps);
        await hub.start();
        await hub.send("  hello  ");
        await hub.send("/mail/draft to Jürgen");
        assert.deepEqual(
            host.emitted.map((entry) => entry.event),
            [
                {
                    priority: 100,
                    preferredChatChannelId: "web",
                    privileged: true,
                    outputChatOnFailure: true,
                    topic: "chat:web",
                    isChat: true,
                    prompt: "hello",
                },
                {
                    priority: 100,
                    preferredChatChannelId: "web",
                    privileged: true,
                    outputChatOnFailure: true,
                    topic: "mail:draft",
                    isExactTopic: true,
                    isChat: false,
                    prompt: "to Jürgen",
                    userChatMessage: "/mail/draft to Jürgen",
                },
            ],
        );
        await hub.stop();
    });

    it("refuses empty lines, builtins and unknown handlers", async () => {
        const hub = new ChatHub(fakeHost().deps);
        await assert.rejects(hub.send("   "), ChatInputError);
        await assert.rejects(hub.send("/clear"), /handled by the chat page/);
        await assert.rejects(hub.send("/nope/x hi"), /no handler found for \/nope\/x/);
    });

    it("streams turn progress and messages to every client, with a snapshot on connect", async () => {
        const host = fakeHost();
        const hub = new ChatHub(host.deps);
        await hub.start();
        const first: ChatServerEvent[] = [];
        hub.addClient((event) => first.push(event));
        const eventId = await hub.send("hi");
        const { options } = host.emitted[0] as (typeof host.emitted)[number];
        options?.onAgentRun?.({
            id: "7",
            parentAgentrunId: null,
            topic: "chat:web",
            model: "featherless/m",
            state: "running",
            error: null,
        } as AgentRunRow);
        options?.onStep?.({
            agentRunId: "7",
            stepNumber: 0,
            reasoningText: "think",
            resultText: "",
            toolCalls: [
                {
                    toolCallId: "a",
                    toolName: "tool_call",
                    input: { name: "mail_send", arguments: { to: "x" } },
                },
            ],
            toolResults: [{ toolCallId: "a", output: "sent" }],
        } as unknown as StepResultRow);

        const second: ChatServerEvent[] = [];
        hub.addClient((event) => second.push(event));
        const snapshot = second[0];
        assert.equal(snapshot?.type, "snapshot");
        const turn = snapshot?.type === "snapshot" ? snapshot.turns[0] : undefined;
        assert.equal(turn?.eventId, eventId);
        assert.deepEqual(turn?.steps, [
            {
                agentRunId: "7",
                stepNumber: 1,
                reasoning: "think",
                text: null,
                tools: [
                    {
                        id: "a",
                        name: "mail_send",
                        input: '{"to":"x"}',
                        output: "sent",
                        isError: false,
                    },
                ],
            },
        ]);

        assert.equal(await host.deliver(message("5", eventId, "assistant")), true);
        assert.deepEqual([first.at(-1)?.type, second.at(-1)?.type], ["message", "message"]);
        await hub.stop();
    });

    it("marks assistant messages delivered only while a tab is connected", async () => {
        const host = fakeHost();
        const hub = new ChatHub(host.deps);
        await hub.start();
        assert.equal(await host.deliver(message("1", "9", "assistant")), false);
        assert.equal(await host.deliver(message("2", "9", "user")), true);
        const disconnect = hub.addClient(() => {});
        assert.equal(await host.deliver(message("3", "9", "assistant")), true);
        disconnect();
        assert.equal(await host.deliver(message("4", "9", "assistant")), false);
        await hub.stop();
    });

    it("appends the result text as reply only when the run wrote no chat message", async () => {
        const host = fakeHost();
        const hub = new ChatHub(host.deps);
        await hub.start();
        const silent = await hub.send("/mail/draft x");
        const chatty = await hub.send("hi");
        await host.deliver(message("1", chatty, "assistant"));
        host.emitted[0]?.settle.resolve("  draft saved ");
        host.emitted[1]?.settle.resolve("hello back");
        await flush();
        assert.deepEqual(host.appended, [{ eventId: silent, text: "draft saved" }]);

        const events: ChatServerEvent[] = [];
        hub.addClient((event) => events.push(event));
        const snapshot = events[0];
        assert.deepEqual(
            snapshot?.type === "snapshot" ? snapshot.turns.map((turn) => turn.state) : [],
            ["done", "done"],
        );
        await hub.stop();
    });

    it("marks a failed turn with the error", async () => {
        const host = fakeHost();
        const hub = new ChatHub(host.deps);
        await hub.start();
        const events: ChatServerEvent[] = [];
        hub.addClient((event) => events.push(event));
        await hub.send("hi");
        host.emitted[0]?.settle.reject(new Error("model exploded"));
        await flush();
        const last = events.filter((event) => event.type === "turn").at(-1);
        assert.equal(last?.type === "turn" ? last.turn.error : null, "model exploded");
        assert.deepEqual(host.appended, []);
        await hub.stop();
    });

    it("pages the history and reports older messages", async () => {
        const host = fakeHost([
            message("1", "1", "user"),
            message("2", "1", "assistant"),
            message("3", "2", "user"),
        ]);
        host.writeScratch("1", "report.pdf", "pdf");
        host.writeScratch("1", ".result-abcd1234.json", "{}");
        const hub = new ChatHub(host.deps);
        const page = await hub.history(undefined, 2);
        assert.deepEqual(
            page.messages.map((entry) => entry.id),
            ["2", "3"],
        );
        assert.equal(page.hasMore, true);
        assert.deepEqual(page.files, {
            "1": [
                {
                    name: "report.pdf",
                    size: 3,
                    url: "/plugins/web-chat/api/files/1/report.pdf",
                    isImage: false,
                    isUpload: false,
                },
            ],
        });
        assert.deepEqual(host.queries, [{ channelId: "web", beforeId: undefined, limit: 3 }]);
    });
});

describe("ChatHub files", () => {
    it("stages attachments with de-duplicated safe names, a manifest and a note in the text", async () => {
        const host = fakeHost();
        const hub = new ChatHub(host.deps);
        await hub.send("", [
            { name: "../../etc/photo.jpg", contents: Buffer.from("a") },
            { name: "photo.jpg", contents: Buffer.from("b") },
            { name: ".hidden", contents: Buffer.from("c") },
        ]);
        const event = host.emitted[0]?.event;
        assert.equal(event?.prompt, "[Attached: photo.jpg, photo-2.jpg, hidden]");
        assert.deepEqual(
            event?.files?.map((file) => file.name),
            ["photo.jpg", "photo-2.jpg", "hidden", ".web-chat-uploads.json"],
        );
        const manifest = event?.files?.at(-1);
        assert.deepEqual(
            JSON.parse(
                String(manifest !== undefined && "contents" in manifest ? manifest.contents : ""),
            ),
            { uploads: ["photo.jpg", "photo-2.jpg", "hidden"] },
        );

        await hub.send("/mail/draft with this", [{ name: "a.txt", contents: Buffer.from("x") }]);
        assert.equal(
            host.emitted[1]?.event.userChatMessage,
            "/mail/draft with this\n\n[Attached: a.txt]",
        );
    });

    it("refuses too many or too large attachments", async () => {
        const hub = new ChatHub(fakeHost().deps);
        const many = Array.from({ length: 21 }, (_, index) => ({
            name: `f${index}.txt`,
            contents: Buffer.from("x"),
        }));
        await assert.rejects(hub.send("hi", many), /at most 20 files/);
        await assert.rejects(
            hub.send("hi", [{ name: "big.bin", contents: Buffer.alloc(51 * 1024 * 1024) }]),
            /at most 50 MB/,
        );
    });

    it("marks uploads, offers produced files and refuses hidden ones for download", async () => {
        const host = fakeHost();
        host.writeScratch("7", "photo.jpg", "img");
        host.writeScratch(
            "7",
            ".web-chat-uploads.json",
            JSON.stringify({ uploads: ["photo.jpg"] }),
        );
        host.writeScratch("7", "summary.md", "# hi");
        host.writeScratch("7", ".result-1234abcd.json", "{}");
        const hub = new ChatHub(host.deps);
        assert.deepEqual(
            (await hub.filesOf("7")).map((file) => [file.name, file.isUpload, file.isImage]),
            [
                ["photo.jpg", true, true],
                ["summary.md", false, false],
            ],
        );
        assert.equal((await hub.download("7", "summary.md"))?.isInline, false);
        assert.equal(await hub.download("7", ".result-1234abcd.json"), null);
        assert.equal(await hub.download("7", "missing.txt"), null);
        assert.equal(await hub.download("../7", "summary.md"), null);
    });

    it("broadcasts the files of an event when a reply arrives", async () => {
        const host = fakeHost();
        const hub = new ChatHub(host.deps);
        await hub.start();
        const events: ChatServerEvent[] = [];
        hub.addClient((event) => events.push(event));
        host.writeScratch("9", "chart.png", "png");
        await host.deliver(message("1", "9", "assistant"));
        await flush();
        const files = events.find((event) => event.type === "files");
        assert.deepEqual(files?.type === "files" ? files.files.map((file) => file.name) : [], [
            "chart.png",
        ]);
        await hub.stop();
    });
});

describe("buildChatController", () => {
    it("validates input and answers 400 with the hub's message", async () => {
        const host = fakeHost();
        const hub = new ChatHub(host.deps);
        await hub.start();
        const app = mountController(hub);
        const post = (body: string) =>
            app.request("/api/messages", {
                method: "POST",
                body,
                headers: { "content-type": "application/json" },
            });

        const ok = await post(JSON.stringify({ text: "hi" }));
        assert.equal(ok.status, 202);
        assert.deepEqual(await ok.json(), { eventId: "100" });
        const unknown = await post(JSON.stringify({ text: "/nope" }));
        assert.equal(unknown.status, 400);
        assert.match((await unknown.json()).error, /no handler found/);
        assert.equal((await post("not json")).status, 400);
        assert.equal((await app.request("/api/messages?limit=0")).status, 400);
        assert.equal((await app.request("/api/messages?before=abc")).status, 400);
        assert.deepEqual(await (await app.request("/api/handlers")).json(), {
            handlers: ["/chat/web", "/mail/draft"],
            builtins: ["/clear"],
        });
        assert.equal(await (await app.request("/page/page.js")).text(), "page");
        await hub.stop();
    });

    it("accepts multipart messages with files and serves downloads safely", async () => {
        const host = fakeHost();
        const hub = new ChatHub(host.deps);
        const app = mountController(hub);
        const form = new FormData();
        form.append("text", "look");
        form.append("files", new File(["abc"], "notes.html", { type: "text/html" }));
        const res = await app.request("/api/messages", { method: "POST", body: form });
        assert.equal(res.status, 202);
        assert.deepEqual(
            host.emitted[0]?.event.files?.map((file) => file.name),
            ["notes.html", ".web-chat-uploads.json"],
        );

        host.writeScratch("5", "notes.html", "<script>alert(1)</script>");
        host.writeScratch("5", "photo.png", "png");
        const html = await app.request("/api/files/5/notes.html");
        assert.equal(html.headers.get("content-type"), "application/octet-stream");
        assert.match(
            html.headers.get("content-disposition") ?? "",
            /^attachment; filename="notes.html"/,
        );
        assert.equal(html.headers.get("x-content-type-options"), "nosniff");
        assert.match(html.headers.get("content-security-policy") ?? "", /sandbox/);
        assert.equal(await html.text(), "<script>alert(1)</script>");
        const png = await app.request("/api/files/5/photo.png");
        assert.equal(png.headers.get("content-type"), "image/png");
        assert.match(png.headers.get("content-disposition") ?? "", /^inline/);
        assert.equal((await app.request("/api/files/5/missing.txt")).status, 404);
    });

    it("streams a snapshot and live events over SSE", async () => {
        const host = fakeHost();
        const hub = new ChatHub(host.deps);
        await hub.start();
        const app = mountController(hub);
        const controller = new AbortController();
        const res = await app.request("/api/events", { signal: controller.signal });
        assert.equal(res.headers.get("content-type"), "text/event-stream");
        const reader = (res.body as ReadableStream<Uint8Array>).getReader();
        const decoder = new TextDecoder();
        let text = "";
        const readUntil = async (pattern: RegExp) => {
            while (!pattern.test(text)) {
                const { value, done } = await reader.read();
                if (done) {
                    break;
                }
                text += decoder.decode(value);
            }
        };
        await readUntil(/event: snapshot/);
        await host.deliver(message("1", "9", "assistant"));
        await readUntil(/event: message/);
        assert.match(text, /"text":"assistant 1"/);
        controller.abort();
        await reader.cancel();
        await hub.stop();
    });
});

describe("ChatHub approvals", () => {
    it("shows approval cards, keeps open ones in the snapshot and decides as the signed-in user", async () => {
        const host = fakeHost();
        host.pendingApprovals.push(approvalView("old111"));
        const hub = new ChatHub(host.deps);
        await hub.start();
        const channel = host.approvalChannels.get("web");
        assert.ok(channel, "the hub registers the web channel");

        const events: ChatServerEvent[] = [];
        hub.addClient((event) => events.push(event));
        const snapshot = events[0];
        assert.deepEqual(
            snapshot?.type === "snapshot" ? snapshot.approvals.map((a) => a.id) : null,
            ["old111"],
        );

        assert.equal(await channel.send(approvalView("new222")), "web:new222");
        assert.equal(events.at(-1)?.type, "approval");

        const res = await mountController(hub).request("/api/approvals/new222", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ decision: "deny", feedback: "not now" }),
        });
        assert.equal(res.status, 200);
        assert.deepEqual(host.decisions, [
            {
                id: "new222",
                channelId: "web",
                decision: "deny",
                feedback: "not now",
                decidedBy: "web:me@example.com",
            },
        ]);

        await channel.markResolved("web:new222", approvalView("new222", "denied"));
        const later: ChatServerEvent[] = [];
        hub.addClient((event) => later.push(event));
        assert.deepEqual(
            later[0]?.type === "snapshot" ? later[0].approvals.map((a) => a.id) : null,
            ["old111"],
            "settled cards leave the snapshot",
        );
        const bad = await mountController(hub).request("/api/approvals/new222", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ decision: "maybe" }),
        });
        assert.equal(bad.status, 400);
        await hub.stop();
    });

    it("sends the signed-in user as chat sender", async () => {
        const host = fakeHost();
        const hub = new ChatHub(host.deps);
        await hub.start();
        const res = await mountController(hub).request("/api/messages", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ text: "ja" }),
        });
        assert.equal(res.status, 202);
        assert.equal(host.emitted[0]?.event.chatSender, "web:me@example.com");
        await hub.stop();
    });
});

/** A secret request as the host hands it to the web channel. */
function secretView(id: string, status: SecretInputView["status"] = "pending"): SecretInputView {
    return {
        id,
        secretName: "x/token",
        title: "Example API key",
        description: "From the example dashboard.",
        pattern: "sk-.*",
        isOverwrite: false,
        isOneTime: false,
        channel: "web",
        status,
        createdAt: "2026-12-05T12:00:00.000Z",
        expiresAt: "2026-12-05T18:00:00.000Z",
        settledBy: null,
    };
}

describe("ChatHub secret requests", () => {
    it("shows secret cards, hands values to the host and never broadcasts them", async () => {
        const host = fakeHost();
        host.pendingSecrets.push(secretView("old1"));
        const hub = new ChatHub(host.deps);
        await hub.start();
        const channel = host.secretChannels.get("web");
        assert.ok(channel, "the hub registers the web channel for secret input");

        const events: ChatServerEvent[] = [];
        hub.addClient((event) => events.push(event));
        assert.deepEqual(
            events[0]?.type === "snapshot" ? events[0].secretRequests.map((r) => r.id) : null,
            ["old1"],
        );
        assert.equal(await channel.show(secretView("new2")), "web:new2");
        assert.equal(events.at(-1)?.type, "secretRequest");

        const wrong = await mountController(hub).request("/api/secret-requests/new2", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ value: "nope-SECRET" }),
        });
        assert.equal(wrong.status, 422);
        const right = await mountController(hub).request("/api/secret-requests/new2", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ value: "sk-SECRET" }),
        });
        assert.equal(right.status, 200);
        assert.deepEqual(host.secretSubmissions.at(-1), {
            id: "new2",
            channelId: "web",
            value: "sk-SECRET",
            submittedBy: "web:me@example.com",
        });
        assert.equal(JSON.stringify(events).includes("SECRET"), false);
        assert.equal(JSON.stringify(await right.json()).includes("SECRET"), false);

        const cancel = await mountController(hub).request("/api/secret-requests/old1/cancel", {
            method: "POST",
        });
        assert.equal(cancel.status, 200);
        assert.equal(host.secretCancellations[0]?.cancelledBy, "web:me@example.com");

        await channel.close("web:new2", secretView("new2", "stored"));
        const later: ChatServerEvent[] = [];
        hub.addClient((event) => later.push(event));
        assert.deepEqual(
            later[0]?.type === "snapshot" ? later[0].secretRequests.map((r) => r.id) : null,
            ["old1"],
            "settled cards leave the snapshot",
        );
        await hub.stop();
    });
});
