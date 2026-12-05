import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { SecretAccessDeniedError, type SecretProvider } from "@getfamiliar/shared";
import { MockLogger } from "@getfamiliar/shared/testing";
import { BuiltinSecretProvider } from "../secrets/BuiltinSecretProvider.js";
import { MemorySecretStoreDb } from "../secrets/MemorySecretStoreDb.js";
import { autoApprover, SecretBroker } from "../secrets/SecretBroker.js";
import { SecretProviderRegistry } from "../secrets/SecretProviderRegistry.js";
import { SecretVault } from "../secrets/SecretVault.js";
import { ProcessMemoryCache } from "../secrets/unlock/ProcessMemoryCache.js";
import { HostContextImpl, type HostContextImplDeps } from "./HostContextImpl.js";

/** @returns A context for `pluginId` with `patterns`, on an unlocked in-memory store. */
async function contextFor(
    pluginId: string,
    patterns: readonly string[],
    shared: { db: MemorySecretStoreDb; providers: SecretProviderRegistry; broker: SecretBroker },
): Promise<HostContextImpl> {
    return new HostContextImpl({
        pluginId,
        log: new MockLogger(),
        secretBroker: shared.broker,
        secretProviders: shared.providers,
        secretPatterns: patterns,
    } as unknown as HostContextImplDeps);
}

/** @returns Shared store pieces with an unlocked vault (mode reboot, RAM cache). */
async function sharedStore() {
    const db = new MemorySecretStoreDb();
    const vault = new SecretVault({
        db,
        mode: "reboot",
        hostSealers: [],
        keyFile: new ProcessMemoryCache() as never,
        rebootCaches: [new ProcessMemoryCache()],
        log: new MockLogger(),
        passphraseKdfCost: { opslimit: 1, memlimit: 8 * 1024 * 1024 },
    });
    await vault.unlock("pw");
    const providers = new SecretProviderRegistry();
    const builtin = new BuiltinSecretProvider(db, vault);
    providers.registerHostProvider(builtin);
    const broker = new SecretBroker({
        activeProvider: () => builtin,
        appendAccessLog: (entry) => db.appendAccessLog(entry),
        approver: autoApprover,
    });
    return { db, providers, broker };
}

describe("ctx.secrets", () => {
    it("acts as the plugin id and only within the manifest patterns", async () => {
        const shared = await sharedStore();
        const ms365 = await contextFor("ms365", ["ms365/*"], shared);
        await ms365.secrets.set("ms365/token-cache/a", "t");
        assert.equal((await ms365.secrets.get("ms365/token-cache/a")).reveal(), "t");
        await assert.rejects(ms365.secrets.get("telegram/bot-token"), SecretAccessDeniedError);
        assert.deepEqual(
            shared.db.log.map((entry) => [entry.actor, entry.action]),
            [
                ["ms365", "set"],
                ["ms365", "get"],
                ["ms365", "denied"],
            ],
        );
    });

    it("registers a plugin's provider under the plugin id", async () => {
        const shared = await sharedStore();
        const plugin = await contextFor("vault-plugin", [], shared);
        const provider = { id: "external" } as unknown as SecretProvider;
        plugin.secrets.registerProvider(provider);
        assert.equal(shared.providers.byId("external"), provider);
        assert.throws(() =>
            plugin.secrets.registerProvider({ id: "second" } as unknown as SecretProvider),
        );
        shared.providers.unregisterPlugin("vault-plugin");
        assert.equal(shared.providers.byId("external"), undefined);
    });
});
