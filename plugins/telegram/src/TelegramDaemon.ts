import {
    formatTranscribedVoiceMessage,
    transcribeAudio,
} from "@getfamiliar/plugin-transcribe-whisper";
import {
    type EmitHandle,
    EVENT_PRIORITY,
    type HostContext,
    SecretNotFoundError,
} from "@getfamiliar/shared";
import { Bot, type Context, GrammyError, HttpError, type InlineKeyboard } from "grammy";
import type { Message } from "grammy/types";
import telegramifyMarkdown from "telegramify-markdown";
import { registerTelegramApprovals } from "./TelegramApprovals.js";

/** Topic of the event emitted per incoming Telegram message. */
export const TELEGRAM_TOPIC = "chat:telegram";
const TELEGRAM_CHANNEL = "telegram";
const TELEGRAM_MESSAGE_LIMIT = 4096;
/**
 * How often to re-send the `typing` chat action while at least one
 * event is still settling. Telegram clears the indicator after about
 * 5 seconds, so we refresh slightly under that interval.
 */
const TYPING_REFRESH_MS = 4000;

/**
 * Pre-attempt delays (ms) for the voice download + transcription
 * retry loop. Length is also the attempt count. First entry is 0 so
 * the first attempt fires immediately; subsequent entries gate retries
 * after a transient failure (e.g. `fetch failed` against Telegram or
 * the Whisper backend).
 */
const VOICE_RETRY_DELAYS_MS = [0, 5_000, 10_000];

/**
 * Resolved telegram configuration. `authorizedUserId === null` means
 * the token is configured but the user id is not — the bot still runs
 * in "discovery mode" so it can disclose senders' numeric ids.
 */
export interface TelegramConfig {
    readonly token: string;
    readonly authorizedUserId: number | null;
}

/** Secret holding the bot token (from @BotFather). */
export const BOT_TOKEN_SECRET = "telegram/bot-token";

/** Former config key of the token; only checked to warn about a leftover. */
const LEGACY_BOT_TOKEN_KEY = "telegram.botToken";

/**
 * Read the plugin's configuration: the bot token from the secret store,
 * the authorized user id from `ctx.config`. Returns `null` when no token
 * is stored so the plugin self-disables rather than bringing the host
 * down.
 *
 * The user id is optional and tolerates malformed input by falling
 * back to discovery mode (`authorizedUserId: null`).
 *
 * @returns Config object, or `null` when the bot should not start.
 * @throws SecretsLockedError when the secret store is locked.
 */
export async function readTelegramConfig(ctx: HostContext): Promise<TelegramConfig | null> {
    if (ctx.config.getValue(LEGACY_BOT_TOKEN_KEY) !== undefined) {
        ctx.logger.warn(
            `telegram: ${LEGACY_BOT_TOKEN_KEY} in config/config.yml is ignored — store the token with "familiar secrets set ${BOT_TOKEN_SECRET}" and delete the key`,
        );
    }
    let token: string;
    try {
        token = (await ctx.secrets.get(BOT_TOKEN_SECRET)).reveal();
    } catch (error) {
        if (error instanceof SecretNotFoundError) {
            return null;
        }
        throw error;
    }
    if (token === "") {
        return null;
    }
    const userIdRaw = ctx.config.getNumber("telegram.authorizedUserId", null);
    const authorizedUserId =
        typeof userIdRaw === "number" && Number.isInteger(userIdRaw) && userIdRaw > 0
            ? userIdRaw
            : null;
    return { token, authorizedUserId };
}

/**
 * What a running daemon holds, so {@link stopTelegramDaemon} can release
 * it before a restart (config reload) or on shutdown.
 */
interface RunningTelegramDaemon {
    readonly bot: Bot;
    readonly typing: TypingTracker | undefined;
    unsubscribeChat: (() => Promise<void>) | undefined;
}

