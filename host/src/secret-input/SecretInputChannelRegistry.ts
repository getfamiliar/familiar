import type { SecretInputChannel } from "@getfamiliar/shared";

/** One registered channel with its owning plugin. */
interface ChannelEntry {
    readonly pluginId: string;
    readonly channel: SecretInputChannel;
}

/**
 * The chat plugins' secret inputs (`ctx.secretInput.registerChannel`),
 * keyed by chat channel id. Entries are dropped when their plugin
 * restarts. A channel without an entry can't take secret input.
 */
export class SecretInputChannelRegistry {
    private readonly channels = new Map<string, ChannelEntry>();

    /**
     * Register (or replace) the input of `channelId`.
     *
     * @param pluginId Registering plugin.
     * @param channelId Chat channel id.
     * @param channel How requests reach the user.
     */
    register(pluginId: string, channelId: string, channel: SecretInputChannel): void {
        this.channels.set(channelId, { pluginId, channel });
    }

    /**
     * @param channelId Chat channel id.
     * @returns The registered input, or `undefined`.
     */
    get(channelId: string): SecretInputChannel | undefined {
        return this.channels.get(channelId)?.channel;
    }

    /** @returns The ids of every channel that takes secret input, sorted. */
    listChannelIds(): string[] {
        return [...this.channels.keys()].sort();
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
    }
}
