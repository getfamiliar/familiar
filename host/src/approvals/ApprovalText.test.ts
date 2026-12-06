import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    APPROVAL_TEXT_MAX_CHARS,
    approvalHash,
    canonicalJson,
    generateApprovalId,
    isApproveCommandAttempt,
    parseAnswer,
    parseApproveCommand,
    previewValue,
    renderApprovalText,
    toApprovalParameters,
} from "./ApprovalText.js";

describe("approval hash", () => {
    it("ignores key order at every depth", () => {
        assert.equal(
            canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } }),
            '{"a":{"c":null,"d":[1,{"x":1,"y":2}]},"b":1}',
        );
        assert.equal(
            approvalHash("7", "mail_send", { to: "a@example.com", subject: "Hi" }),
            approvalHash("7", "mail_send", { subject: "Hi", to: "a@example.com" }),
        );
    });

    it("differs for another origin, tool or argument value", () => {
        const base = approvalHash("7", "mail_send", { to: "a@example.com" });
        assert.notEqual(base, approvalHash("8", "mail_send", { to: "a@example.com" }));
        assert.notEqual(base, approvalHash("7", "mail_draft", { to: "a@example.com" }));
        assert.notEqual(base, approvalHash("7", "mail_send", { to: "b@example.com" }));
    });

    it("makes short ids from an unambiguous alphabet", () => {
        for (let i = 0; i < 50; i++) {
            assert.match(generateApprovalId(), /^[a-hj-km-np-z2-9]{6}$/);
        }
    });
});

describe("approval text", () => {
    const input = {
        id: "k7m2qa",
        summary: "Sends a mail to a colleague.",
        parameters: toApprovalParameters({ to: "a@example.com", body: "x".repeat(500), cc: [] }),
        tool: "mail_send",
        originType: "handler" as const,
        originTopic: "mail:new",
        expiresAt: "2026-12-05T18:00:00.000Z",
        timezone: "UTC",
        isNextMessageAnswer: false,
    };

    it("cuts long values and names their length", () => {
        assert.equal(previewValue("abc", 5), "abc");
        assert.equal(previewValue("abcdef", 3), "abc… (6 chars)");
        const text = renderApprovalText(input);
        assert.match(text, /^Sends a mail to a colleague\./);
        assert.match(text, /\*\*body:\*\* x{200}… \(500 chars\)/);
        assert.match(text, /\*\*cc:\*\* \[\]/);
        assert.match(text, /mail_send/);
        assert.match(text, /\/approve k7m2qa allow\|deny/);
    });

    it("drops parameters beyond the length limit and points to the web interface", () => {
        const many = toApprovalParameters(
            Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`p${i}`, "y".repeat(300)])),
        );
        const text = renderApprovalText({ ...input, parameters: many });
        assert.ok(text.length <= APPROVAL_TEXT_MAX_CHARS);
        assert.match(text, /more parameters, see Approvals in the web interface/);
        assert.match(text, /\*\*Approval:\*\* k7m2qa/);
    });
});

describe("chat answers", () => {
    it("reads the allow and deny words", () => {
        for (const word of ["ja", "OK", " yes ", "👍", "👌"]) {
            assert.deepEqual(parseAnswer(word), { decision: "allow", feedback: null });
        }
        for (const word of ["nein", "No"]) {
            assert.deepEqual(parseAnswer(word), { decision: "deny", feedback: null });
        }
    });

    it("denies anything else with the text as feedback", () => {
        assert.deepEqual(parseAnswer(" lieber morgen "), {
            decision: "deny",
            feedback: "lieber morgen",
        });
    });

    it("parses /approve commands", () => {
        assert.deepEqual(parseApproveCommand("/approve K7M2QA allow"), {
            id: "k7m2qa",
            decision: "allow",
            feedback: null,
        });
        assert.deepEqual(parseApproveCommand("/approve k7m2qa deny not now"), {
            id: "k7m2qa",
            decision: "deny",
            feedback: "not now",
        });
        assert.equal(parseApproveCommand("/approve k7m2qa maybe"), null);
        assert.equal(isApproveCommandAttempt("/approve k7m2qa maybe"), true);
        assert.equal(isApproveCommandAttempt("approve this"), false);
    });
});
