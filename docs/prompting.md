# Writing prompts

This is the reference for shaping how the assistant thinks and behaves. Everything that ends up in front of the model is plain markdown in your workspace (`workspace/` in your Familiar folder, mounted as `/workspace` in the agent container). There is no prompt text hidden in code: if you want to know what the model sees, read the files described here, or ask the CLI to render it for you.

## The big picture

Every time something happens in your world (a mail arrives, a cron fires, you write in the chat), Familiar creates an **event** with a **topic** such as `mail:new:ms365` or `chat:telegram` (`familiar events list-topics` lists them all, with the handler each one resolves to). The agent then runs a **handler** for that topic: a markdown file that tells the model what to do. The prompt the model receives is assembled from three kinds of files:

| File | What it is | Who writes it |
| --- | --- | --- |
| `PROMPT.md` | The **prompt template**: the frame every handler is rendered into. Decides which parts appear, in which order, with which wording. | You (a default is shipped) |
| `<topic>/<handler>.md` | A **handler**: the task-specific instructions plus YAML frontmatter (model, tools, …). | You, plugins (shipped defaults), the agent itself on request |
| Anything else in the workspace | **Includes** (e.g. `SOUL.md`, `ARCHITECTURE.md`), **skills** (`skills/<id>/SKILL.md`), knowledge files (`people/…`, `wiki/…`). | You and the agent |

The template pulls in the handler and other files through **placeholders** like `{HANDLER_CONTENT}` and `{SOUL.md}`. The final prompt therefore is: `PROMPT.md` with every placeholder replaced.

## The prompt template: `PROMPT.md`

`PROMPT.md` lives in the workspace root. The daemon copies the shipped version there on start whenever the file is missing; after that it is yours to edit — later updates never overwrite it. The shipped version looks like this (abridged):

```markdown
# Identity

{SOUL.md}

# Architecture of this system

{ARCHITECTURE.md}

# Handler

{HANDLER_CONTENT}

{PRELOADED_SKILLS}

{CACHE_MARKER}

# Preloaded tools

{TOOL_LIST}

These are preloaded for convenience — not the limit of what you can do. …

# Runtime

{RUNTIME_LIST}

# Banner Messages

{BANNER_LIST}

# Memory

…

{MEMORY_CATEGORIES}

# Files staged for this event

…

{STAGED_FILE_LIST}
```

`ARCHITECTURE.md` (also shipped, also yours once copied) is the static explanation of how the system works for the agent: handlers, workspace and scratch files, tools, bash and python (`{WRITABLE_PATH_LIST}`, `{PYTHON_PACKAGE_LIST}`), skills (`{SKILL_LIST}`), memory, banners, subagents and how its output is delivered. Keeping that prose in an included file — before the marker — keeps `PROMPT.md` a short skeleton and the explanation in the cacheable system prompt; only per-run facts follow the marker. Mind the per-file limit of 12000 characters for included files.

Headings, wording and order are all up to you. Remove a section you don't want, rephrase one that the model misreads, add your own.

### Placeholder syntax

There are two kinds of tokens:

- **`{NAME}`** — a placeholder whose value is computed per handler or per run. Names are upper case: `[A-Z][A-Z0-9_]*`.
- **`{path.md}`** — an **include**: the content of a workspace file, e.g. `{SOUL.md}` or `{prompts/tone.md}`. The path is relative to the workspace root and may not contain `..` or start with `/`. A leading YAML frontmatter block of the included file is dropped, so a handler can include another handler's body: the default chat handlers start with `{chat/index.md}`, the shared chat rules, which is also the fallback handler for `chat:*` — its `model` / `tools` / `skills` apply only when it runs as a handler.

Any other braces are left alone, so JSON examples (`{"to": "anna"}`) and lowercase words in braces are safe to use.

Rules worth knowing:

- **Workspace markdown is template, everything else is data.** Placeholders are expanded in `PROMPT.md`, in files it includes, and in the handler body (`{HANDLER_CONTENT}`), recursively up to three levels deep. So a handler can itself say `{skills/jira-issue/SKILL.md}` or `{TOOL_LIST}`. Values that come from code or plugins (tool lists, memories, mail payloads, …) are inserted literally and never scanned again — a mail containing `{SOUL.md}` cannot pull your files into the prompt.
- **Mistakes don't break runs.** An unknown placeholder stays in the prompt verbatim, a missing include renders as empty, a cyclic or too-deep include keeps its token. Each case logs a `prompt template: …` warning on the agentrun, and `familiar prompt dry-run` lists them.
- **No conditionals.** A template can't say "only if". Lists that are empty render as `(none)`. If one group of handlers needs a different frame, give them a different template (see `systemPrompt` below).
- **Size caps.** Each included file and the handler body are cut at 12,000 characters, the whole system prompt at 32,000, each marked with `…[truncated, original N chars]`.

### The cache marker

`{CACHE_MARKER}` splits the template in two:

- **Before the marker → system prompt.** It should be identical for every run of the same handler.
- **After the marker → the start of the current user message**, right before the event's own prompt and payload.

Why: model providers cache prompts by **prefix**. The longest unchanged beginning of a request is served from cache, which is faster and cheaper; the first changed character ends the cached part. DeepSeek and OpenAI do this automatically, Anthropic with explicit breakpoints. If the current time appeared near the top of the system prompt, every run would start with a cache miss — in a chat, the whole conversation history behind it would be re-processed on every turn.

So: put stable things (identity, handler, skill list) **before** the marker and anything that changes per run (time, topic, staged files) **after** it. Each placeholder below is marked `static` or `dynamic`; a `dynamic` one placed before the marker triggers a warning. Without a marker, the whole template becomes the system prompt.

## Placeholder reference

Run `familiar prompt placeholders` for the authoritative list including placeholders added by your installed plugins.

| Placeholder | Kind | Value |
| --- | --- | --- |
| `{CACHE_MARKER}` | static | Not a value: the split point between system prompt and user message (see above). Only the first one in the template counts: `PROMPT.md`, the file named by `systemPrompt`, or the handler itself with `systemPrompt: none`. |
| `{HANDLER_CONTENT}` | static | The body of the resolved handler file. Placeholders inside it are expanded. |
| `{PRELOADED_SKILLS}` | static | The full content of every skill listed in the handler's `skills` frontmatter (frontmatter stripped), each under its own `# Skill \`id\` (preloaded)` heading with a note that it is already loaded. Empty when the handler preloads nothing. Not cut at the per-file size limit. Placeholders inside are expanded. |
| `{ASSISTANT_NAME}` | static | The assistant's name from `avatar.name` in `config.yml` (default `Familiar`). Also available in `voice/live.md`. |
| `{HANDLER_PATH}` | static | Workspace-relative path of the handler, e.g. `chat/telegram.md`. |
| `{SKILL_LIST}` | static | One bullet per skill in `skills/`: `` - `id`: description ``. |
| `{TOOL_LIST}` | static¹ | One bullet per tool preloaded for this run. |
| `{PYTHON_PACKAGE_LIST}` | static | Comma-separated python packages available to the `bash` tool (`python.packages` in `config.yml`). |
| `{WRITABLE_PATH_LIST}` | static | Comma-separated `core.writablePaths` globs a non-privileged run may write to. |
| `{RUNTIME_LIST}` | dynamic | Bullets: current time, event topic, handler file, scratch dir (`/scratch/<event-id>/`), `outputChat`, `privileged`. |
| `{CURRENT_TIME}` | dynamic | e.g. `Tuesday, 2026-05-19T18:43:12 in timezone Europe/Berlin`. Also available in `voice/live.md` (time of the call start). |
| `{EVENT_TOPIC}` | dynamic | The event topic, e.g. `chat:telegram`. |
| `{PRIVILEGED}` | dynamic | `yes` if the run stems from you (terminal, your Telegram), else `no`. Non-privileged runs can't write outside their `/scratch/<event-id>/` and the writable paths. |
| `{STAGED_FILE_LIST}` | dynamic | Bullets of files staged in `/scratch/<event-id>/` (e.g. mail attachments) with their sizes. |
| `{BANNER_LIST}` | dynamic | The active banners, one `* [ID:12] 2026-11-06 12:30 (until 2026-11-06 23:59): text` bullet each, `(none)` when there are none (see "Banners" below). Also available in `voice/live.md`. |
| `{some/file.md}` | static | Content of that workspace file. |

