import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { suggestDomains, visitedHosts } from "./Domains.js";

describe("domain suggestions", () => {
    it("keeps only allowed, non-infrastructure hosts", () => {
        assert.deepEqual(
            visitedHosts([
                { ts: "", kind: "connect", host: "portal.example.de", allowed: true },
                { ts: "", kind: "connect", host: "raw.githubusercontent.com", allowed: true },
                { ts: "", kind: "connect", host: "accounts.google.com", allowed: true },
                { ts: "", kind: "connect", host: "10.0.0.1", allowed: false },
                { ts: "", kind: "connect", host: "Portal.example.de", allowed: true },
            ]),
            ["portal.example.de"],
        );
    });

    it("folds sibling hosts into a wildcard, keeps the start host exact", () => {
        assert.deepEqual(
            suggestDomains(
                [
                    "portal.example.de",
                    "a1.cdn.example.net",
                    "b2.cdn.example.net",
                    "login.idp.example.com",
                ],
                "portal.example.de",
            ),
            ["*.cdn.example.net", "login.idp.example.com", "portal.example.de"],
        );
    });

    it("does not widen two-label domains", () => {
        assert.deepEqual(suggestDomains(["example.com", "example.org"], "example.com"), [
            "example.com",
            "example.org",
        ]);
    });
});
