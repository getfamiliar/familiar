import type { AppRegistration } from "./AppRegistration.js";
import { type AccountSummary, GraphAuth } from "./GraphAuth.js";
import {
    SecretTokenCacheStorage,
    TOKEN_CACHE_SECRET_PREFIX,
    type TokenCacheSecrets,
} from "./TokenCacheStorage.js";

/**
 * Result of validating one login at boot. `auth` is the live
 * {@link GraphAuth} ready for daemon use when `ok` is `true`; `reason`
 * carries the silent-acquire error message when `ok` is `false`.
 */
export interface LoginValidation {
    readonly upn: string;
    readonly ok: boolean;
    readonly auth: GraphAuth;
    readonly account: AccountSummary | null;
    readonly reason: string | null;
}

/**
 * Registry of all currently-known Microsoft 365 logins.
 *
 * Source of truth is the secret store: one secret
 * `ms365/token-cache/<upn>` per logged-in account, written by msal-node's
 * cache plugin (see {@link GraphAuth}). The store lists those secrets,
 * lazily instantiates `GraphAuth` instances against each, and offers a
 * `validateAll()` pass that the daemon runs at boot to weed out logins
 * whose refresh token has died.
 *
 * Adding a login is just "write the token cache" — typically through
 * `GraphAuth.loginByDeviceCode()` from the `ms365 login` CLI command.
 * Removing a login means deleting the secret.
 */
export class LoginStore {
    private readonly secrets: TokenCacheSecrets;
    private readonly registration: AppRegistration;
    private auths: Map<string, GraphAuth> = new Map();

    /**
     * @param secrets The plugin's `ctx.secrets`.
     * @param registration The app registration.
     */
    constructor(secrets: TokenCacheSecrets, registration: AppRegistration) {
        this.secrets = secrets;
        this.registration = registration;
    }

    /**
     * List the token-cache secrets and (re)populate the in-memory map of
     * `upn → GraphAuth`. Idempotent — call any time the store may have
     * gone stale (e.g. after a CLI `login` from another process).
     */
    async refresh(): Promise<void> {
        const infos = await this.secrets.list(TOKEN_CACHE_SECRET_PREFIX);
        const next = new Map<string, GraphAuth>();
        for (const info of infos) {
            const upn = info.name.slice(TOKEN_CACHE_SECRET_PREFIX.length).toLowerCase();
            if (upn.length === 0 || upn.includes("/")) {
                continue;
            }
            const existing = this.auths.get(upn);
            next.set(upn, existing ?? this.authFor(upn));
        }
        this.auths = next;
    }

    /**
     * @param upn A login's UPN.
     * @returns A `GraphAuth` against that login's token-cache secret.
     */
    authFor(upn: string): GraphAuth {
        return new GraphAuth(new SecretTokenCacheStorage(this.secrets, upn), this.registration);
    }

    /**
     * Synchronous snapshot of known logins, in arbitrary stable order.
     * `refresh()` should have been called once before relying on this.
     */
    list(): readonly { upn: string; auth: GraphAuth }[] {
        return [...this.auths.entries()].map(([upn, auth]) => ({ upn, auth }));
    }

    /**
     * Lookup by UPN. Returns `undefined` when no login is cached for
     * that account. The supplied UPN is case-folded so callers
     * don't have to match the cached casing — `Alice@org.com` and
     * `alice@org.com` resolve to the same entry.
     */
    byUpn(upn: string): GraphAuth | undefined {
        return this.auths.get(upn.toLowerCase());
    }

    /**
     * Register a brand-new login. Called from the `ms365 login`
     * CLI after `GraphAuth.loginByDeviceCode()` stored the token cache.
     * Idempotent — re-registering the same UPN replaces the entry.
     */
    add(upn: string, auth: GraphAuth): void {
        this.auths.set(upn.toLowerCase(), auth);
    }

    /**
     * Delete the token cache of `upn` and forget the in-memory entry.
     * Case-folded lookup, mirroring {@link byUpn} / {@link add}.
     * Returns `true` if a login was removed, `false` if no login was
     * registered for that UPN.
     */
    async remove(upn: string): Promise<boolean> {
        const key = upn.toLowerCase();
        const auth = this.auths.get(key);
        if (!auth) {
            return false;
        }
        await auth.tokenCache.delete();
        this.auths.delete(key);
        return true;
    }

    /**
     * Probe every known login with a silent token acquire. Failures
     * are reported in the result — never thrown — so the daemon can
     * log and skip per the memory rule
     * [[feedback_skip_broken_logins_over_exit]].
     */
    async validateAll(): Promise<readonly LoginValidation[]> {
        const out: LoginValidation[] = [];
        for (const { upn, auth } of this.list()) {
            try {
                await auth.getAccessTokenSilent();
                const account = await auth.getAccount();
                out.push({ upn, auth, account, ok: true, reason: null });
            } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                out.push({ upn, auth, account: null, ok: false, reason });
            }
        }
        return out;
    }
}
