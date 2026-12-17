import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { HostContext } from "@getfamiliar/shared";
import type { BrowserPool } from "../run/BrowserPool.js";
import type { RunStore } from "../run/RunStore.js";
import { parseExport, toExport } from "../store/AutomationExport.js";
import { type AutomationDraft, AutomationStore } from "../store/AutomationStore.js";
import type { PendingInput } from "../web/Protocol.js";
import type { Recording, RecordingDeps } from "./Recording.js";
import { RecordingRequestError, RecordingService } from "./RecordingService.js";

/** A saved automation with one secret and one parameter. */
const DRAFT: AutomationDraft = {
    id: "portal",
    description: "Reads the balance",
    startUrl: "https://portal.example.com/",
    domains: ["portal.example.com"],
    parameters: [{ name: "month", description: "billing month", example: "2026-10" }],
    secrets: [{ variable: "password", kind: "password", secret: "browser/portal/password" }],
    requiresPrivileged: false,
    script: 'open("https://portal.example.com/balance", { expect: { text: "Balance" } });\nreturn "ok";',
    elements: {},
};

/** Private parts of a recording a test drives directly (no browser runs). */
interface RecordingInternals {
    status: string;
    script: string;
    pendingInput: PendingInput | undefined;
    resolveInput: ((value: string | null) => void) | undefined;
}

/**
 * Dependencies without a browser: the pool never hands out a slot, so a
 * recording stays "starting" and never opens Chromium.
 *
 * @param secretValues Stored secrets (name → value).
 * @returns Deps, the store and the live secret map.
 */
function fakeDeps(secretValues: Record<string, string>): {
    deps: RecordingDeps;
    store: AutomationStore;
    secrets: Map<string, string>;
} {
    const store = new AutomationStore(mkdtempSync(path.join(tmpdir(), "browser-edit-")));
    const secrets = new Map(Object.entries(secretValues));
    const ctx = {
        config: {
            getString: (_key: string, fallback?: string) => fallback,
            getNumber: (_key: string, fallback?: number) => fallback,
        },
        logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
        secrets: {
            get: async (name: string) => ({ reveal: () => secrets.get(name) ?? "" }),
            set: async (name: string, value: string) => {
                secrets.set(name, value);
            },
            list: async (prefix = "") =>
                [...secrets.keys()].filter((n) => n.startsWith(prefix)).map((name) => ({ name })),
            delete: async (name: string) => {
                secrets.delete(name);
            },
        },
    } as unknown as HostContext;
    const pool = { acquire: () => new Promise<never>(() => undefined) } as unknown as BrowserPool;
    const runs = {
        insertFinished: async () => {
            throw new Error("no runs in this test");
        },
    } as unknown as RunStore;
    const deps: RecordingDeps = {
        ctx,
        store,
        pool,
        runs,
        resources: { seccompProfile: "", egressScript: "" },
        image: async () => "image",
    };
    return { deps, store, secrets };
}

/**
 * The private state of a recording.
 *
 * @param recording Recording.
 * @returns Its internals.
 */
function internals(recording: Recording): RecordingInternals {
    return recording as unknown as RecordingInternals;
}

/**
 * Answer a secret request as the user would in the UI.
 *
 * @param recording Recording.
 * @param value Secret value.
 */
async function enterPassword(recording: Recording, value: string): Promise<void> {
    const inner = internals(recording);
    inner.pendingInput = {
        requestId: "r1",
        kind: "secret",
        variable: "password",
        label: "Password",
        secretKind: "password",
    };
    inner.resolveInput = () => undefined;
    assert.equal(await recording.submitInput("r1", value), true);
}

