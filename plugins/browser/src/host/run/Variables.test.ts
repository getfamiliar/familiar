import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
    conditionWithValues,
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

describe("conditionWithValues", () => {
    const values = { start_time: { value: "08:30" }, host: { value: "a.b" } };

    it("inserts values as text and regex-escaped in urlMatches", () => {
        assert.deepEqual(
            conditionWithValues(
                {
                    visibleText: "Kurs um %start_time% Uhr",
                    absentText: "%start_time% voll",
                    urlMatches: "%host%/course",
                    downloads: 1,
                },
                values,
            ),
            {
                visibleText: "Kurs um 08:30 Uhr",
                absentText: "08:30 voll",
                urlMatches: "a\\.b/course",
                downloads: 1,
            },
        );
    });

    it("leaves checks without variables and undefined alone", () => {
        assert.deepEqual(conditionWithValues({ visibleText: "Gebucht" }, values), {
            visibleText: "Gebucht",
        });
        assert.equal(conditionWithValues(undefined, values), undefined);
    });

    it("refuses a variable without a value (e.g. a secret left out)", () => {
        assert.throws(
            () => conditionWithValues({ visibleText: "Hallo %username%" }, values),
            /%username%/,
        );
    });
});
