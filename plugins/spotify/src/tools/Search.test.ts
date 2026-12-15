import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CALL_CTX, FakeSpotify, USER_PLAYLISTS_JSON } from "./Fixtures.js";
import { buildSearchTool } from "./Search.js";

/**
 * @param output The tool's JSONL result.
 * @returns The parsed lines after the header.
 */
function lines(output: unknown): Record<string, unknown>[] {
    return String(output)
        .split("\n")
        .slice(1)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("spotify_search", () => {
    it("returns slim catalog hits with uris, grouped by type", async () => {
        const fake = new FakeSpotify();
        const output = await buildSearchTool(fake.deps()).execute(
            { query: "kind of blue" },
            CALL_CTX,
        );
        assert.match(String(output).split("\n")[0], /4 catalog result/);
        assert.deepEqual(lines(output), [
            {
                type: "track",
                name: "So What",
                artists: ["Miles Davis"],
                album: "Kind Of Blue",
                duration: "9:22",
                uri: "spotify:track:6rqhFgbbKwnb9MLmUQDhG6",
            },
            {
                type: "album",
                name: "Kind Of Blue",
                artists: ["Miles Davis"],
                year: "1959",
                uri: "spotify:album:1weenld61qoidwYuZ1GESA",
            },
            { type: "artist", name: "Miles Davis", uri: "spotify:artist:0kbYTNQb4Pb1rPbbaF0pT4" },
            {
                type: "playlist",
                name: "Jazz Classics",
                owner: "Spotify",
                uri: "spotify:playlist:37i9dQZF1DXbITWG1ZJKYt",
            },
        ]);
        assert.deepEqual(fake.calls, [["search", "kind of blue"]]);
    });

    it("filters types", async () => {
        const fake = new FakeSpotify();
        const output = await buildSearchTool(fake.deps()).execute(
            { query: "x", types: ["albums"] },
            CALL_CTX,
        );
        assert.deepEqual(
            lines(output).map((l) => l.type),
            ["album"],
        );
    });

    it("searches the library by every query word, reading only the requested keys", async () => {
        const fake = new FakeSpotify();
        fake.keys["user-playlists"] = USER_PLAYLISTS_JSON;
        const output = await buildSearchTool(fake.deps()).execute(
            { query: "running", types: ["playlist"], source: "library" },
            CALL_CTX,
        );
        assert.deepEqual(lines(output), [
            {
                type: "playlist",
                name: "Running Mix",
                owner: "Alex",
                uri: "spotify:playlist:3cEYpjA9oz9GiPac4AsH4n",
            },
        ]);
        assert.deepEqual(fake.calls, [["get", "key", "user-playlists"]]);
    });

    it("rejects an empty query and a bad limit before calling the CLI", async () => {
        const fake = new FakeSpotify();
        const tool = buildSearchTool(fake.deps());
        await assert.rejects(tool.execute({ query: "  " }, CALL_CTX), /query is empty/);
        await assert.rejects(tool.execute({ query: "x", limit: 50 }, CALL_CTX), /limit/);
        assert.equal(fake.calls.length, 0);
    });
});
