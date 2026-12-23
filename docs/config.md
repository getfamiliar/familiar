# Configuration (`config/config.yml`)

All host-side configuration lives in `config/config.yml` (gitignored; `config/config.example.yml` is the annotated sample). MCP servers have their own file, `config/mcp.yml` — see [`docs/mcp.md`](mcp.md). Both files stay on the host: the agent container never sees them, and credentials in them never reach the model.

## Structure

The file is a YAML mapping of top-level groups:

| Group | Owner | Content |
| --- | --- | --- |
| `core` | platform | Postgres password, default chat channel, `autoUpdate`, log retention, timezone, agent step timeout, tool knobs, `writablePaths`, `plugins` (the optional plugins to load, managed with `familiar plugins add|remove`). |
| `avatar` | platform | The assistant's identity: `name` and its face, one key per avatar option (see below). |
| `inference` | platform | `defaultProvider`, `defaultModel`, `aliases`, retries, context management, debug captures. The API keys live in the secret store (`inference/keys/<provider>`, see [`docs/secrets.md`](secrets.md)). Every model ref (`defaultModel`, alias values, a handler's `model:`, plugin model settings) may end in a reasoning level `@none` / `@minimal` / `@low` / `@medium` / `@high` / `@xhigh` / `@max`, e.g. `aliases.deep: hetzner/zai-org/GLM-5.3@high` (see [`docs/prompting.md`](prompting.md)). |
| `mail` / `calendar` | platform | Cross-provider safety knobs (`allowSend`, `recipientWhitelist`, `allowAttendees`, `emitEventsInDev`). |
| `chat` | platform | `chat.compaction.thresholdBytes` / `keepUncompactedBytes`. |
| `storage` | platform | Cloud-storage mounts and policy (managed with `familiar storage …`). |
| `python` | platform | `python.packages` baked into the agent image. |
| `webserver` | platform | The user-facing web UI: `enabled`, `port`, `host`, `auth` (see [Webserver](#webserver)). |
| `approval` | platform | The approval gate for `approval`-level tools: `ttl` (default `6h`, also the deadline of secret input requests from `ask_secret`), `maxPending` (default 20), `summaryValueChars` (default 2000). See [`docs/approvals.md`](approvals.md). |
| `secrets` | platform | The encrypted secret store: `unlock` (`auto` \| `reboot` \| `none`, default `auto`), `provider` (default `builtin`), `accessLogRetentionDays` (default 90). See [`docs/secrets.md`](secrets.md). |
| `<plugin-id>` | plugin | One group per plugin, named exactly like the plugin id (`telegram`, `ms365`, `memory`, `tesla`, …). |

`avatar.name` names your assistant (default `Familiar`). The web UI shows it in the sidebar, the breadcrumb, the page title and on the login pages; the running version stays visible as "Familiar v…" in the user menu. Workspace markdown gets it as `{ASSISTANT_NAME}` (see [prompting](prompting.md)), so `SOUL.md` can say "You are {ASSISTANT_NAME} …". It applies on `familiar config reload`: the web UI on the next page load, agentruns and voice calls from the next one on.

The other keys of the `avatar` group are the assistant's face, an [Avataaars](https://getavataaars.com/) avatar: one value per option (`topType`, `accessoriesType`, `hairColor`, `hatColor`, `facialHairType`, `facialHairColor`, `clotheType`, `clotheColor`, `graphicType`, `eyeType`, `eyebrowType`, `mouthType`, `skinColor`) plus `backgroundColor` (`#rrggbb`). You normally don't write them by hand: the web UI's **Settings → Avatar** editor saves them (keeping `avatar.name`) and applies them right away. Missing options take their default, unknown options or values are linter warnings and fall back to the default as well. The allowed values are listed in `shared/src/AssistantAvatar.ts`. The web UI shows the avatar top left, as favicon and on the login pages; the voice call shows it as the assistant's animated face.

`core.autoUpdate` (default `true`) runs the workspace updater on every daemon start: new template files are seeded, files you never edited are updated, customized ones are merged by the assistant ([workspace-updates.md](workspace-updates.md)). Set it to `false` on a machine whose workspace is maintained by another familiar and synced in (e.g. via Syncthing): that machine then neither seeds, updates nor commits, and `workspace_update_resolve` / `workspace_update_note_done` refuse with an error naming the switch. It is read at daemon start (the tools read it per call), so a change to the start-time behavior takes effect on the next start.

The platform minimum (`core.postgresPassword`, `core.defaultChatChannel`, `inference.defaultProvider`, `inference.defaultModel`) is checked by the linter; credentials that moved to the secret store (`inference.apiKeys`, `core.bastionToken`, `webserver.auth.trustedProxies.<name>.secret`) are reported as errors naming the `familiar secrets set` command; plugin groups are validated by their plugins. Unknown top-level groups are ignored.

## Key conventions

- **camelCase leaf keys**, dotted paths when referenced (`mail.allowSend`, `inference.defaultModel`).
- **A plugin's own keys live under `<plugin-id>.*` only.** A config reload decides from this which plugins to restart: a change anywhere below `telegram` restarts the telegram plugin.
- **Foreign keys are read per use.** A plugin that needs a key outside its group (e.g. `core.timezone`) reads it through `ctx.config` when it needs it. If it has to capture the value in `prepare` / `start`, it lists the key in its manifest's `restartOnConfigChange`, so a reload restarts it when that key changes.
- **No credentials in this file.** API keys, tokens and logins live in the encrypted secret store (`familiar secrets set …`, see [`docs/secrets.md`](secrets.md)); the Postgres password is the only secret that stays, and the agent's config tools mask it. The linter reports moved core credentials (`inference.apiKeys`, `core.bastionToken`, proxy secrets); plugins warn at start when their old key (`telegram.botToken`, `tailscale.authKey`) is still here.
- **No silent defaults in the file.** Leave a key out to get its default; defaults live in code at the read site.

## Editing

- **By hand.** Edit the file, then `familiar config lint` and `familiar config reload`.
- **`familiar config set <key> [value]`** writes one value, keeping comments. The value is parsed as YAML (`true`, `42`, `[a, b]`); omit it to be prompted. `core.postgresPassword` is always prompted with hidden input (a value on the command line is refused, so it never lands in the shell history). Credentials go into the secret store instead: `familiar secrets set <name>`. The file is linted after the write and restored when invalid. Afterwards the command offers to reload the running daemon.
- **Through the agent** (privileged runs, tool group `config`):
  - `config_get({key?})` — the file as on disk (or one subtree), the Postgres password masked; `pendingReload` lists keys that differ from what the daemon currently uses, `restartOnly` the keys that need a daemon restart.
  - `config_set({key, value})` — one value; refused for `core.postgresPassword` and for changes to `core.plugins` (enabling a plugin runs host-side code with secret access, so only the user does it with `familiar plugins add|remove`).
  - `config_unset({key})` — removes a key (and its subtree), so the default applies.
  - `config_reload()` — applies `config.yml` and `mcp.yml` (see below) and returns a report.
  - The `mcp_*` tools edit `mcp.yml` — see [`docs/mcp.md`](mcp.md#agent-tools).

  The edit tools only change the file; nothing takes effect before `config_reload`. Credentials are stored by the user with `familiar secrets set` — the agent never sees or sets them.

## Reloading

`familiar config reload` (or the agent tool `config_reload`) applies both config files to the running daemon. There is no file watcher — a half-edited file is never picked up. A reload:

1. **Validates everything first**: the `config.yml` lint, provider resolution for every provider with a key in the secret store (and a key for `inference.defaultProvider`), the `mcp.yml` lint, and MCP-id clashes with plugin tool groups. On any error nothing is applied; the daemon keeps running on the previous configuration and the report lists the errors.
2. **Swaps the configuration.** Every host component that reads its value per use sees the new value immediately: mail / calendar safety, storage mounts and policy, `core.defaultChatChannel`, `avatar.name`, `core.timezone` (host side), chat compaction limits, the `llm-debug` retention, dev event gating.
3. **Rebuilds the inference provider table** of the LLM reverse proxy (keys from the secret store, `inference.captureModelHttpRequestBodies`).
4. **Loads and removes plugins** so they match `core.plugins`. A newly listed plugin is imported before the validation in step 1 (so a provider plugin counts there), gets its workspace files and starts like at daemon start. A plugin no longer listed is stopped and everything it registered is dropped. The validation refuses that while a stored inference key or a storage mount still needs the plugin. Bundled plugins are never removed. A listed package that can't be loaded is reported and skipped. Two cases need a daemon restart, and the report says so: another version of a plugin this daemon already loaded (node keeps loaded modules until the process ends), and removing a plugin that has background work but no `stop` hook. An open web UI tab shows new menu items after a page refresh.
5. **Restarts affected plugins**: every plugin whose own group changed (or one of its declared `restartOnConfigChange` keys) is stopped, its tools / providers / prompt contributions are unregistered, and it runs `prepare` → `start` → `tools` again. A plugin that was disabled at boot (e.g. missing token) starts this way once its config is fixed. A plugin that has background work but no `stop` hook cannot be restarted in place and is reported as "daemon restart required".
6. **Applies the `mcp.yml` diff** — see [`docs/mcp.md`](mcp.md#reloading-mcpyml).
7. **Restarts the webserver** when a `webserver.*` key changed (stop, then start with the new settings — or stay stopped when `enabled` is now off).

`familiar secrets set|delete` triggers the same reload with the changed secret names: the provider table is rebuilt, a changed `webserver/trusted-proxies/*` restarts the webserver, a changed `mcp/<id>/*` rebuilds that MCP server, and plugins whose manifest declares the name restart.
8. **Publishes the agent settings.** The container fetches its passed config from the bastion at the start of every agentrun, so `inference.defaultModel`, `inference.aliases`, `inference.maxRetries`, the model call limits (`inference.firstTokenTimeout`, `inference.streamIdleTimeout`, `inference.requestTimeout`), `inference.concurrency`, `core.maxConcurrentAgentruns`, `core.agentStepTimeout`, `core.timezone`, the tool knobs and the debug captures apply from the next run on. Runs in progress keep their snapshot.

### Restart-only keys

These keys are baked in at daemon start. A reload reports a change to them as "daemon restart required" and keeps the old value in effect (also for every reader of the config, so the daemon stays consistent) until `familiar stop && familiar start`:

| Key | Why |
| --- | --- |
| `core.postgresPassword` | Bound into the running postgres container and connections. |
| `core.writablePaths` | Applied by the agent container's root entrypoint (file permissions). |
| `core.logRetentionDays` | Bound into the open log streams. |
| `python.packages` | Baked into the agent image. |
| `secrets.unlock`, `secrets.provider` | Decide how the daemon obtains the data key at start. Changing the mode also needs `familiar secrets rewrap` (see [`docs/secrets.md`](secrets.md)). |

## Webserver

The daemon can serve a user-facing web UI. The core webserver handles authentication; the pages come from a web UI plugin — the `web-ui` plugin ([`plugins/web-ui/README.md`](../plugins/web-ui/README.md)). The web UI also renders the login pages (`/login`, the confirmation page of a login link, the "link not valid" page), while what they do stays in the core. Without a web UI plugin, the login pages are plain HTML and every other page is a plain notice saying who is signed in and that a web UI plugin such as `@getfamiliar/plugin-web-ui` should be installed. It is separate from the bastion on port 8788, which only serves the agent container and requires the bastion token.

| Key | Default | Meaning |
| --- | --- | --- |
| `webserver.enabled` | `false` | Start the webserver only when `true`. |
| `webserver.port` | `8080` | TCP port. Ports below 1024 fail with EACCES, because familiar never runs as root (the linter warns). |
| `webserver.host` | `0.0.0.0` | Bind address; `127.0.0.1` keeps it local to the machine. |
| `webserver.uiPlugin` | – | Id of the plugin whose web UI is served. Only needed when several plugins provide one; with a single provider it is picked automatically. A name that provides no UI shows a notice instead. |
| `webserver.lanUrls` | – | Base URLs (string or list) under which other devices reach the web UI directly, e.g. `http://my-pc:8080`. Login links are offered under them first. The agent adds an address here once you confirmed it works. |
| `webserver.auth.users` | – | **Required when enabled.** Logins allowed to use the web UI (a string or a list, compared case-insensitively), e.g. your Tailscale login. Without it the webserver does not start. |
| `webserver.auth.sessionDays` | `30` | Lifetime of a browser session created from a login link. |
| `webserver.auth.trustedProxies.<name>.userHeader` | – | Header in which a reverse proxy in front of the webserver passes the authenticated login (`Remote-User` for Authelia / Authentik, `X-Forwarded-Email` for oauth2-proxy). |
| `webserver.auth.trustedProxies.<name>.nameHeader` | – | Optional header with a display name. |
| `webserver.auth.trustedProxies.<name>.publicUrl` | – | Optional URL under which browsers reach the web UI through this proxy (e.g. `https://familiar.example.com`). |
| `webserver.auth.trustedProxies.<name>.hasBuiltInAuth` | `false` | `true` when the proxy signs users in by itself (e.g. Authelia's login page): its `publicUrl` is then offered as "signed in automatically", without a login link. With `false`, login links are built for it. |
| secret `webserver/trusted-proxies/<name>` | – | Shared secret (at least 32 characters) the proxy sends as `X-Familiar-Proxy-Secret`. It lives in the secret store, not in `config.yml`: `familiar secrets set webserver/trusted-proxies/<name>` (applies to the running daemon at once). A proxy without it is ignored and logged. |

A bind failure (port in use, privileged port) is logged and the daemon keeps running; fix the key and run `familiar config reload`.

### Who gets in

Every request needs an identity whose login is listed in `webserver.auth.users`. A known login that is not listed gets `403`; no identity at all gets a redirect to `/login` (browsers) or `401`. There are two ways to get an identity:

- **A trusted proxy vouches for it.** A request carrying `X-Familiar-Proxy-Secret` with the secret of a configured `trustedProxies` entry (or of a plugin that registered itself, such as the tailscale plugin; see [plugins/proxy-plugins.md](plugins/proxy-plugins.md)) is believed: the webserver reads that proxy's `userHeader`. A wrong secret gets `401`. Without the secret, identity headers like `Remote-User` or `Tailscale-User-Login` are **ignored**, so nobody who reaches port 8080 directly can forge them. Configure your proxy to set both headers and to strip any client-sent copies.
- **A session from a login link.** `familiar web login` (daemon running) prints a one-time link valid for 10 minutes; opening it and clicking *Sign in* sets an `HttpOnly` session cookie. `--user` picks the login (default: the first in `users`), `--url` the base URL to print (default `http://localhost:<port>`). The agent can create the same link with the privileged tool `web_login_link` (so only in runs from trusted input, such as your allowlisted chat) and send it to you; besides the link (under `webserver.lanUrls`, detected LAN addresses and `localhost`) it lists the URLs of proxies that sign you in by themselves (e.g. your tailnet URL), where no link is needed. The agent's instructions for this live in the workspace skill `skills/configuration/web-interface.md`. `familiar web sessions list` shows active sessions, `familiar web sessions revoke <id-prefix|all>` ends them. Removing a login from `users` also ends its sessions.

State-changing requests must come from the web UI's own origin (CSRF check on the `Origin` header). Over plain HTTP on your LAN, link and cookie travel unencrypted; prefer the tailnet (HTTPS) or a TLS-terminating proxy for access from other devices. To reach the web UI from your other devices without exposing anything else, use the optional tailscale plugin ([`plugins/tailscale/README.md`](../plugins/tailscale/README.md)).

### Web chat

The `web-chat` plugin is the chat with familiar in the web UI. It talks on the chat channel `web`: the model sees the history of that channel for web messages, the same as for `cli` or `telegram`. Proactive messages (cron handlers, `send_chat` without a conversation) go to `core.defaultChatChannel`. Set it to `web` so they show up in the web chat. Messages sent from the web UI run `privileged`, like those from cli-chat and your allowlisted Telegram chat, because only logins in `webserver.auth.users` get in.

## Browser automations

Settings of the optional `browser` plugin ([`plugins/browser/README.md`](../plugins/browser/README.md)). All keys are optional and read per use.

| Key | Default | Meaning |
| --- | --- | --- |
| `browser.maxConcurrent` | `1` | Browsers running at once (runs and recordings; a recording holds its slot while open). 1–2 on a Raspberry Pi. |
| `browser.memoryLimitMb` | `1024` | Memory limit per browser container. Needs the memory cgroup; on Raspberry Pi OS add `cgroup_enable=memory` to `/boot/firmware/cmdline.txt`, otherwise docker can't enforce it. |
| `browser.runTimeoutSeconds` | `600` | Wall-clock limit of one run, from browser start to result (waiting for an approval or a code counts). |
| `browser.recordingIdleMinutes` | `20` | A recording without input is closed after this long. |
| `browser.outcomeTimeoutSeconds` | `10` | How long the `expect` check of a script call may take to hold. |
| `browser.models.recorder` | `smart` | The chat agent that explores sites and writes and edits the automation scripts (the heaviest reasoning). Any `model:` ref or `inference.aliases` key, like the other three. |
| `browser.models.pilot` | `fast` | In runs: fills the parameters from the request. |
| `browser.models.executor` | `fast` | Every Stagehand call: finding elements, acting, reading data, healing; and the script's `pick`. |
| `browser.models.vision` | – | Reads `extract(…, { screenshot: true })` (content only visible as an image). Without it the recorder refuses such reads; runs send the screenshot to the executor (with a warning). |
| `browser.locale` | `de-DE` | Browser language (`--lang`, `Accept-Language`). |
| `browser.width` / `browser.height` | `1440` / `900` | Window size. |
| `browser.domSettleTimeoutMs` | `2000` | Longest wait for a quiet page before and after each Stagehand action. Pages with trackers or long polling never get quiet and pay the full wait on every action; raise it for slow sites whose content appears late. |
| `browser.stagehandLogLevel` | `off` | Stagehand's own log lines on the daemon's stderr (`off`, `error`, `warn`, `info`, `debug`). Off by default: Stagehand logs expected, handled CDP misses as errors. |

## Validation

- `familiar config lint` — structure, platform minimum, provider resolution, `python.packages` on PyPI.
- `familiar start` lints before it brings anything up and refuses to start on errors.
- Every write path (`familiar config set`, `familiar storage add|remove`, the agent's `config_*` tools) lints the result and restores the previous file on errors.
