import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { checkQuery, describeViolations, isIbanValid, isLuhnValid } from "./QueryGuard.js";

const LIMITS = { maxChars: 400 };

/** Rule ids a query breaks. */
function rules(query: string): string[] {
    return checkQuery(query, LIMITS).map((violation) => violation.rule);
}

describe("checkQuery — allowed", () => {
    for (const query of [
        "Who is the current CEO of Example Corp and since when?",
        "Max Mustermann max.mustermann@example.com Example GmbH Berlin",
        "Erika Musterfrau, Tel. +49 30 1234567, erika@example.org, erika.m@example.net",
        "Öffnungszeiten Stadtbibliothek Musterstadt am Wochenende",
        "compare https://example.com/pricing and https://example.org/plans",
        "Donaudampfschifffahrtsgesellschaftskapitän Geschichte",
        "release notes of node.js 24.3.0",
        "Was kostet ein Flug von Frankfurt nach Lissabon im Mai 2027?",
    ]) {
        it(`passes: ${query}`, () => {
            assert.deepEqual(rules(query), []);
        });
    }
});

describe("checkQuery — refused", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
        ["", "empty"],
        ["x".repeat(401), "too-long"],
        ["a\nb\nc\nd", "too-many-lines"],
        [`who is${String.fromCodePoint(0x200b)} this`, "invisible-characters"],
        [`who is ${String.fromCodePoint(0xe0041)}`, "invisible-characters"],
        ["```\nsome dump\n```", "code-fence"],
        ['lookup {"name": "x"}', "json"],
        ["a,b,c,d\ne,f,g,h", "table"],
        ["-----BEGIN RSA PRIVATE KEY-----", "secret-pem"],
        ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N", "secret-jwt"],
        ["AKIAIOSFODNN7EXAMPLE leak", "secret-aws"],
        ["ghp_abcdefghijklmnopqrstuvwxyz0123456789", "secret-github"],
        ["sk-proj-abcdefghijklmnop1234", "secret-openai"],
        ["login password: hunter2 site", "secret-assignment"],
        ["commit 9fceb02d0ae598e95dc970b74767f19372d61af8a", "hex-blob"],
        ["aGVsbG8gd29ybGQgdGhpcyBpcyBhIHRlc3QgMTIzNDU2Nzg5MA", "base64-blob"],
        ["token xK9#mP2$vL8@qR5!nT3%wZ", "high-entropy"],
        ["card 4111 1111 1111 1111 expiry", "payment-card"],
        ["iban DE89 3704 0044 0532 0130 00 owner", "iban"],
        ["customer number 4839201746 status", "long-number"],
        ["a@x.de b@x.de c@x.de d@x.de e@x.de f@x.de", "too-many-emails"],
        [
            "+49 30 111111 +49 30 222222 +49 30 333333 +49 30 444444 +49 30 555555 +49 30 666666",
            "too-many-phones",
        ],
        [
            "see https://example.com/a?data=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "url-too-long",
        ],
        ["see https://user:pass@example.com/", "url-credentials"],
        ["see ftp://example.com/file", "url-scheme"],
        ["see data:text/plain;base64,aGk=", "data-uri"],
    ];
    for (const [query, rule] of cases) {
        it(`${rule}: ${query.slice(0, 40)}`, () => {
            assert.ok(
                rules(query).includes(rule),
                `expected ${rule}, got ${JSON.stringify(rules(query))}`,
            );
        });
    }
});

describe("checkQuery — reasons", () => {
    it("never echoes the offending value", () => {
        const violations = checkQuery("my api_key=sk-proj-abcdefghijklmnop1234", LIMITS);
        const message = describeViolations(violations);
        assert.doesNotMatch(message, /abcdefghijklmnop/);
        assert.match(message, /The query was not sent/);
    });
});

describe("checksums", () => {
    it("Luhn", () => {
        assert.equal(isLuhnValid("4111111111111111"), true);
        assert.equal(isLuhnValid("4111111111111112"), false);
    });

    it("IBAN", () => {
        assert.equal(isIbanValid("DE89370400440532013000"), true);
        assert.equal(isIbanValid("DE89370400440532013001"), false);
    });
});
