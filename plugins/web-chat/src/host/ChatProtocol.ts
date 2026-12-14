/**
 * Wire format between the web-chat controller and its page. Types only:
 * the page imports them with `import type`, so nothing of the host side
 * ends up in the browser bundle.
 */

/** Channel id of the web chat (`events.preferred_chat_channel_id`). */
export const WEB_CHAT_CHANNEL = "web";

/** Topic of plain web chat messages (direct handler calls carry their own). */
export const WEB_CHAT_TOPIC = "chat:web";

/** Commands the page handles itself (not sent to the server). */
export const WEB_CHAT_BUILTINS = ["/clear"] as const;

/** Largest total size of the files attached to one message. */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/** Most files attached to one message. */
export const MAX_UPLOAD_FILES = 20;

/** A file in a chat event's scratch folder. */
export interface ChatFileDto {
    readonly name: string;
    /** Size in bytes. */
    readonly size: number;
    /** Download URL (same origin, behind the web UI authentication). */
    readonly url: string;
    /** Whether the browser may show it inline as an image (thumbnail / preview). */
    readonly isImage: boolean;
    /** Whether the user attached it (shown at the user's message) or the assistant produced it (shown under the reply). */
    readonly isUpload: boolean;
}

/** One stored chat message. */
export interface ChatMessageDto {
    /** Message id (bigint as string); increases with insertion order. */
    readonly id: string;
    /** Event the message belongs to. */
    readonly eventId: string;
    readonly role: "user" | "assistant";
    readonly text: string;
    /** ISO timestamp. */
    readonly createdAt: string;
}

/** Lifecycle of one agentrun of a turn. */
export interface ChatRunDto {
    readonly id: string;
    readonly parentId: string | null;
    readonly topic: string;
    /** Resolved `<provider>/<model>`, once known. */
    readonly model: string | null;
    readonly state: "pending" | "running" | "waiting" | "done" | "failed";
    readonly error: string | null;
}

/** One tool call of a step (a `tool_call` proxy call shows its target). */
export interface ChatToolCallDto {
    readonly id: string;
    readonly name: string;
    /** Truncated JSON of the arguments. */
    readonly input: string;
    /** Truncated output or error text, once the step finished. */
    readonly output: string | null;
    readonly isError: boolean;
}

/** One finished model step of an agentrun. */
export interface ChatStepDto {
    readonly agentRunId: string;
    /** 1-based step number within the agentrun. */
    readonly stepNumber: number;
    readonly reasoning: string | null;
    readonly text: string | null;
    readonly tools: readonly ChatToolCallDto[];
}

/** A message the user sent from the web chat and its progress. */
export interface ChatTurnDto {
    readonly eventId: string;
    readonly state: "running" | "done" | "failed";
    readonly runs: readonly ChatRunDto[];
    readonly steps: readonly ChatStepDto[];
    /** Failure text when `state` is `failed`. */
    readonly error: string | null;
}

/** Answer of `GET /api/messages`. */
export interface ChatHistoryDto {
    /** Oldest first. */
    readonly messages: readonly ChatMessageDto[];
    /** Whether older messages exist (pass the first id as `before`). */
    readonly hasMore: boolean;
    /** Files of the events of these messages, by event id (events without files are left out). */
    readonly files: Readonly<Record<string, readonly ChatFileDto[]>>;
}

/** Answer of `GET /api/handlers`. */
export interface ChatHandlersDto {
    /** Slash paths of the direct-callable handlers (`/mail/draft`). */
    readonly handlers: readonly string[];
    /** Commands the page handles itself. */
    readonly builtins: readonly string[];
}

/** Answer of `POST /api/messages`. */
export type ChatSendResultDto = { readonly eventId: string } | { readonly error: string };

/** An approval request shown in the web chat (a tool call waiting for the user). */
export interface ChatApprovalDto {
    readonly id: string;
    /** `pending`, or the final status once decided / expired / superseded. */
    readonly status: string;
    readonly tool: string;
    /** Model-written summary, or null. */
    readonly summary: string | null;
    /** Every tool parameter with its full value. */
    readonly parameters: readonly { readonly name: string; readonly value: string }[];
    readonly originType: "chat" | "handler";
    readonly originTopic: string;
    /** ISO timestamps. */
    readonly createdAt: string;
    readonly expiresAt: string;
    readonly decidedBy: string | null;
    readonly feedback: string | null;
}

/** Body of `POST /api/approvals/:id`. */
export interface ChatApprovalDecisionDto {
    readonly decision: "allow" | "deny";
    readonly feedback?: string;
}

/**
 * A request of the assistant for a secret value (`ask_secret`). The value
 * the user enters goes to `POST /api/secret-requests/:id` and straight
 * into the secret store — never into the chat.
 */
export interface ChatSecretRequestDto {
    readonly id: string;
    /** `pending`, or the final status (`stored`, `cancelled`, `expired`, `superseded`). */
    readonly status: string;
    /** Secret store name the value is written to. */
    readonly secretName: string;
    readonly title: string;
    /** Markdown help, or null. */
    readonly description: string | null;
    /** JavaScript regular expression the whole value must match (`u` flag), or null. */
    readonly pattern: string | null;
    /** Whether an existing secret of that name is replaced. */
    readonly isOverwrite: boolean;
    /** A one-time value (e.g. a 2FA code) handed over once, never stored. */
    readonly isOneTime: boolean;
    /** ISO timestamps. */
    readonly createdAt: string;
    readonly expiresAt: string;
    readonly settledBy: string | null;
}

/** Body of `POST /api/secret-requests/:id`. */
export interface ChatSecretSubmitDto {
    readonly value: string;
}

/** Answer of `POST /api/secret-requests/:id` and `…/cancel`. */
export interface ChatSecretResultDto {
    readonly isAccepted: boolean;
    readonly message: string;
}

/** Server-sent events of `GET /api/events`. */
export type ChatServerEvent =
    /** First event of a stream: the turns in flight and the open approval and secret requests. */
    | {
          readonly type: "snapshot";
          readonly turns: readonly ChatTurnDto[];
          readonly approvals: readonly ChatApprovalDto[];
          readonly secretRequests: readonly ChatSecretRequestDto[];
      }
    /** An approval request was shown or settled (full state). */
    | { readonly type: "approval"; readonly approval: ChatApprovalDto }
    /** A secret request was shown or settled (full state). */
    | { readonly type: "secretRequest"; readonly secretRequest: ChatSecretRequestDto }
    /** A message was stored on the web channel (both roles). */
    | { readonly type: "message"; readonly message: ChatMessageDto }
    /** A turn changed (full state). */
    | { readonly type: "turn"; readonly turn: ChatTurnDto }
    /** The files of an event changed (after a reply or when its turn finished). */
    | { readonly type: "files"; readonly eventId: string; readonly files: readonly ChatFileDto[] };
