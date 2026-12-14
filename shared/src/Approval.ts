/**
 * Types of the approval gate: the host holds a tool call of an
 * `approval`-level tool until the user allowed or denied it (see
 * `host/src/approvals/`). Plugins take part through `ctx.approvals`:
 * chat plugins register an {@link ApprovalChannel} that delivers the
 * request with buttons and marks it resolved afterwards, and pass
 * button clicks back through {@link ApprovalsApi.decide}; the web UI
 * lists the open approvals.
 *
 * The agent never sees an approval: its tool call simply blocks until
 * the decision and then returns the real result or the denial.
 */

/**
 * NOTIFY channel fired when an approval leaves `pending`. Payload
 * `<agentrunId>:<toolCallId>` of the run that waits for it (nothing when
 * no run waits). The container's scheduler wakes the parked run on it;
 * the payload carries no decision, the run fetches its result from the
 * host.
 */
export const APPROVALS_DECIDED_CHANNEL = "approvals_decided";

/**
 * Lifecycle of one approval.
 *
 * - `pending` — waits for the user's decision.
 * - `allowed` — the user allowed it; the next call with the same hash runs.
 * - `denied` — the user denied it (or delivery failed).
 * - `expired` — nobody decided within `approval.ttl`.
 * - `superseded` — a replayed run made a different call; no run waits for it any more.
 * - `consumed` — the allowed call ran; a further identical call needs a new approval.
 */
export type ApprovalStatus =
    | "pending"
    | "allowed"
    | "denied"
    | "expired"
    | "superseded"
    | "consumed";

/** Every {@link ApprovalStatus}, for validation and the SQL CHECK. */
export const APPROVAL_STATUSES: readonly ApprovalStatus[] = [
    "pending",
    "allowed",
    "denied",
    "expired",
    "superseded",
    "consumed",
];

/** Where the approved tool call came from: a chat run or an event handler run. */
export type ApprovalOriginType = "chat" | "handler";

/** A decision a user can make. */
export type ApprovalDecision = "allow" | "deny";

/** One tool parameter as shown to the user. */
export interface ApprovalParameter {
    /** Parameter name. */
    readonly name: string;
    /** Full value; strings verbatim, everything else as JSON. */
    readonly value: string;
}

/** An approval as plugins and the web UI see it. */
export interface ApprovalView {
    /** Short id, also used in `/approve <id> allow|deny`. */
    readonly id: string;
    readonly status: ApprovalStatus;
    /** Agent-facing tool key, e.g. `mail_send_new`. */
    readonly tool: string;
    readonly originType: ApprovalOriginType;
    /** Topic of the event the run belongs to, e.g. `mail:new:ms365` or `chat:telegram`. */
    readonly originTopic: string;
    /** Event id the run belongs to. */
    readonly originEventId: string;
    /** Model-written summary, `null` when the summary run failed or is still running. */
    readonly summary: string | null;
    /** Every tool parameter with its full value. */
    readonly parameters: readonly ApprovalParameter[];
    /**
     * The request as markdown for a chat message (summary, parameters
     * cut to 200 characters, tool, origin, expiry, id), at most 3,500
     * characters.
     */
    readonly text: string;
    /** Chat channel the request went to. */
    readonly channel: string | null;
    /** UTC ISO-8601 instants. */
    readonly createdAt: string;
    readonly expiresAt: string;
    readonly decidedAt: string | null;
    /** Who decided (`telegram:<user>`, `web:<login>`, `system`), `null` while pending. */
    readonly decidedBy: string | null;
    /** The user's feedback text on a denial, or the reason of a system denial. */
    readonly feedback: string | null;
}

/**
 * A chat channel's way to show approval requests. Registered per
 * channel id by the plugin owning the channel. Channels without one get
 * the request as a plain assistant chat message and accept answers by
 * reply text or `/approve`.
 */
