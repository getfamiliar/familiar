import { toCookieParam } from "../run/Driver.js";
import type { RawCdp } from "../runtime/RawCdp.js";
import type { CookieKey } from "../web/Protocol.js";

/**
 * Lifetime given to a session cookie the user keeps: Chromium caps every
 * cookie's expiry at 400 days, so a longer one would be cut to this anyway.
 */
export const PERSISTED_COOKIE_LIFETIME_SECONDS = 400 * 24 * 60 * 60;

/** A cookie as `Storage.getCookies` returns it. */
export type BrowserCookie = Record<string, unknown>;

/**
 * Whether a cookie lives only until the browser quits (no expiry).
 *
 * @param cookie Cookie read from the browser.
 * @returns True for a session cookie.
 */
export function isSessionCookie(cookie: BrowserCookie): boolean {
    return cookie.session === true;
}

/**
 * Domain, name and path of a cookie (never its value).
 *
 * @param cookie Cookie read from the browser.
 * @returns Its key.
 */
export function cookieKey(cookie: BrowserCookie): CookieKey {
    return {
        domain: String(cookie.domain ?? ""),
        name: String(cookie.name ?? ""),
        path: String(cookie.path ?? "/"),
    };
}

/**
 * Whether a cookie is the one a key names.
 *
 * @param cookie Cookie read from the browser.
 * @param key Key.
 * @returns True on a match of domain, name and path.
 */
function hasKey(cookie: BrowserCookie, key: CookieKey): boolean {
    const own = cookieKey(cookie);
    return own.domain === key.domain && own.name === key.name && own.path === key.path;
}

/**
 * The session cookies among the browser's cookies, sorted by domain and
 * name, for the user to choose from.
 *
 * @param cookies All cookies of the browser.
 * @returns Their keys.
 */
export function sessionCookieKeys(cookies: readonly BrowserCookie[]): CookieKey[] {
    return cookies
        .filter(isSessionCookie)
        .map(cookieKey)
        .sort((a, b) => a.domain.localeCompare(b.domain) || a.name.localeCompare(b.name));
}

/**
 * The chosen session cookies as persistent ones: same attributes, with an
 * expiry {@link PERSISTED_COOKIE_LIFETIME_SECONDS} from now. Keys that
 * name no session cookie (any more) are skipped.
 *
 * @param cookies All cookies of the browser.
 * @param keys The cookies the user chose.
 * @param nowSeconds Current time in seconds since the epoch.
 * @returns Parameters for `Storage.setCookies`.
 */
export function persistedCookieParams(
    cookies: readonly BrowserCookie[],
    keys: readonly CookieKey[],
    nowSeconds: number,
): Record<string, unknown>[] {
    return cookies
        .filter((cookie) => isSessionCookie(cookie) && keys.some((key) => hasKey(cookie, key)))
        .map((cookie) => ({
            ...toCookieParam(cookie),
            expires: nowSeconds + PERSISTED_COOKIE_LIFETIME_SECONDS,
        }));
}

/**
 * List the browser's session cookies.
 *
 * @param cdp Browser-level CDP client.
 * @returns Their keys.
 * @throws Error when CDP refuses.
 */
export async function listSessionCookies(cdp: RawCdp): Promise<CookieKey[]> {
    const { cookies } = await cdp.send<{ cookies: BrowserCookie[] }>("Storage.getCookies");
    return sessionCookieKeys(cookies);
}

/**
 * Turn the chosen session cookies into persistent ones, so they survive
 * the browser's restart with the kept profile (the next run).
 *
 * @param cdp Browser-level CDP client.
 * @param keys The cookies the user chose.
 * @returns The keys that were changed.
 * @throws Error when CDP refuses.
 */
export async function persistSessionCookies(
    cdp: RawCdp,
    keys: readonly CookieKey[],
): Promise<CookieKey[]> {
    if (keys.length === 0) {
        return [];
    }
    const { cookies } = await cdp.send<{ cookies: BrowserCookie[] }>("Storage.getCookies");
    const params = persistedCookieParams(cookies, keys, Math.floor(Date.now() / 1000));
    if (params.length > 0) {
        await cdp.send("Storage.setCookies", { cookies: params });
    }
    return params.map(cookieKey);
}
