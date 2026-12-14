# Secret store

Familiar keeps credentials — LLM API keys, OAuth token caches, bot tokens, later logins — in an encrypted store in its Postgres database. Only the host process ever sees plaintext: the secret broker in the host decrypts in RAM and hands values to host-side plugins and host components. The agent container has no access at all, not even to the names.

> Everything that used to sit in `config.yml`, `mcp.yml` or `data/*/auth` lives here now: LLM API keys, the webserver's trusted-proxy secrets, MCP env secrets and the plugins' tokens and logins. Only the Postgres password stays in `config.yml`. The tailscale node state (`data/tailscale/state/`) stays a file, owned by tailscaled.

## Threat model

The store protects against leaks of data at rest (a database dump, a backup, a copied disk image — depending on the mode) and against a manipulated agent. It does not protect against root on the host. How well the data key itself is protected depends on the unlock mode: only in mode `reboot` is it gone from the device once the device is switched off.

## How it works

- A random 256-bit **data key** encrypts every entry (XChaCha20-Poly1305 from libsodium, a random 24-byte nonce per write). The name, the encryption format and the approval policy are bound into each entry as associated data: whoever edits these columns in the database makes the entry unreadable.
- The data key is stored only **wrapped** (`secret_keys`): once for the unlock mode (`host` or `passphrase`) and once per recovery key. A database backup therefore contains nothing but ciphertext and wrapped keys.
- The value is an opaque string; the plugin that stores it owns its format.
- Every access is written to `secret_access_log` (actor, name, action — never values).
- There is no `init`: when the store is completely empty, the host creates the data key itself — in modes `auto` and `none` at daemon start, in mode `reboot` at the first unlock, which also sets the passphrase. When a wrap exists but can't be opened (new hardware), the host **never** creates a new key; the store stays locked and the log points at `familiar secrets recover`.

## Unlock modes (`secrets.unlock`)

| Mode | User action | Methods, strongest first |
| --- | --- | --- |
| `auto` (default) | never | 1. `systemd-creds --user` with TPM (`host+tpm2`) 2. `systemd-creds --user` with the host key 3. key file `config/secrets.key` |
| `reboot` | passphrase once after every system restart | data key cached in 1. the user's kernel keyring (`keyctl`) 2. a file in `$XDG_RUNTIME_DIR` (tmpfs) 3. process RAM only (passphrase after every service start) |
| `none` | never | key file `config/secrets.key` |

The method is chosen once, after a successful trial run (wrap, unwrap, compare), and recorded (`familiar secrets status` shows it; the assistant sees mode, method, lock state and the number of secrets and recovery keys — never names or values — through its `system_status` tool); later starts don't renegotiate it. Only `familiar secrets rewrap` changes mode or method. `systemd-creds --user` needs systemd 256 or newer.

In mode `reboot` a service restart takes the data key from the cache; after a system restart the cache is empty and the store is locked. **While the store is locked, the daemon starts only Postgres and the unlock endpoint** — workspace sync, plugins, inference, the agent container and the web UI wait. Unlock with `familiar secrets unlock` (passphrase or a recovery key); the daemon then continues starting. There is deliberately no unlock in the web UI or the chat.

Without a TPM, the systemd host key lies on the disk (SD card): the card or an image of it is enough to decrypt. With a TPM it isn't. Against theft of the whole device a TPM only helps together with Secure Boot.

## Recovery keys

Every wrap except `recovery` is bound to the machine or the passphrase; without a recovery key the store is lost after a hardware failure or a forgotten passphrase. A recovery key is 24 words (BIP39). Each one wraps the same data key in its own row, is shown exactly once and never stored. You can have several (`--label` says where each one is kept). While none exists, the host leaves a banner so the assistant reminds you.

| Situation | What to do | Data re-encrypted |
| --- | --- | --- |
| TPM added, mode or method changed | `familiar secrets rewrap` | no |
| New hardware, broken SD card | restore the database, then `familiar secrets recover` | no |
| Passphrase forgotten | `familiar secrets recover` (sets a new passphrase) | no |
| Recovery key lost | `familiar secrets recovery-key remove <id>`, then `recovery-key add` | no |
| Recovery key, passphrase or data key exposed | `familiar secrets rekey` (daemon stopped): new data key, all entries in one transaction, all recovery keys replaced | yes |

There is no time-based rotation.

## CLI

All commands run on the host under `familiar secrets` and work without a running daemon (they start Postgres for the duration of the command if needed). Values and passphrases are asked for at a hidden prompt, never taken as arguments; `set` also reads a piped value from stdin (for multi-line values).

