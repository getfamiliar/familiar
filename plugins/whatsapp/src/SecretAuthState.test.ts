import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SecretNotFoundError, SecretValue } from "@getfamiliar/shared";
import {
    type AuthSecrets,
    clearSecretAuthState,
    encodeKeyId,
    useSecretAuthState,
} from "./SecretAuthState.js";

/** In-memory stand-in for `ctx.secrets`. */
function memorySecrets(values: Map<string, string>): AuthSecrets {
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

describe("useSecretAuthState", () => {
    it("starts with fresh creds, persists them and reloads them", async () => {
        const values = new Map<string, string>();
        const first = await useSecretAuthState(memorySecrets(values), "whatsapp/user/");
        assert.equal(first.hasExistingCreds, false);
        await first.saveCreds();
        assert.ok(values.has("whatsapp/user/creds"));

        const second = await useSecretAuthState(memorySecrets(values), "whatsapp/user/");
        assert.equal(second.hasExistingCreds, true);
        assert.deepEqual(
            Buffer.from(second.state.creds.noiseKey.private),
            Buffer.from(first.state.creds.noiseKey.private),
            "Buffers survive the JSON round trip",
        );
    });

    it("stores keys under safe names, deletes on null and clears the account", async () => {
        const values = new Map<string, string>();
        const secrets = memorySecrets(values);
        const { state } = await useSecretAuthState(secrets, "whatsapp/agent/");
        const sessionId = "4912345678:3@s.whatsapp.net";
        await state.keys.set({ session: { [sessionId]: new Uint8Array([1, 2, 3]) } });
        const name = `whatsapp/agent/keys/session/${encodeKeyId(sessionId)}`;
        assert.ok(values.has(name));
        assert.match(name, /^[\w./@+-]+$/);

        const loaded = await state.keys.get("session", [sessionId, "missing"]);
        assert.deepEqual([...Buffer.from(loaded[sessionId] as Uint8Array)], [1, 2, 3]);
        assert.equal(loaded.missing, null);

        await state.keys.set({ session: { [sessionId]: null } });
        assert.equal(values.has(name), false);

        values.set("whatsapp/agent/creds", "{}");
        values.set("whatsapp/user/creds", "{}");
        await clearSecretAuthState(secrets, "whatsapp/agent/");
        assert.deepEqual([...values.keys()], ["whatsapp/user/creds"]);
    });
});
