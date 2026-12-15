import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseSpotifyUri } from "./SpotifyUri.js";

describe("parseSpotifyUri", () => {
    it("accepts uris and open.spotify.com links", () => {
        assert.deepEqual(parseSpotifyUri("spotify:playlist:37i9dQZF1DXbITWG1ZJKYt"), {
            type: "playlist",
            id: "37i9dQZF1DXbITWG1ZJKYt",
        });
        assert.deepEqual(
            parseSpotifyUri("https://open.spotify.com/artist/0kbYTNQb4Pb1rPbbaF0pT4?si=x"),
            {
                type: "artist",
                id: "0kbYTNQb4Pb1rPbbaF0pT4",
            },
        );
    });

    it("rejects bare ids and unplayable types", () => {
        assert.throws(() => parseSpotifyUri("37i9dQZF1DXbITWG1ZJKYt"), /not a Spotify URI/);
        assert.throws(
            () => parseSpotifyUri("spotify:show:37i9dQZF1DXbITWG1ZJKYt"),
            /only track, album, artist, playlist/,
        );
    });
});
