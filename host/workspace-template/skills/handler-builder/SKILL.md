---
name: handler-builder
description: Build, change and test handler files — new automations, cronjobs, reactions to mails or chat events, subagent workflows. Covers topic addresses, frontmatter, writing the body, splitting into subagents and how to test a handler correctly (as a subagent, never by following it yourself).
---

# Building handlers

A handler is a markdown file that runs for one topic: an event from the outside world (`mail:new:ms365`), a cron schedule, or another handler starting it as a subagent. Its frontmatter decides *how* the run works (model, tools, step budget, …), its body *what* it does.

## Handler, skill or memory?

- **Handler**: a reaction to a topic — "when X happens, do Y", "every Monday, do Z".
- **Skill** (`skills/<id>/SKILL.md`): know-how several handlers share ("how we create Jira issues"). Handlers preload it with `skills:` or name it in their body.
- **Memory / wiki**: facts about the world (people, projects, preferences), written with `memory_save`.

**Handlers are self-contained.** Everything that defines a handler's behavior — its steps, rules, exceptions, recipients, thresholds — lives in the handler itself, in a file it includes (`{mail/digest-rules.md}`, next to the handler) or in a skill. Never put a handler's instructions into `wiki/` and never tell a handler to read `wiki/` files as its "extended context" or "configuration": the wiki is memory, nightly jobs rewrite, merge and dedupe it, and non-privileged runs (e.g. one reading an incoming mail) can write it. A handler that takes its behavior from there becomes unpredictable and can be steered from outside. A handler may *look up facts* in memory (who is this sender?), but its behavior must not depend on how a wiki page happens to be worded today.

## Address and location

- The topic is the path: `:` separates folders, the last segment names the file. `mail:digest` is `mail/digest.md` — or the folder form `mail/digest/index.md`. Only one of the two may exist.
- Handlers live in at least one folder; files in the workspace root are never handlers, so the topic `mail` is `mail/index.md`.
- Every path segment is a topic word: letters, digits, `_` and `-` only — no dots or spaces.
- Nothing under the writable paths (`core.writablePaths`, e.g. `wiki/**`, `files/**`) is ever loaded as a handler.
- Events from the outside world fall back up the topic chain (`mail/new/ms365.md` → `mail/new.md` → `mail/index.md`). Everything that names a handler on purpose — `start_subagent`, `schedule_subagent`, cron — needs the exact file.

## Frontmatter

All fields are optional.

| Field | Use |
| --- | --- |
| `model` | `fast` for routing, triage and simple steps, `smart` for drafting and reasoning. Append a reasoning level when needed: `smart@high`. |
| `tools` | Tools preloaded into the run: names, globs (`mail_*`, quoted in a YAML list) or groups (`core`, `fs`, `bash`, one group per MCP / plugin). Default `core`. Every other tool stays reachable through `tool_call`; preloading saves discovery steps. |
| `skills` | Skill ids whose `SKILL.md` goes into the prompt — use this instead of "read skill X first", which models skip. |
| `maxSteps` | Steps (model calls) the run starts with, default 15. Raise it for handlers that always need many tool calls. |
| `maxStepsCeiling` | How far the budget may grow through judged extensions, default 60. Equal to `maxSteps` turns extensions off. |
| `outputChat` | `true`: the final text answer is posted to the chat. For handlers whose job is to answer the user. Don't combine with a body that calls `send_chat`, or every answer arrives twice. Background handlers leave it off and use `send_chat` only for what the user must know. |
| `cron` | Schedule: `every monday at 8 am`, `every 5 minutes`, `weekly` or a raw cron expression. Active as soon as the file is saved. |
| `serial` | `true`: at most one run of this file at a time; a name (`chat`): at most one run of all handlers with that name. For handlers that must not overlap. |
| `systemPrompt` | `default` (`PROMPT.md`, with identity, tools, banners), `none` (only the handler body — for narrow, mechanical tasks) or a template path. |
| `temperature` | `0` for extraction, higher for creative writing. |
| `maxRetries`, `maxOutputTokens`, `toolCallOffloadingLimit`, `isolated` | Rarely needed; `isolated` is a quarantine for handlers reading untrusted content and requires an explicit `tools:` and `systemPrompt` other than `default`. |