export interface ApprovalChannel {
    /**
     * Deliver the request (`view.text`, ideally with allow / deny
     * buttons).
     *
     * @param view The pending approval.
     * @returns A channel-specific reference to the sent message (matched
     *   against `NewEvent.replyToMessageRef` and handed to
     *   {@link markResolved}), or `null` when the channel keeps none.
     * @throws When the request could not be delivered; the approval is
     *   then denied.
     */
    send(view: ApprovalView): Promise<string | null>;
    /**
     * Mark a delivered request as settled (decided, expired, superseded),
     * e.g. by editing the message and removing its buttons. Best effort:
     * a failure is logged.
     *
     * @param messageRef The reference {@link send} returned.
     * @param view The approval in its final state.
     */
    markResolved(messageRef: string, view: ApprovalView): Promise<void>;
}

/** Input of {@link ApprovalsApi.decide}. */
export interface ApprovalDecisionRequest {
    /** Approval id; alternatively {@link messageRef}. */
    readonly id?: string;
    /** Reference of the request message the user reacted to (button, reply). */
    readonly messageRef?: string;
    /** Channel the decision arrived on. */
    readonly channelId: string;
    readonly decision: ApprovalDecision;
    /** Optional text of the user, handed to the agent on a denial. */
    readonly feedback?: string;
    /** Authenticated identity of the owner, e.g. `telegram:12345` or `web:alice`. */
    readonly decidedBy: string;
}

/** Outcome of {@link ApprovalsApi.decide}. */
export interface ApprovalDecisionResult {
    /** Whether the decision was recorded. */
    readonly isRecorded: boolean;
    /** Short text for the user (e.g. "Approval abc123 is no longer open."). */
    readonly message: string;
    /** The approval after the decision, when it exists. */
    readonly view?: ApprovalView;
}

/** `ctx.approvals`: a plugin's part in the approval gate. */
export interface ApprovalsApi {
    /**
     * Register how approval requests reach the user on `channelId`. One
     * channel per id; registering again replaces it. Dropped on plugin
     * restart. Call from `prepare()` or `start()`.
     */
    registerChannel(channelId: string, channel: ApprovalChannel): void;
    /**
     * Declare that `channelId` can't take decisions (e.g. a voice call):
     * approvals of its chats go to `core.defaultChatChannel` instead and
     * must be answered there explicitly (button, reply, `/approve`).
     * Dropped on plugin restart.
     */
    redirectChannel(channelId: string): void;
    /**
     * Record a decision the user made through the plugin's channel
     * (button, reply). Only call it for authenticated owner identities.
     */
    decide(request: ApprovalDecisionRequest): Promise<ApprovalDecisionResult>;
    /** Every pending approval, oldest first. */
    listPending(): Promise<readonly ApprovalView[]>;
    /**
     * Ask the user to allow something the plugin is about to do (not a
     * tool call: e.g. a browser automation step the user marked "ask me").
     * Goes through the same table, routing, channels and web UI page as
     * tool approvals; the plugin supplies the summary. Routed like a tool
     * approval of the origin event (a chat event asks on its channel,
     * anything else on `core.defaultChatChannel`); expires after
     * `approval.ttl`. Daemon only.
     *
     * @returns The decision; `unavailable` when no channel can ask or
     *   `approval.maxPending` is reached.
     */
    request(request: PluginApprovalRequest): Promise<PluginApprovalOutcome>;
}

/** Input of {@link ApprovalsApi.request}. */
export interface PluginApprovalRequest {
    /** Event the action belongs to (routing, audit). */
    readonly originEventId: string;
    /** Agentrun waiting for the action, if any (audit). */
    readonly agentrunId?: string;
    /** Short name of the action, shown where tool names appear ("Submit the order"). */
    readonly title: string;
    /** Two or three sentences for the user: what will happen and why. */
    readonly summary: string;
    /** Parameters shown with the request (no secrets). */
    readonly details: Record<string, unknown>;
    /** Abort waiting; the request is withdrawn. */
    readonly signal?: AbortSignal;
}

/** Outcome of {@link ApprovalsApi.request}. */
export type PluginApprovalOutcome =
    | { readonly allowed: true }
    | {
          readonly allowed: false;
          readonly reason: "denied" | "expired" | "withdrawn" | "unavailable";
          /** The user's text on a denial, or why it was unavailable. */
          readonly feedback?: string;
      };