| Command | Effect |
| --- | --- |
| `status` | Mode, chosen method, locked or unlocked, number of secrets and recovery keys |
| `unlock` | Mode `reboot`: unlock with the passphrase or a recovery key (the first unlock sets the passphrase). With a running daemon the input goes to its unlock endpoint, which also starts the waiting plugins; otherwise the CLI puts the data key into the cache |
| `lock` | Mode `reboot`: remove the data key from the cache and RAM |
| `passphrase` | Mode `reboot`: change the passphrase |
| `list [prefix] [--all]` | Names, approval and label. Names deeper than three levels are grouped per folder with their count, shown as `whatsapp/user/keys/*`; a folder as prefix opens it one level further, `--all` lists every name |
| `set <name> [--approval never\|first_use\|always] [--label …]` | Create or replace an entry |
| `delete <name>` | Delete an entry |
| `show <name>` | Print the plaintext (asks first, logged) |
| `log [name] [--limit n]` | Access log |
| `recovery-key add [--label …]` / `list` / `remove <id>` | Manage recovery keys |
| `recover` | Recreate the wrap of the configured mode with a recovery key |
| `rewrap` | Recreate the wrap for the configured mode / best method, remove the old one |
| `rekey` | New data key, re-encrypt everything, new recovery keys (daemon must be stopped) |

The daemon's unlock endpoint (`/secrets/` on the bastion) requires a second token, `tmp/.secrets-admin-token`, besides the bastion token. It is created per start and never given to the agent container, so the agent can neither reach the endpoint nor guess passphrases through it. Failed attempts are throttled (1 s, doubling, at most 5 min).

## Names

Names are `/`-separated segments of letters, digits, `_`, `.`, `@`, `+` and `-` (`inference/keys/openai`, `ms365/token-cache/user@example.com`). Conventions:

| Name | Used by |
| --- | --- |
| `inference/keys/<provider>` | LLM API key of a provider. The set of these secrets is the set of configured providers; `inference.defaultProvider` needs one. Also read by `transcribe-whisper` and `gpt-voice` (`openai`) and `featherless`. |
| `webserver/trusted-proxies/<name>` | Shared secret of `webserver.auth.trustedProxies.<name>`. |
| `mcp/<id>/<ENV_NAME>` | Value of a secret env var of an MCP server in `mcp.yml` (the entry keeps `value: ""`). |
| `telegram/bot-token` | Telegram bot token (from @BotFather). |
| `tailscale/auth-key` | Optional tailscale auth key for an unattended first login. |
| `ms365/token-cache/<upn>` | msal token cache of one Microsoft 365 login (written by `familiar ms365 login`, updated on every token refresh). |
| `tesla/auth` | Tesla login (written by `familiar tesla login`, updated on every token refresh). |
| `whatsapp/<user\|agent>/creds`, `…/keys/<type>/<id>` | WhatsApp pairing and Signal keys of each linked account (written by `familiar whatsapp link` / `link-agent` and while running). |
| `<plugin-id>/…` | Any other plugin's own secrets. |

Plugin login commands (`familiar ms365 login`, `tesla login`, `whatsapp link`, …) open the store the same way as `familiar secrets` (without a daemon they start Postgres for the duration of the command) and tell a running daemon which secrets they changed, so it restarts the plugin.

The tailscale plugin's trusted-proxy secret is not stored at all: it is random per plugin start, kept in RAM and handed to its proxy container through the environment.

The access log keeps `secrets.accessLogRetentionDays` days (default 90); a daily job deletes older entries.

`familiar secrets set` and `delete` apply to a running daemon at once: they trigger a config reload that rebuilds the inference providers, restarts the webserver for `webserver/*`, rebuilds the MCP server for `mcp/<id>/*` and restarts plugins whose manifest declares the name.

### Moving existing credentials

There is no automatic migration. `familiar config lint` (and the daemon start) report every credential still in `config.yml` as an error, and `mcp.yml` secret values as warnings (they are ignored), each with the command to run:

```sh
familiar secrets set inference/keys/openai              # was inference.apiKeys.openai
familiar secrets set webserver/trusted-proxies/authelia # was webserver.auth.trustedProxies.authelia.secret
familiar secrets set mcp/github/GITHUB_TOKEN            # was the env value in mcp.yml (keep value: "")
```

