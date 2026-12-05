import { type PluginSecrets, SecretNotFoundError } from "@getfamiliar/shared";

/** Secret-store prefix of the msal token caches, one secret per login. */
export const TOKEN_CACHE_SECRET_PREFIX = "ms365/token-cache/";

/**
 * @param upn Lower-cased User Principal Name.
 * @returns The secret holding that login's msal token cache.
 */
export function tokenCacheSecretName(upn: string): string {
    return `${TOKEN_CACHE_SECRET_PREFIX}${upn.toLowerCase()}`;
}

/** The part of `ctx.secrets` the token caches need. */
export type TokenCacheSecrets = Pick<PluginSecrets, "list" | "get" | "set" | "delete">;

/**
 * Where one login's serialized msal token cache lives. msal-node owns the
 * content (it holds the refresh token); the plugin only stores the opaque
 * string.
 */
export interface TokenCacheStorage {
    /** Human-readable location for messages (`secret ms365/token-cache/…`). */
    readonly description: string;
    /** @returns The serialized cache, or `undefined` when there is none yet. */
    read(): Promise<string | undefined>;
    /** Replace the serialized cache. */
    write(serialized: string): Promise<void>;
    /** Remove the cache (log out). No-op when there is none. */
    delete(): Promise<void>;
}

/** A login's token cache in the secret store (`ms365/token-cache/<upn>`). */
export class SecretTokenCacheStorage implements TokenCacheStorage {
    readonly description: string;
    private readonly secrets: TokenCacheSecrets;
    private readonly name: string;

    /**
     * @param secrets The plugin's `ctx.secrets`.
     * @param upn The login's UPN.
     */
    constructor(secrets: TokenCacheSecrets, upn: string) {
        this.secrets = secrets;
        this.name = tokenCacheSecretName(upn);
        this.description = `secret ${this.name}`;
    }

    async read(): Promise<string | undefined> {
        try {
            return (await this.secrets.get(this.name)).reveal();
        } catch (error) {
            if (error instanceof SecretNotFoundError) {
                return undefined;
            }
            throw error;
        }
    }

    async write(serialized: string): Promise<void> {
        await this.secrets.set(this.name, serialized, { label: "Microsoft 365 token cache" });
    }

    async delete(): Promise<void> {
        await this.secrets.delete(this.name);
    }
}

/**
 * A token cache held only in RAM — used during the device-code login,
 * before the account's UPN (and so its secret name) is known.
 */
export class MemoryTokenCacheStorage implements TokenCacheStorage {
    readonly description = "memory (login in progress)";
    private serialized: string | undefined;

    async read(): Promise<string | undefined> {
        return this.serialized;
    }

    async write(serialized: string): Promise<void> {
        this.serialized = serialized;
    }

    async delete(): Promise<void> {
        this.serialized = undefined;
    }
}
