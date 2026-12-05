import type { SecretProvider } from "@getfamiliar/shared";

/**
 * Maps provider id → {@link SecretProvider}. The built-in provider is
 * registered by the host; plugins add external ones (1Password,
 * Bitwarden) through `ctx.secrets.registerProvider`. Exactly one is
 * active — the broker resolves `secrets.provider` through this registry.
 */
export class SecretProviderRegistry {
    private readonly providers = new Map<
        string,
        { readonly provider: SecretProvider; readonly pluginId: string | null }
    >();

    /**
     * Register the host's own provider.
     *
     * @throws Error on a duplicate id.
     */
    registerHostProvider(provider: SecretProvider): void {
        this.add(provider, null);
    }

    /**
     * Register a plugin's provider. Each plugin may register at most one.
     *
     * @throws Error on a duplicate id or a second provider of the same plugin.
     */
    registerPluginProvider(pluginId: string, provider: SecretProvider): void {
        for (const entry of this.providers.values()) {
            if (entry.pluginId === pluginId) {
                throw new Error(
                    `plugin "${pluginId}" already registered a secret provider ("${entry.provider.id}").`,
                );
            }
        }
        this.add(provider, pluginId);
    }

    /** Drop the provider `pluginId` registered (plugin restart). No-op when none. */
    unregisterPlugin(pluginId: string): void {
        for (const [id, entry] of this.providers) {
            if (entry.pluginId === pluginId) {
                this.providers.delete(id);
            }
        }
    }

    /** @returns The provider with this id, or `undefined`. */
    byId(id: string): SecretProvider | undefined {
        return this.providers.get(id)?.provider;
    }

    /** @returns The registered provider ids. */
    ids(): readonly string[] {
        return [...this.providers.keys()];
    }

    /** @throws Error on a duplicate id. */
    private add(provider: SecretProvider, pluginId: string | null): void {
        if (this.providers.has(provider.id)) {
            throw new Error(`a secret provider with id "${provider.id}" is already registered.`);
        }
        this.providers.set(provider.id, { provider, pluginId });
    }
}