/** The live daemon; `undefined` while stopped or self-disabled. */
let running: RunningTelegramDaemon | undefined;

/**
 * Stop long-polling, drop the outbound chat subscription and the typing
 * ticker. Safe to call when the daemon never started.
 */
export async function stopTelegramDaemon(): Promise<void> {
    const daemon = running;
    running = undefined;
    if (daemon === undefined) {
        return;
    }
    daemon.typing?.dispose();
    await daemon.unsubscribeChat?.();
    await daemon.bot.stop();
}

/**
 * Start the Telegram bot daemon: validate config, register grammy
 * handlers, register the outbound chat subscription, and kick off
 * long-polling without awaiting it.
 *
 * Resolves once registration is complete (the polling loop runs in
 * the background) so the plugin host's `startDaemons` doesn't block
 * on a never-resolving promise. Errors during long-polling are caught
 * and logged; the host stays up regardless.
 *
 * Self-disables (returns early after a log line) when the secret
 * `telegram/bot-token` is not stored, so users without telegram
 * configured see no impact.
 */
export async function startTelegramDaemon(ctx: HostContext): Promise<void> {
    const config = await readTelegramConfig(ctx);
    if (!config) {
        ctx.logger.info(
            `telegram disabled: no bot token stored (familiar secrets set ${BOT_TOKEN_SECRET})`,
        );
        return;
    }
    const { token, authorizedUserId } = config;

    const bot = new Bot(token);

    // Fail fast on bad token. Don't crash the host — log and bail.
    let me: Awaited<ReturnType<typeof bot.api.getMe>>;
    try {
        me = await bot.api.getMe();
    } catch (err) {
        ctx.logger.info(`telegram disabled: getMe failed: ${formatError(err)}`);
        return;
    }

    if (authorizedUserId === null) {
        ctx.logger.info(
            `telegram running in discovery mode (no telegram.authorizedUserId set); message @${me.username} to learn your id`,
        );
    } else {
        ctx.logger.info(`telegram authorized user id: ${authorizedUserId}`);
    }

    // Built only when an authorized user is configured. In discovery
    // mode no events are emitted, so the typing indicator is unused.
    const em: EmitContext | undefined =
        authorizedUserId !== null
            ? {
                  ctx,
                  bot,
                  authorizedUserId,
                  typing: createTypingTracker(bot, authorizedUserId, (msg) => ctx.logger.info(msg)),
              }
            : undefined;

    if (authorizedUserId !== null) {
        registerTelegramApprovals(ctx, bot, authorizedUserId, TELEGRAM_CHANNEL, (gctx) =>
            isChatAllowed(gctx, authorizedUserId),
        );
    }

    bot.on("message:text", async (gctx) => {
        if (!(await isChatAllowed(gctx, authorizedUserId)) || em === undefined) {
            return;
        }
        void emitChatEvent(em, gctx, gctx.message.text);
    });

    bot.on("message:sticker", async (gctx) => {
        if (!(await isChatAllowed(gctx, authorizedUserId)) || em === undefined) {
            return;
        }
        const sticker = gctx.message.sticker;
        const emoji = sticker.emoji;
        if (emoji === undefined) {
            await gctx.reply(
                "I can't read this sticker — it has no associated emoji to fall back to.",
            );
            return;
        }
        void emitChatEvent(em, gctx, emoji, {
            sticker: {
                emoji,
                set_name: sticker.set_name,
                is_animated: sticker.is_animated,
                is_video: sticker.is_video,
            },
        });
    });

    bot.on("message:voice", async (gctx) => {
        if (!(await isChatAllowed(gctx, authorizedUserId)) || em === undefined) {
            return;
        }
        const voice = gctx.message.voice;
        let transcript: string | undefined;
        let lastError: unknown;
        for (let attempt = 0; attempt < VOICE_RETRY_DELAYS_MS.length; attempt++) {
            const delay = VOICE_RETRY_DELAYS_MS[attempt];
            if (delay > 0) {
                await new Promise((resolve) => setTimeout(resolve, delay));
            }
            try {
                const audio = await downloadTelegramFile(bot, token, voice.file_id);
                transcript = (await transcribeAudio(audio, "voice.ogg")).trim();
                break;
            } catch (err) {
                lastError = err;
                ctx.logger.info(
                    `telegram voice transcription attempt ${attempt + 1}/${VOICE_RETRY_DELAYS_MS.length} failed: ${formatError(err)}`,
                );
            }
        }
        if (transcript === undefined) {
            ctx.logger.info(`telegram voice transcription failed: ${formatError(lastError)}`);
            await gctx.reply(
                "Sorry, I couldn't transcribe your voice message — please try again or send text.",
            );
            return;
        }
        if (transcript.length === 0) {
            await gctx.reply("Your voice message transcribed to nothing — was it silent?");
            return;
        }
        void emitChatEvent(em, gctx, formatTranscribedVoiceMessage(transcript), {
            voice: {
                duration: voice.duration,
                file_id: voice.file_id,
                mime_type: voice.mime_type,
                transcript,
            },
        });
    });

    bot.on("message", async (gctx) => {
        if (!(await isChatAllowed(gctx, authorizedUserId))) {
            return;
        }
        await gctx.reply("Only text, sticker, and voice messages are supported right now.");
    });

    const daemon: RunningTelegramDaemon = { bot, typing: em?.typing, unsubscribeChat: undefined };
    running = daemon;

    daemon.unsubscribeChat = await ctx.chat.subscribe(
        { channelId: TELEGRAM_CHANNEL, role: "assistant" },
        async (m) => {
            if (authorizedUserId === null) {
                ctx.logger.info("dropping telegram assistant msg: no telegram.authorizedUserId");
                return true;
            }
            try {
                for (const chunk of splitForTelegram(m.textContent)) {
                    await sendWithMarkdownFallback(bot, authorizedUserId, chunk, (msg) =>
                        ctx.logger.info(msg),
                    );
                }
            } catch (err) {
                // Ack anyway: returning false would replay forever on
                // permanent failures (user blocked the bot, etc.).
                // Bounded retry is a future enhancement.
                ctx.logger.info(`telegram send failed: ${formatError(err)}`);
            }
            return true;
        },
    );

    // Don't await: bot.start() long-polls forever and only resolves on
    // bot.stop(). Errors propagate via the .catch below.
    bot.start({
        onStart: (info) => ctx.logger.info(`telegram online as @${info.username}`),
    }).catch((err) => {
        ctx.logger.info(`telegram poll loop crashed: ${formatError(err)}`);
    });
}