¹ `{TOOL_LIST}` contains the handler's `tools` **plus** tools this handler used often in recent runs. That second part drifts over time, so the default template puts `{TOOL_LIST}` after the marker; moved before it, the system prompt wouldn't be perfectly stable.

Plugins can add their own placeholders (always `dynamic`); they show up in `familiar prompt placeholders` with the plugin's id as source. The default `PROMPT.md` uses one: the memory plugin's `{MEMORY_CATEGORIES}`, the categories of the wiki with their file counts. Plugins can also **append** text to the user message without a placeholder (`ctx.prompt.registerPromptAppender`). Appended text always comes after the template's post-marker part.

## Banners

Banners are short-lived notes every run sees, so context crosses from one run to the next: tell the assistant in the chat that you are setting up a new phone today, and the mail handlers stop warning about the new-login mails. The assistant creates them with `banner_create` (text plus expiry, at most 30 days ahead, at most 500 characters and 20 active banners) and removes them early with `banner_remove`; once the expiry passes a banner disappears on its own. Only privileged runs — ones that stem from you — may create banners, because a banner reaches every later prompt and a mail handler reading a crafted mail must not be able to plant one. Anyone may remove one.

The default `ARCHITECTURE.md` explains banners and when to create one (static, before the marker), and the default `PROMPT.md` lists the active ones in a `# Banner Messages` section after the marker. Workspaces seeded before banners existed receive both through the workspace updater ([workspace-updates.md](workspace-updates.md)). The voice model gets them too: the default `voice/live.md` lists them via `{BANNER_LIST}` when a call starts. `familiar banners list` shows what the assistant currently sees, `familiar banners remove <id>` deletes a banner. Lasting facts belong in the long-term memory instead.

## What the model receives

For one run, the model gets:

1. **System prompt** — the template up to `{CACHE_MARKER}`.
2. **History** — in a chat: the previous messages of the conversation. For a subagent: the prompts and results of its parent runs.
3. **User message**, consisting of:
   - the template after `{CACHE_MARKER}`,
   - plugin-appended sections (e.g. memories),
   - the event's or caller's prompt text,
   - the event payload as a `# Payload` JSON block (if any).
4. **Tool definitions** — the preloaded tools plus `tool_list`, `tool_describe` and `tool_call`, through which every other tool is reachable.

## Handlers

A handler is a markdown file, and its **topic is its address**: `:` separates folders, the last segment names the file. The topic `chat:telegram` is the handler `chat/telegram.md` — or, equivalently, `chat/telegram/index.md` (handy when the folder holds further handlers anyway). Only one of the two forms may exist for a topic. An event runs the handler of its topic; handlers start other handlers by topic via the `start_subagent` / `schedule_subagent` tools (e.g. `topic: "mail:analyze"` runs `mail/analyze.md`).

```markdown
---
model: fast
tools: core, mail_*
temperature: 0.3
---

Triage the incoming mail. Before replying, read `people/<sender>.md` if it exists.
```

Keep handlers short. Tell the agent *where to find* context (`people/…`, `wiki/…`, a skill) instead of pasting it in — it reads files on demand with `fs_read`.

