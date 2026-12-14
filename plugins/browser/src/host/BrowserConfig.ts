import type { ConfigService } from "@getfamiliar/shared";

/** Effective `browser.*` settings, read per use (config reload applies). */
export interface BrowserSettings {
    /** Browsers running at once (1–2 on a Raspberry Pi). */
    readonly maxConcurrent: number;
    /** Memory limit per browser container. */
    readonly memoryLimitMb: number;
    /** Wall-clock limit of one run, from browser start to result. */
    readonly runTimeoutSeconds: number;
    /** A recording without input for this long is closed. */
    readonly recordingIdleMinutes: number;
    /** How long an expected outcome may take to appear after a step. */
    readonly outcomeTimeoutSeconds: number;
    /** Models per role (`browser.models.*`), see {@link BrowserModels}. */
    readonly models: BrowserModels;
    /** Browser locale and viewport. */
    readonly locale: string;
    readonly width: number;
    readonly height: number;
    /**
     * Longest wait for a quiet DOM / network before and after each
     * Stagehand action. Pages with trackers or long polling never get
     * quiet, so every action pays the full wait.
     */
    readonly domSettleTimeoutMs: number;
    /** Stagehand's own log lines on stderr (`off` … `debug`). */
    readonly stagehandLogLevel: StagehandLogLevel;
}

/**
 * The models of every browser automation, by role (model refs or
 * `inference.aliases` keys).
 */
export interface BrowserModels {
    /** Chat agent that records and edits automations by chat (heavy reasoning). */
    readonly recorder: string;
    /** In runs: binds the parameters from the request and summarizes the result. */
    readonly pilot: string;
    /** Every Stagehand call: finding elements, act / extract / observe, healing, the control check. */
    readonly executor: string;
    /** Stagehand calls with a screenshot (extract steps with `screenshot`); none = not available. */
    readonly vision: string | null;
}

/** Default of `browser.domSettleTimeoutMs`. */
export const DEFAULT_DOM_SETTLE_TIMEOUT_MS = 2000;

/** Levels of Stagehand's own logging. */
export type StagehandLogLevel = "off" | "error" | "warn" | "info" | "debug";

const STAGEHAND_LOG_LEVELS: readonly StagehandLogLevel[] = [
    "off",
    "error",
    "warn",
    "info",
    "debug",
];

/**
 * Read `browser.*` with defaults.
 *
 * @param config Config service.
 * @returns Settings.
 */
export function readBrowserSettings(config: ConfigService): BrowserSettings {
    const vision = config.getString("browser.models.vision", "");
    return {
        maxConcurrent: config.getNumber("browser.maxConcurrent", 1),
        memoryLimitMb: config.getNumber("browser.memoryLimitMb", 1024),
        runTimeoutSeconds: config.getNumber("browser.runTimeoutSeconds", 600),
        recordingIdleMinutes: config.getNumber("browser.recordingIdleMinutes", 20),
        outcomeTimeoutSeconds: config.getNumber("browser.outcomeTimeoutSeconds", 10),
        models: {
            recorder: config.getString("browser.models.recorder", "smart"),
            pilot: config.getString("browser.models.pilot", "fast"),
            executor: config.getString("browser.models.executor", "fast"),
            vision: vision.length > 0 ? vision : null,
        },
        locale: config.getString("browser.locale", "de-DE"),
        width: config.getNumber("browser.width", 1440),
        height: config.getNumber("browser.height", 900),
        domSettleTimeoutMs: config.getNumber(
            "browser.domSettleTimeoutMs",
            DEFAULT_DOM_SETTLE_TIMEOUT_MS,
        ),
        stagehandLogLevel: parseStagehandLogLevel(
            config.getString("browser.stagehandLogLevel", "off"),
        ),
    };
}

/**
 * Validate `browser.stagehandLogLevel`.
 *
 * @param value Configured value.
 * @returns The level.
 * @throws Error naming the allowed values when it is none of them.
 */
function parseStagehandLogLevel(value: string): StagehandLogLevel {
    const level = STAGEHAND_LOG_LEVELS.find((l) => l === value);
    if (level === undefined) {
        throw new Error(
            `browser.stagehandLogLevel must be one of ${STAGEHAND_LOG_LEVELS.join(", ")}, not "${value}"`,
        );
    }
    return level;
}
