import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { MockLogger } from "@getfamiliar/shared/testing";
import { BuiltinSecretProvider } from "./BuiltinSecretProvider.js";
import { MemorySecretStoreDb } from "./MemorySecretStoreDb.js";
import {
    SecretVault,
    UnlockFailedError,
    type UnlockMode,
    UnlockThrottledError,
} from "./SecretVault.js";
import type { DekCache, DekCacheId, HostSealer, HostSealerId } from "./unlock/DekMethods.js";
import { FileDekCache } from "./unlock/FileDekCache.js";

/** Cheap Argon2id cost so the tests stay fast. */
const CHEAP_KDF = { opslimit: 1, memlimit: 8 * 1024 * 1024 };

const ACTOR = { actor: "test" };

/**
 * Host sealer bound to a fake "machine secret": XOR with it. Changing
 * the machine secret simulates new hardware — the blob no longer unseals.
 */
class FakeSealer implements HostSealer {
    readonly id: HostSealerId;
    isWorking = true;
    machine: number;

    constructor(id: HostSealerId, machine = 7) {
        this.id = id;
        this.machine = machine;
    }

    async probe(): Promise<boolean> {
        return this.isWorking;
    }

    async seal(dataKey: Uint8Array): Promise<Uint8Array> {
        return Uint8Array.from([this.machine, ...dataKey.map((byte) => byte ^ this.machine)]);
    }

    async unseal(blob: Uint8Array): Promise<Uint8Array> {
        if (blob[0] !== this.machine) {
            throw new Error("sealed on another machine");
        }
        return blob.slice(1).map((byte) => byte ^ this.machine);
    }
}

/** In-memory cache with a switchable trial run; shared across vault instances like a real keyring. */
class FakeCache implements DekCache {
    readonly id: DekCacheId;
    readonly location: string;
    isWorking = true;
    stored: Uint8Array | null = null;

    constructor(id: DekCacheId) {
        this.id = id;
        this.location = `fake ${id}`;
    }

    async probe(): Promise<boolean> {
        return this.isWorking;
    }

    async put(dataKey: Uint8Array): Promise<void> {
        this.stored = new Uint8Array(dataKey);
    }

    async get(): Promise<Uint8Array | null> {
        return this.stored === null ? null : new Uint8Array(this.stored);
    }

    async clear(): Promise<void> {
        this.stored = null;
    }
}

/** One simulated machine: database, sealers, key file and caches that survive "restarts". */
interface Machine {
    readonly db: MemorySecretStoreDb;
    readonly tpm: FakeSealer;
    readonly hostKey: FakeSealer;
    readonly keyFile: FileDekCache;
    readonly keyring: FakeCache;
    readonly memory: FakeCache;
    readonly log: MockLogger;
    clock: number;
}

let dir = "";

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "familiar-vault-"));
});

afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
});

/** @returns A fresh simulated machine. */
function machine(): Machine {
    return {
        db: new MemorySecretStoreDb(),
        tpm: new FakeSealer("systemd-creds-tpm2"),
        hostKey: new FakeSealer("systemd-creds-host"),
        keyFile: new FileDekCache({ id: "keyfile", path: join(dir, "config", "secrets.key") }),
        keyring: new FakeCache("keyring"),
        memory: new FakeCache("memory"),
        log: new MockLogger(),
        clock: 1_000_000,
    };
}

/** @returns A vault on `m` (a "process start"). */
function vault(m: Machine, mode: UnlockMode): SecretVault {
    return new SecretVault({
        db: m.db,
        mode,
        hostSealers: [m.tpm, m.hostKey],
        keyFile: m.keyFile,
        rebootCaches: [m.keyring, m.memory],
        log: m.log,
        passphraseKdfCost: CHEAP_KDF,
        now: () => m.clock,
    });
}

/** Store a secret through the built-in provider. */
async function put(m: Machine, v: SecretVault, name: string, value: string): Promise<void> {
    await new BuiltinSecretProvider(m.db, v).set({ name, approval: "never" }, value, ACTOR);
}

/** @returns A secret's value through the built-in provider. */
function read(m: Machine, v: SecretVault, name: string): Promise<string> {
    return new BuiltinSecretProvider(m.db, v).get(name, ACTOR);
}

