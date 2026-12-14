import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
    AgentRunRow,
    ConfigService,
    EventRow,
    PluginSecrets,
    SecretInfo,
    SecretInputChannel,
    SecretInputStatus,
    SecretInputView,
    SecretWriteOptions,
} from "@getfamiliar/shared";
import { MockLogger } from "@getfamiliar/shared/testing";
import { SecretInputChannelRegistry } from "./SecretInputChannelRegistry.js";
import { parseSecretInputArgs, SecretInputService } from "./SecretInputService.js";
import type { NewSecretInput, SecretInputRow, SecretInputStore } from "./SecretInputStore.js";

/** The value every test types; it must never show up in logs or results. */
const SECRET_VALUE = "ghp_SUPERSECRETVALUE1234567890abcdefABCD";

/** In-memory stand-in for `secret_input_requests` with the store's semantics. */
class FakeStore {
    readonly rows = new Map<string, SecretInputRow>();

    async create(input: NewSecretInput): Promise<SecretInputRow> {
        const row: SecretInputRow = {
            ...input,
            messageRef: null,
            status: "pending",
            applyReport: null,
            createdAt: new Date().toISOString(),
            settledAt: null,
            settledBy: null,
        };
        this.rows.set(row.id, row);
        return row;
    }

    async get(id: string) {
        return this.rows.get(id);
    }

    async getByWaitId(waitId: string) {
        return [...this.rows.values()].find((row) => row.waitId === waitId);
    }

    async listPending(channel: string | null) {
        return [...this.rows.values()].filter(
            (row) => row.status === "pending" && (channel === null || row.channel === channel),
        );
    }

    async listPendingForSecret(originEventId: string, secretName: string) {
        return [...this.rows.values()].filter(
            (row) =>
                row.status === "pending" &&
                row.originEventId === originEventId &&
                row.secretName === secretName,
        );
    }

    async listDue() {
        return [...this.rows.values()].filter(
            (row) => row.status === "pending" && Date.parse(row.expiresAt) <= Date.now(),
        );
    }

    async setMessageRef(id: string, messageRef: string | null) {
        this.patch(id, { messageRef });
    }

    async setApplyReport(id: string, applyReport: string) {
        this.patch(id, { applyReport });
    }

    async settle(id: string, status: Exclude<SecretInputStatus, "pending">, settledBy: string) {
        if (this.rows.get(id)?.status !== "pending") {
            return undefined;
        }
        return this.patch(id, { status, settledBy, settledAt: new Date().toISOString() });
    }

    private patch(id: string, patch: Partial<SecretInputRow>): SecretInputRow {
        const row = { ...(this.rows.get(id) as SecretInputRow), ...patch };
        this.rows.set(id, row);
        return row;
    }
}

/** Records what the channel was asked to show and close. */
class FakeChannel implements SecretInputChannel {
    readonly shown: SecretInputView[] = [];
    readonly closed: SecretInputView[] = [];
    failShow = false;

    async show(view: SecretInputView): Promise<string | null> {
        if (this.failShow) {
            throw new Error("browser gone");
        }
        this.shown.push(view);
        return `ref-${view.id}`;
    }

    async close(_messageRef: string | null, view: SecretInputView): Promise<void> {
        this.closed.push(view);
    }
}

/** Records secret writes (the only place the value may go). */
class FakeSecrets {
    readonly written = new Map<string, { value: string; options?: SecretWriteOptions }>();
    readonly existing = new Set<string>(["inference/keys/openai"]);

    async list(prefix?: string): Promise<SecretInfo[]> {
        return [...this.existing, ...this.written.keys()]
            .filter((name) => prefix === undefined || name.startsWith(prefix))
            .map((name) => ({ name, approval: "never" }));
    }

    async set(name: string, value: string, options?: SecretWriteOptions): Promise<void> {
        this.written.set(name, { value, options });
    }
}

/** Let background work (apply, close, wake) finish. */
async function flush(): Promise<void> {
    for (let i = 0; i < 10; i++) {
        await new Promise((resolve) => setImmediate(resolve));
    }
}

/**
 * A service over fakes. Event `7` is a cron run (routes to the default
 * channel), event `8` a web chat, event `9` a telegram chat. Channels
 * `web` and `cli` take secret input; `telegram` doesn't.
 */
