import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { isSecretNameAllowed, isValidSecretName, isValidSecretPattern } from "./Secrets.js";

describe("secret names and patterns", () => {
    it("validates names", () => {
        assert.equal(isValidSecretName("inference/keys/openai"), true);
        assert.equal(isValidSecretName("ms365/token-cache/user+tag@example.com"), true);
        assert.equal(isValidSecretName("a//b"), false);
        assert.equal(isValidSecretName("/a"), false);
        assert.equal(isValidSecretName("a/../b"), false);
        assert.equal(isValidSecretName("a b"), false);
    });

    it("matches * across slashes and everything else literally", () => {
        assert.equal(isSecretNameAllowed("ms365/token-cache/x", ["ms365/*"]), true);
        assert.equal(isSecretNameAllowed("ms3650/x", ["ms365/*"]), false);
        assert.equal(isSecretNameAllowed("inference/keys/openai", ["inference/keys/openai"]), true);
        assert.equal(
            isSecretNameAllowed("inference/keys/openaiX", ["inference/keys/openai"]),
            false,
        );
        assert.equal(
            isSecretNameAllowed("a.b", ["a+b", "a?b"]),
            false,
            "regex metacharacters are literal",
        );
        assert.equal(isSecretNameAllowed("x", []), false);
    });

    it("validates patterns", () => {
        assert.equal(isValidSecretPattern("ms365/*"), true);
        assert.equal(isValidSecretPattern("*"), true);
        assert.equal(isValidSecretPattern("ms365/"), false);
        assert.equal(isValidSecretPattern("a b/*"), false);
    });
});
