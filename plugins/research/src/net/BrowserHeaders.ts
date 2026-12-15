/**
 * Request headers of a current desktop Chrome on Windows, in the order
 * Chrome sends them. Sites compare the whole set (client hints, fetch
 * metadata) and its order with the User-Agent; a lone browser UA on a
 * bare request is a bot signal of its own.
 */

/** Chrome major version the headers claim. Bump with Chrome's releases. */
export const CHROME_MAJOR_VERSION = 143;

/** User-Agent of that Chrome. */
export const CHROME_USER_AGENT = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR_VERSION}.0.0.0 Safari/537.36`;

/** `Accept` of a top-level document navigation. */
const NAVIGATION_ACCEPT =
    "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7";

/** Encodings Chrome offers; `safeFetch` decodes all of them. */
const ACCEPT_ENCODING = "gzip, deflate, br, zstd";

/** Languages: English first, German second. */
const ACCEPT_LANGUAGE = "en-US,en;q=0.9,de;q=0.8";

/**
 * Where the simulated navigation comes from. `google` = a click on a
 * Google result: Google's referrer policy sends only its origin, so the
 * `Referer` is `https://www.google.com/` and the request is cross-site.
 */
export type NavigationOrigin =
    | { readonly kind: "none" }
    | { readonly kind: "google" }
    | { readonly kind: "same-origin"; readonly referer: string; readonly isFormPost: boolean };

/** Referer of a click on a Google result. */
export const GOOGLE_REFERER = "https://www.google.com/";

/**
 * Headers of a user-initiated top-level navigation (link click, typed
 * URL or form submit), in Chrome's order.
 *
 * @param origin Where the navigation comes from.
 * @returns Header name → value, insertion-ordered.
 */
export function navigationHeaders(origin: NavigationOrigin): Record<string, string> {
    const headers: Record<string, string> = {
        "sec-ch-ua": `"Google Chrome";v="${CHROME_MAJOR_VERSION}", "Chromium";v="${CHROME_MAJOR_VERSION}", "Not A(Brand";v="24"`,
        "sec-ch-ua-mobile": "?0",
        "sec-ch-ua-platform": '"Windows"',
    };
    if (origin.kind === "same-origin") {
        headers.origin = new URL(origin.referer).origin;
        if (origin.isFormPost) {
            headers["content-type"] = "application/x-www-form-urlencoded";
        }
    }
    headers["upgrade-insecure-requests"] = "1";
    headers["user-agent"] = CHROME_USER_AGENT;
    headers.accept = NAVIGATION_ACCEPT;
    headers["sec-fetch-site"] =
        origin.kind === "none" ? "none" : origin.kind === "google" ? "cross-site" : "same-origin";
    headers["sec-fetch-mode"] = "navigate";
    headers["sec-fetch-user"] = "?1";
    headers["sec-fetch-dest"] = "document";
    if (origin.kind === "google") {
        headers.referer = GOOGLE_REFERER;
    } else if (origin.kind === "same-origin") {
        headers.referer = origin.referer;
    }
    headers["accept-encoding"] = ACCEPT_ENCODING;
    headers["accept-language"] = ACCEPT_LANGUAGE;
    headers.priority = "u=0, i";
    return headers;
}
