import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { ConfigService } from "@getfamiliar/shared";
import { currentTimeNote, userTimezone } from "./CurrentTime.js";

describe("current time for the models", () => {
    it("states the local time with weekday and zone", () => {
        assert.equal(
            currentTimeNote("Europe/Berlin", new Date("2026-12-10T13:03:00Z")),
            "Current local time: Thursday, 2026-12-10T14:03:00 in timezone Europe/Berlin. Resolve relative dates (today, yesterday, last month, next Friday) against it.",
        );
    });

    it("takes core.timezone, else the host's zone", () => {
        const config = (value: string | undefined) =>
            ({
                getString: (_key: string, fallback: string) => value ?? fallback,
            }) as unknown as ConfigService;
        assert.equal(userTimezone(config("America/New_York")), "America/New_York");
        assert.equal(
            userTimezone(config(undefined)),
            Intl.DateTimeFormat().resolvedOptions().timeZone,
        );
    });
});