/**
 * Split `text` into chunks that fit Telegram's 4096-character per-
 * message limit. Prefers paragraph boundaries (`\n\n`), falls back to
 * single newlines, and finally hard-cuts mid-paragraph if a single
 * line is itself longer than the limit.
 *
 * Always returns at least one chunk. Empty/whitespace input returns
 * an array with one empty string — the caller decides whether to send
 * it.
 */
export function splitForTelegram(text: string): string[] {
    if (text.length <= TELEGRAM_MESSAGE_LIMIT) {
        return [text];
    }
    const chunks: string[] = [];
    let remaining = text;
    while (remaining.length > TELEGRAM_MESSAGE_LIMIT) {
        const slice = remaining.slice(0, TELEGRAM_MESSAGE_LIMIT);
        const breakAt = pickBreakpoint(slice);
        chunks.push(remaining.slice(0, breakAt).trimEnd());
        remaining = remaining.slice(breakAt).trimStart();
    }
    if (remaining.length > 0) {
        chunks.push(remaining);
    }
    return chunks;
}

/**
 * Convert ordinary Markdown (as the model writes it) into the strict
 * MarkdownV2 dialect Telegram's Bot API expects. `telegramify-markdown`
 * re-parses the input to an AST and re-stringifies it, so it produces
 * correctly-escaped, well-balanced output even when the source is
 * semi-correct (an unclosed `**bold`, a bare `.`, a stray `!`) — which
 * is exactly what an LLM tends to emit. The `"escape"` strategy turns
 * constructs Telegram can't render (e.g. tables) into escaped literal
 * text rather than breaking the message.
 *
 * `telegramify-markdown` 1.3.3 has a bug when it renders a Markdown *table*
 * (which MarkdownV2 can't express, so the "escape" strategy emits the cells as
 * escaped literal text): it escapes each cell's content once (`9-10` → `9\-10`)
 * and then escapes the resulting backslashes again, leaving the special chars
 * bare (`9\\-10` = literal backslash + unescaped `-`). Telegram then rejects the
 * message with `Character '-' is reserved and must be escaped`. We repair this
 * after conversion via {@link repairDoubleEscapedSpecials}.
 *
 * @param text Plain Markdown to convert.
 * @returns The equivalent Telegram MarkdownV2 string.
 */
