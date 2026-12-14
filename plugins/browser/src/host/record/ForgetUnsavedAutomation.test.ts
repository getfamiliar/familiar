import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { HostContext } from "@getfamiliar/shared";
import { AutomationStore } from "../store/AutomationStore.js";
import { forgetUnsavedAutomation } from "./Recording.js";

/**
 * Secret store fake with `list(prefix)` / `delete(name)`.
 *
 * @param names Stored secret names.
 * @returns The fake context and the live name set.
 */
function fakeContext(names: string[]): { ctx: HostContext; stored: Set<string> } {
    const stored = new Set(names);
    const secrets = {
        list: async (prefix = "") =>
            [...stored].filter((n) => n.startsWith(prefix)).map((name) => ({ name })),
        delete: async (name: string) => {
            stored.delete(name);
        },
    };
    return { ctx: { secrets } as unknown as HostContext, stored };
}

describe("forgetUnsavedAutomation", () => {
    it("removes the profile and the secrets of an unsaved automation only", async () => {
        const store = new AutomationStore(mkdtempSync(path.join(tmpdir(), "browser-forget-")));
        const profile = store.profileDir("portal");
        mkdirSync(profile, { recursive: true });
        writeFileSync(path.join(profile, "Cookies"), "session");
        const { ctx, stored } = fakeContext([
            "browser/portal/password",
            "browser/portal/username",
            "browser/portal-other/password",
        ]);

        await forgetUnsavedAutomation({ store, ctx }, "portal");

        assert.equal(existsSync(profile), false);
        assert.deepEqual([...stored], ["browser/portal-other/password"]);
    });

    it("leaves a saved automation alone", async () => {
        const store = new AutomationStore(mkdtempSync(path.join(tmpdir(), "browser-forget-")));
        await store.create({
            id: "portal",
            description: "Reads the balance",
            startUrl: "https://portal.example.com/",
            domains: ["portal.example.com"],
            parameters: [],
            secrets: [],
            requiresPrivileged: false,
            result: {},
            steps: [
                {
                    id: "s1",
                    intent: "open the balance",
                    type: "goto",
                    url: "https://portal.example.com/balance",
                    expected: { visibleText: "Balance" },
                },
            ],
        });
        mkdirSync(store.profileDir("portal"), { recursive: true });
        const { ctx, stored } = fakeContext(["browser/portal/password"]);

        await forgetUnsavedAutomation({ store, ctx }, "portal");

        assert.equal(existsSync(store.profileDir("portal")), true);
        assert.deepEqual([...stored], ["browser/portal/password"]);
    });
});
