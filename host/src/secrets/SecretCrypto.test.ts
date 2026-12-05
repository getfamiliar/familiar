import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
    CURRENT_SECRET_FORMAT,
    derivePassphraseKey,
    deriveRecoveryKey,
    generateDataKey,
    generateRecoveryKey,
    isRecoveryKey,
    newPassphraseKdfParams,
    openEntry,
    SecretDecryptionError,
    sealEntry,
    unwrapDataKey,
    wrapDataKey,
} from "./SecretCrypto.js";

/** Cheap Argon2id cost so the tests stay fast. */
const CHEAP_KDF = { opslimit: 1, memlimit: 8 * 1024 * 1024 };

const binding = {
    name: "inference/keys/openai",
    format: CURRENT_SECRET_FORMAT,
    approval: "never" as const,
};

describe("SecretCrypto entries", () => {
    it("round-trips a value", async () => {
        const key = await generateDataKey();
        const sealed = await sealEntry(key, binding, "sk-test-123");
        assert.equal(await openEntry(key, binding, sealed), "sk-test-123");
    });

    it("uses a fresh nonce for every write", async () => {
        const key = await generateDataKey();
        const first = await sealEntry(key, binding, "same");
        const second = await sealEntry(key, binding, "same");
        assert.notDeepEqual(first.nonce, second.nonce);
        assert.notDeepEqual(first.ciphertext, second.ciphertext);
    });

    for (const [column, changed] of [
        ["name", { ...binding, name: "inference/keys/other" }],
        ["approval", { ...binding, approval: "always" as const }],
    ] as const) {
        it(`refuses to open a row whose ${column} was changed`, async () => {
            const key = await generateDataKey();
            const sealed = await sealEntry(key, binding, "value");
            await assert.rejects(openEntry(key, changed, sealed), SecretDecryptionError);
        });
    }

    it("refuses an unknown format", async () => {
        const key = await generateDataKey();
        const sealed = await sealEntry(key, binding, "value");
        await assert.rejects(
            openEntry(key, { ...binding, format: 2 }, sealed),
            /unknown encryption format 2/,
        );
    });

    it("refuses the wrong key and tampered ciphertext", async () => {
        const key = await generateDataKey();
        const sealed = await sealEntry(key, binding, "value");
        await assert.rejects(
            openEntry(await generateDataKey(), binding, sealed),
            SecretDecryptionError,
        );
        const tampered = new Uint8Array(sealed.ciphertext);
        tampered[0] = (tampered[0] ?? 0) ^ 1;
        await assert.rejects(
            openEntry(key, binding, { ...sealed, ciphertext: tampered }),
            SecretDecryptionError,
        );
    });
});

describe("SecretCrypto key wrapping", () => {
    it("wraps with a passphrase and refuses a wrong one", async () => {
        const dataKey = await generateDataKey();
        const params = await newPassphraseKdfParams(CHEAP_KDF);
        const wrapped = await wrapDataKey(
            await derivePassphraseKey("right", params),
            dataKey,
            "passphrase",
            "id-1",
        );
        assert.deepEqual(
            await unwrapDataKey(
                await derivePassphraseKey("right", params),
                wrapped,
                "passphrase",
                "id-1",
            ),
            dataKey,
        );
        await assert.rejects(
            unwrapDataKey(
                await derivePassphraseKey("wrong", params),
                wrapped,
                "passphrase",
                "id-1",
            ),
            SecretDecryptionError,
        );
    });

    it("binds the wrap kind and row id", async () => {
        const dataKey = await generateDataKey();
        const wrappingKey = await generateDataKey();
        const wrapped = await wrapDataKey(wrappingKey, dataKey, "recovery", "id-1");
        await assert.rejects(
            unwrapDataKey(wrappingKey, wrapped, "recovery", "id-2"),
            SecretDecryptionError,
        );
        await assert.rejects(
            unwrapDataKey(wrappingKey, wrapped, "passphrase", "id-1"),
            SecretDecryptionError,
        );
    });

    it("derives the same key from a recovery key regardless of spacing and case", async () => {
        const words = generateRecoveryKey();
        assert.equal(words.split(" ").length, 24);
        assert.ok(isRecoveryKey(words));
        const messy = `  ${words.toUpperCase().split(" ").join("   \n")} `;
        assert.ok(isRecoveryKey(messy));
        assert.deepEqual(await deriveRecoveryKey(messy), await deriveRecoveryKey(words));
        assert.notDeepEqual(
            await deriveRecoveryKey(generateRecoveryKey()),
            await deriveRecoveryKey(words),
        );
    });

    it("rejects inputs that aren't 24 valid words", () => {
        assert.equal(isRecoveryKey("correct horse battery staple"), false);
        const words = generateRecoveryKey().split(" ");
        words[23] = words[22] === "abandon" ? "zoo" : "abandon";
        assert.equal(isRecoveryKey(words.join(" ")), false, "checksum must fail");
    });
});
