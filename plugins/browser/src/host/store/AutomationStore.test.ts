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
        script: 'click("the Anmelden button", { expect: { text: "Logout" } });\nreturn "ok";',
        elements: {
            "click:the Anmelden button": {
                selector: "xpath=/html/body/button",
                description: "Anmelden button",
                text: "Anmelden",
            },
        },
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
        json.elements["click:the Anmelden button"].futureElementField = 42;
        writeFileSync(file, JSON.stringify(json));
        const loaded = await s.get("rechnungen");
        assert.equal(loaded.description, "Download invoices");
        assert.equal("kind" in loaded, false);
        assert.equal(
            "futureElementField" in (loaded.elements["click:the Anmelden button"] ?? {}),
            false,
        );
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

describe("copying", () => {
    it("copies the current version, cache and profile under the new id with its own secret names", async () => {
        const { store: automations } = store();
        await automations.create(draft());
        await automations.update(draft(), "edited", 1);
        const profile = automations.profileDir("rechnungen");
        await fs.mkdir(path.join(profile, "Default"), { recursive: true });
        await fs.writeFile(path.join(profile, "Default", "Cookies"), "cookie-db");
        await fs.writeFile(path.join(profile, "SingletonLock"), "host-1");
        const copy = await automations.copy("rechnungen", "rechnungen-2");
        assert.equal(copy.id, "rechnungen-2");
        assert.equal(copy.version, 1);
        assert.equal(copy.changeReason, "copied");
        assert.equal(copy.script, draft().script);
        assert.deepEqual(copy.elements, draft().elements);
        assert.equal(copy.secrets[0]?.secret, "browser/rechnungen-2/password");
        const copiedProfile = automations.profileDir("rechnungen-2");
        assert.equal(
            await fs.readFile(path.join(copiedProfile, "Default", "Cookies"), "utf8"),
            "cookie-db",
        );
        await assert.rejects(fs.access(path.join(copiedProfile, "SingletonLock")));
        assert.equal((await automations.history("rechnungen-2")).length, 1);
        assert.equal(
            (await automations.get("rechnungen")).secrets[0]?.secret,
            "browser/rechnungen/password",
        );
    });

    it("refuses a taken id and leaves nothing behind for a missing source", async () => {
        const { store: automations, root } = store();
        await automations.create(draft());
        await automations.create(draft("other"));
        await assert.rejects(automations.copy("rechnungen", "other"), AutomationExistsError);
        await assert.rejects(automations.copy("missing", "fresh"), AutomationNotFoundError);
        await assert.rejects(fs.access(path.join(root, "fresh")));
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