describe("editing a saved automation", () => {
    it("loads the saved script and refuses a second edit", async () => {
        const { deps, store } = fakeDeps({ "browser/portal/password": "old" });
        await store.create(DRAFT);
        const service = new RecordingService(deps);

        const recording = await service.edit("portal");

        const state = recording.state();
        assert.equal(state.script, DRAFT.script);
        assert.equal(state.editing?.version, 1);
        assert.equal(state.editing?.hasChanges, false);
        await assert.rejects(service.edit("portal"), RecordingRequestError);
        await service.closeAll();
    });

    it("refuses an unknown automation", async () => {
        const { deps } = fakeDeps({});
        await assert.rejects(new RecordingService(deps).edit("missing"), RecordingRequestError);
    });

    it("leaves the saved automation, profile and secrets alone when discarded", async () => {
        const { deps, store, secrets } = fakeDeps({ "browser/portal/password": "old" });
        await store.create(DRAFT);
        const profile = store.profileDir("portal");
        mkdirSync(profile, { recursive: true });
        writeFileSync(path.join(profile, "Cookies"), "session");
        const recording = await new RecordingService(deps).edit("portal");
        internals(recording).script = "";
        await enterPassword(recording, "new");

        await recording.discard();

        assert.equal((await store.get("portal")).version, 1);
        assert.equal(existsSync(path.join(profile, "Cookies")), true);
        assert.equal(secrets.get("browser/portal/password"), "old");
    });

    it("saves a new version and writes entered secrets only then", async () => {
        const { deps, store, secrets } = fakeDeps({ "browser/portal/password": "old" });
        await store.create(DRAFT);
        const recording = await new RecordingService(deps).edit("portal");
        const inner = internals(recording);
        inner.status = "ready";
        inner.script = DRAFT.script.replace('"ok"', '"Balance read"');
        await enterPassword(recording, "new");
        assert.equal(secrets.get("browser/portal/password"), "old");
        inner.status = "ready";

        const saved = await recording.save({
            description: "Reads the account balance",
            domains: ["portal.example.com"],
            requiresPrivileged: false,
        });

        assert.equal(saved.version, 2);
        assert.equal(saved.changeReason, "edited");
        assert.match(saved.script, /Balance read/);
        assert.equal(secrets.get("browser/portal/password"), "new");
    });

    it("refuses to save an unchanged edit or over a newer version", async () => {
        const { deps, store } = fakeDeps({ "browser/portal/password": "old" });
        await store.create(DRAFT);
        const recording = await new RecordingService(deps).edit("portal");
        const inner = internals(recording);
        inner.status = "ready";
        const form = {
            description: "x",
            domains: ["portal.example.com"],
            requiresPrivileged: false,
        };

        await assert.rejects(recording.save(form), /Nothing was changed/);

        inner.script = DRAFT.script.replace('"ok"', '"changed"');
        await store.update({ ...DRAFT, description: "edited on the detail page" }, "edited", 1);
        await assert.rejects(recording.save(form), /changed meanwhile/);
        assert.equal((await store.get("portal")).description, "edited on the detail page");
        await recording.discard();
    });
});

describe("renewing the access of a saved automation", () => {
    const GATED: AutomationDraft = {
        ...DRAFT,
        script: DRAFT.script.replace("{ expect:", "{ gate: true, expect:"),
    };

    it("refuses an automation without access gate", async () => {
        const { deps, store } = fakeDeps({});
        await store.create(DRAFT);
        await assert.rejects(new RecordingService(deps).renew("portal"), /marks no call/);
    });

    it("offers direct control despite the loaded script, takes no chat, keeps everything on cancel", async () => {
        const { deps, store, secrets } = fakeDeps({ "browser/portal/password": "old" });
        await store.create(GATED);
        mkdirSync(store.profileDir("portal"), { recursive: true });
        writeFileSync(path.join(store.profileDir("portal"), "Cookies"), "session");
        const service = new RecordingService(deps);
        const recording = await service.renew("portal");
        internals(recording).status = "ready";

        const state = recording.state();
        assert.equal(state.purpose, "renew");
        assert.equal(state.editing, undefined);
        assert.equal(state.directControl.available, true);
        const messages = state.messages.length;
        recording.chat("click the button");
        assert.equal(recording.state().messages.length, messages);
        await assert.rejects(service.edit("portal"), RecordingRequestError);

        await recording.discard();

        assert.equal((await store.get("portal")).version, 1);
        assert.equal(existsSync(path.join(store.profileDir("portal"), "Cookies")), true);
        assert.equal(secrets.get("browser/portal/password"), "old");
    });
});

