/**
 * Types of secret input: the core tool `ask_secret` asks the user to
 * type a secret into the chat UI. The chat plugin of the run's channel
 * takes the value in a platform-specific way and hands it to the host
 * through {@link SecretInputApi.submit}; the host writes it into the
 * secret store. The value never reaches the agent, the chat history or
 * the event log — the agent only learns that the secret was stored.
 *
 * Only channels the familiar host serves itself (web chat, cli-chat) may
 * register: a third-party messenger (Telegram, WhatsApp, …) would keep
 * the value on its servers.
 */

/** NOTIFY channel fired on every insert / status change of a request. Payload `<channel>:<id>`. */
export const SECRET_INPUT_CHANGED_CHANNEL = "secret_input_changed";

/**
 * Lifecycle of one request.
 *
 * - `pending` — waits for the user's input.
 * - `stored` — the value was written to the secret store.
 * - `cancelled` — the user (or a failed delivery) cancelled it.
 * - `expired` — nobody answered within `approval.ttl`.
 * - `superseded` — a replayed run asked again; nobody waits for it any more.
 */
export type SecretInputStatus = "pending" | "stored" | "cancelled" | "expired" | "superseded";

/** Every {@link SecretInputStatus}, for validation and the SQL CHECK. */
export const SECRET_INPUT_STATUSES: readonly SecretInputStatus[] = [
    "pending",
    "stored",
    "cancelled",
    "expired",
    "superseded",
];

/** Longest value accepted, in UTF-8 bytes. */
export const SECRET_INPUT_MAX_VALUE_BYTES = 16 * 1024;

/** Longest `pattern` accepted, in characters. */
export const SECRET_INPUT_MAX_PATTERN_CHARS = 500;

/** One request as chat plugins see it. Never carries a value. */
export interface SecretInputView {
    readonly id: string;
    /** Secret store name the value is written to, e.g. `mcp/github/GITHUB_TOKEN`. */
    readonly secretName: string;
    /** What the user enters (required, short). */
    readonly title: string;
    /** Optional markdown explanation (where to find the value, …). */
    readonly description: string | null;
    /**
     * Optional regular expression (JavaScript syntax, `u` flag) the whole
     * value must match. Plugins may check it early; the host checks it
     * again on submit.
     */
    readonly pattern: string | null;
    /** Whether a secret of that name already exists and is replaced. */
    readonly isOverwrite: boolean;
    /**
     * A one-time value (e.g. a 2FA code) for a plugin: handed over once,
     * never stored. `secretName` then only labels the request.
     */
    readonly isOneTime: boolean;
    /** Chat channel id the request was routed to. */
    readonly channel: string;
    readonly status: SecretInputStatus;
    /** UTC ISO-8601 creation instant. */
    readonly createdAt: string;
    /** UTC ISO-8601 deadline. */
    readonly expiresAt: string;
    /** Who settled it (`web:<login>`, `cli`, `system`), once settled. */
    readonly settledBy: string | null;
}

/** How requests reach the user on one chat channel (registered by its chat plugin). */
export interface SecretInputChannel {
    /**
     * Show a new request (or one still open after a restart) to the user.
     * Throwing cancels the request and the tool reports the error.
     *
     * @param view The request.
     * @returns A channel-specific message reference, or `null`.
     */
    show(view: SecretInputView): Promise<string | null>;
    /**
     * The request was settled (stored, cancelled, expired, superseded):
     * take the input away.
     *
     * @param messageRef The reference {@link show} returned (may be `null`).
     * @param view The settled request.
     */
    close(messageRef: string | null, view: SecretInputView): Promise<void>;
}

/** Input to {@link SecretInputApi.submit}. */
export interface SecretInputSubmission {
    readonly id: string;
    /** Channel the value was entered on; must be the request's channel. */
    readonly channelId: string;
    /** The secret value, exactly as entered. */
    readonly value: string;
    /** Who entered it, e.g. `web:<login>` or `cli`. */
    readonly submittedBy: string;
}

/** Input to {@link SecretInputApi.cancel}. */
export interface SecretInputCancellation {
    readonly id: string;
    readonly channelId: string;
    readonly cancelledBy: string;
}

/** Outcome of a submit or cancel. */
export interface SecretInputResult {
    /**
     * Whether the host took it. `false` on a value that doesn't match the
     * pattern (the request stays open, ask again) or a request that is no
     * longer pending.
     */
    readonly isAccepted: boolean;
    /** User-facing explanation; never contains the value. */
    readonly message: string;
}

/** `ctx.secretInput`: the chat plugins' side of secret input. */
export interface SecretInputApi {
    /**
     * Register (or replace) the input of a chat channel. Only in the
     * daemon (a no-op in one-shot CLI processes); dropped on plugin
     * restart. Channels without a registration can't take secret input —
     * `ask_secret` refuses for them. Never register a third-party
     * messenger channel.
     *
     * @param channelId Chat channel id.
     * @param channel How requests reach the user.
     */
    registerChannel(channelId: string, channel: SecretInputChannel): void;
    /**
     * @param channelId Chat channel id.
     * @returns The open requests of that channel, oldest first.
     */
    listPending(channelId: string): Promise<readonly SecretInputView[]>;
    /**
     * Watch the requests of a channel through the database, so it works
     * in a separate CLI process as well. `onChange` gets every inserted or
     * changed request.
     *
     * @param channelId Chat channel id.
     * @param onChange Called with the current view of the request.
     * @returns Unsubscribe.
     */
    subscribe(channelId: string, onChange: (view: SecretInputView) => void): Promise<() => void>;
    /**
     * Hand over the value the user entered. Never log it, never store it
     * anywhere else.
     */
    submit(submission: SecretInputSubmission): Promise<SecretInputResult>;
    /** The user declined to enter the value. */
    cancel(cancellation: SecretInputCancellation): Promise<SecretInputResult>;
    /**
     * Ask the user for a one-time value (a 2FA code) through the same
     * protected inputs as secrets (web chat, cli-chat — never messengers),
     * routed like approvals: a chat-origin event asks on its channel,
     * anything else on `core.defaultChatChannel`. The value is handed to
     * the caller only and never stored or logged. Daemon only.
     *
     * @returns The value, or `null` when the user cancelled, it expired
     *   (`approval.ttl`) or `signal` aborted.
     * @throws {Error} When no channel can take the input.
     */
    requestValue(request: OneTimeValueRequest): Promise<string | null>;
}

/** Input of {@link SecretInputApi.requestValue}. */
export interface OneTimeValueRequest {
    /** Event the value belongs to (routing and audit). */
    readonly originEventId: string;
    /** Agentrun waiting for it, if any. */
    readonly agentrunId?: string;
    /** What to enter, e.g. "SMS code from your bank". */
    readonly title: string;
    /** Optional markdown explanation. */
    readonly description?: string;
    /** Optional whole-value regex the entry must match. */
    readonly pattern?: string;
    /** Abort waiting (the request is cancelled). */
    readonly signal?: AbortSignal;
}

/**
 * Check `value` against a request's pattern (whole-value match, `u`
 * flag). A pattern that doesn't compile matches nothing.
 *
 * @param pattern The request's pattern, or `null` (anything matches).
 * @param value The entered value.
 * @returns Whether the value is acceptable.
 */
export function isSecretInputMatch(pattern: string | null, value: string): boolean {
    if (pattern === null || pattern.length === 0) {
        return true;
    }
    try {
        return new RegExp(`^(?:${pattern})$`, "u").test(value);
    } catch {
        return false;
    }
}
