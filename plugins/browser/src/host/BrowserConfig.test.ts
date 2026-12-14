import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { ConfigService } from "@getfamiliar/shared";
import { readBrowserSettings } from "./BrowserConfig.js";

/**
 * Config service with the given values.
 *
 * @param values Dotted key → value.
 * @returns Fake config.
 */
function config(values: Record<string, string>): ConfigService {
    return {
        getString: (key: string, fallback?: string) => values[key] ?? fallback,
        getNumber: (_key: string, fallback?: number) => fallback,
    } as unknown as ConfigService;
}

describe("readBrowserSettings models", () => {
    it("defaults to smart for the recorder, fast for pilot and executor, no vision", () => {
        assert.deepEqual(readBrowserSettings(config({})).models, {
            recorder: "smart",
            pilot: "fast",
            executor: "fast",
            vision: null,
        });
    });

    it("reads browser.models.*", () => {
        const models = readBrowserSettings(
            config({
                "browser.models.recorder": "deepseek/deepseek-v4-pro",
                "browser.models.pilot": "smart",
                "browser.models.executor": "fast",
                "browser.models.vision": "vision",
            }),
        ).models;
        assert.deepEqual(models, {
            recorder: "deepseek/deepseek-v4-pro",
            pilot: "smart",
            executor: "fast",
            vision: "vision",
        });
    });
});
