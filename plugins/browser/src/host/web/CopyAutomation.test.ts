import { strict as assert } from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { HostContext } from "@getfamiliar/shared";
import { BrowserPool } from "../run/BrowserPool.js";
import { AutomationStore } from "../store/AutomationStore.js";
import { type BrowserWebDeps, buildBrowserController } from "./BrowserController.js";

/** A controller on a temp store with an in-memory secret store. */
async function setup() {
    const store = new AutomationStore(mkdtempSync(path.join(tmpdir(), "browser-copy-")));
    await store.create({
        id: "portal",
        description: "Download invoices",
        startUrl: "https://portal.example.com/",
        domains: ["portal.example.com"],
        parameters: [],
        secrets: [
            { variable: "username", kind: "username", secret: "browser/portal/username" },
            { variable: "password", kind: "password", secret: "browser/portal/password" },
        ],
        requiresPrivileged: false,
        script: 'return "ok";',
        elements: {},
    });
    const secrets = new Map<string, string>([["browser/portal/username", "demo-user"]]);
    const ctx = {
        logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
        secrets: {
            get: async (name: string) => {
                const value = secrets.get(name);
                if (value === undefined) {
                    throw new Error(`no secret ${name}`);
                }
                return { reveal: () => value };
            },
            set: async (name: string, value: string) => {
                secrets.set(name, value);
            },
            delete: async (name: string) => {
                secrets.delete(name);
            },
        },
    } as unknown as HostContext;
    const pool = new BrowserPool(() => 2);
    const deps = { ctx, store, pool } as unknown as BrowserWebDeps;
    const app = buildBrowserController(() => deps, { handle: async () => new Response() });
    const copy = (id: string) =>
        app.request("/api/automations/portal/copy", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id }),
        });
    return { store, secrets, pool, copy };
}

describe("copying an automation", () => {
    it("copies the automation and the secrets that were entered", async () => {
        const { store, secrets, copy } = await setup();
        const response = await copy("portal-2");
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { id: "portal-2", secrets: 1 });
        assert.equal(secrets.get("browser/portal-2/username"), "demo-user");
        assert.equal(secrets.has("browser/portal-2/password"), false);
        assert.equal(secrets.get("browser/portal/username"), "demo-user");
        assert.equal((await store.get("portal-2")).changeReason, "copied");
    });

    it("refuses a malformed or taken id and an automation with an open browser", async () => {
        const { pool, copy } = await setup();
        assert.equal((await copy("Neue ID")).status, 400);
        assert.equal((await copy("portal")).status, 409);
        const release = await pool.acquire("portal");
        assert.equal((await copy("portal-3")).status, 409);
        release();
        assert.equal((await copy("portal-3")).status, 200);
    });
});
