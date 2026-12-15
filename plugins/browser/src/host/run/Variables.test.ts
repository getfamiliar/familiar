import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
    decodeBase32,
    parseTotpSecret,
    referencedVariables,
    substituteVariables,
    totpCode,
} from "./Variables.js";

/** RFC 6238 appendix B seed for SHA-1 ("12345678901234567890"), base32-encoded. */
const RFC_SHA1_SEED = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

describe("TOTP", () => {
    it("decodes base32", () => {
        assert.equal(decodeBase32(RFC_SHA1_SEED).toString(), "12345678901234567890");
    });

    it("matches the RFC 6238 SHA-1 test vectors (8 digits)", () => {
        const params = { ...parseTotpSecret(RFC_SHA1_SEED), digits: 8 };
        assert.equal(totpCode(params, 59_000), "94287082");
        assert.equal(totpCode(params, 1_111_111_109_000), "07081804");
        assert.equal(totpCode(params, 1_234_567_890_000), "89005924");
        assert.equal(totpCode(params, 20_000_000_000_000), "65353130");
    });

    it("reads otpauth URIs", () => {
        const params = parseTotpSecret(
            `otpauth://totp/Example:me?secret=${RFC_SHA1_SEED}&digits=8&period=30`,
        );
        assert.equal(params.digits, 8);
        assert.equal(totpCode(params, 59_000), "94287082");
    });

    it("rejects garbage", () => {
        assert.throws(() => parseTotpSecret("not base32 !"), /base32/);
    });
});

describe("variables", () => {
    it("substitutes known names, keeps unknown ones", () => {
        const vars = { month: { value: "2026-10" }, q: { value: "a b" } };
        assert.equal(
            substituteVariables("https://x/%month%/%other%", vars),
            "https://x/2026-10/%other%",
        );
        assert.equal(substituteVariables("https://x/?q=%q%", vars, true), "https://x/?q=a%20b");
    });

    it("lists referenced names", () => {
        assert.deepEqual(referencedVariables("%a% and %b% and %a%"), ["a", "b"]);
    });
});