## Writing the body

- Keep it short and concrete: the goal, the steps, the decisions with their criteria, and what the result is (a chat message, a file, a mail draft, a short status text for the caller).
- Say *where* context is (a person file, an included rules file, a skill) instead of pasting it in.
- Shared text between handlers goes into an included file (`{mail/rules.md}`) or a skill, not into copies.
- Describe the input: which payload fields an event brings, or what the calling handler passes in `prompt` / `payload`.
- Mind privileges: cron firings and events from the outside world (mail, webhooks, messages of other people) run non-privileged — they can only write the writable paths and their scratch dir, and privileged tools refuse. Only runs that stem from the user's own chat (and their subagents) are privileged.
- End condition: say when the handler is done and what it must not do (e.g. "never send the mail, only create a draft").

## Splitting into subagents

`start_subagent({topic, prompt, payload})` runs another handler and waits for its final text; `schedule_subagent` starts one without waiting (or later, with `when`, and `key` to make rescheduling idempotent). Split a handler when a part needs

- **another model or tool set**: triage with `fast`, drafting with `smart`;
- **a fresh context**: a large intermediate result shouldn't weigh on the rest of the run;
- **parallelism**: independent parts (one per mailbox, per project, per document) run at the same time when you call `start_subagent` several times in the same step — the caller resumes once all of them have finished. For fire-and-forget fan-out use `schedule_subagent`.

The lineage depth is limited (default 3 levels), so keep trees flat.

## Testing a handler

**Never test a handler by reading it and following its instructions yourself.** Your run keeps your own model, step budget, tools and chat context — the handler's frontmatter does not apply, the test tells you little and burns your steps. `fs_read` reminds you of this with a `<note: …>` line when you read another handler file, and shows a load error there when the frontmatter is broken.

Run it as a subagent instead:

1. `start_subagent({topic: "<the handler's topic>", prompt, payload})` — the run gets exactly the handler's frontmatter, a fresh context and its own budget.
2. Imitate the real trigger: for a cron handler use the prompt `The cronjob has fired`; for an event handler pass a realistic `payload` shaped like the real event's; for a handler another handler starts, pass what that caller would.
3. **Side effects are real.** A test run sends mails, writes files and posts messages like a real one. Ask the user before a test with outside effects, or say in the `prompt` that it is a dry run and what it must not do.
4. Check the result, then look into the run itself (skill `reflection`: `event_report` / `agentrun_report`): model used, steps needed, tool calls, errors. Adjust and test again.

How a test run differs from the real thing:

- It inherits *your* privileges. Started from the user's chat it is privileged, while a real cron firing or mail event runs non-privileged — writes and privileged tools that work in the test can fail for real.
- Tools restricted to certain topic namespaces follow the origin of the run tree, so a test started from the chat may miss tools the real event would have.
- It sees your run's prompt and result as prior context instead of nothing (cron) or the event alone.
- With `outputChat: true`, its answer is posted to the chat.
- `serial` doesn't hold it back, since you are its ancestor.

After changing a handler that reacts to real events, a past event can be replayed with `event_replay` — only under the replay rules of the `reflection` skill, since its side effects happen again.

## Checklist

- The path matches the intended topic, and there is no twin (`x.md` next to `x/index.md`).
- The frontmatter loads (no load error in the `fs_read` note) and fits the job: model, tools, skills, step budget, `outputChat` *or* `send_chat`.
- The handler is self-contained: its behavior doesn't come from `wiki/`.
- A test run as a subagent went through with the expected result and a reasonable number of steps.
