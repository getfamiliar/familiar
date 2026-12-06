import type { ApprovalView, HostContext } from "@getfamiliar/shared";
import { type Bot, type Context, InlineKeyboard } from "grammy";
import {
    editWithMarkdownFallback,
    formatError,
    sendWithMarkdownFallback,
} from "./TelegramDaemon.js";

/** Callback data of the approval buttons: `approval:<id>:allow|deny`. */
const CALLBACK_PATTERN = /^approval:([a-z0-9]+):(allow|deny)$/;

/** Status line appended to a settled request. */
const STATUS_LINES: Readonly<Record<string, string>> = {
    allowed: "✅ Allowed",
    denied: "❌ Denied",
    expired: "⌛ Expired without a decision",
    superseded: "↪️ No longer valid (the request was replaced)",
    consumed: "✅ Allowed",
    pending: "⏳ Pending",
};

/**
 * Hook Telegram into the approval gate: approval requests are sent to the
 * authorized user with Allow / Deny buttons, a button click is recorded as
 * the decision, and a settled request is edited to show its outcome (the
 * buttons disappear). Replies to the request message are handled by the
 * host (the plugin passes `replyToMessageRef` on every chat event).
 *
 * @param ctx The plugin's host context.
 * @param bot The running bot.
 * @param chatId The authorized user's private chat.
 * @param channelId The Telegram chat channel id.
 * @param isAllowed The plugin's sender check (private chat, authorized user).
 */
export function registerTelegramApprovals(
    ctx: HostContext,
    bot: Bot,
    chatId: number,
    channelId: string,
    isAllowed: (gctx: Context) => Promise<boolean>,
): void {
    const log = (message: string) => ctx.logger.info(message);

    ctx.approvals.registerChannel(channelId, {
        send: async (view) => {
            const keyboard = new InlineKeyboard()
                .text("✅ Allow", `approval:${view.id}:allow`)
                .text("❌ Deny", `approval:${view.id}:deny`);
            const sent = await sendWithMarkdownFallback(bot, chatId, view.text, log, keyboard);
            return `${chatId}:${sent.message_id}`;
        },
        markResolved: async (messageRef, view) => {
            const [refChat, refMessage] = messageRef.split(":").map(Number);
            if (!Number.isInteger(refChat) || !Number.isInteger(refMessage)) {
                return;
            }
            await editWithMarkdownFallback(bot, refChat, refMessage, resolvedText(view), log);
        },
    });

    bot.callbackQuery(CALLBACK_PATTERN, async (gctx) => {
        if (!(await isAllowed(gctx))) {
            await gctx.answerCallbackQuery();
            return;
        }
        const match = CALLBACK_PATTERN.exec(gctx.callbackQuery.data);
        if (match === null) {
            await gctx.answerCallbackQuery();
            return;
        }
        try {
            const result = await ctx.approvals.decide({
                id: match[1],
                channelId,
                decision: match[2] === "allow" ? "allow" : "deny",
                decidedBy: `telegram:${gctx.from.id}`,
            });
            await gctx.answerCallbackQuery({ text: result.message });
        } catch (err) {
            ctx.logger.info(`telegram approval decision failed: ${formatError(err)}`);
            await gctx.answerCallbackQuery({ text: "The decision could not be recorded." });
        }
    });
}

/**
 * The request text with its outcome appended.
 *
 * @param view The settled approval.
 * @returns Markdown text for the edited message.
 */
function resolvedText(view: ApprovalView): string {
    const status = STATUS_LINES[view.status] ?? view.status;
    const by =
        view.decidedBy !== null && view.decidedBy !== "system" ? ` by ${view.decidedBy}` : "";
    const feedback = view.feedback ? `\nFeedback: ${view.feedback}` : "";
    return `${view.text}\n\n**${status}${by}**${feedback}`;
}
