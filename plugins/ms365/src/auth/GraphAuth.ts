import {
    type AccountInfo,
    type ICachePlugin,
    PublicClientApplication,
    type TokenCacheContext,
} from "@azure/msal-node";
import {
    type AppRegistration,
    authorityUrl,
    LOGIN_SCOPES,
    MAIL_CALENDAR_SCOPES,
} from "./AppRegistration.js";
import type { TokenCacheStorage } from "./TokenCacheStorage.js";

/**
 * Information about a logged-in account as seen by the plugin. Lifted
 * out of msal's `AccountInfo` so callers don't drag the SDK type
 * through their signatures.
 */
export interface AccountSummary {
    /** User Principal Name (e.g. `user@contoso.com`); names the login's token-cache secret. */
    readonly upn: string;
    /** Display name from the home tenant, when msal-node has one. */
    readonly displayName: string | null;
    /** Home tenant id of the account. */
    readonly tenantId: string | null;
}

/**
 * Per-UPN MSAL wrapper. Owns one `PublicClientApplication` against a
 * single token cache (the secret `ms365/token-cache/<upn>`, see
 * {@link TokenCacheStorage}).
 *
 * Two acquire paths:
 *
 * - {@link getAccessTokenSilent} — uses the cached refresh token. Throws
 *   when the cache is empty / the refresh token is dead. Daemons call
 *   this and treat the throw as "skip this login" (see the memory rule
 *   [[feedback_skip_broken_logins_over_exit]]).
 * - {@link loginByDeviceCode} — runs the device-code flow against the
 *   configured app, awaits user completion, writes the cache atomically.
 *   Only called from the CLI's `ms365 login` subcommand.
 *
 * The token cache is the source of truth: deleting it logs the user out
 * for that UPN. `LoginStore` lists the token-cache secrets to surface
 * available logins.
 */
export class GraphAuth {
    private readonly app: PublicClientApplication;
    private readonly cacheStorage: TokenCacheStorage;
    private readonly registration: AppRegistration;
    private cachedAccount: AccountInfo | null = null;

    /**
     * @param cacheStorage Where the serialized msal token cache lives.
     * @param registration The app registration.
     */
    constructor(cacheStorage: TokenCacheStorage, registration: AppRegistration) {
        this.cacheStorage = cacheStorage;
        this.registration = registration;
        this.app = new PublicClientApplication({
            auth: {
                clientId: registration.clientId,
                authority: authorityUrl(registration.tenantId),
            },
            cache: { cachePlugin: makeCachePlugin(cacheStorage) },
        });
    }

    /**
     * Acquire an access token using the cached refresh token. No user
     * interaction. Throws when no account is in the cache or when the
     * refresh token is expired / revoked.
     *
     * The first call also seeds {@link cachedAccount}; subsequent calls
     * reuse it, so we don't re-walk the cache for every poll iteration.
     *
     * @param scopes - Scopes to acquire; defaults to the mail + calendar set.
     */
    async getAccessTokenSilent(scopes: readonly string[] = MAIL_CALENDAR_SCOPES): Promise<string> {
        const account = await this.ensureAccount();
        const result = await this.app.acquireTokenSilent({
            account,
            scopes: [...scopes],
        });
        if (!result || result.accessToken.length === 0) {
            throw new Error(`acquireTokenSilent returned no access token for ${account.username}`);
        }
        return result.accessToken;
    }

    /**
     * Run the device-code flow, awaiting user completion. The
     * `deviceCodeCallback` argument is called once with the
     * "go to https://… and enter code XYZ" message — the CLI prints
     * it; a future web UI would render it differently. Writes the
     * cache atomically via the configured plugin once the user
     * completes the flow.
     */
    async loginByDeviceCode(
        deviceCodeCallback: (message: string) => void,
    ): Promise<AccountSummary> {
        const result = await this.app.acquireTokenByDeviceCode({
            scopes: [...LOGIN_SCOPES],
            deviceCodeCallback: (response) => deviceCodeCallback(response.message),
        });
        if (!result?.account) {
            throw new Error("device-code flow returned no account");
        }
        this.cachedAccount = result.account;
        return toSummary(result.account);
    }

    /**
     * Return the account summary for the cached login, or `null` when
     * the cache file has no usable account on it. Used by the CLI's
     * `status` command to surface "✓ user@org / ✗ user@org: <reason>"
     * without forcing a silent-acquire round trip.
     */
    async getAccount(): Promise<AccountSummary | null> {
        const account = await this.findAccount();
        return account ? toSummary(account) : null;
    }

    /** The backing token cache. */
    get tokenCache(): TokenCacheStorage {
        return this.cacheStorage;
    }

    /** The app registration in use (default or config-overridden). */
    get app_registration(): AppRegistration {
        return this.registration;
    }

    private async ensureAccount(): Promise<AccountInfo> {
        if (this.cachedAccount) {
            return this.cachedAccount;
        }
        const account = await this.findAccount();
        if (!account) {
            throw new Error(
                `no account in token cache (${this.cacheStorage.description}) — run \`familiar ms365 login\``,
            );
        }
        this.cachedAccount = account;
        return account;
    }

    private async findAccount(): Promise<AccountInfo | null> {
        const accounts = await this.app.getTokenCache().getAllAccounts();
        if (accounts.length === 0) {
            return null;
        }
        return accounts[0];
    }
}

/**
 * Build the msal-node cache plugin: load the serialized cache before
 * every access, write it back when msal changed it (login, token
 * refresh).
 *
 * @param storage Where the serialized cache lives.
 * @returns The cache plugin.
 */
function makeCachePlugin(storage: TokenCacheStorage): ICachePlugin {
    return {
        async beforeCacheAccess(ctx: TokenCacheContext): Promise<void> {
            const serialized = await storage.read();
            if (serialized !== undefined) {
                ctx.tokenCache.deserialize(serialized);
            }
        },
        async afterCacheAccess(ctx: TokenCacheContext): Promise<void> {
            if (!ctx.cacheHasChanged) {
                return;
            }
            await storage.write(ctx.tokenCache.serialize());
        },
    };
}

/**
 * Convert msal's `AccountInfo` into the plugin's public
 * {@link AccountSummary}. The UPN is folded to lowercase so every
 * downstream consumer (login-store keys, on-disk filenames, event
 * payload, rules-file lookups in the workspace) sees the same form —
 * SMTP folds the domain anyway and every mainstream provider folds
 * the local part too. Display name keeps its original casing because
 * it's prompt-text, not a key.
 */
function toSummary(account: AccountInfo): AccountSummary {
    return {
        upn: account.username.toLowerCase(),
        displayName: account.name ?? null,
        tenantId: account.tenantId ?? null,
    };
}