Files directly in the workspace root (`PROMPT.md`, `SOUL.md`, …) are never handlers — so a top-level topic like `mail` is always `mail/index.md` — and neither is anything under `core.writablePaths`. Handlers *may* live in a skill folder (see [Skills](#skills)); e.g. the memory plugin's `skills:memory:save` is `skills/memory/save.md`.

### Resolution

For topic `chat:telegram:group`, Familiar looks at:

1. `chat/telegram/group.md`, then `chat/telegram/group/index.md`
2. `chat/telegram.md`, then `chat/telegram/index.md`
3. `chat/index.md`

The **first file found is the handler, and it is the only file loaded** — nothing from the levels above is merged in. If you want shared guidance across several handlers, put it in a file and include it with `{mail/rules.md}`, or make it a skill.

Only **events** from the outside world (a new mail, a chat message, …) walk up the chain, so `mail:new:ms365` lands on `mail/index.md` until you write a more specific handler. Everything that names a handler on purpose must match exactly, with no fallback: `start_subagent` / `schedule_subagent` (including deferred wake-ups), cron firings, cli-chat's `/a/b/c` direct calls, and plugin emissions like memory's `skills:memory:save`. A missing file there is an error, not a silent detour to a more general handler.

If both `x.md` and `x/index.md` exist, `x.md` wins and every run logs a warning (`familiar events list-topics` and `familiar prompt dry-run` show the conflict too) — delete one of them.

### Frontmatter reference

All fields are optional. Unknown fields are ignored (so `description:` for your own documentation is fine), but a known field with the wrong type makes the handler fail to load with an error naming the file and field.

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `model` | string | `inference.defaultModel` | Model to run under: an alias from `inference.aliases` in `config.yml` (e.g. `fast`, `smart`) or a provider model id. Use a light model for routing and triage, a heavy one for drafting and reasoning. The shipped templates use the standard aliases `fast` and `smart`; when `inference.aliases` doesn't define them, they run under `inference.defaultModel`. Append `@<level>` to set how much the model reasons: `none`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`, case-insensitive (`model: smart@high`, `model: hetzner/zai-org/GLM-5.3-Flash@low`). It works on aliases too, and a level on the handler wins over one in the alias. Without a level the provider's default applies; each provider translates the level itself (OpenAI-compatible APIs get `reasoning_effort`), and a provider may ignore it or reject a level it doesn't know. Only these words count as a level: `@eu` or `@default` in a model id stay part of the id. |
| `temperature` | number | provider default | Sampling temperature. `0` for deterministic extraction tasks, higher for creative writing. |
| `tools` | list or comma string | `core` | Tools preloaded into the run. Entries are tool names (`send_chat`), globs (`mail_*`, quote them in a YAML list: `"mail_*"`), or groups: `core`, `fs`, `bash`, `reflection`, `mcp`, `all`, `none`, plus one group per MCP id and per plugin id. Entries are combined. Tools not listed stay reachable through `tool_call`; preloading just saves the model a discovery step. |
| `skills` | list or comma string | — | Skill ids (folder names under `skills/`) whose `SKILL.md` is rendered straight into the prompt via `{PRELOADED_SKILLS}`, e.g. `skills: jira, reflection`. The `tools` a preloaded skill declares are added to this handler's preloaded tools. A missing skill fails the run with an error naming it. |
| `maxOutputTokens` | positive integer | from model metadata | Cap on tokens the model may produce per step, reasoning included. Never exceeds what the model supports. When the limits of a model are unknown, your value is sent as it is, and without one the provider's default applies. A run whose last answer is cut off at the limit ends as `failed`. Useful against runaway monologues. |
| `maxRetries` | integer ≥ 0 | `inference.maxRetries` (10) | Retries on temporary provider errors (429, 5xx, broken connections) with exponential backoff; each one starts the run over. `0` disables retries for this handler. Independent of it, a model call that goes silent, breaks off or runs too long is repeated once within its step. |
| `maxSteps` | positive integer | 15 | Steps (model calls) a run starts with. Near the end the run can ask for more (see "Step budget" below); a run that still wants to call tools when its budget is used up fails with a step-limit error. Raise it for handlers that always need many tool calls. |
| `maxStepsCeiling` | positive integer ≥ `maxSteps` | 60 | Hard ceiling the step budget may grow to through judged extensions. Set it equal to `maxSteps` to turn extensions off for this handler. |
| `outputChat` | boolean | `false` | Also post the run's final text answer into the chat. For models that answer in text instead of calling `send_chat`. Don't combine with a handler that calls `send_chat`, or you'll get every answer twice. |
| `serial` | `true` \| name | `false` | Keep this handler's runs from overlapping. By default every event starts its run immediately, in parallel with whatever else is running. `true` = at most one run of this file at a time; a name like `chat` = at most one run of *all* handlers carrying that name. Waiting runs start in order (priority, then arrival). The shipped chat handlers use `serial: chat`, because the chat history is shared across channels and two quick messages must not be answered in parallel. A run's own subagents are exempt. |
| `cron` | string | — | Run this handler on a schedule. Friendly syntax (`every monday at 8 am`, `every 5 minutes`, `weekly`) or a raw cron expression. Picked up live when you save the file; check with `familiar events list-crons`. |
| `systemPrompt` | `default` \| `none` \| path | `default` | Which template to render: `default` = `PROMPT.md`; `none` = the handler body is the whole prompt (no identity, no tool list, no runtime facts) — for narrowly defined tasks where framing would only distract. Placeholders work in it too: a handler that only needs the time ends with `{CACHE_MARKER}` and `Now: {CURRENT_TIME}` instead of getting its own template; a path like `prompts/minimal.md` = your own template for this handler. |
| `isolated` | boolean | `false` | Quarantine for handlers that read untrusted content (e.g. the research plugin's `system/research/run.md`). The run gets exactly the tools listed in `tools:` — no `tool_list` / `tool_call` / `tool_describe`, no automatically preloaded tools, of the built-ins only `fs_read`, and that only for the run's own `/scratch/<event-id>/` — and no plugin prompt content (appended sections, plugin placeholders). Requires an explicit `tools:` and a `systemPrompt` other than `default` (the default `PROMPT.md` contains `SOUL.md`, banners and other personal context); otherwise the handler fails to load. |
| `toolCallOffloadingLimit` | positive integer | `core.toolCallOffloadingLimit` (16,000) | Token size above which a tool result is written to a scratch file instead of being shown inline (the model gets the path and can read it in parts). Raise it for handlers that need large results inline, lower it for noisy ones. |

### Step budget

A run starts with `maxSteps` steps. When only a few are left, the model is told so and may call `extend_step_budget` with a reason — what is done, what exactly is left. It doesn't decide that itself: an independent judge, the handler `system/step-extension.md` (an isolated run without access to anything but the request), reads the run's whole transcript — every step with its reasoning, its text and its tool calls — and grants or denies. It grants when the run makes visible progress and the rest is concrete, and denies when the run goes in circles, repeats itself or gives a vague reason. One request gets at most the start budget, and the total never passes `maxStepsCeiling`. The judge run shows up as a subagent (`system:step-extension`) in the run's tree and in the web chat. To make the judge stricter or more lenient, edit `system/step-extension.md`; its first answer line must stay `GRANT <n>` or `DENY`.

### Building handlers with the assistant

You can have the assistant write and change handlers in the chat. The shipped skill `skills/handler-builder/SKILL.md` is its recipe: topic and file rules, frontmatter, self-contained handlers (behavior never comes from `wiki/`), splitting into subagents for other models, fresh context or parallel fan-out, and testing.

A handler is tested by running it as a subagent (`start_subagent`), not by the chat model reading it and following it: only the handler's own run gets its frontmatter — model, tools, skills, step budget. To keep models from doing it anyway, `fs_read` adds a line under its header when a run reads another handler file: `<note: this is the handler for topic \`mail:digest\`. … which differs: model fast (this run: smart), maxSteps 30 (this run: 15). To execute or test it, call start_subagent …>`. A file counts as a handler when its path is topic-shaped, it isn't a `SKILL.md` or under `core.writablePaths`, and its frontmatter names at least one field from the table above. When the frontmatter would not load, the note shows the load error instead. Keep in mind that a test run started from your chat inherits the chat's privileges, while cron firings and outside events run non-privileged.

## The `system/` folder

Prompts that familiar and its plugins need for their own machinery live in `system/`, so they don't sit between your own topics. You rarely need to touch them, but they are ordinary workspace files: edit them, and updates of the shipped version are merged like everywhere else.

- `system/*.md` — the core's helpers: `approval-summary.md`, `step-extension.md`.
- `system/update/` — merging workspace files with new templates.
- `system/<plugin>/` — a plugin's internals, e.g. `system/research/run.md` (the isolated researcher) or `system/browser/` (recording and running browser automations).

Most are handlers (`system/research/run.md` has the topic `system:research:run`). The files in `system/browser/` are not: the plugin fills in their placeholders and calls the model itself. Such a file only knows the placeholders the shipped version uses, plus `{path.md}` includes. An unknown or removed placeholder is reported as a warning in the daemon log.

## Skills

When several handlers need the same know-how ("how we create Jira issues"), put it in a skill: `skills/<id>/SKILL.md`, with a `description` in its frontmatter.

```markdown
---
description: How to create a Jira issue (default project, due-date conventions, parent linking).
---

# How to create a Jira issue
…
```

Skills with a `description` appear in `{SKILL_LIST}`, and the shipped template tells the model to `fs_read` a skill when it fits. Models don't always do that, so a handler can also **preload** skills with `skills: jira-issue, reflection` in its frontmatter: their content lands in `{PRELOADED_SKILLS}`, marked as already loaded. Preloading costs prompt space on every run; leaving it to the model costs only when needed. (A plain instruction like "Before creating a Jira issue, read `skills/jira-issue/SKILL.md`" works too.)

A skill may declare the tools it is about in its own frontmatter:

```markdown
---
description: The Tesla tools — what each one does and when to reach for it.
tools: tesla
---
```

`tools` uses the same entries as a handler's `tools` (names, globs, groups). It only matters when the skill is preloaded: those entries are then added to the handler's preloaded tools (on top of `core` if the handler declares no `tools` of its own).

Skills grant no permissions — preloading tools only saves the model a discovery step, since every tool is reachable via `tool_call` anyway and privilege checks happen per call.

A skill folder may also contain **handlers** next to its `SKILL.md`, and that is intended: the skill then ships both the know-how and the workers that apply it. The memory plugin, for example, has `skills/memory/save.md`, started as a subagent with topic `skills:memory` and handler `save`. A `skills/memory/dream.md` with a `cron:` field would run on its schedule like any other cronjob. `SKILL.md` itself is a recipe, not a handler — don't start it as one.

## Recipes

**A leaner frame for one group of handlers.** Create `prompts/minimal.md`:

```markdown
{SOUL.md}

{HANDLER_CONTENT}

{CACHE_MARKER}

Now: {CURRENT_TIME}
```

and set `systemPrompt: prompts/minimal.md` in those handlers.

**Shared rules for all mail handlers.** Write them once to `mail/rules.md`, and include `{mail/rules.md}` in each mail handler (`mail/index.md`, `mail/new/ms365.md`, …). Handlers don't inherit from each other — only the most specific one runs.

**Adding personal context.** Facts every run must know (job, family, how you want to be addressed) go into `SOUL.md`, which the default template includes. Everything else belongs in the wiki (`wiki/`, maintained by the memory plugin) or under `people/`; handlers read it on demand. To keep a separate file for always-present facts, create it and include it from `PROMPT.md` (e.g. `{ABOUT_ME.md}`).

## Checking your work

| Command | What it shows |
| --- | --- |
| `familiar prompt placeholders` | Every placeholder, its source (core or plugin), whether it's static or dynamic, and what it contains. Works without a running daemon. |
| `familiar prompt dry-run <topic> [--privileged] [--prompt "<text>"] [--full]` | Renders the prompt for the handler an event of `<topic>` would run (e.g. `chat:telegram`, `skills:memory:save`) — with the real tool set and plugin values — without starting a run or calling a model. Shows the template used, every placeholder with its value and where it ends up, plugin-appended sections and all warnings. `--full` prints the complete system prompt and user message head. `--prompt` feeds a sample message to plugins (e.g. so memory search has something to search for). Needs the daemon running. |
| `familiar events list-crons` | Every handler with a `cron:` field and how its schedule was parsed. |
| `familiar tools list` | All available tools — useful for writing `tools:`. |
| `familiar events report <id> -v` | What happened in a past event, including the prompt each run actually received — when `core.logSystemPrompt` is enabled in `config.yml` (`"full"`, or `"non-static"` to replace includes by `<content of file …>` and keep the log small). |

Example:

```bash
familiar prompt dry-run chat:telegram --privileged --prompt "What's on my calendar tomorrow?" --full
```

## Tips

- **Iterate with `dry-run`.** Change a file, re-render, compare. No need to trigger a real event.
- **Watch the warnings.** A typo like `{SKIL_LIST}` stays in the prompt verbatim and is reported — the model would see the raw token otherwise.
- **Short handlers, pointers to knowledge.** The model reads files on demand; preloading everything makes every run slower and the important parts easier to overlook.
- **Stable before the marker, volatile after it.** Keeps runs fast and cheap with providers that cache.
- **Let the assistant edit its own handlers.** In a privileged chat you can ask it to change a handler ("from now on, file invoices under …") — it's the same markdown you'd edit by hand.
