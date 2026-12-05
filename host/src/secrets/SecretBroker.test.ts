import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { inspect } from "node:util";
import {
    SecretAccessDeniedError,
    SecretNotFoundError,
    SecretsLockedError,
    SecretValue,
} from "@getfamiliar/shared";
import { MockLogger } from "@getfamiliar/shared/testing";
import { BuiltinSecretProvider } from "./BuiltinSecretProvider.js";
import { MemorySecretStoreDb } from "./MemorySecretStoreDb.js";
import { AUTO_APPROVED_DETAIL, type SecretApprover, SecretBroker } from "./SecretBroker.js";
import { SecretVault } from "./SecretVault.js";
import { FileDekCache } from "./unlock/FileDekCache.js";
import { ProcessMemoryCache } from "./unlock/ProcessMemoryCache.js";

let dir = "";

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "familiar-broker-"));
});

afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
});

/** @returns An opened store (mode none) with a broker using `approver`. */
async function setup(approver?: SecretApprover): Promise<{
    db: MemorySecretStoreDb;
    vault: SecretVault;
    broker: SecretBroker;
    requests: Array<{ name: string; actor: string }>;
}> {
    const db = new MemorySecretStoreDb();
    const vault = new SecretVault({
        db,
        mode: "none",
        hostSealers: [],
        keyFile: new FileDekCache({ id: "keyfile", path: join(dir, "secrets.key") }),
        rebootCaches: [new ProcessMemoryCache()],
        log: new MockLogger(),
    });
    await vault.open();
    const provider = new BuiltinSecretProvider(db, vault);
    const requests: Array<{ name: string; actor: string }> = [];
    const recordingApprover: SecretApprover = {
        async requestApproval(request) {
            requests.push(request);
            return approver === undefined
                ? { isApproved: true, detail: AUTO_APPROVED_DETAIL }
                : approver.requestApproval(request);
        },
    };
    const broker = new SecretBroker({
        activeProvider: () => provider,
        appendAccessLog: (entry) => db.appendAccessLog(entry),
        approver: recordingApprover,
    });
    return { db, vault, broker, requests };
}

describe("SecretBroker scope", () => {
    it("lets a plugin access only its declared patterns and logs denials", async () => {
        const { db, broker } = await setup();
        await broker.forActor("cli", "any").set("ms365/token-cache/a@example.com", "t1");
        await broker.forActor("cli", "any").set("telegram/bot-token", "t2");

        const ms365 = broker.forActor("ms365", ["ms365/*"]);
        assert.equal((await ms365.get("ms365/token-cache/a@example.com")).reveal(), "t1");
        assert.deepEqual(
            (await ms365.list()).map((info) => info.name),
            ["ms365/token-cache/a@example.com"],
        );
        await assert.rejects(ms365.get("telegram/bot-token"), SecretAccessDeniedError);
        await assert.rejects(ms365.set("telegram/bot-token", "x"), SecretAccessDeniedError);

        const undeclared = broker.forActor("weather", []);
        await assert.rejects(
            undeclared.get("ms365/token-cache/a@example.com"),
            SecretAccessDeniedError,
        );

        const denials = db.log.filter((entry) => entry.action === "denied");
        assert.deepEqual(
            denials.map((entry) => [entry.actor, entry.name]),
            [
                ["ms365", "telegram/bot-token"],
                ["ms365", "telegram/bot-token"],
                ["weather", "ms365/token-cache/a@example.com"],
            ],
        );
    });

    it("rejects invalid names", async () => {
        const { broker } = await setup();
        await assert.rejects(
            broker.forActor("cli", "any").set("../etc/passwd", "x"),
            /invalid secret name/,
        );
        await assert.rejects(broker.forActor("cli", "any").set("a//b", "x"), /invalid secret name/);
    });

    it("never writes values to the access log", async () => {
        const { db, broker } = await setup();
        const cli = broker.forActor("cli", "any");
        await cli.set("a", "super-secret-value");
        await cli.get("a");
        await cli.delete("a");
        assert.deepEqual(
            db.log.map((entry) => entry.action),
            ["set", "get", "delete"],
        );
        assert.equal(JSON.stringify(db.log).includes("super-secret-value"), false);
    });
});

describe("SecretBroker approval", () => {
    it("asks once per actor for first_use, every time for always, never for never", async () => {
        const { broker, requests, db } = await setup();
        const cli = broker.forActor("cli", "any");
        await cli.set("never", "1");
        await cli.set("once", "2", { approval: "first_use" });
        await cli.set("each", "3", { approval: "always" });

        const plugin = broker.forActor("p", "any");
        const other = broker.forActor("q", "any");
        await plugin.get("never");
        await plugin.get("once");
        await plugin.get("once");
        await other.get("once");
        await plugin.get("each");
        await plugin.get("each");
        assert.deepEqual(requests, [
            { name: "once", actor: "p" },
            { name: "once", actor: "q" },
            { name: "each", actor: "p" },
            { name: "each", actor: "p" },
        ]);
        const autoApproved = db.log.filter((entry) => entry.detail === AUTO_APPROVED_DETAIL);
        assert.equal(autoApproved.length, 4, "auto-approvals are visible in the log");
    });

    it("denies and logs when the user rejects", async () => {
        const { broker, db } = await setup({
            async requestApproval() {
                return { isApproved: false, detail: "rejected by the user" };
            },
        });
        await broker.forActor("cli", "any").set("guarded", "x", { approval: "always" });
        await assert.rejects(broker.forActor("p", "any").get("guarded"), /rejected by the user/);
        assert.equal(db.log.at(-1)?.action, "denied");
    });

    it("keeps approval and label when replacing only the value", async () => {
        const { broker } = await setup();
        const cli = broker.forActor("cli", "any");
        await cli.set("k", "v1", { approval: "always", label: "Key" });
        await cli.set("k", "v2");
        assert.deepEqual(await cli.list("k"), [{ name: "k", approval: "always", label: "Key" }]);
        assert.equal((await cli.get("k")).reveal(), "v2");
    });
});

describe("SecretBroker errors", () => {
    it("names the secret when it is missing or the store is locked", async () => {
        const { broker, vault } = await setup();
        await assert.rejects(broker.forActor("cli", "any").get("nope"), (error) => {
            assert.ok(error instanceof SecretNotFoundError);
            assert.match(error.message, /"nope"/);
            return true;
        });
        await broker.forActor("cli", "any").set("there", "x");
        (vault as unknown as { state: unknown }).state = {
            kind: "locked",
            reason: "test",
            isAwaitingPassphrase: false,
        };
        await assert.rejects(broker.forActor("cli", "any").get("there"), (error) => {
            assert.ok(error instanceof SecretsLockedError);
            assert.match(error.message, /"there"/);
            return true;
        });
    });
});

describe("SecretValue", () => {
    it("renders as [secret] everywhere except reveal()", () => {
        const value = new SecretValue("hunter2");
        assert.equal(`${value}`, "[secret]");
        assert.equal(JSON.stringify({ value }), '{"value":"[secret]"}');
        assert.equal(inspect(value), "[secret]");
        assert.equal(inspect({ nested: value }).includes("hunter2"), false);
        assert.equal(value.reveal(), "hunter2");
    });
});
