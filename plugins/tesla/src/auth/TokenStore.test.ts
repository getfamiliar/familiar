import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SecretNotFoundError, SecretValue, type SecretWriteOptions } from "@getfamiliar/shared";
import { TESLA_AUTH_SECRET, type TokenSecrets, TokenStore } from "./TokenStore.js";

/** In-memory stand-in for `ctx.secrets`. */
function fakeSecrets(): TokenSecrets & { readonly values: Map<string, string> } {
    const values = new Map<string, string>();
    return {
        values,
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
        set: async (name: string, value: string, _opts?: SecretWriteOptions) => {
            values.set(name, value);
        },
        delete: async (name: string) => {
            values.delete(name);
        },
    };
}

const TOKENS = { refreshToken: "r", accessToken: "a", expiresAt: 1, email: "driver@example.com" };

describe("TokenStore", () => {
    it("returns null when no login is stored", async () => {
        assert.equal(await new TokenStore(fakeSecrets()).read(), null);
    });

    it("round-trips tokens through the secret store and clears them", async () => {
        const secrets = fakeSecrets();
        const store = new TokenStore(secrets);
        await store.write(TOKENS);
        assert.ok(secrets.values.has(TESLA_AUTH_SECRET));
        assert.deepEqual(await store.read(), TOKENS);
        assert.equal(await store.clear(), true);
        assert.equal(await store.clear(), false);
        assert.equal(await store.read(), null);
    });

    it("treats a malformed value as not logged in", async () => {
        const secrets = fakeSecrets();
        secrets.values.set(TESLA_AUTH_SECRET, "{not json");
        assert.equal(await new TokenStore(secrets).read(), null);
    });
});
