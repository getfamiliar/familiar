/** Error answer of the controller. */
export class ApiError extends Error {
    constructor(
        message: string,
        readonly status: number,
    ) {
        super(message);
        this.name = "ApiError";
    }
}

/**
 * Call the plugin's controller (same origin, session cookie).
 *
 * @param url Absolute path below the plugin.
 * @param init Fetch options; a non-string body is sent as JSON.
 * @returns Parsed JSON.
 * @throws {ApiError} On a non-2xx answer (redirects to login on 401).
 */
export async function apiFetch<T>(
    url: string,
    init: { method?: string; body?: unknown } = {},
): Promise<T> {
    const response = await fetch(url, {
        method: init.method ?? "GET",
        credentials: "same-origin",
        headers: {
            accept: "application/json",
            ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    if (response.status === 401) {
        window.location.assign("/login");
        throw new ApiError("not signed in", 401);
    }
    const text = await response.text();
    const json = text ? (JSON.parse(text) as unknown) : null;
    if (!response.ok) {
        const message =
            (json as { error?: string } | null)?.error ??
            `${response.status} ${response.statusText}`;
        throw new ApiError(message, response.status);
    }
    return json as T;
}

/**
 * Human-readable byte size.
 *
 * @param bytes Size.
 * @returns e.g. "1.2 MB".
 */
export function formatBytes(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(1)} KB`;
    }
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * Short local date-time.
 *
 * @param iso ISO time.
 * @returns Formatted.
 */
export function formatTime(iso: string | null | undefined): string {
    if (!iso) {
        return "";
    }
    return new Date(iso).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
}
