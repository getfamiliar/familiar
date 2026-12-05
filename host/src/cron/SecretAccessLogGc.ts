import type { Logger } from "@getfamiliar/shared";
import { Cron } from "croner";
import type { SecretStoreDb } from "../secrets/SecretStoreDb.js";

/** Default of `secrets.accessLogRetentionDays`. */
export const DEFAULT_SECRET_ACCESS_LOG_RETENTION_DAYS = 90;

/** Every day at 03:17 — off the hour so it doesn't pile onto the hourly GCs. */
const SECRET_ACCESS_LOG_GC_SCHEDULE = "17 3 * * *";

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

/** Configuration of the {@link SecretAccessLogGc}. */
export interface SecretAccessLogGcConfig {
    readonly db: Pick<SecretStoreDb, "pruneAccessLog">;
    readonly log: Logger;
    /** Retention in days, read on every sweep (`secrets.accessLogRetentionDays`), so a reload applies. */
    readonly retentionDays: () => number;
}

/**
 * Daily Croner job that deletes `secret_access_log` rows older than
 * `secrets.accessLogRetentionDays`. Plugins that refresh tokens or keep
 * Signal keys in the store (ms365, whatsapp) write many rows; the log
 * stays useful for auditing recent access without growing forever.
 */
export class SecretAccessLogGc {
    private readonly config: SecretAccessLogGcConfig;
    private job: Cron | undefined;

    /** @param config Store, logger, retention. */
    constructor(config: SecretAccessLogGcConfig) {
        this.config = config;
    }

    /** Schedule the daily sweep and run one right away. */
    start(): void {
        if (this.job) {
            return;
        }
        this.job = new Cron(SECRET_ACCESS_LOG_GC_SCHEDULE, () => {
            void this.sweep();
        });
        void this.sweep();
    }

    /** Cancel the cron. */
    stop(): void {
        this.job?.stop();
        this.job = undefined;
    }

    /**
     * One pass. Exposed for direct testing.
     *
     * @returns Resolves when done; never rejects (failures are logged).
     */
    async sweep(): Promise<void> {
        const days = this.config.retentionDays();
        try {
            const removed = await this.config.db.pruneAccessLog(
                new Date(Date.now() - days * ONE_DAY_MS),
            );
            if (removed > 0) {
                this.config.log.info(
                    `secret access log GC removed ${removed} entr${removed === 1 ? "y" : "ies"} older than ${days} days`,
                );
            }
        } catch (err) {
            this.config.log.error(
                `secret access log GC sweep failed: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
    }
}
