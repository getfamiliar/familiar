import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { HostContext } from "@getfamiliar/shared";
import type { BrowserPool } from "../run/BrowserPool.js";
import type { RunStore } from "../run/RunStore.js";
import type { Step } from "../store/Automation.js";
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
};

/** Private parts of a recording a test drives directly (no browser runs). */
interface RecordingInternals {
    status: string;
    steps: Step[];
    pendingInput: PendingInput | undefined;
    resolveInput: ((value: string | null) => void) | undefined;
    isAccessGatePending: boolean;
    record(step: Omit<Step, "id">): string;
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
    it("loads the saved plan and refuses a second edit", async () => {
        const { deps, store } = fakeDeps({ "browser/portal/password": "old" });
        await store.create(DRAFT);
        const service = new RecordingService(deps);

        const recording = await service.edit("portal");

        const state = recording.state();
        assert.deepEqual(state.steps, DRAFT.steps);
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
        internals(recording).steps.splice(0);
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
        inner.steps[0] = { ...DRAFT.steps[0], intent: "open the account balance" } as Step;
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
        assert.equal(saved.steps[0]?.intent, "open the account balance");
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

        inner.steps[0] = { ...DRAFT.steps[0], intent: "changed" } as Step;
        await store.update({ ...DRAFT, description: "edited on the detail page" }, "edited", 1);
        await assert.rejects(recording.save(form), /changed meanwhile/);
        assert.equal((await store.get("portal")).description, "edited on the detail page");
        await recording.discard();
    });
});

describe("renewing the access of a saved automation", () => {
    const GATED: AutomationDraft = {
        ...DRAFT,
        steps: [{ ...(DRAFT.steps[0] as Step), accessGate: true }],
    };

    it("refuses an automation without access gate", async () => {
        const { deps, store } = fakeDeps({});
        await store.create(DRAFT);
        await assert.rejects(new RecordingService(deps).renew("portal"), /no step that depends/);
    });

    it("offers direct control despite the loaded plan, takes no chat, keeps everything on cancel", async () => {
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
        steps: [{ ...(DRAFT.steps[0] as Step), accessGate: true }],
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

    it("offers direct control despite the plan and can be saved right away", async () => {
        const { deps } = fakeDeps({});
        const recording = await new RecordingService(deps).importAutomation("billing", exported());
        internals(recording).status = "ready";

        const state = recording.state();
        assert.equal(state.purpose, "import");
        assert.equal(state.directControl.available, true);
        assert.equal(state.editing?.hasChanges, true);
        assert.deepEqual(state.steps, GATED.steps);
        await recording.discard();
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
        assert.equal((await store.get("billing")).steps[0]?.accessGate, true);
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

describe("marking the access gate while recording", () => {
    it("marks the first mandatory top-level step after direct control ended on the start page", async () => {
        const { deps } = fakeDeps({});
        const recording = await new RecordingService(deps).begin({
            automationId: "fresh",
            startUrl: "https://portal.example.com/",
        });
        const inner = internals(recording);
        inner.isAccessGatePending = true;

        inner.record({ intent: "reject cookies", type: "act", optional: true });
        inner.record({ intent: "open the balance", type: "act" });
        inner.record({ intent: "read the balance", type: "act" });

        assert.deepEqual(
            inner.steps.map((step) => step.accessGate === true),
            [false, true, false],
        );
        await recording.discard();
    });
});