export function renderTelegramMarkdownV2(text: string): string {
    return repairDoubleEscapedSpecials(telegramifyMarkdown(text, "escape"));
}

/** The 18 characters MarkdownV2 treats as reserved and requires escaping. */
const MARKDOWN_V2_SPECIALS = "_*[]()~`>#+-=|{}.!";

/** Matches a fenced code block or an inline code span — regions whose contents
 * MarkdownV2 takes verbatim, so we must never rewrite escapes inside them. */
const CODE_REGION = /```[\s\S]*?```|`[^`]*`/g;

/**
 * Collapse `\\<special>` (literal backslash followed by a *bare* reserved char)
 * down to `\<special>` (a correctly-escaped reserved char). This undoes the
 * telegramify-markdown table double-escape bug described in
 * {@link renderTelegramMarkdownV2}.
 *
 * Outside code, well-formed telegramify output never legitimately places a
 * literal backslash directly before a bare reserved char — every reserved char
 * is already escaped — so the only source of this pattern is the bug, making the
 * collapse safe. The transform is applied only to the non-code spans of the
 * input; code regions (where backslashes and dashes are intentional literals)
 * pass through untouched.
 *
 * @param text MarkdownV2 text produced by `telegramify-markdown`.
 * @returns The same text with double-escaped reserved chars repaired.
 */
function repairDoubleEscapedSpecials(text: string): string {
    const escapedSpecials = MARKDOWN_V2_SPECIALS.replace(/[\]\\^-]/g, "\\$&");
    const doubleEscaped = new RegExp(`\\\\\\\\([${escapedSpecials}])`, "g");
    const collapse = (segment: string): string => segment.replace(doubleEscaped, "\\$1");

    let result = "";
    let lastIndex = 0;
    for (const match of text.matchAll(CODE_REGION)) {
        result += collapse(text.slice(lastIndex, match.index)) + match[0];
        lastIndex = match.index + match[0].length;
    }
    return result + collapse(text.slice(lastIndex));
}

/**
 * Send `text` to `chatId` as MarkdownV2, converting it via
 * {@link renderTelegramMarkdownV2} first. If Telegram still rejects the
 * entity parse (a rare edge case now that conversion is deterministic),
 * log a warning and resend the original, unconverted `text` as plain
 * text so the message is always delivered.
 *
 * Other error classes (network, 401, blocked-by-user) are re-thrown so
 * the caller's broader `try/catch` handles them uniformly.
 *
 * @param bot The grammy bot whose API sends the message.
 * @param chatId Target Telegram chat id.
 * @param text The original Markdown text to deliver.
 * @param log Sink for the plain-text-fallback warning.
 * @param replyMarkup Optional inline keyboard sent with the message.
 * @returns The sent message (or its plain-text fallback).
 * @throws Re-throws any non-parse send error from the Telegram API.
 */
export async function sendWithMarkdownFallback(
    bot: Bot,
    chatId: number,
    text: string,
    log: (message: string) => void,
    replyMarkup?: InlineKeyboard,
): Promise<Message.TextMessage> {
    const markup = replyMarkup === undefined ? {} : { reply_markup: replyMarkup };
    try {
        return await bot.api.sendMessage(chatId, renderTelegramMarkdownV2(text), {
            parse_mode: "MarkdownV2",
            ...markup,
        });
    } catch (err) {
        if (!isMarkdownParseError(err)) {
            throw err;
        }
        log(`telegram MarkdownV2 parse failed; resending as plain text: ${formatError(err)}`);
        return bot.api.sendMessage(chatId, text, markup);
    }
}

/**
 * Replace the text of a sent message (and drop its inline keyboard),
 * MarkdownV2 first, plain text when Telegram rejects the entities.
 *
 * @param bot The grammy bot.
 * @param chatId Chat of the message.
 * @param messageId The message to edit.
 * @param text New Markdown text.
 * @param log Sink for the plain-text-fallback warning.
 * @throws Re-throws any non-parse error from the Telegram API.
 */
export async function editWithMarkdownFallback(
    bot: Bot,
    chatId: number,
    messageId: number,
    text: string,
    log: (message: string) => void,
): Promise<void> {
    try {
        await bot.api.editMessageText(chatId, messageId, renderTelegramMarkdownV2(text), {
            parse_mode: "MarkdownV2",
        });
    } catch (err) {
        if (!isMarkdownParseError(err)) {
            throw err;
        }
        log(`telegram MarkdownV2 parse failed; editing as plain text: ${formatError(err)}`);
        await bot.api.editMessageText(chatId, messageId, text);
    }
}

/**
 * Detect Telegram's "can't parse entities" 400 response, which is what
 * `sendMessage` returns when MarkdownV2 syntax is malformed. Distinct
 * from other 400s (e.g. "message is too long") which should propagate.
 *
 * @param err The error thrown by a `sendMessage` call.
 * @returns `true` if the error is a MarkdownV2 entity-parse failure.
 */
function isMarkdownParseError(err: unknown): boolean {
    return (
        err instanceof GrammyError &&
        err.error_code === 400 &&
        err.description.includes("can't parse entities")
    );
}

/**
 * Emission context bundling everything per-message-type handlers need
 * to insert a `chat:telegram` event AND drive the typing indicator
 * for the duration of the resulting agentrun. Built once at daemon
 * start (only when `authorizedUserId` is configured) and shared by
 * every handler.
 */
interface EmitContext {
    readonly ctx: HostContext;
    readonly bot: Bot;
    readonly authorizedUserId: number;
    readonly typing: TypingTracker;
}

/**
 * Tracks event ids whose agentruns are still in flight, and keeps a
 * Telegram `typing` chat action alive for as long as the set is
 * non-empty. Telegram's typing indicator auto-clears after ~5 s, so
 * a refresh interval keeps it visible across multi-second agent runs.
 */
interface TypingTracker {
    /**
     * Start (or extend) the typing indicator for `eventId`. Sends an
     * immediate `sendChatAction` ping so the user sees feedback before
     * the next refresh tick fires.
     */
    track(eventId: string): void;
    /**
     * Stop tracking `eventId`. The interval ticker stops issuing
     * `sendChatAction` calls once the in-flight set drains, and
     * Telegram clears the indicator a few seconds later.
     */
    untrack(eventId: string): void;
    /** Stop the refresh ticker (daemon stop). */
    dispose(): void;
}

/**
 * Build a {@link TypingTracker} bound to the given chat. The refresh
 * interval is started here and runs until {@link TypingTracker.dispose}; it
 * issues no API calls when the in-flight set is empty, so the cost
 * while idle is one timer tick every {@link TYPING_REFRESH_MS}.
 */
function createTypingTracker(
    bot: Bot,
    chatId: number,
    log: (message: string) => void,
): TypingTracker {
    const inFlight = new Set<string>();
    const ping = (): void => {
        bot.api.sendChatAction(chatId, "typing").catch((err) => {
            log(`telegram typing action failed: ${formatError(err)}`);
        });
    };
    const ticker = setInterval(() => {
        if (inFlight.size > 0) {
            ping();
        }
    }, TYPING_REFRESH_MS);
    return {
        dispose(): void {
            clearInterval(ticker);
            inFlight.clear();
        },
        track(eventId: string): void {
            inFlight.add(eventId);
            ping();
        },
        untrack(eventId: string): void {
            inFlight.delete(eventId);
        },
    };
}

/**
 * Emit a `chat:telegram` event for the given Telegram update and keep
 * the typing indicator alive until the resulting agentrun settles.
 *
 * Centralizes the boilerplate every per-message-type handler shares:
 * topic, channel, idempotency key derived from `update_id`, and the
 * standard `payload.telegram` envelope (`update_id`, `message_id`,
 * `from`). Per-type handlers pass the agent-visible `text` (which
 * becomes the event's `prompt` and is mirrored into `chatmessages`)
 * plus an optional `telegramExtras` map whose entries are merged into
 * `payload.telegram` (e.g. `{ sticker: { emoji, set_name, … } }`).
 *
 * Designed for fire-and-forget at the call site: callers `void` the
 * returned promise so grammy's polling loop isn't coupled to multi-
 * second agent runs. Tracking the event id in the typing tracker
 * happens internally — handlers don't need to thread that lifecycle.
 *
 * Callers must invoke this only after `isChatAllowed` has returned
 * `true` — that's what guarantees `gctx.message` and `gctx.from` are
 * present. The defensive guard inside is a TypeScript belt-and-braces.
 */
async function emitChatEvent(
    em: EmitContext,
    gctx: Context,
    text: string,
    telegramExtras?: Record<string, unknown>,
): Promise<void> {
    const message = gctx.message;
    const from = gctx.from;
    if (message === undefined || from === undefined) {
        return;
    }
    const updateId = gctx.update.update_id;

    let handle: EmitHandle;
    try {
        handle = await em.ctx.events.emit({
            topic: TELEGRAM_TOPIC,
            isChat: true,
            priority: EVENT_PRIORITY.CHAT,
            preferredChatChannelId: TELEGRAM_CHANNEL,
            idempotencyKey: `telegram:${updateId}`,
            prompt: text,
            // A reply to an approval request decides it (the host
            // intercepts the message before it becomes an event).
            replyToMessageRef:
                message.reply_to_message === undefined
                    ? undefined
                    : `${message.chat.id}:${message.reply_to_message.message_id}`,
            chatSender: `telegram:${from.id}`,
            // Reaches here only after isChatAllowed has cleared the
            // sender against the operator allowlist, so the resulting
            // agentrun tree may use privileged-only system tools.
            privileged: true,
            // Route agentrun failures through chatmessages so the
            // Telegram subscriber renders them to the user just like a
            // normal reply, instead of the failure vanishing into the
            // daemon log.
            outputChatOnFailure: true,
            payload: {
                telegram: {
                    update_id: updateId,
                    message_id: message.message_id,
                    from: { id: from.id, username: from.username },
                    ...telegramExtras,
                },
            },
        });
    } catch (err) {
        em.ctx.logger.info(`telegram emit failed (update ${updateId}): ${formatError(err)}`);
        return;
    }

    em.typing.track(handle.id);
    try {
        await handle.settled;
    } catch (err) {
        em.ctx.logger.info(`telegram event ${handle.id} failed: ${formatError(err)}`);
    } finally {
        em.typing.untrack(handle.id);
    }
}

/**
 * Decide whether a Telegram update should be processed by the
 * authorized-user pipeline. Centralizes the gate shared by every
 * `bot.on(...)` handler so each handler only declares what it does
 * with allowed messages.
 *
 * Outcomes:
 * - **Silently rejects** non-private chats and updates with no
 *   identifiable sender. No reply — those cases shouldn't reveal
 *   the bot's behavior to scanners or to group chats it was added to.
 * - **Replies and rejects** when the bot is configured but no
 *   `telegram.authorizedUserId` is set: tells the sender their
 *   numeric id so the operator can paste it into `config/config.yml`.
 * - **Replies and rejects** when the sender is not the authorized
 *   user.
 * - **Allows** when the sender matches `authorizedUserId`.
 *
 * @returns `true` when the handler should continue processing,
 *   `false` when it must early-return. Side-effecting replies are
 *   sent before `false` is returned, so callers don't need to.
 */
async function isChatAllowed(gctx: Context, authorizedUserId: number | null): Promise<boolean> {
    if (gctx.chat?.type !== "private") {
        return false;
    }
    const senderId = gctx.from?.id;
    if (senderId === undefined) {
        return false;
    }
    if (authorizedUserId === null) {
        await gctx.reply(
            `Not authorized. Your user id is ${senderId}. Set telegram.authorizedUserId: ${senderId} in config/config.yml and restart.`,
        );
        return false;
    }
    if (senderId !== authorizedUserId) {
        await gctx.reply(`Won't talk to you, user with id ${senderId}.`);
        return false;
    }
    return true;
}

