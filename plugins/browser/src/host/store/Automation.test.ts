import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { AutomationSchema, normalizeUrlPattern } from "./Automation.js";

describe("URL patterns", () => {
    it("unescapes slashes, also doubly escaped ones, and keeps other escapes", () => {
        assert.equal(normalizeUrlPattern("account\\/overview"), "account/overview");
        assert.equal(normalizeUrlPattern("account\\\\/overview"), "account/overview");
        assert.equal(normalizeUrlPattern("overview\\.html|start"), "overview\\.html|start");
        assert.ok(
            new RegExp(normalizeUrlPattern("account\\\\/overview")).test(
                "https://x/account/overview",
            ),
        );
    });
});

describe("AutomationSchema", () => {
    const automation = {
        id: "portal",
        version: 1,
        description: "Downloads invoices",
        startUrl: "https://portal.example/",
        domains: ["portal.example"],
        parameters: [],
        secrets: [],
        requiresPrivileged: false,
        script: 'click("the Rechnungen link", { expect: { url: "/invoices" } });\nreturn "ok";',
        elements: {
            "click:the Rechnungen link": {
                selector: "xpath=/html/body/nav/a[2]",
                css: "nav a.invoices",
                description: "Rechnungen link",
                text: "Rechnungen",
            },
        },
        createdAt: "2026-12-01T08:00:00Z",
        updatedAt: "2026-12-01T08:00:00Z",
        changeReason: "recorded",
    };

    it("holds the script and the element cache", () => {
        const parsed = AutomationSchema.parse(automation);
        assert.equal(parsed.script, automation.script);
        assert.equal(parsed.elements["click:the Rechnungen link"]?.text, "Rechnungen");
    });

    it("refuses an element without selector", () => {
        const broken = {
            ...automation,
            elements: { "click:x": { description: "x" } },
        };
        assert.equal(AutomationSchema.safeParse(broken).success, false);
    });
});
