import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
    changedPathPattern,
    diffSnapshots,
    hasSecret,
    isStableText,
    proposeExpectation,
    redactSnapshot,
    snapshotFromText,
    summarizeChange,
} from "./PageChange.js";

/** Snapshots before/after and the proposal for them. */
function propose(before: { url: string; text: string }, after: { url: string; text: string }) {
    const a = snapshotFromText(before.url, before.text);
    const b = snapshotFromText(after.url, after.text);
    return proposeExpectation(diffSnapshots(a, b), a, b);
}

describe("snapshotFromText", () => {
    it("trims, collapses and deduplicates lines", () => {
        const snapshot = snapshotFromText(
            "https://x.example/",
            "  Hello   world \n\nHello world\nx\n",
        );
        assert.deepEqual(snapshot.lines, ["Hello world"]);
    });
});

describe("proposeExpectation", () => {
    it("uses a changed URL path, with ids generalised", () => {
        assert.deepEqual(
            propose(
                { url: "https://portal.example.com/login", text: "Login" },
                { url: "https://portal.example.com/orders/12345/view?x=1", text: "Orders" },
            ),
            { urlMatches: "/orders/\\d+/view" },
        );
    });

    it("uses a vanished text for a closed cookie banner", () => {
        assert.deepEqual(
            propose(
                {
                    url: "https://portal.example.com/",
                    text: "Welcome\nWe use cookies\nReject all\nAccept all",
                },
                { url: "https://portal.example.com/", text: "Welcome" },
            ),
            { absentText: "We use cookies" },
        );
    });

    it("prefers stable appeared text over dates and amounts", () => {
        assert.deepEqual(
            propose(
                { url: "https://portal.example.com/invoices", text: "Invoices\nShow more" },
                {
                    url: "https://portal.example.com/invoices",
                    text: "Invoices\nShow more\nInvoice of 07.05.2026\n20,23 €\nOlder invoices",
                },
            ),
            { visibleText: "Older invoices" },
        );
    });

    it("never picks a text that is a substring of the other side", () => {
        assert.equal(
            propose(
                { url: "https://portal.example.com/", text: "Your contract details" },
                { url: "https://portal.example.com/", text: "Your contract details\ncontract" },
            ),
            undefined,
        );
    });

    it("proposes nothing when nothing stable changed", () => {
        assert.equal(
            propose(
                { url: "https://portal.example.com/", text: "Name" },
                { url: "https://portal.example.com/", text: "Name\n2026-10" },
            ),
            undefined,
        );
    });
});

describe("helpers", () => {
    it("rates texts with digits or long sentences as unstable", () => {
        assert.equal(isStableText("My invoices"), true);
        assert.equal(isStableText("Invoice October 2026"), false);
        assert.equal(isStableText("ok"), false);
        assert.equal(
            isStableText("This is a long sentence that keeps going on and on and on"),
            false,
        );
    });

    it("ignores query-only and root URL changes", () => {
        assert.equal(
            changedPathPattern("https://a.example/list?page=1", "https://a.example/list?page=2"),
            undefined,
        );
        assert.equal(
            changedPathPattern("https://a.example/login", "https://a.example/"),
            undefined,
        );
    });
});

describe("secrets on the page", () => {
    const secrets = [
        { variable: "username", value: "jane.doe" },
        { variable: "pin", value: "12" },
    ];

    it("never builds a check on a login name the next page echoes", () => {
        const before = redactSnapshot(
            snapshotFromText("https://bank.example/login", "Login name\nContinue"),
            secrets,
        );
        const after = redactSnapshot(
            snapshotFromText(
                "https://bank.example/login",
                "Login name\nJANE.DOE\nPassword\nContinue",
            ),
            secrets,
        );
        const change = diffSnapshots(before, after);
        assert.deepEqual(change.appeared, ["%username%", "Password"]);
        assert.deepEqual(proposeExpectation(change, before, after), { visibleText: "Password" });
    });

    it("leaves values too short to tell apart from ordinary text", () => {
        assert.equal(
            redactSnapshot(snapshotFromText("", "Page 12 of 30"), secrets).text,
            "Page 12 of 30",
        );
    });

    it("finds a secret in a proposed check, case ignored", () => {
        assert.ok(hasSecret("Welcome, Jane.Doe", secrets));
        assert.ok(!hasSecret("Welcome back", secrets));
    });
});

describe("summarizeChange", () => {
    it("says how many lines it left out", () => {
        const lines = Array.from({ length: 5 }, (_, index) => `line ${index}`);
        const summary = summarizeChange(
            {
                urlBefore: "https://a.example/",
                urlAfter: "https://a.example/",
                appeared: lines,
                disappeared: [],
            },
            3,
        );
        assert.equal(summary.appeared.length, 3);
        assert.match(summary.cut ?? "", /2 more appeared, 0 more disappeared/);
        const short = summarizeChange(
            {
                urlBefore: "https://a.example/",
                urlAfter: "https://a.example/",
                appeared: ["x"],
                disappeared: [],
            },
            3,
        );
        assert.equal(short.cut, undefined);
    });
});