/**
 * Resolve a Telegram `file_id` to its CDN URL via `getFile`, then
 * download the bytes into a Buffer. Used to fetch voice notes (and
 * any future audio/video/document) for in-process processing such
 * as transcription.
 *
 * Telegram's getFile-then-download dance is required because the
 * Bot API only hands out a `file_path` plus the implicit URL pattern
 * `https://api.telegram.org/file/bot<token>/<file_path>`. The token
 * embedded in the URL must be kept on the host — that's why this
 * helper lives in the plugin (which already has the token in scope)
 * rather than in `transcribe-whisper`.
 *
 * @throws If the `getFile` call fails, the file has no `file_path`
 *   (rare; happens for very large files), or the HTTP download
 *   returns a non-2xx status.
 */
async function downloadTelegramFile(bot: Bot, token: string, fileId: string): Promise<Buffer> {
    const file = await bot.api.getFile(fileId);
    if (!file.file_path) {
        throw new Error(`Telegram getFile returned no file_path for id ${fileId}`);
    }
    const url = `https://api.telegram.org/file/bot${token}/${file.file_path}`;
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(
            `Telegram file download failed: HTTP ${response.status} ${response.statusText}`,
        );
    }
    return Buffer.from(await response.arrayBuffer());
}

/**
 * Find a clean breakpoint inside `slice` (length ≤ limit). Tries
 * `\n\n`, then `\n`, then space; if none is reasonably late in the
 * slice (past 50 %), hard-cuts at the limit.
 */
function pickBreakpoint(slice: string): number {
    const minIndex = Math.floor(slice.length / 2);
    const candidates = ["\n\n", "\n", " "] as const;
    for (const sep of candidates) {
        const at = slice.lastIndexOf(sep);
        if (at >= minIndex) {
            return at + sep.length;
        }
    }
    return slice.length;
}

/**
 * Render an unknown thrown value as a short diagnostic string.
 * Surfaces grammy's structured error metadata (description, status)
 * when available so log lines are actionable.
 */
export function formatError(err: unknown): string {
    if (err instanceof GrammyError) {
        return `GrammyError ${err.error_code}: ${err.description}`;
    }
    if (err instanceof HttpError) {
        return `HttpError: ${err.message}`;
    }
    if (err instanceof Error) {
        return err.message;
    }
    return String(err);
}