Then delete the old keys (`inference.apiKeys`, the proxies' `secret`, `core.bastionToken` — the bastion token is now random per start) and empty the secret values in `mcp.yml`.

Plugins warn at start about what they no longer read:

```sh
familiar secrets set telegram/bot-token                 # was telegram.botToken
familiar secrets set tailscale/auth-key                 # was tailscale.authKey
familiar secrets set ms365/token-cache/user@example.com < data/ms365/auth/user@example.com.json
familiar tesla login                                    # was data/tesla/auth.json
familiar whatsapp link                                  # was data/whatsapp/auth/ (link again)
```

Afterwards delete the old keys and files (`data/ms365/auth/`, `data/tesla/auth.json`, `data/whatsapp/auth/`, `data/whatsapp/agent-auth/`); `data/tailscale/proxy-secret` is removed by the plugin itself.

## Approval

Each entry has an approval policy, the only per-secret protection beyond encryption:

| Value | Behavior |
| --- | --- |
| `never` | handed out without asking |
| `first_use` | one approval per actor, remembered in RAM until the host restarts |
| `always` | approval on every read |

The approval gate isn't built yet. Until it is, `first_use` and `always` are granted automatically — like agent tools of level `approval` — and the access log records `auto-approved: approval gate not implemented`.

## Entering values

Values are never typed into a chat message: they would end up in the model context, logs and the messenger history. There are two ways in:

- **CLI:** `familiar secrets set <name>` (hidden prompt or stdin).
- **Chat input (`ask_secret`):** the assistant asks for a secret with the core tool `ask_secret` (`name`, required `title`, optional markdown `description`, optional regex `pattern` the whole value must match). The chat shows a dedicated input: a password card in the web chat, a masked prompt in `familiar cli-chat`. The value goes straight from that input to the host, which writes it under `name` (actor `host:secret-input`, label = title) and applies it like `familiar secrets set`. The assistant only learns whether it was stored or the user cancelled.

How `ask_secret` behaves:

- **Who may call it:** the tool is `privileged`; any valid name may be written, and the input says when it replaces an existing secret.
- **Where it asks:** a chat run asks in its own chat; any other run (cron, mail handler) asks on `core.defaultChatChannel`.
- **Supported chats:** only chats the familiar host serves itself (web chat, cli-chat) take secret input. Telegram, WhatsApp and other messengers deliberately don't, because the value would sit on the messenger's servers. There the tool fails with `SecretInputUnsupported`, and the assistant asks you to switch to the web chat or cli-chat, or to run `familiar secrets set`.
- **cli-chat:** the request waits until an interactive `familiar cli-chat` is open. The value reaches the daemon through the bastion's `/secret-input/` gateway, which needs the secrets admin token from `tmp/`, so the agent container can't use it.
- **While waiting:** the asking run is parked without holding a slot, as with an approval. The request expires after `approval.ttl` (default 6h).
- **Pattern:** a value that doesn't match the pattern is refused and the input stays open. An empty value or Ctrl-C (CLI), or **Cancel** (web), declines.
- **Audit:** the request (never the value) is kept in `secret_input_requests` with who settled it (`settled_by`). The write itself appears in `secret_access_log`.

**One-time values.** A plugin sometimes needs a value once and must not keep it, e.g. the SMS code of a login a browser automation performs. `ctx.secretInput.requestValue({ originEventId, agentrunId?, title, description?, pattern?, signal? })` shows the same protected input (password card in the web chat, masked prompt in cli-chat; never messengers), routed by the origin event like `ask_secret`. The card says the value is used once and not stored. The entered value goes only to the waiting plugin: it is not written to the secret store, not logged, and not applied. The promise resolves to `null` when the user cancels, the request expires (`approval.ttl`) or `signal` aborts. The request row (`is_one_time`, never the value) stays for the audit; a value entered after a daemon restart is refused, because nobody waits for it any more.

## For plugin authors

Declare the names your plugin may use in its manifest and use `ctx.secrets`:

```ts
export default definePlugin({
    id: "example",
    host: {
        secrets: ["example/*"],
        async start(ctx) {
            const token = await ctx.secrets.get("example/api-token");
            client.connect(token.reveal()); // reveal() at the point of use
        },
    },
});
```

- Access outside the declared patterns is denied and logged (`*` matches any characters, including `/`).
- `get` returns a `SecretValue`; `toString()`, `toJSON()` and `util.inspect` render `[secret]`, so a value that slips into a log line doesn't leak.
- `get` throws `SecretsLockedError` / `SecretNotFoundError` / `SecretAccessDeniedError`, each naming the secret.
- Plugins start only after the store is unlocked, so `ctx.secrets` works from `start` on.
- A chat plugin can offer secret input on its channel with `ctx.secretInput.registerChannel(channelId, { show, close })` and hand the entered value to `ctx.secretInput.submit` (or `cancel`). `listPending` / `subscribe` list and watch the channel's requests; `subscribe` works through the database, so a separate CLI process can use it. Never register a channel of a third-party messenger, and never log, echo or store the value.
- A plugin that backs the store with an external manager (1Password, Bitwarden) implements `SecretProvider` and calls `ctx.secrets.registerProvider` in `prepare()`. Exactly one provider is active (`secrets.provider`); approval and the access log stay in the broker. Selecting a provider other than `builtin` isn't supported yet.
