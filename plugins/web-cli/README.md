# @getfamiliar/plugin-web-cli

A console in the web UI (**Settings → Console**) that runs `familiar` CLI commands on the host — every command the terminal offers, with colors, tables, prompts and spinners, and nothing else: there is no shell.

## How it works

- Each line you enter is split into arguments by the plugin itself (quotes `'…'` / `"…"` and `\` escapes group words; `;`, `|`, `$()`, `*` and `~` are plain text) and run as `familiar <arguments>` in its own pseudo terminal on the host: the same node, the same CLI entry and the same instance folder as the daemon (`ctx.cli`). It is spawned directly, never through `/bin/sh`.
- While a command runs, your keystrokes go to it, so interactive prompts (`config set`, `secrets set`, `tools add-mcp`) and `familiar cli-chat` work as in a terminal. Ctrl-C goes to the command.
- Idle, the console has its own line editor: history (↑/↓, kept in the browser), cursor keys, Ctrl-A/E/U/K/W, Ctrl-L, and **Tab completion** of commands, subcommands and `--options` from the CLI's command tree. `help` (or an empty line) shows `familiar --help`, `clear` clears the screen.
- Closing the page or the connection ends a running command with its whole process group (SIGHUP, SIGKILL after 3 s).

## Security model

- Only users signed in to the web UI (`webserver.auth.users`) reach the console; the socket needs a same-origin handshake like every plugin socket.
- Refused: `init`, `start`, `stop` (they manage the daemon this console runs in) and `psql` (its `\!` would open a shell in the Postgres container). Use a terminal on the host for them.
- Secrets you type into a hidden prompt (`familiar secrets set`) travel from the browser to the command's terminal and are not logged. The log records who ran which command line and its exit code.

## Requirements

The pseudo terminals come from `@lydell/node-pty`, which ships prebuilt binaries for Linux, macOS and Windows (x64 and arm64), so the host needs no compiler. On another platform a command fails with a message in the console.