describe("importing an exported automation", () => {
    const GATED: AutomationDraft = {
        ...DRAFT,
        script: DRAFT.script.replace("{ expect:", "{ gate: true, expect:"),
    };

    /**
     * The export of {@link GATED} as it arrives from another installation.
     *
     * @returns The parsed export.
     */
    function exported() {
        const now = new Date().toISOString();
        return parseExport(
            JSON.parse(
                JSON.stringify(
                    toExport({
                        ...GATED,
                        version: 3,
                        createdAt: now,
                        updatedAt: now,
                        changeReason: "edited",
                    }),
                ),
            ),
        );
    }

    it("refuses a taken id", async () => {
        const { deps, store } = fakeDeps({});
        await store.create(DRAFT);
        await assert.rejects(
            new RecordingService(deps).importAutomation("portal", exported()),
            /already exists/,
        );
    });

    it("offers direct control despite the script and can be saved right away", async () => {
        const { deps } = fakeDeps({});
        const recording = await new RecordingService(deps).importAutomation("billing", exported());
        internals(recording).status = "ready";

        const state = recording.state();
        assert.equal(state.purpose, "import");
        assert.equal(state.directControl.available, true);
        assert.equal(state.editing?.hasChanges, true);
        assert.equal(state.script, GATED.script);
        await recording.discard();
    });

    it("asks for the imported secrets right away and returns to ready", async () => {
        const { deps } = fakeDeps({});
        const recording = await new RecordingService(deps).importAutomation("billing", exported());
        const inner = recording as unknown as RecordingInternals & {
            askImportSecrets(): Promise<void>;
        };
        inner.status = "ready";

        const asking = inner.askImportSecrets();
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(inner.status, "waiting-input");
        assert.equal(inner.pendingInput?.variable, "password");
        assert.equal(inner.pendingInput?.secretKind, "password");
        assert.equal(recording.state().directControl.available, false);
        assert.equal(await recording.submitInput(inner.pendingInput.requestId, "typed"), true);
        await asking;

        assert.equal(inner.status, "ready");
        assert.equal(inner.pendingInput, undefined);
        await recording.discard();
    });

    it("keeps direct control after the first instruction only for a gated script without a passed run", async () => {
        const { deps } = fakeDeps({});
        const service = new RecordingService(deps);
        const gated = await service.importAutomation("billing", exported());
        const inner = gated as unknown as RecordingInternals & {
            say(role: string, text: string): void;
            lastFullRun: unknown;
        };
        inner.status = "ready";
        inner.say("user", "run it");
        assert.equal(gated.state().directControl.available, true);
        inner.lastFullRun = { version: 1, result: "ok", files: [] };
        assert.equal(gated.state().directControl.available, false);

        const now = new Date().toISOString();
        const plain = await service.importAutomation(
            "plain",
            parseExport(
                JSON.parse(
                    JSON.stringify(
                        toExport({
                            ...DRAFT,
                            version: 1,
                            createdAt: now,
                            updatedAt: now,
                            changeReason: "created",
                        }),
                    ),
                ),
            ),
        );
        const plainInner = plain as unknown as RecordingInternals & {
            say(role: string, text: string): void;
        };
        plainInner.status = "ready";
        assert.equal(plain.state().directControl.available, true);
        plainInner.say("user", "run it");
        assert.equal(plain.state().directControl.available, false);
        await service.closeAll();
    });

    it("creates the automation on save and writes the entered secrets under the new id", async () => {
        const { deps, store, secrets } = fakeDeps({});
        const recording = await new RecordingService(deps).importAutomation("billing", exported());
        const inner = internals(recording);
        inner.status = "ready";
        await enterPassword(recording, "typed");
        assert.equal(secrets.has("browser/billing/password"), false);
        inner.status = "ready";

        const saved = await recording.save({
            description: "Reads the balance",
            domains: ["portal.example.com"],
            requiresPrivileged: false,
        });

        assert.equal(saved.id, "billing");
        assert.equal(saved.version, 1);
        assert.equal(saved.changeReason, "imported");
        assert.equal(saved.secrets[0]?.secret, "browser/billing/password");
        assert.equal(secrets.get("browser/billing/password"), "typed");
        assert.equal((await store.get("billing")).script, GATED.script);
    });

    it("leaves nothing behind when discarded", async () => {
        const { deps, store, secrets } = fakeDeps({});
        const recording = await new RecordingService(deps).importAutomation("billing", exported());
        mkdirSync(store.profileDir("billing"), { recursive: true });
        writeFileSync(path.join(store.profileDir("billing"), "Cookies"), "session");
        await enterPassword(recording, "typed");

        await recording.discard();

        await assert.rejects(store.get("billing"));
        assert.equal(existsSync(path.join(store.profileDir("billing"), "Cookies")), false);
        assert.equal(secrets.has("browser/billing/password"), false);
    });
});

describe("finishing an edit", () => {
    it("asks once to check the saved description, then passes; a new one passes at once", async () => {
        const { deps, store } = fakeDeps({ "browser/portal/password": "old" });
        await store.create(DRAFT);
        const service = new RecordingService(deps);
        const recording = await service.edit("portal");
        const inner = recording as unknown as {
            scriptVersion: number;
            lastFullRun: { version: number; result: string; files: [] } | undefined;
            finish(description: string): Promise<Record<string, unknown>>;
            hasRemindedDescription: boolean;
            result: unknown;
            status: string;
            parameters: unknown[];
        };
        // The fixture's month parameter is not read by its script.
        inner.parameters.length = 0;
        inner.lastFullRun = { version: inner.scriptVersion, result: "ok", files: [] };
        const first = await inner.finish("Reads the balance");
        assert.equal(first.ok, false);
        assert.match(String(first.message), /saved description unchanged: "Reads the balance"/);
        const second = await inner.finish("Reads the balance");
        assert.notEqual(second.ok, false);
        inner.hasRemindedDescription = false;
        inner.result = undefined;
        inner.status = "ready";
        const updated = await inner.finish("Reads the balance of a month");
        assert.notEqual(updated.ok, false);
        assert.equal(recording.state().result?.description, "Reads the balance of a month");
        await service.closeAll();
    });
});
