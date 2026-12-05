import type { HostContext } from "@getfamiliar/shared";
import { setActiveLogins } from "./auth/ActiveLogins.js";
import type { GraphAuth } from "./auth/GraphAuth.js";
import { warnAboutLegacyTokenFiles } from "./auth/LegacyTokenFiles.js";
import { LoginStore } from "./auth/LoginStore.js";
import {
    readMs365AuthConfig,
    readMs365CalendarConfig,
    readMs365MailConfig,
    resolveAppRegistration,
} from "./Config.js";
import { CalendarPoller } from "./calendar/CalendarPoller.js";
import { Ms365CalendarProvider } from "./calendar/Ms365CalendarProvider.js";
import { buildMailboxMap } from "./mail/MailboxMap.js";
import { MailPoller } from "./mail/MailPoller.js";
import { Ms365MailProvider } from "./mail/Ms365MailProvider.js";
import { startPollLoop } from "./PollLoop.js";

/**
 * Cancel functions of everything {@link startMs365Daemon} left running
 * (poll loops, the calendar refresh cron). Drained by {@link stopMs365Daemon}.
 */
const stopActions: (() => void)[] = [];

/**
 * Stop the poll loops and the calendar refresh cron so the plugin can be
 * restarted (config reload) or the daemon can shut down. A poll already
 * in flight finishes but schedules no follow-up. The mail / calendar
 * providers are unregistered by the host.
 */
export function stopMs365Daemon(): void {
    for (const stop of stopActions.splice(0)) {
        stop();
    }
}

/**
 * Boot the Microsoft 365 plugin: load logins, hand the live store to
 * the tools registry, prepare the mail poller, and start its poll
 * loop. Daemon stays up even when nothing is logged in — the user
 * runs `familiar ms365 login` to add an account, then restarts (or
 * reloads the config, which restarts this plugin when `ms365.*` changed).
 *
 * Calendar support lands as a sibling block here once the calendar
 * subdirectory exists. Auth is shared.
 */
