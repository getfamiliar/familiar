import { type ConfigService, formatRuntimeTime } from "@getfamiliar/shared";

/**
 * The user's timezone: `core.timezone`, else the host's own.
 *
 * @param config Config, read per use (a reload applies).
 * @returns IANA timezone.
 */
export function userTimezone(config: ConfigService): string {
    return config.getString("core.timezone", Intl.DateTimeFormat().resolvedOptions().timeZone);
}

/**
 * The line telling a model what time it is, so it neither guesses the
 * date nor deliberates about it (relative dates, "the newest", years on
 * a page).
 *
 * @param timezone IANA timezone of the user.
 * @param now The instant.
 * @returns E.g. `Current local time: Thursday, 2026-12-10T14:03:00 in timezone Europe/Berlin. …`
 */
export function currentTimeNote(timezone: string, now: Date = new Date()): string {
    return `Current local time: ${formatRuntimeTime(now, timezone)}. Resolve relative dates (today, yesterday, last month, next Friday) against it.`;
}
