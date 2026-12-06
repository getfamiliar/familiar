import type { ApprovalChannel } from "@getfamiliar/shared";

/** One registered channel with its owning plugin. */
interface ChannelEntry {
    readonly pluginId: string;
    readonly channel: ApprovalChannel;
}

/**
 * The plugins' approval channels (`ctx.approvals.registerChannel`) and
 * redirected channels (`ctx.approvals.redirectChannel`), keyed by chat
 * channel id. Entries are dropped when their plugin restarts.
 */
export class ApprovalChannelRegistry {
    private readonly channels = new Map<string, ChannelEntry>();
    private readonly redirects = new Map<string, string>();

    /**
     * Register (or replace) the channel for `channelId`.
     *
     * @param pluginId Registering plugin.
     * @param channelId Chat channel id.
     * @param channel How requests reach the user.
     */
    register(pluginId: string, channelId: string, channel: ApprovalChannel): void {
        this.channels.set(channelId, { pluginId, channel });
    }

    /**
     * Mark `channelId` as unable to take decisions: approvals of its chats
     * go to `core.defaultChatChannel` like those of handler runs.
     *
     * @param pluginId Registering plugin.
     * @param channelId Chat channel id.
     */
    redirect(pluginId: string, channelId: string): void {
        this.redirects.set(channelId, pluginId);
    }

    /**
     * @param channelId Chat channel id.
     * @returns The registered channel, or `undefined` (plain chat-message fallback).
     */
    get(channelId: string): ApprovalChannel | undefined {
        return this.channels.get(channelId)?.channel;
    }

    /**
     * @param channelId Chat channel id.
     * @returns Whether approvals of this channel's chats go to the default channel.
     */
    isRedirected(channelId: string): boolean {
        return this.redirects.has(channelId);
    }

    /**
     * Drop everything a plugin registered (plugin restart).
     *
     * @param pluginId The plugin.
     */
    unregisterPlugin(pluginId: string): void {
        for (const [channelId, entry] of this.channels) {
            if (entry.pluginId === pluginId) {
                this.channels.delete(channelId);
            }
        }
        for (const [channelId, owner] of this.redirects) {
            if (owner === pluginId) {
                this.redirects.delete(channelId);
            }
        }
    }
}
