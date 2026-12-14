import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { candidateSelectors, type ElementInfo, isStableToken } from "./SelectorGenerator.js";

describe("isStableToken", () => {
    it("keeps hand-written names", () => {
        for (const token of [
            "nav-banking",
            "nav_messages",
            "btn-primary",
            "invoiceList",
            "MuiButton-root",
            "item",
        ]) {
            assert.equal(isStableToken(token), true, token);
        }
    });

    it("refuses hashes, generated prefixes, utilities and state classes", () => {
        for (const token of [
            "css-1x2y3z",
            "sc-bdVaJa",
            "jss123",
            "kXzQpLm",
            "a1b2c3d4",
            "p-4",
            "w-1/2",
            "hover:bg-red-500",
            "flex",
            "active",
            ":r1:",
            "item-20261108",
            "xvzbcmt",
        ]) {
            assert.equal(isStableToken(token), false, token);
        }
    });
});

/** Element info with defaults. */
function info(tag: string, extra: Partial<ElementInfo> = {}): ElementInfo {
    return { tag, classes: [], attrs: {}, nthOfType: 1, ...extra };
}

describe("candidateSelectors", () => {
    it("prefers ids and test attributes over structure", () => {
        const candidates = candidateSelectors(
            [info("button", { id: "submit-login", attrs: { "data-testid": "login" } })],
            isStableToken,
        );
        assert.deepEqual(candidates.slice(0, 2), ["#submit-login", 'button[data-testid="login"]']);
    });

    it("combines stable classes of the target and its ancestors, shortest first", () => {
        const candidates = candidateSelectors(
            [
                info("a", { classes: ["nav_messages", "css-1abc23"] }),
                info("ul"),
                info("li", { classes: ["nav-banking", "is-open"] }),
            ],
            isStableToken,
        );
        assert.equal(candidates[0], "a.nav_messages");
        assert.ok(candidates.includes("li.nav-banking a.nav_messages"));
        assert.ok(candidates.every((c) => !c.includes("css-1abc23") && !c.includes("is-open")));
        assert.ok(candidates.at(-1)?.includes(":nth-of-type(1)"));
    });

    it("uses links without session parameters only", () => {
        const plain = candidateSelectors(
            [info("a", { attrs: { href: "/postfach" } })],
            isStableToken,
        );
        assert.deepEqual(plain, ['a[href="/postfach"]']);
        const session = candidateSelectors(
            [info("a", { attrs: { href: "/postfach?token=abc" } })],
            isStableToken,
        );
        assert.deepEqual(session, []);
    });
});