describe("SecretVault mode auto", () => {
    it("initializes an empty store with the strongest working sealer and keeps that method", async () => {
        const m = machine();
        const first = vault(m, "auto");
        assert.equal(await first.open(), true);
        assert.equal((await first.status()).method, "systemd-creds-tpm2");
        await put(m, first, "a/b", "value");

        // A later start doesn't renegotiate, even if the TPM probe now fails.
        m.tpm.isWorking = false;
        const second = vault(m, "auto");
        assert.equal(await second.open(), true);
        assert.equal((await second.status()).method, "systemd-creds-tpm2");
        assert.equal(await read(m, second, "a/b"), "value");
    });

    it("falls back to the host key, then to the key file", async () => {
        const m = machine();
        m.tpm.isWorking = false;
        const withHostKey = vault(m, "auto");
        await withHostKey.open();
        assert.equal((await withHostKey.status()).method, "systemd-creds-host");

        const other = machine();
        other.tpm.isWorking = false;
        other.hostKey.isWorking = false;
        const withFile = vault(other, "auto");
        await withFile.open();
        assert.equal((await withFile.status()).method, "keyfile");
        assert.equal(statSync(other.keyFile.location).mode & 0o777, 0o600);
    });

    it("never creates a new data key when the wrap can't be unsealed (new hardware)", async () => {
        const m = machine();
        const first = vault(m, "auto");
        await first.open();
        await put(m, first, "a/b", "value");
        const keysBefore = await m.db.listKeys();

        m.tpm.machine = 99;
        const second = vault(m, "auto");
        assert.equal(await second.open(), false);
        assert.match(second.lockedReason(), /familiar secrets recover/);
        assert.deepEqual(await m.db.listKeys(), keysBefore);
        await assert.rejects(read(m, second, "a/b"), /locked/);
    });
});

describe("SecretVault mode none", () => {
    it("keeps the data key in the key file", async () => {
        const m = machine();
        const first = vault(m, "none");
        assert.equal(await first.open(), true);
        assert.equal((await first.status()).method, "keyfile");
        assert.equal((await m.db.listKeys()).length, 0);
        await put(m, first, "x", "1");
        const second = vault(m, "none");
        assert.equal(await second.open(), true);
        assert.equal(await read(m, second, "x"), "1");
    });
});

describe("SecretVault mode reboot", () => {
    it("waits for the first passphrase, then unlocks from the cache on a service restart", async () => {
        const m = machine();
        const first = vault(m, "reboot");
        assert.equal(await first.open(), false);
        assert.equal((await first.status()).isAwaitingPassphrase, true);
        const waiting = first.whenUnlocked();
        await first.unlock("correct horse");
        await waiting;
        assert.equal((await first.status()).method, "keyring");
        await put(m, first, "s", "v");

        const restarted = vault(m, "reboot");
        assert.equal(await restarted.open(), true, "service restart reads the keyring");

        await m.keyring.clear(); // system reboot
        const afterReboot = vault(m, "reboot");
        assert.equal(await afterReboot.open(), false);
        assert.equal((await afterReboot.status()).isAwaitingPassphrase, false);
        await afterReboot.unlock("correct horse");
        assert.equal(await read(m, afterReboot, "s"), "v");
        assert.notEqual(m.keyring.stored, null, "unlock refills the cache");
    });

    it("throttles wrong passphrases with a doubling delay", async () => {
        const m = machine();
        await vault(m, "reboot").unlock("right");
        await m.keyring.clear();
        const v = vault(m, "reboot");
        await v.open();
        await assert.rejects(v.unlock("wrong"), UnlockFailedError);
        await assert.rejects(v.unlock("right"), UnlockThrottledError);
        m.clock += 1000;
        await assert.rejects(v.unlock("wrong again"), UnlockFailedError);
        m.clock += 1000;
        await assert.rejects(v.unlock("right"), UnlockThrottledError, "second delay is 2 s");
        m.clock += 1000;
        await v.unlock("right");
        assert.equal(v.isUnlocked, true);
    });

    it("unlocks with a recovery key and changes the passphrase", async () => {
        const m = machine();
        const first = vault(m, "reboot");
        await first.unlock("old");
        const recovery = await first.addRecoveryKey("printout");
        await first.lock();
        assert.equal(m.keyring.stored, null);

        const v = vault(m, "reboot");
        await v.unlock(recovery.words);
        await v.changePassphrase("new");
        await v.lock();
        const after = vault(m, "reboot");
        await assert.rejects(after.unlock("old"), UnlockFailedError);
        m.clock += 2000;
        await after.unlock("new");
        assert.equal(after.isUnlocked, true);
    });

    it("picks the next cache when the keyring doesn't work", async () => {
        const m = machine();
        m.keyring.isWorking = false;
        const v = vault(m, "reboot");
        await v.unlock("pw");
        assert.equal((await v.status()).method, "memory");
    });
});

