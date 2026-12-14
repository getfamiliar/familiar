import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
    type AvatarConfig,
    DEFAULT_AVATAR,
    type WebMenuEntry,
    type WebUiEnv,
} from "@getfamiliar/shared";
import { Hono } from "hono";
import { buildWebUi, buildWebUiController, type ShellSource } from "./WebUiController.js";

/** Asset handler that names the path it was asked for. */
const ASSETS = {
    handle: async (c: { req: { path: string }; text: (t: string) => Response }) =>
        c.text(`asset ${c.req.path}`),
};

/** Avatars the shell source was asked to save. */
const saved: AvatarConfig[] = [];

/**
 * A shell source with a fixed menu.
 *
 * @param menu Menu items.
 * @returns The source.
 */
function shellWith(menu: WebMenuEntry[]): ShellSource {
    return {
        familiarVersion: "1.2.3",
        assistant: { name: "Jeeves", avatar: DEFAULT_AVATAR },
        saveAssistantAvatar: async (avatar) => {
            saved.push(avatar);
        },
        listMenuItems: () => menu,
        listPages: () => [],
        approvals: {
            listPending: async () => [],
            decide: async (request) => ({
                isRecorded: request.id === "abc123",
                message: request.id === "abc123" ? "Allowed." : "Unknown approval.",
            }),
        },
    };
}

/**
 * Mount the controller below a stand-in for the core auth middleware.
 *
 * @param shell Version and menu.
 * @returns The app.
 */
function mounted(shell: ShellSource = shellWith([])): Hono<WebUiEnv> {
    const app = new Hono<WebUiEnv>();
    app.use(async (c, next) => {
        c.set("principal", { login: "me@example.com", displayName: "Jürgen Weiß", via: "session" });
        await next();
    });
    app.route("/", buildWebUiController(ASSETS as never, shell));
    return app;
}

describe("buildWebUiController", () => {
    it("answers /api/shell with the principal, the name, the version and the menu", async () => {
        const menu: WebMenuEntry[] = [
            { pluginId: "mail", section: "tools", icon: "mail", label: "Mail", route: "/mail" },
        ];
        const res = await mounted(shellWith(menu)).request("/api/shell");
        assert.deepEqual(await res.json(), {
            user: { login: "me@example.com", displayName: "Jürgen Weiß", via: "session" },
            assistant: { name: "Jeeves", avatar: DEFAULT_AVATAR },
            version: "1.2.3",
            menu,
            pages: [],
        });
    });

    it("opens the first menu route on /, and the start page without a menu", async () => {
        const empty = await mounted().request("/");
        assert.equal(await empty.text(), "asset /");

        const withMenu = mounted(
            shellWith([
                {
                    pluginId: "mail",
                    section: "tools",
                    icon: "mail",
                    label: "Mail",
                    children: [{ label: "Inbox", route: "/mail/inbox" }],
                },
                {
                    pluginId: "chat",
                    section: "talk",
                    icon: "message-circle",
                    label: "Chat",
                    route: "/chat",
                },
            ]),
        );
        const redirect = await withMenu.request("/");
        assert.equal(redirect.status, 302);
        assert.equal(redirect.headers.get("location"), "/mail/inbox");
        assert.equal(await (await withMenu.request("/mail/inbox")).text(), "asset /mail/inbox");
    });

    it("404s unknown API routes as JSON and hands everything else to the assets", async () => {
        const app = mounted();
        const unknown = await app.request("/api/nope", { method: "POST" });
        assert.equal(unknown.status, 404);
        assert.match((await unknown.json()).error, /POST \/api\/nope/);
        assert.equal(await (await app.request("/settings")).text(), "asset /settings");
    });

    it("hands the core the controller and the login-page renderer", async () => {
        const ui = buildWebUi(
            ASSETS as never,
            {
                renderAuthPage: async (view, assistant) =>
                    `rendered ${view.kind} for ${assistant.name}`,
            },
            shellWith([]),
        );
        assert.equal(await (await ui.controller.request("/x")).text(), "asset /x");
        assert.equal(
            await ui.renderAuthPage?.({ kind: "signedOut", loginCommand: "familiar web login" }),
            "rendered signedOut for Jeeves",
        );
    });

    it("stores a valid avatar, completed with defaults", async () => {
        saved.length = 0;
        const res = await mounted().request("/api/settings/avatar", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ topType: "Hat", backgroundColor: "#ABCDEF" }),
        });
        assert.equal(res.status, 200);
        const expected = { ...DEFAULT_AVATAR, topType: "Hat", backgroundColor: "#abcdef" };
        assert.deepEqual(await res.json(), { avatar: expected });
        assert.deepEqual(saved, [expected]);
    });

    it("refuses an invalid avatar without saving", async () => {
        saved.length = 0;
        const res = await mounted().request("/api/settings/avatar", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ topType: "Mohawk", glasses: true }),
        });
        assert.equal(res.status, 400);
        const body = await res.json();
        assert.match(body.error, /topType must be one of/);
        assert.match(body.error, /unknown option glasses/);
        assert.deepEqual(saved, []);
    });

    it("decides approvals as the signed-in user and refuses bad decisions", async () => {
        const ok = await mounted().request("/api/approvals/abc123", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ decision: "allow" }),
        });
        assert.equal(ok.status, 200);
        assert.deepEqual(await ok.json(), { isRecorded: true, message: "Allowed." });
        const stale = await mounted().request("/api/approvals/zzz999", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ decision: "deny", feedback: "later" }),
        });
        assert.equal(stale.status, 409);
        const bad = await mounted().request("/api/approvals/abc123", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ decision: "maybe" }),
        });
        assert.equal(bad.status, 400);
        const list = await mounted().request("/api/approvals");
        assert.deepEqual(await list.json(), { approvals: [] });
    });
});
