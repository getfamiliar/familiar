import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { BASTION_TOKEN_HEADER } from "@getfamiliar/shared";
import { MockLogger } from "@getfamiliar/shared/testing";
import { Bastion } from "../bastion/Bastion.js";
import { MemorySecretStoreDb } from "./MemorySecretStoreDb.js";
import { SECRETS_ADMIN_TOKEN_HEADER, SecretsGateway } from "./SecretsGateway.js";
import { SecretVault } from "./SecretVault.js";
import type { DekCache } from "./unlock/DekMethods.js";
import { ProcessMemoryCache } from "./unlock/ProcessMemoryCache.js";

const BASTION_TOKEN = "bastion-token-for-tests";
const ADMIN_TOKEN = "admin-token-for-tests";
const PORT = 18_788 + Math.floor(Math.random() * 500);

/** Key file stand-in that never holds anything (mode reboot doesn't use it). */
const noKeyFile: DekCache = {
    id: "keyfile",
    location: "none",
    probe: async () => false,
    put: async () => {},
    get: async () => null,
    clear: async () => {},
};

describe("SecretsGateway", () => {
    let clock = 1_000_000;
    const vault = new SecretVault({
        db: new MemorySecretStoreDb(),
        mode: "reboot",
        hostSealers: [],
        keyFile: noKeyFile,
        rebootCaches: [new ProcessMemoryCache()],
        log: new MockLogger(),
        passphraseKdfCost: { opslimit: 1, memlimit: 8 * 1024 * 1024 },
        now: () => clock,
    });
    const bastion = new Bastion({
        port: PORT,
        log: new MockLogger(),
        token: BASTION_TOKEN,
        modules: [new SecretsGateway({ vault, adminToken: ADMIN_TOKEN, log: new MockLogger() })],
    });
    const base = `http://127.0.0.1:${PORT}/secrets`;

    /** Send a request with both tokens (admin token overridable). */
    const call = (
        route: string,
        init: { method?: string; body?: unknown; adminToken?: string | null } = {},
    ) =>
        fetch(`${base}/${route}`, {
            method: init.method ?? "GET",
            headers: {
                [BASTION_TOKEN_HEADER]: BASTION_TOKEN,
                ...(init.adminToken === null
                    ? {}
                    : { [SECRETS_ADMIN_TOKEN_HEADER]: init.adminToken ?? ADMIN_TOKEN }),
                "content-type": "application/json",
            },
            ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        });

    before(async () => {
        await bastion.start();
        await vault.open();
    });

    after(async () => {
        await bastion.stop();
    });

    it("rejects callers that only know the bastion token (the agent)", async () => {
        assert.equal((await call("status", { adminToken: null })).status, 401);
        assert.equal(
            (await call("unlock", { method: "POST", body: { input: "x" }, adminToken: "wrong" }))
                .status,
            401,
        );
        assert.equal(vault.isUnlocked, false);
    });

    it("sets the first passphrase, then reports status", async () => {
        const status = (await (await call("status")).json()) as { isAwaitingPassphrase: boolean };
        assert.equal(status.isAwaitingPassphrase, true);
        assert.equal((await call("unlock", { method: "POST", body: { input: "pw" } })).status, 200);
        assert.equal(vault.isUnlocked, true);
    });

    it("locks, rejects a wrong passphrase with 401, then throttles with 429", async () => {
        assert.equal((await call("lock", { method: "POST" })).status, 200);
        assert.equal(
            (await call("unlock", { method: "POST", body: { input: "wrong" } })).status,
            401,
        );
        const throttled = await call("unlock", { method: "POST", body: { input: "pw" } });
        assert.equal(throttled.status, 429);
        assert.ok(((await throttled.json()) as { retryAfterMs: number }).retryAfterMs > 0);
        clock += 1000;
        assert.equal((await call("unlock", { method: "POST", body: { input: "pw" } })).status, 200);
    });
});