function setup(options: { config?: Record<string, unknown> } = {}) {
    const store = new FakeStore();
    const channels = new SecretInputChannelRegistry();
    const web = new FakeChannel();
    channels.register("web-chat", "web", web);
    channels.register("cli-chat", "cli", new FakeChannel());
    const secrets = new FakeSecrets();
    const settledWaits: string[] = [];
    const applied: string[] = [];
    const log = new MockLogger();
    const values: Record<string, unknown> = { "core.defaultChatChannel": "web", ...options.config };
    const config = {
        getValue: (key: string) => values[key],
        getString: (key: string, fallback?: unknown) => values[key] ?? fallback,
    } as unknown as ConfigService;
    const events: Record<string, EventRow> = {
        "7": { id: "7", topic: "mail:new", isChat: false } as unknown as EventRow,
        "8": { id: "8", isChat: true, preferredChatChannelId: "web" } as unknown as EventRow,
        "9": { id: "9", isChat: true, preferredChatChannelId: "telegram" } as unknown as EventRow,
        "10": { id: "10", isChat: true, preferredChatChannelId: "voice" } as unknown as EventRow,
    };
    const service = new SecretInputService({
        store: store as unknown as SecretInputStore,
        channels,
        config,
        isRedirected: (channelId) => channelId === "voice",
        secrets: () => secrets as unknown as PluginSecrets,
        settleWait: async (waitId) => {
            settledWaits.push(waitId);
            return true;
        },
        connect: async () => {
            throw new Error("no database in this test");
        },
        getEvent: async (id) => events[id],
        log,
    });
    service.attachDaemon(async (name) => {
        applied.push(name);
        return `# Config reloaded\n\nApplied ${name}.`;
    });
    const ask = (eventId: string, waitId: string, args: Record<string, unknown>) =>
        service.request({
            event: events[eventId],
            agentrun: { id: `run-${eventId}`, eventId } as unknown as AgentRunRow,
            waitId,
            ...parseSecretInputArgs(args),
        });
    return { service, store, web, secrets, settledWaits, applied, log, ask };
}

describe("SecretInputService", () => {
    it("shows the request on the chat's channel, stores the value and wakes the call", async () => {
        const { service, web, secrets, settledWaits, applied, ask } = setup();
        const row = await ask("8", "w1", {
            name: "mcp/github/GITHUB_TOKEN",
            title: "GitHub token",
            pattern: "ghp_[A-Za-z0-9]{36}",
        });
        assert.equal(row.channel, "web");
        assert.equal(web.shown.length, 1);
        assert.equal(web.shown[0].isOverwrite, false);

        const result = await service.submit({
            id: row.id,
            channelId: "web",
            value: SECRET_VALUE,
            submittedBy: "web:alex",
        });
        assert.equal(result.isAccepted, true);
        assert.equal(secrets.written.get("mcp/github/GITHUB_TOKEN")?.value, SECRET_VALUE);
        assert.equal(
            secrets.written.get("mcp/github/GITHUB_TOKEN")?.options?.label,
            "GitHub token",
        );
        await flush();
        assert.deepEqual(applied, ["mcp/github/GITHUB_TOKEN"]);
        assert.deepEqual(settledWaits, ["w1"]);
        const outcome = await service.outcomeOf("w1");
        assert.equal(outcome?.status, "stored");
        assert.equal(outcome?.settledBy, "web:alex");
        assert.match(outcome?.applyReport ?? "", /Applied mcp\/github\/GITHUB_TOKEN/);
        assert.equal(web.closed.length, 1);
    });

    it("never writes the value into logs, results or the request row", async () => {
        const { service, store, log, ask } = setup();
        const row = await ask("8", "w1", { name: "x/token", title: "Token", pattern: "ghp_.*" });
        const wrong = await service.submit({
            id: row.id,
            channelId: "web",
            value: `${SECRET_VALUE}-but-wrong`.replace("ghp_", "xxx_"),
            submittedBy: "web:alex",
        });
        const right = await service.submit({
            id: row.id,
            channelId: "web",
            value: SECRET_VALUE,
            submittedBy: "web:alex",
        });
        await flush();
        const everything = JSON.stringify([log.entries, wrong, right, [...store.rows.values()]]);
        assert.equal(everything.includes("SUPERSECRET"), false);
    });

    it("keeps the request open when the value does not match the pattern", async () => {
        const { service, secrets, settledWaits, ask } = setup();
        const row = await ask("8", "w1", { name: "x/token", title: "Token", pattern: "\\d{4}" });
        const result = await service.submit({
            id: row.id,
            channelId: "web",
            value: "12345",
            submittedBy: "web:alex",
        });
        assert.equal(result.isAccepted, false);
        assert.match(result.message, /expected format/);
        assert.equal(secrets.written.size, 0);
        assert.equal((await service.outcomeOf("w1"))?.status, "pending");
        assert.deepEqual(settledWaits, []);
    });

    it("refuses a channel without secret input and names the alternatives", async () => {
        const { ask } = setup();
        await assert.rejects(
            ask("9", "w1", { name: "x/token", title: "Token" }),
            (err: Error & { code?: string }) =>
                err.code === "SecretInputUnsupported" &&
                err.message.includes('"telegram"') &&
                err.message.includes("familiar secrets set x/token"),
        );
    });

    it("routes handler runs and redirected channels to core.defaultChatChannel", async () => {
        const { ask } = setup({ config: { "core.defaultChatChannel": "cli" } });
        assert.equal((await ask("7", "w1", { name: "a/b", title: "A" })).channel, "cli");
        assert.equal((await ask("10", "w2", { name: "c/d", title: "C" })).channel, "cli");
    });

    it("accepts a value only from the request's own channel", async () => {
        const { service, secrets, ask } = setup();
        const row = await ask("8", "w1", { name: "x/token", title: "Token" });
        const result = await service.submit({
            id: row.id,
            channelId: "cli",
            value: SECRET_VALUE,
            submittedBy: "cli",
        });
        assert.equal(result.isAccepted, false);
        assert.equal(secrets.written.size, 0);
    });

    it("cancels, wakes the call and refuses a later submit", async () => {
        const { service, secrets, settledWaits, ask } = setup();
        const row = await ask("8", "w1", { name: "x/token", title: "Token" });
        assert.equal(
            (await service.cancel({ id: row.id, channelId: "web", cancelledBy: "web:alex" }))
                .isAccepted,
            true,
        );
        assert.deepEqual(settledWaits, ["w1"]);
        const late = await service.submit({
            id: row.id,
            channelId: "web",
            value: SECRET_VALUE,
            submittedBy: "web:alex",
        });
        assert.equal(late.isAccepted, false);
        assert.equal(secrets.written.size, 0);
    });

    it("supersedes an open request for the same secret of the same event", async () => {
        const { service, settledWaits, ask } = setup();
        await ask("8", "w1", { name: "x/token", title: "Token" });
        await ask("8", "w2", { name: "x/token", title: "Token" });
        assert.equal((await service.outcomeOf("w1"))?.status, "superseded");
        assert.equal((await service.outcomeOf("w2"))?.status, "pending");
        assert.deepEqual(settledWaits, ["w1"]);
    });

    it("marks an overwrite of an existing secret", async () => {
        const { web, ask } = setup();
        await ask("8", "w1", { name: "inference/keys/openai", title: "OpenAI key" });
        assert.equal(web.shown[0].isOverwrite, true);
    });

    it("cancels the request when the channel can't show it", async () => {
        const { web, settledWaits, ask, service } = setup();
        web.failShow = true;
        await assert.rejects(
            ask("8", "w1", { name: "x/token", title: "Token" }),
            (err: Error & { code?: string }) => err.code === "SecretInputUnavailable",
        );
        assert.equal((await service.outcomeOf("w1"))?.status, "cancelled");
        assert.deepEqual(settledWaits, ["w1"]);
    });
});

