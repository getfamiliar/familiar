---
name: spotify
description: How to turn a music wish into the right spotify_search and spotify_control calls — devices, "my" playlists, volume, ambiguity.
tools: spotify
---

# Spotify

Three tools control the user's Spotify through Spotify Connect:

- `spotify_info` — what plays where, the devices, optionally the queue.
- `spotify_search` — find tracks, albums, artists and playlists; every hit carries a `uri`.
- `spotify_control` — play, pause, skip, volume, seek, shuffle, repeat, switch device, like.

## From wish to music

1. **Search first, then play by uri.** Never invent a uri and never play "by name". `spotify_control` only accepts a uri from `spotify_search` or `spotify_info`.
2. **"My …" means the library.** "Play my running playlist", "my liked songs", "the album I saved" → `spotify_search` with `source: "library"` first. Only fall back to the catalog when the library has nothing. Liked songs as a whole: `action: "play_liked"` (add `random: true` for "shuffle my liked songs").
3. **Pick the type from the wording:**
   - a song title → `types: ["track"]`, then `play_item` with the track uri
   - "an album", "the new record of X" → `types: ["album"]`
   - "something by X", "music from X" → `types: ["artist"]`, then `play_item` with the artist uri (plays the artist's top tracks); add `shuffle: true` if the user wants variety
   - a mood or genre ("something relaxing", "jazz for dinner") → `types: ["playlist"]`
   - "more like this", "a radio of X" → `play_radio` with the track, artist or album uri
4. **Choose deliberately.** Prefer exact name matches and the original artist over covers, karaoke and "tribute" versions. If two hits fit equally well (two albums with the same title, live vs. studio), ask the user briefly instead of guessing.

## Devices

- The `device` field takes a name from `spotify_info`'s `devices`; a unique part of the name is enough ("kitchen").
- "Play X in the living room" → pass `device` with the action itself; there is no need to `transfer` first.
- "Move the music to the kitchen" → `action: "transfer"` with `device`.
- When nothing is active and the user named no device, the call fails with `NoActiveDevice` and the list of devices — ask the user where to play. A device only appears while it is switched on and logged in to Spotify.

## Everyday controls

- "Louder" / "quieter" → `volume` with `volumeChange` of +10 / -10 (±20 for "much"); a number from the user → `volumePercent`.
- "Pause", "continue", "next", "back" → `pause`, `play`, `next`, `previous`.
- "Skip to 2:30" → `seek` with `positionSeconds: 150`; "30 seconds back" → `offsetSeconds: -30`.
- "Shuffle on/off" → `shuffle` with `enabled`; "repeat this song" → `repeat` with `mode: "track"`.
- "I like this" → `like`.

Every `spotify_control` call returns the new `playback` — use it to confirm in one short sentence what is playing now (title, artist, device). Don't call `spotify_info` again just to check.

## What is not possible

Playlists can't be created or edited, and nothing can be added to the queue. Point the user to the Spotify app for that.
