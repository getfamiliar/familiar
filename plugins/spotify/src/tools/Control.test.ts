import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildControlTool } from "./Control.js";
import { CALL_CTX, DEVICES_JSON, FakeSpotify, playbackJson } from "./Fixtures.js";

/**
 * @returns A fake with an active Kitchen Speaker playing.
 */
function playingFake(): FakeSpotify {
    const fake = new FakeSpotify();
    fake.keys.devices = DEVICES_JSON;
    fake.keys.playback = playbackJson();
    return fake;
}

describe("spotify_control", () => {
    it("plays an album by uri on the active device and returns the new playback", async () => {
        const fake = playingFake();
        const result = (await buildControlTool(fake.deps()).execute(
            {
                action: "play_item",
                uri: "https://open.spotify.com/intl-de/album/1weenld61qoidwYuZ1GESA?si=abc",
                shuffle: true,
            },
            CALL_CTX,
        )) as { done: string; playback: { item: { name: string } } };
        assert.deepEqual(fake.commands(), [
            [
                "playback",
                "start",
                "context",
                "album",
                "--id",
                "1weenld61qoidwYuZ1GESA",
                "--shuffle",
            ],
        ]);
        assert.match(result.done, /started album/);
        assert.equal(result.playback.item.name, "So What");
    });

    it("plays a track with start track", async () => {
        const fake = playingFake();
        await buildControlTool(fake.deps()).execute(
            { action: "play_item", uri: "spotify:track:6rqhFgbbKwnb9MLmUQDhG6" },
            CALL_CTX,
        );
        assert.deepEqual(fake.commands(), [
            ["playback", "start", "track", "--id", "6rqhFgbbKwnb9MLmUQDhG6"],
        ]);
    });

    it("connects to a named device by partial name before playing", async () => {
        const fake = playingFake();
        await buildControlTool(fake.deps()).execute({ action: "play", device: "living" }, CALL_CTX);
        assert.deepEqual(fake.commands(), [
            ["connect", "--id", "dev-living"],
            ["playback", "play"],
        ]);
    });

    it("falls back to spotify.defaultDevice when nothing is active", async () => {
        const fake = playingFake();
        fake.keys.devices = DEVICES_JSON.map((d) => ({ ...d, is_active: false }));
        fake.settings = { ...fake.settings, defaultDevice: "Laptop" };
        await buildControlTool(fake.deps()).execute(
            { action: "play_liked", random: true },
            CALL_CTX,
        );
        assert.deepEqual(fake.commands(), [
            ["connect", "--id", "dev-laptop"],
            ["playback", "start", "liked", "--limit", "200", "--random"],
        ]);
    });

    it("refuses to start without an active or default device and names the devices", async () => {
        const fake = playingFake();
        fake.keys.devices = DEVICES_JSON.map((d) => ({ ...d, is_active: false }));
        await assert.rejects(
            buildControlTool(fake.deps()).execute({ action: "play" }, CALL_CTX),
            (error: Error & { code?: string }) =>
                error.code === "NoActiveDevice" && /Living Room TV/.test(error.message),
        );
        assert.deepEqual(fake.commands(), []);
    });

    it("reports ambiguous device names", async () => {
        const fake = playingFake();
        await assert.rejects(
            buildControlTool(fake.deps()).execute({ action: "transfer", device: "o" }, CALL_CTX),
            (error: Error & { code?: string }) => error.code === "AmbiguousDevice",
        );
    });

    it("turns a relative volume change into an absolute value", async () => {
        const fake = playingFake();
        await buildControlTool(fake.deps()).execute(
            { action: "volume", volumeChange: -50 },
            CALL_CTX,
        );
        assert.deepEqual(fake.commands(), [["playback", "volume", "0"]]);
    });

    it("turns an absolute seek position into a relative offset", async () => {
        const fake = playingFake();
        await buildControlTool(fake.deps()).execute(
            { action: "seek", positionSeconds: 30 },
            CALL_CTX,
        );
        assert.deepEqual(fake.commands(), [["playback", "seek", "--", "-31000"]]);
    });

    it("only toggles shuffle when the state differs", async () => {
        const fake = playingFake();
        const tool = buildControlTool(fake.deps());
        await tool.execute({ action: "shuffle", enabled: false }, CALL_CTX);
        assert.deepEqual(fake.commands(), []);
        await tool.execute({ action: "shuffle", enabled: true }, CALL_CTX);
        assert.deepEqual(fake.commands(), [["playback", "shuffle"]]);
    });

    it("cycles repeat until the mode is reached", async () => {
        const fake = playingFake();
        const cycle = ["off", "context", "track"];
        let index = 0;
        fake.keys.playback = () => playbackJson({ repeat_state: cycle[index % 3] });
        fake.onPlayback = (args) => {
            if (args[0] === "repeat") {
                index++;
            }
        };
        const result = (await buildControlTool(fake.deps()).execute(
            { action: "repeat", mode: "track" },
            CALL_CTX,
        )) as {
            done: string;
        };
        assert.equal(result.done, "set repeat to track");
        assert.equal(fake.commands().length, 2);
    });

    it("validates before running anything", async () => {
        const fake = playingFake();
        const tool = buildControlTool(fake.deps());
        await assert.rejects(
            tool.execute({ action: "play_item", uri: "6rqhFgbbKwnb9MLmUQDhG6" }, CALL_CTX),
            /not a Spotify URI/,
        );
        await assert.rejects(
            tool.execute({ action: "volume", volumePercent: 10, volumeChange: 5 }, CALL_CTX),
            /exactly one/,
        );
        await assert.rejects(
            tool.execute({ action: "transfer" }, CALL_CTX),
            /transfer needs device/,
        );
        await assert.rejects(tool.execute({ action: "edit_playlist" }, CALL_CTX), /Unknown action/);
        assert.deepEqual(fake.calls, []);
    });

    it("never runs a playlist command, whatever the action", async () => {
        const fake = playingFake();
        const tool = buildControlTool(fake.deps());
        const calls = [
            { action: "play" },
            { action: "play_item", uri: "spotify:playlist:37i9dQZF1DXbITWG1ZJKYt" },
            { action: "play_radio", uri: "spotify:playlist:37i9dQZF1DXbITWG1ZJKYt" },
            { action: "play_liked" },
            { action: "like" },
            { action: "transfer", device: "Laptop" },
        ];
        for (const args of calls) {
            await tool.execute(args, CALL_CTX);
        }
        assert.ok(fake.calls.every((c) => c[0] !== "playlist"));
    });
});