describe("SecretInputService one-time values", () => {
    it("hands the value to the waiting plugin and never stores it", async () => {
        const { service, web, secrets, settledWaits, applied } = setup();
        const pending = service.requestValue("browser", {
            originEventId: "8",
            title: "SMS code",
            pattern: "[0-9]{6}",
        });
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(web.shown.length, 1);
        assert.equal(web.shown[0].isOneTime, true);
        const id = web.shown[0].id;
        const wrong = await service.submit({
            id,
            channelId: "web",
            value: "abc",
            submittedBy: "web:me",
        });
        assert.equal(wrong.isAccepted, false);
        const result = await service.submit({
            id,
            channelId: "web",
            value: "123456",
            submittedBy: "web:me",
        });
        assert.equal(result.isAccepted, true);
        assert.equal(await pending, "123456");
        assert.equal(
            JSON.stringify(secrets).includes("123456"),
            false,
            "nothing written to the secret store",
        );
        assert.deepEqual(applied, []);
        assert.deepEqual(settledWaits, []);
    });

    it("returns null when the user cancels or the caller aborts", async () => {
        const { service, web } = setup();
        const cancelled = service.requestValue("browser", { originEventId: "8", title: "Code" });
        await new Promise((resolve) => setImmediate(resolve));
        await service.cancel({ id: web.shown[0].id, channelId: "web", cancelledBy: "web:me" });
        assert.equal(await cancelled, null);
        const controller = new AbortController();
        const aborted = service.requestValue("browser", {
            originEventId: "8",
            title: "Code",
            signal: controller.signal,
        });
        await new Promise((resolve) => setImmediate(resolve));
        controller.abort();
        assert.equal(await aborted, null);
    });

    it("refuses channels without protected input (messengers)", async () => {
        const { service } = setup();
        await assert.rejects(
            service.requestValue("browser", { originEventId: "9", title: "Code" }),
            /cannot take protected input/,
        );
    });
});

describe("parseSecretInputArgs", () => {
    it("rejects invalid names, missing titles and broken patterns", () => {
        assert.throws(
            () => parseSecretInputArgs({ name: "../x", title: "T" }),
            /valid secret name/,
        );
        assert.throws(() => parseSecretInputArgs({ name: "a/b", title: " " }), /title/);
        assert.throws(
            () => parseSecretInputArgs({ name: "a/b", title: "T", pattern: "(" }),
            /regular expression/,
        );
    });

    it("normalizes optional fields", () => {
        assert.deepEqual(parseSecretInputArgs({ name: "a/b", title: " T ", description: " " }), {
            secretName: "a/b",
            title: "T",
            description: null,
            pattern: null,
        });
    });
});
