import type { EventRow } from "@getfamiliar/shared";

/** Where a question to the user (approval, secret input) goes. */
export interface UserChannelRoute {
    /** `chat`: the run answers a chat message and asks on that chat's channel; `handler`: anything else. */
    readonly originType: "chat" | "handler";
    /** Chat channel id, or `null` when no default channel is configured. */
    readonly channel: string | null;
}

/**
 * Route a question to the user: a chat run asks on its own channel
 * (unless that channel is redirected, e.g. voice), everything else on
 * `core.defaultChatChannel`. Shared by the approval gate and secret input.
 *
 * @param event The event of the asking run.
 * @param defaultChannel `core.defaultChatChannel`, or `null`.
 * @param isRedirected Whether a channel can't take questions itself.
 * @returns The route.
 */
export function resolveUserChannel(
    event: EventRow,
    defaultChannel: string | null,
    isRedirected: (channelId: string) => boolean,
): UserChannelRoute {
    const own = event.preferredChatChannelId;
    if (event.isChat && typeof own === "string" && own.length > 0 && !isRedirected(own)) {
        return { originType: "chat", channel: own };
    }
    return { originType: "handler", channel: defaultChannel };
}