describe("SecretVault recover", () => {
    const cases: Array<{ mode: UnlockMode; breakWrap: (m: Machine) => Promise<void> }> = [
        {
            mode: "auto",
            breakWrap: async (m) => {
                m.tpm.machine = 42;
            },
        },
        {
            mode: "none",
            breakWrap: async (m) => {
                await m.keyFile.clear();
            },
        },
        {
            mode: "reboot",
            breakWrap: async (m) => {
                await m.keyring.clear(); // reboot + forgotten passphrase
            },
        },
    ];
    for (const { mode, breakWrap } of cases) {
        it(`restores access in mode ${mode} with the same values`, async () => {
            const m = machine();
            const first = vault(m, mode);
            if (mode === "reboot") {
                await first.unlock("forgotten");
            } else {
                await first.open();
            }
            await put(m, first, "inference/keys/openai", "sk-1");
            await put(m, first, "ms365/token-cache/user@example.com", '{"refresh":"r"}');
            const recovery = await first.addRecoveryKey();

            await breakWrap(m);
            const broken = vault(m, mode);
            assert.equal(await broken.open(), false);

            const restored = vault(m, mode);
            await restored.recover(
                recovery.words,
                mode === "reboot" ? "new passphrase" : undefined,
            );
            assert.equal(await read(m, restored, "inference/keys/openai"), "sk-1");
            assert.equal(
                await read(m, restored, "ms365/token-cache/user@example.com"),
                '{"refresh":"r"}',
            );

            const nextStart = vault(m, mode);
            if (mode === "reboot") {
                await m.keyring.clear();
                await nextStart.unlock("new passphrase");
            } else {
                assert.equal(
                    await nextStart.open(),
                    true,
                    "the recreated wrap works on the next start",
                );
            }
            assert.equal(await read(m, nextStart, "inference/keys/openai"), "sk-1");
        });
    }

    it("rejects a recovery key of another store", async () => {
        const m = machine();
        const v = vault(m, "none");
        await v.open();
        await v.addRecoveryKey();
        const stranger = machine();
        const other = vault(stranger, "none");
        await other.open();
        const foreign = await other.addRecoveryKey();
        await m.keyFile.clear();
        await assert.rejects(vault(m, "none").recover(foreign.words), UnlockFailedError);
    });
});

describe("SecretVault rewrap and rekey", () => {
    it("moves from the key file to the TPM once one is available", async () => {
        const m = machine();
        m.tpm.isWorking = false;
        m.hostKey.isWorking = false;
        const first = vault(m, "auto");
        await first.open();
        await put(m, first, "k", "v");
        assert.equal(existsSync(m.keyFile.location), true);

        m.tpm.isWorking = true;
        const v = vault(m, "auto");
        await v.open();
        assert.equal(await v.rewrap(), "systemd-creds-tpm2");
        assert.equal(existsSync(m.keyFile.location), false, "the key file is removed");
        const next = vault(m, "auto");
        assert.equal(await next.open(), true);
        assert.equal(await read(m, next, "k"), "v");
    });

    it("switches modes: auto → reboot via openForMaintenance + rewrap", async () => {
        const m = machine();
        const first = vault(m, "auto");
        await first.open();
        await put(m, first, "k", "v");

        const switched = vault(m, "reboot");
        assert.equal(await switched.open(), false);
        assert.match(switched.lockedReason(), /rewrap/);
        assert.equal(await switched.openForMaintenance(), true);
        assert.equal(await switched.rewrap("pw"), "keyring");
        const keys = await m.db.listKeys();
        assert.deepEqual(
            keys.map((key) => key.wrap),
            ["passphrase"],
        );
        await m.keyring.clear();
        const next = vault(m, "reboot");
        await next.unlock("pw");
        assert.equal(await read(m, next, "k"), "v");
    });

    it("rekeys: values survive, old recovery keys stop working", async () => {
        const m = machine();
        const v = vault(m, "none");
        await v.open();
        await put(m, v, "a", "1");
        await put(m, v, "b", "2");
        const oldRecovery = await v.addRecoveryKey();
        const oldCiphertext = (await m.db.getSecret("a"))?.ciphertext;

        const result = await v.rekey({});
        assert.equal(result.recoveryKeys.length, 1);
        assert.notDeepEqual((await m.db.getSecret("a"))?.ciphertext, oldCiphertext);

        const next = vault(m, "none");
        assert.equal(await next.open(), true);
        assert.equal(await read(m, next, "a"), "1");
        assert.equal(await read(m, next, "b"), "2");

        await m.keyFile.clear();
        await assert.rejects(vault(m, "none").recover(oldRecovery.words), UnlockFailedError);
        const fresh = result.recoveryKeys[0];
        assert.ok(fresh !== undefined);
        const restored = vault(m, "none");
        await restored.recover(fresh.words);
        assert.equal(await read(m, restored, "b"), "2");
    });
});
