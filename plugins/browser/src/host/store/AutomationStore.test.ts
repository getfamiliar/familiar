import { strict as assert } from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { isHostAllowed, isValidDomainPattern } from "./Automation.js";
import {
    type AutomationDraft,
    AutomationExistsError,
    AutomationInvalidError,
    AutomationNotFoundError,
    AutomationStore,
} from "./AutomationStore.js";

/** A minimal valid draft. */
function draft(id = "rechnungen"): AutomationDraft {
    return {
        id,
        description: "Download invoices",
        startUrl: "https://portal.example.com/",
        domains: ["portal.example.com", "*.cdn.example.net"],
        parameters: [{ name: "month", description: "billing month", example: "2026-10" }],
        secrets: [{ variable: "password", kind: "password", secret: `browser/${id}/password` }],
        requiresPrivileged: false,
        result: {},
        steps: [
            {
                id: "s1",
                intent: "log in",
                type: "act",
                actions: [
                    {
                        selector: "xpath=/html/body/input",
                        description: "password",
                        method: "fill",
                        arguments: ["%password%"],
                    },
                ],
                expected: { visibleText: "Logout" },
            },
        ],
    };
}

/** Fresh store in a temp dir. */
function store(): { store: AutomationStore; root: string } {
    const root = mkdtempSync(path.join(tmpdir(), "browser-store-"));
    return { store: new AutomationStore(root), root };
}

describe("AutomationStore", () => {
    it("creates version 1 and keeps every version in history", async () => {
        const { store: s } = store();
        const first = await s.create(draft());
        assert.equal(first.version, 1);
        assert.equal(first.changeReason, "recorded");
        const second = await s.update({ ...draft(), description: "changed" }, "edited", 1);
        assert.equal(second.version, 2);
        assert.equal((await s.get("rechnungen")).description, "changed");
        const history = await s.history("rechnungen");
        assert.deepEqual(
            history.map((h) => [h.version, h.changeReason]),
            [
                [2, "edited"],
                [1, "recorded"],
            ],
        );
        assert.equal((await s.getVersion("rechnungen", 1)).description, "Download invoices");
    });

    it("refuses duplicates and stale updates", async () => {
        const { store: s } = store();
        await s.create(draft());
        await assert.rejects(s.create(draft()), AutomationExistsError);
        await s.update(draft(), "edited", 1);
        await assert.rejects(s.update(draft(), "healed", 1), /changed meanwhile/);
    });

    it("reports missing, malformed and invalid automations", async () => {
        const { store: s, root } = store();
        await assert.rejects(s.get("nope"), AutomationNotFoundError);
        await assert.rejects(s.get("../etc"), AutomationNotFoundError);
        await fs.mkdir(path.join(root, "broken"));
        writeFileSync(path.join(root, "broken", "automation.json"), "{ not json");
        await assert.rejects(s.get("broken"), AutomationInvalidError);
        await s.create(draft("good"));
        const listing = await s.list();
        assert.deepEqual(
            listing.automations.map((a) => a.id),
            ["good"],
        );
        assert.equal(listing.invalid[0]?.id, "broken");
    });

    it("ignores unknown fields so shared files of other versions load", async () => {
        const { store: s, root } = store();
        await s.create(draft());
        const file = path.join(root, "rechnungen", "automation.json");
        const json = JSON.parse(await fs.readFile(file, "utf8"));
        json.kind = "download";
        json.futureField = { anything: true };
        json.result.extractSchema = { type: "object" };
        json.steps[0].futureStepField = 42;
        json.steps[0].actions[0].futureActionField = "x";
        writeFileSync(file, JSON.stringify(json));
        const loaded = await s.get("rechnungen");
        assert.equal(loaded.description, "Download invoices");
        assert.equal("kind" in loaded, false);
        assert.deepEqual(loaded.result, {});
    });

    it("loads a broken preview image as absent", async () => {
        const { store: s, root } = store();
        await s.create({ ...draft(), thumbnail: "data:image/jpeg;base64,/9j/4AAQ" });
        assert.equal((await s.get("rechnungen")).thumbnail, "data:image/jpeg;base64,/9j/4AAQ");
        const file = path.join(root, "rechnungen", "automation.json");
        for (const broken of [42, "https://example.com/x.png", "data:text/html;base64,PGI+"]) {
            const json = JSON.parse(await fs.readFile(file, "utf8"));
            json.thumbnail = broken;
            writeFileSync(file, JSON.stringify(json));
            assert.equal((await s.get("rechnungen")).thumbnail, undefined);
        }
    });

    it("validates on write", async () => {
        const { store: s } = store();
        await assert.rejects(s.create({ ...draft(), startUrl: "not a url" }));
    });
});

describe("domain patterns", () => {
    it("matches exact hosts and subdomain wildcards only", () => {
        const allowed = ["portal.example.com", "*.cdn.example.net"];
        assert.equal(isHostAllowed("portal.example.com", allowed), true);
        assert.equal(isHostAllowed("PORTAL.example.com.", allowed), true);
        assert.equal(isHostAllowed("evil.portal.example.com", allowed), false);
        assert.equal(isHostAllowed("a.cdn.example.net", allowed), true);
        assert.equal(isHostAllowed("cdn.example.net", allowed), false);
        assert.equal(isHostAllowed("anything.org", ["*"]), true);
    });

    it("validates patterns", () => {
        assert.equal(isValidDomainPattern("example.com"), true);
        assert.equal(isValidDomainPattern("*.example.com"), true);
        assert.equal(isValidDomainPattern("*"), true);
        assert.equal(isValidDomainPattern("http://example.com"), false);
        assert.equal(isValidDomainPattern("exa mple.com"), false);
    });
});
