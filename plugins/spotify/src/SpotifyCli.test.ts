import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SpotifyCli, translateFailure } from "./SpotifyCli.js";

const SETTINGS = { binary: "spotify_player", timeoutMs: 5000, defaultDevice: null };

describe("translateFailure", () => {
    it("names the binary and the config key when spotify_player is missing", () => {
        const error = translateFailure(
            { code: "ENOENT" },
            "spotify_player",
            ["get", "key", "playback"],
            5000,
        );
        assert.equal(error.code, "SpotifyPlayerMissing");
        assert.match(error.message, /spotify\.binary/);
    });

    it("recognizes timeouts, missing auth and missing devices", () => {
        assert.equal(translateFailure({ killed: true }, "b", [], 5000).code, "SpotifyTimeout");
        assert.equal(
            translateFailure({ code: 1, stderr: "failed to get access token" }, "b", [], 5000).code,
            "NotAuthenticated",
        );
        assert.equal(
            translateFailure({ code: 1, stderr: "no active playback found!" }, "b", [], 5000).code,
            "NoActiveDevice",
        );
    });

    it("quotes stderr and the exit code otherwise", () => {
        const error = translateFailure(
            { code: 1, stderr: "boom" },
            "b",
            ["playback", "next"],
            5000,
        );
        assert.equal(error.code, "SpotifyPlayerError");
        assert.match(error.message, /"b playback next" failed with exit code 1: boom/);
    });
});

describe("SpotifyCli", () => {
    it("parses JSON and treats empty output as null", async () => {
        const cli = new SpotifyCli(
            () => SETTINGS,
            async (_file, args) => (args[2] === "devices" ? "[]" : "\n"),
        );
        assert.deepEqual(await cli.getJson("devices"), []);
        assert.equal(await cli.getJson("playback"), null);
    });

    it("serializes exclusive sections", async () => {
        const cli = new SpotifyCli(
            () => SETTINGS,
            async () => "",
        );
        const order: string[] = [];
        const first = cli.exclusive(async () => {
            order.push("first:start");
            await new Promise((resolve) => setTimeout(resolve, 10));
            order.push("first:end");
        });
        const second = cli.exclusive(async () => {
            order.push("second");
        });
        await Promise.all([first, second]);
        assert.deepEqual(order, ["first:start", "first:end", "second"]);
    });

    it("keeps working after a failed section", async () => {
        const cli = new SpotifyCli(
            () => SETTINGS,
            async () => "",
        );
        await assert.rejects(cli.exclusive(async () => Promise.reject(new Error("x"))));
        assert.equal(await cli.exclusive(async () => 42), 42);
    });
});
