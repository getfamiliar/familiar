# Models and providers

How Familiar finds a model, how to add a provider and how to point handlers at models. Settings live in the `inference` group of `config.yml`; edit them with `config_set` and apply with `config_reload` like any other setting (see SKILL.md).

## Where models come from

- **models.dev catalogue.** The host downloads the public catalogue `https://models.dev/api.json` (at daemon start when stale, then daily). For every provider in it, it knows how to talk to it (SDK type, API address) and for every model its context window, output limit and whether it supports tool calls and reasoning. You don't configure any of that. For a model id the catalogue lacks (a provider's own alias such as `syn:large:text`, or a brand-new model), it asks the provider's own model list for the limits.
- **Plugin providers.** Providers models.dev doesn't list come from plugins, e.g. `featherless` from the featherless plugin.
- **A provider is enabled by its API key.** The set of secrets `inference/keys/<provider>` *is* the set of providers. For a models.dev provider, storing its key is all it takes — no other entry. Use the models.dev provider id exactly (`openai`, `anthropic`, `deepseek`, `google`, `mistral`, `groq`, `xai`, …); a key under an unknown name makes `config_reload` fail with "not a known provider". Familiar supports providers whose models.dev entry uses one of these SDKs: OpenAI, Anthropic, Google, Groq, Mistral, xAI, DeepSeek, or the generic OpenAI-compatible one (then models.dev must list the provider's API address). Others are refused with the supported list in the error — tell the user instead of trying workarounds.

## Adding a provider

1. Find the provider id and the model ids on models.dev (provider page → model id column). If you can't look it up, ask the user; never guess an id.
2. Ask for the key with `ask_secret`, name `inference/keys/<provider-id>`, with a description of where the user gets it (the provider's API key page). Never in a chat message. In a terminal the user can run `familiar secrets set inference/keys/<provider-id>` instead.
3. The key applies by itself (the secret store triggers a reload); the reload report shows errors if the provider can't be resolved.
4. Point models at it (below), `config_reload`, and check with `inference_status` after the next runs.

## Model refs

Wherever a model is named — `inference.defaultModel`, an alias value, a handler's `model:`, a plugin setting like `browser.models.pilot` — the same syntax applies:

| Form | Meaning |
| --- | --- |
| `<provider>/<model-id>` | That model at that provider: `deepseek/deepseek-v4-pro`, `anthropic/claude-sonnet-5-5`. The part before the first `/` counts as provider only when it is an enabled provider (has a key). |
| `<model-id>` | A bare id under `inference.defaultProvider`. Model ids may contain `/` themselves (`zai-org/GLM-5.1` at featherless). |
| `<alias>` | A name from `inference.aliases` (`fast`, `smart`, or your own). Single level: an alias value can't name another alias. |

**Reasoning level.** Any ref may end in `@<level>`: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` (case-insensitive) — e.g. `smart@high`, `deepseek/deepseek-v4-pro@low`. It sets how much the model thinks before answering; without it the provider's default applies. A level on the handler (`model: smart@high`) wins over one in the alias value. Only these words count as a level: in `requesty/gpt-5.4@eu` the `@eu` stays part of the model id. Each provider maps the level itself; a model without reasoning ignores it or the provider rejects it — check the model's reasoning flag on models.dev and `inference_status` after a change.

## The settings

- `inference.defaultProvider` — provider for bare ids; must have a key.
- `inference.defaultModel` — model for handlers without `model:`; may be an alias or carry `@<level>`.
- `inference.aliases` — name → ref. The shipped handlers use `fast` (routing, bookkeeping, triage) and `smart` (drafting, judgment); undefined, both fall back to `defaultModel`. Add your own names (letters, digits, `_`, `-`) and use them in handlers: `config_set inference.aliases.deep "deepseek/deepseek-v4-pro@high"`. Swapping a model for every handler that uses an alias is one `config_set`.
- `inference.concurrency` — max parallel requests per provider (`featherless: 1`) or per `<provider>/<model-id>` (most specific wins), for plans with a slot limit. Extra requests wait in a queue.
- `inference.maxRetries`, `inference.firstTokenTimeout` / `streamIdleTimeout` / `requestTimeout` — retries on temporary provider errors and call time limits; change only when `inference_status` or failed runs point there.

All of them apply from the next run on, without a restart.

## Before switching a model

- The model must support **tool calls** (models.dev `tool_call`) — handlers can't work without them.
- Its context window should fit the job; chat and long mail threads need a large one.
- Prefer changing an alias over editing many handlers. Tell the user which handlers use the alias (`fs_grep` for `model: <alias>`) before changing it.
