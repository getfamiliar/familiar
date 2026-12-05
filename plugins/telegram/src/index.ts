import path from "node:path";
import { definePlugin } from "@getfamiliar/shared";
import { buildCommands } from "./Commands.js";
import { startTelegramDaemon, stopTelegramDaemon, TELEGRAM_TOPIC } from "./TelegramDaemon.js";

/**
 * Telegram host-side plugin.
 *
 * Bridges a Telegram bot (via grammy long-polling) to the assistant's
 * chat pipeline:
 *
 * - **Inbound**: text messages from the authorized user become
 *   `chat:telegram` events with `isChat=true` and
 *   `preferredChatChannelId="telegram"`. Idempotency key is
 *   `telegram:<update_id>`.
 * - **Outbound**: a `ctx.chat.subscribe` on
 *   `{channelId: "telegram", role: "assistant"}` posts the agent's
 *   replies back to the authorized user via `bot.api.sendMessage`.
 *
 * The bot token is the secret `telegram/bot-token` (required);
 * `telegram.authorizedUserId` in `config.yml` is optional. With the
 * token only, the bot runs in "discovery mode" and replies to any sender
 * with their own numeric id, so the operator can put it into the config
 * without an out-of-band lookup.
 *
 * The plugin self-disables (no host impact) when no token is stored.
 */
export default definePlugin({
    id: "telegram",
    workspaceTemplate: path.join(import.meta.dirname, "..", "workspace-template"),
    host: {
        start: (ctx) => startTelegramDaemon(ctx),
        stop: () => stopTelegramDaemon(),
        secrets: ["telegram/*"],
        // The token lives in the secret store, which this synchronous hook
        // can't read; the topic is listed always (the bot only emits it
        // once a token is stored).
        getEmittedEvents: () => [
            { topic: TELEGRAM_TOPIC, description: "The user sent a message to the bot." },
        ],
        commands: (ctx) => buildCommands(ctx),
    },
});
