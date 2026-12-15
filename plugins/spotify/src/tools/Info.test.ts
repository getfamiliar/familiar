import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CALL_CTX, DEVICES_JSON, FakeSpotify, playbackJson } from "./Fixtures.js";
import { buildInfoTool } from "./Info.js";

describe("spotify_info", () => {
    it("reports a slim playback and the devices by default", async () => {
        const fake = new FakeSpotify();
        fake.keys.playback = playbackJson();
        fake.keys.devices = DEVICES_JSON;
        const result = (await buildInfoTool(fake.deps()).execute({}, CALL_CTX)) as Record<
            string,
            unknown
        >;
        assert.deepEqual(result.playback, {
            isPlaying: true,
            device: { name: "Kitchen Speaker", type: "Speaker", volumePercent: 40 },
            item: {
                type: "track",
                name: "So What",
                artists: ["Miles Davis"],
                album: "Kind Of Blue",
                uri: "spotify:track:6rqhFgbbKwnb9MLmUQDhG6",
            },
            progress: "1:01",
            duration: "9:22",
            shuffle: false,
            repeat: "off",
            context: { type: "album", uri: "spotify:album:1weenld61qoidwYuZ1GESA" },
        });
        assert.deepEqual((result.devices as unknown[])[1], {
            name: "Living Room TV",
            type: "TV",
            isActive: false,
            volumePercent: 20,
        });
        assert.equal(result.queue, undefined);
    });

    it("reports null when nothing plays and adds the queue on request", async () => {
        const fake = new FakeSpotify();
        fake.keys.playback = null;
        fake.keys.queue = { currently_playing: null, queue: [playbackJson().item] };
        const result = (await buildInfoTool(fake.deps()).execute(
            { include: ["playback", "queue"] },
            CALL_CTX,
        )) as Record<string, unknown>;
        assert.equal(result.playback, null);
        assert.equal((result.queue as { name: string }[])[0].name, "So What");
        assert.equal(result.devices, undefined);
    });

    it("rejects unknown parts", async () => {
        const fake = new FakeSpotify();
        await assert.rejects(
            buildInfoTool(fake.deps()).execute({ include: ["lyrics"] }, CALL_CTX),
            /lyrics/,
        );
        assert.equal(fake.calls.length, 0);
    });
});
