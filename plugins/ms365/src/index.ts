import path from "node:path";
import { definePlugin } from "@getfamiliar/shared";
import { buildMs365Commands } from "./Commands.js";
import { makeLoginStore } from "./Config.js";
import { listMs365EmittedEvents } from "./EmittedEvents.js";
import { startMs365Daemon, stopMs365Daemon } from "./Ms365Daemon.js";
import { buildSentSampleTool } from "./mail/SentSampleTool.js";
import { Ms365StorageProvider } from "./storage/Ms365StorageProvider.js";

/**
 * Microsoft 365 host-side plugin.
 *
 * Polls one or more Microsoft 365 mailboxes via Microsoft Graph and
 * emits a `mail:new:ms365` event per new message. Calendar support shares
 * the same auth and Graph client.
 *
 * Authentication is host-side via msal-node device-code flow; the
 * agent container never sees tokens. Both mail and calendar surfaces
 * are reached through the core `mail_*` / `cal_*` tools, which
 * dispatch to the provider this plugin registers in
 * {@link startMs365Daemon} via `ctx.mail.registerProvider` and
 * `ctx.calendar.registerProvider`.
 *
 * Cloud storage (OneDrive + SharePoint document libraries) is offered
 * to the core `storage_*` tools through a provider registered in
 * `prepare` — not `start` — so `familiar storage list|add|lint` can
 * reach it without the daemon. `ms365.storage.enabled: false` opts out.
 *
 * The plugin runs on operational defaults — no `ms365:` block in
 * `config.yml` is required. Real enablement is gated on at least one
 * login being stored in the secret store (`ms365/token-cache/<upn>`);
 * run `familiar ms365 login` to add one.
 */
export default definePlugin({
    id: "ms365",
    workspaceTemplate: path.join(import.meta.dirname, "..", "workspace-template"),
    host: {
        secrets: ["ms365/*"],
        prepare: (ctx) => {
            if (ctx.config.getBool("ms365.storage.enabled", true) !== false) {
                ctx.storage.registerProvider(new Ms365StorageProvider(() => makeLoginStore(ctx)));
            }
        },
        start: (ctx) => startMs365Daemon(ctx),
        stop: async () => stopMs365Daemon(),
        commands: (ctx) => buildMs365Commands(ctx),
        tools: () => [buildSentSampleTool()],
        getEmittedEvents: (ctx) => listMs365EmittedEvents(ctx),
    },
});