export async function startMs365Daemon(ctx: HostContext): Promise<void> {
    const auth = readMs365AuthConfig(ctx);
    const mail = readMs365MailConfig(ctx);
    const calendar = readMs365CalendarConfig(ctx);
    const log = (msg: string) => ctx.logger.info(`ms365: ${msg}`);
    const logDebug = (msg: string) => ctx.logger.debug(`ms365: ${msg}`);

    const logins = new LoginStore(ctx.secrets, resolveAppRegistration(auth));
    warnAboutLegacyTokenFiles(ctx);
    await logins.refresh();
    setActiveLogins(logins);

    if (!mail.enabled) {
        log("mail: disabled via ms365.mail.enabled=false; skipping");
    } else {
        // Resolve configured mailboxes once at boot. Used by both the
        // provider's `search` (so search remains available even when
        // polling is off) and the poller's emit loop.
        const validLogins = await collectValidLogins(logins, log);
        const mailboxMap =
            validLogins.length === 0 ? [] : await buildMailboxMap(validLogins, mail.mailboxes, log);
        if (mailboxMap.length > 0) {
            const summary = mailboxMap
                .map((t) => `${t.mailbox} via ${t.upn}${t.isShared ? " (shared)" : ""}`)
                .join(", ");
            log(`mail: configured mailboxes: ${summary}`);
        }

        // Register the provider before the poller runs so the core
        // `mail_*` tools can dispatch to ms365 the moment the daemon
        // resolves — even when polling is off, the agent can act on
        // mails referenced by id from a chat handler, and `mail_search`
        // can hit every configured mailbox. The provider reads
        // per-mailbox style templates via `ctx.getMailStyleTemplate` at
        // send time; the workspace handler `mail/extract-style.md`
        // owns producing those templates.
        ctx.mail.registerProvider(new Ms365MailProvider(ctx, mailboxMap));
        if (!mail.polling) {
            log("mail: polling disabled via ms365.mail.polling=false; tools remain available");
        } else if (mailboxMap.length === 0) {
            log("mail: polling enabled but no reachable mailboxes; idle until a login is added");
        } else {
            const mailPoller = await MailPoller.prepare({
                ctx,
                log,
                logDebug,
                emit: (event) => ctx.mail.emitMailEvent(event),
                mailboxMap,
            });
            if (mailPoller === null) {
                log("mail: not active; idle until a login is added");
            } else {
                log(`mail: registered; polling every ${mail.pollingIntervalMinutes}m`);
                const stopMailPolling = startPollLoop({
                    label: "mail",
                    pollOnce: (): Promise<void> => mailPoller.pollOnce(),
                    intervalMinutes: mail.pollingIntervalMinutes,
                    backoffMinutes: mail.pollingBackoffMinutes,
                    log,
                    describeCurrentOperation: () => mailPoller.describeCurrentOperation(),
                });
                stopActions.push(stopMailPolling);
                if (mail.reconcileIntervalMinutes > 0) {
                    log(
                        `mail: inbox reconciliation every ${mail.reconcileIntervalMinutes}m ` +
                            `over the last ${mail.reconcileLookbackHours}h`,
                    );
                    const stopReconcile = startPollLoop({
                        label: "mail reconcile",
                        pollOnce: (): Promise<void> =>
                            mailPoller.reconcileOnce(
                                mail.reconcileLookbackHours,
                                // Leave fresh mails to the delta poller: it may
                                // simply not have polled since they arrived.
                                mail.pollingIntervalMinutes * 2,
                            ),
                        intervalMinutes: mail.reconcileIntervalMinutes,
                        backoffMinutes: mail.pollingBackoffMinutes,
                        log,
                        describeCurrentOperation: () =>
                            mailPoller.describeCurrentOperation("reconcile"),
                    });
                    stopActions.push(stopReconcile);
                }
            }
        }
    }

    if (!calendar.enabled) {
        log("calendar: disabled via ms365.calendar.enabled=false; skipping");
        return;
    }

    // Register the calendar provider before the poller starts, so a
    // tool call that arrives during the initial seed walk still
    // resolves to a registered provider (writes are rare during boot
    // but the wiring should be safe regardless).
    ctx.calendar.registerProvider(
        new Ms365CalendarProvider({
            config: ctx.config,
            calendarConfig: calendar,
        }),
    );

    const calendarPoller = await CalendarPoller.prepare({
        ctx,
        calendarConfig: calendar,
        logins,
        calendarApi: ctx.calendar,
        log,
        logDebug,
        refreshExpression: calendar.refreshCron,
    });

    if (calendarPoller === null) {
        log("calendar: not active; idle until a login + calendar are reachable");
        return;
    }

    log(`calendar: registered; polling every ${calendar.pollingIntervalMinutes}m`);
    const stopCalendarPolling = startPollLoop({
        label: "calendar",
        pollOnce: () => calendarPoller.pollOnce(),
        intervalMinutes: calendar.pollingIntervalMinutes,
        backoffMinutes: calendar.pollingBackoffMinutes,
        log,
        describeCurrentOperation: () => calendarPoller.describeCurrentOperation("poll"),
    });
    calendarPoller.startRefreshCron(log);
    stopActions.push(stopCalendarPolling, () => calendarPoller.stopRefreshCron());
}

/**
 * Validate every cached login and return only those whose token
 * refresh succeeded. Failures are logged with a reason; per the
 * skip-broken-logins rule, a single bad account does not abort daemon
 * start. Shared between mail and (potentially) calendar bootstrap.
 */
async function collectValidLogins(
    logins: LoginStore,
    log: (msg: string) => void,
): Promise<ReadonlyArray<{ upn: string; auth: GraphAuth }>> {
    const validations = await logins.validateAll();
    const valid: { upn: string; auth: GraphAuth }[] = [];
    for (const v of validations) {
        if (v.ok) {
            log(`login ok: ${v.upn}`);
            valid.push({ upn: v.upn, auth: v.auth });
        } else {
            log(`login failed for ${v.upn}: ${v.reason ?? "(no reason)"}; skipping`);
        }
    }
    if (valid.length === 0) {
        log(
            "mail: no usable ms365 logins; run `familiar ms365 login` " +
                "(or fix the failing logins above)",
        );
    }
    return valid;
}
