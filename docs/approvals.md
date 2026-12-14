# Approvals

Some tool calls only run after you allowed them: sending a mail, sharing a file, writing to a third-party system. The assistant calls the tool as usual; the host holds the call, asks you, and executes it once you allow it. The assistant then gets the real result. If you deny, it gets the denial and your feedback, and the tool does not run. If you don't answer in time, the request expires and the assistant learns that. The assistant never sees a "pending" state and has no tool to create, read or decide approvals.

## Which calls need approval

Every tool has a security level (see [agent-tools.md](agent-tools.md#security-level)). Calls of `approval`-level tools are gated, in every run:

- Plugin and core tools set their level in code (e.g. `mail_send_*`).
- MCP tools get it from the `approval:` globs of their entry in `config/mcp.yml` (see [mcp.md](mcp.md)).

Each call is approved on its own. A permission like "allow this tool for the next hour" does not exist.

## Where you are asked

- **A chat message caused the call** (Telegram, web chat, cli-chat, …): the request appears in the same chat. Your next message is the answer: `ja`, `ok`, `yes`, 👍 or 👌 allows; `nein` or `no` denies; anything else denies and goes to the assistant as feedback ("not to him, send it to the team address"). While a request is open, the chat waits for your decision. Several requests from one chat come one after the other.
- **A handler caused it** (incoming mail, cron job, …): the request goes to `core.defaultChatChannel`. Here your answer must name the request — a button, a reply to the request message, or `/approve <id> allow|deny [feedback]`. Any other message is an ordinary chat message.
- **Voice calls** can't show buttons; their requests go to `core.defaultChatChannel` as well.
- **Web interface**: *Approvals* in the menu lists every open request with summary, tool, origin, creation and expiry time, and all parameters with their full values. Allow and Deny (with optional feedback) work there too. Requests decided elsewhere disappear.

A request shows a short summary written by the assistant (handler `system/approval-summary.md` in your workspace — edit it to change the style), every parameter cut to 200 characters (a cut value ends with "…" and names its length), the tool, the origin and the expiry time. If the request would exceed 3,500 characters, parameters are left out and it points to the web interface. The parameters shown come from the real call, not from the summary.

After the decision the request is marked as settled in the chat (in Telegram the message is edited and the buttons disappear). An answer to a request that is no longer open is refused with a note.

## Waiting, restarts and replays

A waiting run holds no slot and doesn't count against the step timeout. If the daemon restarts meanwhile, the event is replayed from the start; when the assistant makes the same call again (same event, tool and arguments), it attaches to the open request instead of asking again, and a decision taken in the meantime applies. A request whose run was replaced by a different call is marked as no longer valid. An allowed request is used once: the host executes exactly the approved arguments and marks the request used.

Anything unclear denies: no channel to ask on, a failed delivery, an internal error.

## Configuration

All keys are optional and read per use (`familiar config reload` applies a change):

```yaml
approval:
  ttl: 6h                  # requests expire after this (30m, 1d, 1h30m, …)
  maxPending: 20           # beyond this many open requests, calls are refused at once
  summaryValueChars: 2000  # per-value cut in what the summary handler sees
```

Every decision is logged with who decided, through which channel and when (table `approvals`: `decided_by`, `decided_via`, `decided_at`).

## For plugin authors

A chat plugin connects its channel through `ctx.approvals` (`shared/src/Plugin.ts`):

- `registerChannel(channelId, { send, markResolved })` — `send(view)` shows a request (`view.text` is ready-to-send markdown) and returns a message reference; `markResolved(ref, view)` updates it once settled. Without a provider, requests reach the channel as ordinary assistant chat messages.
- `decide({ id | messageRef, channelId, decision, feedback?, decidedBy })` — record a button click.
- `redirectChannel(channelId)` — for channels that can't take decisions.
- `listPending()` — open requests as views.

Pass `replyToMessageRef` (same format as your `send` returned) and `chatSender` on chat events, so replies to a request decide it and the decider is recorded.

A plugin can also ask for approval of something it is about to do itself — not a tool call, e.g. a browser automation step the user ticked "ask me before this step": `ctx.approvals.request({ originEventId, agentrunId?, title, summary, details, signal? })` resolves to `{ allowed: true }` or `{ allowed: false, reason, feedback? }` (`denied` with the user's text, `expired`, `withdrawn` when `signal` aborted, `unavailable` when there is no channel or `approval.maxPending` is reached). It uses the same table, routing (by the origin event), channels, `/approvals` page and `approval.ttl` as tool approvals; the plugin's `summary` replaces the summary handler, `title` appears as `<plugin-id>: <title>` where tool names do, and `details` as the parameters. Nothing is executed by the host and no agent run is woken: the plugin acts on the outcome. Plugin approvals have no parked tool call, so a replayed agent run never supersedes them as orphans. Daemon only.

Secret input (`ask_secret`, see [secrets.md](secrets.md#entering-values)) uses the same routing (chat run → its own channel, anything else → `core.defaultChatChannel`, redirected channels → default) and the same parking of the run, but its own plugin surface `ctx.secretInput`. Only channels served by the familiar host itself may register there.
