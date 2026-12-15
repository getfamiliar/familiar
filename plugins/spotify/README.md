# Spotify Control

Let your familiar agent control your spotify playback. Use it to control any Spotify Connect device linked to your account. Consider using the device you run Familiar on as a Spotify playback device (see below) - this gives you more of an integrated voice assistant feeling.

## Prerequisites

Requires [spotify_player](https://github.com/aome510/spotify-player) locally installed, including the media-control feature. Please follow its own installation instructions.

Familiar only requires the media control feature, the builtin local playback features are not required - and it seems they fail on many devices anyway. It's better to use a real local spotify client or Soloist for playback (see below). The following build command suffices for Familiar:

```bash
cargo install spotify_player --locked --no-default-features --features rustls-tls,fzf
```

At the time of writing, the default client ID shipped with spotify_player did not work for authentication. If authentication does not work for you, consider registering your own Spotify App in your [Spotify for Developers dashboard](https://developer.spotify.com/dashboard).

> In the end, this plugin only controls `spotify_player`, so make sure it can be called from the command line on Familiars host system and test that it works and plays as expected.

### Enabling the plugin

Add `@getfamiliar/plugin-spotify` to `core.plugins` in `config/config.yml` and restart the daemon. Before that, check on the host as the user that runs Familiar:

```bash
spotify_player authenticate          # once; stores the login in spotify_player's cache
spotify_player get key devices       # must print your Spotify Connect devices as JSON
```

All settings are optional:

```yaml
spotify:
  binary: spotify_player        # name on PATH or absolute path
  timeoutSeconds: 30            # per CLI call; a cold call starts its own client
  defaultDevice: Living Room    # used when a play request comes while no device is active
```

## Tools

The plugin runs `spotify_player`'s CLI once per step; it holds no state, emits no events and keeps no secrets. All tools run at the default level and form the tool group `spotify`. The workspace skill `skills/spotify/SKILL.md` teaches the agent how to use them.

| Tool | What it does |
| --- | --- |
| `spotify_info` | What plays where (track, artists, album, progress, shuffle, repeat, device, volume), the available devices and optionally the next tracks in the queue. |
| `spotify_search` | Tracks, albums, artists and playlists from the Spotify catalog or — with `source: "library"` — from the user's own playlists, saved albums, followed artists and liked songs. Every hit carries a `uri`. |
| `spotify_control` | `play`, `pause`, `next`, `previous`, `play_item` (uri), `play_liked`, `play_radio`, `volume` (absolute or relative), `seek` (absolute or relative), `shuffle` (on/off), `repeat` (off/track/context), `transfer`, `like`, `unlike`. An optional `device` switches there first. Returns the new playback. |

Playlist editing and adding to the queue are deliberately not offered.

### Troubleshooting

- `SpotifyPlayerMissing` — the binary isn't on the daemon's PATH; set `spotify.binary` to its absolute path and run `familiar config reload`.
- `NotAuthenticated` / `SpotifyTimeout` — run `spotify_player authenticate` on the host as the Familiar user.
- `NoActiveDevice` — no device is playing; name one in the request or set `spotify.defaultDevice`.

### Local playback on a Raspberry or the like with Soloist

With `spotify_player`, you can control the playback on any existing Spotify Connect device. If you run Familiar on something like a Raspberry Pi and want to use it as the playback device, you'll need to install [Spotify Soloist](https://developer.spotify.com/documentation/soloist/) on your device. It will appear as an additional Spotify Connect device.

Soloist has some strange properties - for example, its binaries expire every 90 days and it always runs in foreground. This plugin contains a small installer for a soloist wrapper in `bin/install-soloist-wrapper.sh` you may use to install it as a service that auto-updates.

Useful commands:

```bash
soloist-wrapper status            # Version, letztes Update, Service-Status
soloist-wrapper update --force    # sofort aktualisieren
journalctl --user -u soloist -f   # Logs
bash install-soloist-wrapper.sh --uninstall
```

