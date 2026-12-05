import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SecretNotFoundError, SecretValue } from "@getfamiliar/shared";
import { DEFAULT_APP } from "./AppRegistration.js";
import { LoginStore } from "./LoginStore.js";
import { MemoryTokenCacheStorage, type TokenCacheSecrets } from "./TokenCacheStorage.js";

/** In-memory stand-in for `ctx.secrets`. */
function memorySecrets(values: Map<string, string>): TokenCacheSecrets {
    return {
        list: async (prefix?: string) =>
            [...values.keys()]
                .filter((name) => name.startsWith(prefix ?? ""))
                .map((name) => ({ name, approval: "never" as const })),
        get: async (name: string) => {
            const value = values.get(name);
            if (value === undefined) {
                throw new SecretNotFoundError(name);
            }
            return new SecretValue(value);
        },
        set: async (name: string, value: string) => {
            values.set(name, value);
        },
        delete: async (name: string) => {
            values.delete(name);
        },
    };
}

describe("LoginStore", () => {
    it("lists logins from the token-cache secrets and removes them", async () => {
        const values = new Map([
            ["ms365/token-cache/alice@example.com", "{}"],
            ["ms365/token-cache/Bob@Example.com", "{}"],
            ["ms365/other", "x"],
        ]);
        const store = new LoginStore(memorySecrets(values), DEFAULT_APP);
        await store.refresh();
        assert.deepEqual(
            store
                .list()
                .map((login) => login.upn)
                .sort(),
            ["alice@example.com", "bob@example.com"],
        );
        assert.equal(
            store.byUpn("ALICE@example.com")?.tokenCache.description,
            "secret ms365/token-cache/alice@example.com",
        );
        assert.equal(await store.remove("alice@example.com"), true);
        assert.equal(values.has("ms365/token-cache/alice@example.com"), false);
        assert.equal(await store.remove("nobody@example.com"), false);
    });

    it("writes a new login's cache under its UPN", async () => {
        const values = new Map<string, string>();
        const store = new LoginStore(memorySecrets(values), DEFAULT_APP);
        const pending = new MemoryTokenCacheStorage();
        await pending.write('{"Account":{}}');
        const auth = store.authFor("Carol@example.com");
        await auth.tokenCache.write((await pending.read()) ?? "");
        assert.equal(values.get("ms365/token-cache/carol@example.com"), '{"Account":{}}');
    });
});
