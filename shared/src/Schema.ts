import { APPROVALS_DECIDED_CHANNEL } from "./Approval.js";
import { SECRET_INPUT_CHANGED_CHANNEL } from "./SecretInput.js";
import { TOOL_WAITS_SETTLED_CHANNEL } from "./ToolSuspend.js";

/**
 * SQL that defines the bus-state schema. Idempotent: every statement is
 * `IF NOT EXISTS` / `CREATE OR REPLACE` / `DROP IF EXISTS`, so it's safe
 * to run on every daemon start without a migrations framework.
 *
 * Two tables:
 *
 * - `events` is the immutable record of "the world said this happened".
 *   One row per external trigger, idempotency-keyed. Events do not
 *   participate in any worker state machine themselves; they are
 *   referenced by `agentruns` rows that do the actual work.
 * - `agentruns` is the assistant's response tree. Each row is one agent
 *   invocation. The container's input-event watcher inserts the root
 *   agentrun for each new event; child agentruns are spawned by the
 *   `schedule_subagent` (fire-and-forget when called without `when`) and
 *   `start_subagent` (suspending) tools inside a running handler.
 *
 * Four tables, five NOTIFY channels:
 *
 * - `events_new` — fires on INSERT into `events`. Wakes the container's
 *   input-event watcher.
 * - `events_state` — fires on state UPDATE on `events`. Lets host-side
 *   plugins wait for a specific event to settle.
 * - `agentruns_changed` — fires on INSERT and on state or model UPDATE
 *   on `agentruns`. Wakes the agentrun watcher; the model UPDATE (stamped
 *   once the run resolved its handler) lets progress views show the model
 *   while the run is still going. Payload format is
 *   `<event_id>:<id>` so subscribers can route on event_id without a
 *   JOIN.
 * - `stepresults_new` — fires on INSERT into `stepresults`. Lets host-side
 *   subscribers (e.g. `HostContext.events.emit`'s `onStep` callback) tail
 *   per-step audit rows as the agent loop produces them. Payload format
 *   is `<event_id>:<agent_run_id>:<id>` so subscribers can route on
 *   event_id without a JOIN.
 * - `chatmessages_new` — fires on INSERT into `chatmessages`. Lets
 *   host-side channel plugins (cli-chat, telegram, …) stream assistant
 *   replies. Payload format is `<channel_id>:<role>:<id>`; channel is
 *   JOINed from `events.preferred_chat_channel_id` so subscribers can
 *   filter on the prefix without a query roundtrip.
 */

export const EVENTS_NEW_CHANNEL = "events_new";
export const EVENTS_STATE_CHANNEL = "events_state";
export const AGENTRUNS_CHANNEL = "agentruns_changed";
export const STEPRESULTS_NEW_CHANNEL = "stepresults_new";
export const CHATMESSAGES_NEW_CHANNEL = "chatmessages_new";
/**
 * NOTIFY channel for `scheduled_subagents` mutations. Payload format is
 * `<key>:<op>` where `op` is `u` (insert / update) or `d` (delete). The
 * host-side `ScheduledSubagentScheduler` listens here to install or
 * cancel Croner jobs as the agent schedules / unschedules one-off
 * subagents.
 */
export const SCHEDULED_SUBAGENTS_CHANNEL = "scheduled_subagents_changed";

/**
 * Topic regex used by the topic check constraints and by the container
 * runtime when resolving handler files. One word (word characters and
 * dashes), optionally followed by any number of `:`-prefixed sub-topic
 * words. Examples: `mail`, `chat:cli`, `mail:extract-style`,
 * `chat:telegram:group:reaction`.
 *
 * The topic is a handler's whole address: `a:b:c` names the single file
 * `a/b/c.md` (or its folder form `a/b/c/index.md`). Events fall back up
 * the chain (`a:b`, `a`) when that file is missing; everything else must
 * match exactly (see `HandlerResolution.ts`).
 */
export const TOPIC_PATTERN = "^[\\w-]+(:[\\w-]+)*$";

export const SCHEMA_SQL = `
-- Drop legacy single-table artifacts from before the events/agentruns
-- split. Safe no-ops on fresh databases. The current schema reuses the
-- name events_notify_new() for its own NOTIFY function, so we do NOT
-- drop it here (CREATE OR REPLACE FUNCTION below handles the update);
-- dropping would fail anyway once the current events_new_trg exists.
DROP TRIGGER IF EXISTS events_notify_changed_trg ON events;
DROP TRIGGER IF EXISTS events_notify_new_trg ON events;
DROP FUNCTION IF EXISTS events_notify_changed();
DROP INDEX IF EXISTS events_pending_priority_idx;
DROP INDEX IF EXISTS events_state_priority_idx;

CREATE TABLE IF NOT EXISTS events (
  id              bigserial PRIMARY KEY,
  topic           text NOT NULL,
  priority        smallint NOT NULL DEFAULT 50,
  state           text NOT NULL DEFAULT 'pending',
  payload         jsonb NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key text UNIQUE,
  privileged      boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT events_topic_format CHECK (topic ~ '${TOPIC_PATTERN}')
);

-- Drop legacy columns from earlier schema generations. Single-instance
-- project; column drops are fine.
ALTER TABLE events DROP COLUMN IF EXISTS supervisor_prompt;
ALTER TABLE events DROP COLUMN IF EXISTS causation_chain;

-- Chat-aware event metadata. \`is_chat\` opts into automatic user-message
-- persistence in EventBus.add; \`preferred_chat_channel_id\` names the
-- channel an assistant reply should reach the user on. The container is
-- channel-blind — both fields are read host-side (for routing) or via
-- JOIN inside the chatmessages NOTIFY trigger.
ALTER TABLE events ADD COLUMN IF NOT EXISTS is_chat boolean NOT NULL DEFAULT false;
ALTER TABLE events ADD COLUMN IF NOT EXISTS preferred_chat_channel_id text;
-- Required for non-chat events (validated at \`EventBus.add\` time and at
-- the type level via \`NewEvent\`'s discriminated union); always null for
-- chat events because the user's text in \`chatmessages\` already serves
-- as the agent-visible "what happened" message. The EventWatcher copies
-- this verbatim into the root \`agentruns.prompt\` so the agent sees the
-- emitter's framing without the EventWatcher having to reach into the
-- payload schema.
ALTER TABLE events ADD COLUMN IF NOT EXISTS prompt text;
-- The topic is the handler's whole address now; the separate start
-- handler basename is gone.
ALTER TABLE events DROP COLUMN IF EXISTS start_handler;
-- When true the topic must name an existing handler file exactly; when
-- false (world events) handler resolution falls back up the topic chain.
-- Copied onto the root agentrun by the input-event watcher.
ALTER TABLE events ADD COLUMN IF NOT EXISTS is_exact_topic boolean NOT NULL DEFAULT false;
-- Privileged events originate from a trusted user-input source (operator
-- at the local terminal via cli-chat, operator on Telegram). The flag
-- propagates verbatim to the root agentrun and to every child agentrun
-- spawned via schedule_subagent / start_subagent, so future system tools can
-- gate risky reads / writes (editing SOUL.md etc.) on whether the run
-- descends from a trusted input. Default false: any plugin that doesn't
-- explicitly opt in produces non-privileged events.
ALTER TABLE events ADD COLUMN IF NOT EXISTS privileged boolean NOT NULL DEFAULT false;
-- Handler topic of the lineage that caused this event, for tool
-- namespaces. Set only on events fired by a deferred schedule_subagent
-- (the scheduling run's effective origin); NULL for everything a user,
-- plugin or cron emits, which then counts as its own origin. Copied onto
-- the root agentrun by the input-event watcher.
ALTER TABLE events ADD COLUMN IF NOT EXISTS origin_topic text;
-- When true and the event ends in 'failed', \`HostContextImpl.emitAndAwait\`
-- writes a role='assistant' chatmessage with the failure text before
-- rejecting handle.settled. Default false: only chat plugins (cli-chat,
-- telegram) opt in. See [[outputChatOnFailure]] on NewEvent for the
-- rationale.
ALTER TABLE events ADD COLUMN IF NOT EXISTS output_chat_on_failure boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS events_state_priority_idx
  ON events (state, priority DESC, id ASC);
CREATE INDEX IF NOT EXISTS events_topic_idx ON events (topic);

CREATE TABLE IF NOT EXISTS agentruns (
  id                 bigserial PRIMARY KEY,
  event_id           bigint NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  parent_agentrun_id bigint REFERENCES agentruns(id) ON DELETE CASCADE,
  topic              text NOT NULL,
  priority           smallint NOT NULL DEFAULT 50,
  state              text NOT NULL DEFAULT 'pending',
  prompt             text,
  payload            jsonb NOT NULL DEFAULT '{}'::jsonb,
  result             jsonb,
  result_text        text,
  error              text,
  privileged         boolean NOT NULL DEFAULT false,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agentruns_topic_format CHECK (topic ~ '${TOPIC_PATTERN}')
);

-- Forward-compat ALTER for databases created before result_text landed.
-- Safe no-op on fresh databases where the column already exists.
ALTER TABLE agentruns ADD COLUMN IF NOT EXISTS result_text text;
-- The topic is the handler's whole address; the basename column is gone.
ALTER TABLE agentruns DROP COLUMN IF EXISTS handler;
-- Whether handler resolution must match the topic exactly. Root
-- agentruns copy the event's flag; spawned children are always exact.
ALTER TABLE agentruns ADD COLUMN IF NOT EXISTS is_exact_topic boolean NOT NULL DEFAULT true;
-- Inherited from the originating event (root agentrun) or parent
-- agentrun (children spawned via schedule_subagent / start_subagent). See
-- the matching ALTER on the events table for the trust-model rationale.
ALTER TABLE agentruns ADD COLUMN IF NOT EXISTS privileged boolean NOT NULL DEFAULT false;
-- Effective origin of the lineage for tool namespaces: children copy
-- their parent's effective origin (its origin_topic, else its own
-- handler topic); root rows copy events.origin_topic. NULL ⇒ the run is
-- its own origin (the topic of its resolved handler file).
ALTER TABLE agentruns ADD COLUMN IF NOT EXISTS origin_topic text;
-- Number of retry attempts already made on this agentrun. Bumped each
-- time AgentRunner postpones the row due to a retryable inference
-- error (APICallError.isRetryable). Capped per-handler via maxRetries
-- (frontmatter override) or globally via inference.maxRetries.
ALTER TABLE agentruns ADD COLUMN IF NOT EXISTS retry_count int NOT NULL DEFAULT 0;
-- Earliest moment the agentrun watcher is allowed to re-claim this
-- row. NULL = claim immediately (default for fresh rows). A future
-- timestamp = leave the row alone until then; the watcher's claim
-- query gates on this so a parked row doesn't waste the slot while
-- other agentruns (potentially using different models) can still run.
ALTER TABLE agentruns ADD COLUMN IF NOT EXISTS not_before timestamptz;
-- Resolved model id for this agentrun, of the form
-- \`<provider>/<modelId>\` (e.g. \`featherless/zai-org/GLM-5.1\`).
-- Populated by AgentRunner once it builds the model client; stays
-- NULL for any agentrun that never reached generate() (failed at
-- handler-load time, etc.).
ALTER TABLE agentruns ADD COLUMN IF NOT EXISTS model text;
-- Workspace-relative path of the handler file this run executed (e.g.
-- 'mail/index.md' for topic 'mail:new:ms365' without a file of its own).
-- Stamped by AgentRunner once the file is loaded; NULL when none loaded.
ALTER TABLE agentruns ADD COLUMN IF NOT EXISTS handler_path text;
-- Resolved prompt (rendered prompt template: system prompt, then
-- user-message head) used for this agentrun. Populated by AgentRunner
-- only when core.logSystemPrompt is true; otherwise NULL. Surfaced
-- by the report layer's Agentrun Start section when the consumer
-- opts into withDetails.
ALTER TABLE agentruns ADD COLUMN IF NOT EXISTS system_prompt text;
-- Verbatim model-message array assembled for the first agent.generate()
-- call (prior history + the run's leading user turn). Populated by
-- AgentRunner only when inference.captureInitialMessageHistory is true;
-- otherwise NULL. Surfaced by the report layer's -vv view so an operator
-- can see exactly what was sent into the model loop.
ALTER TABLE agentruns ADD COLUMN IF NOT EXISTS initial_messages jsonb;

-- Distinguishes how a child agentrun was spawned.
--   NULL        — root agentrun (created by the input-event watcher, no parent).
--   'scheduled' — fire-and-forget child spawned by \`schedule_subagent\` without
--                 a future \`when\` (immediate dispatch under the same event).
--   'started'   — synchronous child spawned via the \`start_subagent\` tool; the
--                 parent is parked in state='waiting' until this row settles.
-- The Scheduler reads this column to decide whether settling a row should
-- wake a waiting parent.
ALTER TABLE agentruns ADD COLUMN IF NOT EXISTS calltype text;
ALTER TABLE agentruns DROP CONSTRAINT IF EXISTS agentruns_calltype_format;
ALTER TABLE agentruns ADD CONSTRAINT agentruns_calltype_format
  CHECK (calltype IS NULL OR calltype IN ('scheduled','started'));

-- Partial index for the "are all started children of $parent settled?"
-- check the Scheduler runs after every 'started' child settles. Indexes
-- only the rows that actually participate in the question.
CREATE INDEX IF NOT EXISTS agentruns_parent_calltype_state_idx
  ON agentruns (parent_agentrun_id, state)
  WHERE calltype = 'started';

-- Forward-compat: relax the topic CHECK constraint to allow arbitrarily
-- deep \`a:b:c:…\` topics. CREATE TABLE IF NOT EXISTS above doesn't
-- update existing constraints, so we drop+re-add unconditionally. The
-- DROP IF EXISTS / ADD pair is idempotent.
ALTER TABLE events DROP CONSTRAINT IF EXISTS events_topic_format;
ALTER TABLE events ADD CONSTRAINT events_topic_format CHECK (topic ~ '${TOPIC_PATTERN}');
ALTER TABLE agentruns DROP CONSTRAINT IF EXISTS agentruns_topic_format;
ALTER TABLE agentruns ADD CONSTRAINT agentruns_topic_format CHECK (topic ~ '${TOPIC_PATTERN}');

CREATE INDEX IF NOT EXISTS agentruns_state_priority_idx
  ON agentruns (state, priority DESC, id ASC);
CREATE INDEX IF NOT EXISTS agentruns_event_id_idx ON agentruns (event_id);
CREATE INDEX IF NOT EXISTS agentruns_parent_idx ON agentruns (parent_agentrun_id);

CREATE TABLE IF NOT EXISTS stepresults (
  id              bigserial PRIMARY KEY,
  agent_run_id    bigint NOT NULL REFERENCES agentruns(id) ON DELETE CASCADE,
  event_id        bigint NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  step_number     int    NOT NULL,
  finish_reason   text   NOT NULL,
  result_text     text,
  reasoning_text  text,
  input_tokens    int,
  output_tokens   int,
  total_tokens    int,
  tool_call_count int    NOT NULL DEFAULT 0,
  tool_calls      jsonb  NOT NULL DEFAULT '[]'::jsonb,
  tool_results    jsonb  NOT NULL DEFAULT '[]'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stepresults_step_number_unique UNIQUE (agent_run_id, step_number)
);

CREATE INDEX IF NOT EXISTS stepresults_agent_run_id_idx ON stepresults (agent_run_id);
CREATE INDEX IF NOT EXISTS stepresults_event_id_idx     ON stepresults (event_id);

-- AI SDK per-step usage breakdown
-- (LanguageModelUsage.inputTokenDetails / outputTokenDetails). Each
-- column is NULL when the provider doesn't report that detail.
ALTER TABLE stepresults ADD COLUMN IF NOT EXISTS input_tokens_no_cache    int;
ALTER TABLE stepresults ADD COLUMN IF NOT EXISTS input_tokens_cache_read  int;
ALTER TABLE stepresults ADD COLUMN IF NOT EXISTS input_tokens_cache_write int;
ALTER TABLE stepresults ADD COLUMN IF NOT EXISTS output_tokens_text       int;
ALTER TABLE stepresults ADD COLUMN IF NOT EXISTS output_tokens_reasoning  int;
-- Full step object snapshot, populated only when the operator opts
-- in via inference.captureRawStepResultToDatabase: true. Used to
-- inspect provider-specific fields (Anthropic cache control,
-- OpenAI logprobs, ...) that don't fit dedicated columns.
ALTER TABLE stepresults ADD COLUMN IF NOT EXISTS raw_result jsonb;

-- ───────── chatmessages ─────────
--
-- Persistent chat history across all channels. Each row links to the
-- event whose lifecycle the message belongs to:
--   * For role='user': the event the host plugin emitted with isChat=true.
--   * For role='assistant': the event whose agentrun called send_chat.
-- The channel is reachable via JOIN to events.preferred_chat_channel_id;
-- there is intentionally no channel_id column here — channel routing is
-- a host-side concern, the container never names a channel.
--
-- delivered_at is set when ANY listener returns true from its async
-- handler. New subscribers replay all undelivered matching rows on
-- registration so a message produced when nobody was listening is still
-- delivered later.
CREATE TABLE IF NOT EXISTS chatmessages (
  id           bigserial PRIMARY KEY,
  event_id     bigint NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  role         text NOT NULL CHECK (role IN ('user','assistant')),
  text_content text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz
);

CREATE INDEX IF NOT EXISTS chatmessages_event_idx
  ON chatmessages (event_id);
CREATE INDEX IF NOT EXISTS chatmessages_undelivered_idx
  ON chatmessages (created_at) WHERE delivered_at IS NULL;

-- ───────── NOTIFY triggers ─────────

CREATE OR REPLACE FUNCTION events_notify_new() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('${EVENTS_NEW_CHANNEL}', NEW.id::text);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS events_new_trg ON events;
CREATE TRIGGER events_new_trg
  AFTER INSERT ON events
  FOR EACH ROW EXECUTE FUNCTION events_notify_new();

CREATE OR REPLACE FUNCTION events_notify_state() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('${EVENTS_STATE_CHANNEL}', NEW.id::text || ':' || NEW.state);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS events_state_trg ON events;
CREATE TRIGGER events_state_trg
  AFTER UPDATE OF state ON events
  FOR EACH ROW EXECUTE FUNCTION events_notify_state();

CREATE OR REPLACE FUNCTION agentruns_notify_changed() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify(
    '${AGENTRUNS_CHANNEL}',
    NEW.event_id::text || ':' || NEW.id::text
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS agentruns_notify_changed_trg ON agentruns;
CREATE TRIGGER agentruns_notify_changed_trg
  AFTER INSERT OR UPDATE OF state, model ON agentruns
  FOR EACH ROW EXECUTE FUNCTION agentruns_notify_changed();

CREATE OR REPLACE FUNCTION stepresults_notify_new() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify(
    '${STEPRESULTS_NEW_CHANNEL}',
    NEW.event_id::text || ':' || NEW.agent_run_id::text || ':' || NEW.id::text
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS stepresults_new_trg ON stepresults;
CREATE TRIGGER stepresults_new_trg
  AFTER INSERT ON stepresults
  FOR EACH ROW EXECUTE FUNCTION stepresults_notify_new();

-- chatmessages NOTIFY: payload is "<channel_id>:<role>:<id>". Channel
-- comes from the parent event's preferred_chat_channel_id, JOINed at
-- trigger time. Empty channel becomes empty prefix — listeners will
-- filter it out unless they explicitly subscribe to channelId="".
CREATE OR REPLACE FUNCTION chatmessages_notify_new() RETURNS trigger AS $$
DECLARE
  channel text;
BEGIN
  SELECT preferred_chat_channel_id INTO channel FROM events WHERE id = NEW.event_id;
  PERFORM pg_notify(
    '${CHATMESSAGES_NEW_CHANNEL}',
    COALESCE(channel, '') || ':' || NEW.role || ':' || NEW.id::text
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS chatmessages_new_trg ON chatmessages;
CREATE TRIGGER chatmessages_new_trg
  AFTER INSERT ON chatmessages
  FOR EACH ROW EXECUTE FUNCTION chatmessages_notify_new();

-- ───────── calendars + calendar_events ─────────
--
-- Plugin-agnostic calendar data layer. \`calendars\` lists every
-- subscription (own or shared) any provider plugin (ms365, future
-- google/caldav) has surfaced; \`calendar_events\` stores every
-- instance. Providers persist every occurrence of a recurring
-- series independently (no master-expansion in core).
--
-- Identity:
--   * \`calendars.unique_key\` is the provider's stable id. Uniqueness
--     within \`(plugin_id, unique_key)\` lets multiple providers
--     coexist.
--   * \`calendar_events.id\` is provider-prefixed (e.g. \`ms365:<graph-id>\`)
--     so collisions across providers are impossible by construction.
--
-- Refresh reconciliation uses a scan-generation tag: a refresh walk
-- bumps \`calendars.scan_generation\`, upserts every event in window
-- with the new value, then DELETEs events whose generation is older
-- than the calendar's current value.

CREATE TABLE IF NOT EXISTS calendars (
  id              bigserial PRIMARY KEY,
  plugin_id       text NOT NULL,
  unique_key      text NOT NULL,
  name            text NOT NULL,
  type            text NOT NULL CHECK (type IN ('own','shared')),
  owner_name      text,
  scan_generation int  NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (plugin_id, unique_key)
);

-- The provider's own "default calendar" flag (Graph's
-- \`isDefaultCalendar\`). Used by \`CalendarService.resolveDefaultCalendar\`
-- as the fallback when \`core.defaultCalendar\` is unset — we pick the
-- first registered calendar (lowest id) flagged here. Added via
-- ALTER so existing databases don't need a schema reset.
ALTER TABLE calendars ADD COLUMN IF NOT EXISTS is_default smallint NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS calendars_plugin_id_idx ON calendars (plugin_id);

CREATE TABLE IF NOT EXISTS calendar_events (
  id                  text PRIMARY KEY,
  calendar_id         bigint NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
  series_master_id    text,
  type                text NOT NULL CHECK (type IN ('singleInstance','occurrence','exception','seriesMaster')),
  subject             text,
  start_dt            text NOT NULL,
  end_dt              text NOT NULL,
  event_tz            text,
  is_all_day          smallint NOT NULL DEFAULT 0,
  is_cancelled        smallint NOT NULL DEFAULT 0,
  show_as             text,
  sensitivity         text,
  importance          text,
  location            text,
  is_online_meeting   smallint NOT NULL DEFAULT 0,
  online_meeting_url  text,
  organizer_name      text,
  organizer_email     text,
  response_status     text,
  attendees_json      jsonb,
  body                text,
  attachments         jsonb,
  scan_generation     int  NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS calendar_events_window_idx
  ON calendar_events (calendar_id, start_dt);
CREATE INDEX IF NOT EXISTS calendar_events_series_idx
  ON calendar_events (series_master_id);
CREATE INDEX IF NOT EXISTS calendar_events_generation_idx
  ON calendar_events (calendar_id, scan_generation);

-- ───────── scheduled_subagents ─────────
--
-- One-off agent-scheduled wake-ups. Each row is upserted by the
-- container's \`schedule_subagent\` tool and read by the host-side
-- \`ScheduledSubagentScheduler\`, which installs a Croner job per row
-- and atomically deletes the row when it fires. \`key\` is the
-- agent-supplied unique id used for replace-on-conflict semantics
-- ("rescheduling a key overwrites the previous timing"). \`fire_at\`
-- is the UTC firing time; the agent passes wall-clock-in-\`core.timezone\`
-- and the container projects to UTC before insert. On daemon startup,
-- past-due rows are deleted with a warn log; future rows are
-- reinstalled. See [[feedback_agent_facing_format]] — UTC storage,
-- local-tz projection at every agent-facing edge.
CREATE TABLE IF NOT EXISTS scheduled_subagents (
  key         text PRIMARY KEY,
  fire_at     timestamptz NOT NULL,
  topic       text NOT NULL,
  prompt      text,
  payload     jsonb NOT NULL DEFAULT '{}'::jsonb,
  priority    smallint NOT NULL DEFAULT 50,
  privileged  boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT scheduled_subagents_topic_format CHECK (topic ~ '${TOPIC_PATTERN}')
);

-- The topic is the handler's whole address; the basename column is gone.
ALTER TABLE scheduled_subagents DROP COLUMN IF EXISTS handler;
-- Effective origin of the scheduling run (tool namespaces); the firing
-- path puts it on the new event as events.origin_topic.
ALTER TABLE scheduled_subagents ADD COLUMN IF NOT EXISTS origin_topic text;
-- Re-add the topic CHECK so a widened TOPIC_PATTERN reaches existing tables.
ALTER TABLE scheduled_subagents DROP CONSTRAINT IF EXISTS scheduled_subagents_topic_format;
ALTER TABLE scheduled_subagents ADD CONSTRAINT scheduled_subagents_topic_format CHECK (topic ~ '${TOPIC_PATTERN}');

CREATE INDEX IF NOT EXISTS scheduled_subagents_fire_at_idx
  ON scheduled_subagents (fire_at);

CREATE OR REPLACE FUNCTION scheduled_subagents_notify_changed() RETURNS trigger AS $$
DECLARE
  payload_key text;
  op text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    payload_key := OLD.key;
    op := 'd';
  ELSE
    payload_key := NEW.key;
    op := 'u';
  END IF;
  PERFORM pg_notify('${SCHEDULED_SUBAGENTS_CHANNEL}', payload_key || ':' || op);
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS scheduled_subagents_notify_changed_trg ON scheduled_subagents;
CREATE TRIGGER scheduled_subagents_notify_changed_trg
  AFTER INSERT OR UPDATE OR DELETE ON scheduled_subagents
  FOR EACH ROW EXECUTE FUNCTION scheduled_subagents_notify_changed();

-- ───────── inference_events ─────────
--
-- Append-only audit trail of every upstream model HTTP call attempt.
-- Written by AgentRunner on each generate() outcome (success / retryable /
-- fatal). Read by the host-side \`inference_status\` reflection tool to
-- answer "is this model misbehaving right now?". One row per attempt;
-- retries write multiple rows. NULL agent_run_id is kept for runs whose
-- row was later deleted (parent event cascade) so the historical signal
-- survives.
CREATE TABLE IF NOT EXISTS inference_events (
  id            bigserial PRIMARY KEY,
  provider      text NOT NULL,
  model         text NOT NULL,
  agent_run_id  bigint REFERENCES agentruns(id) ON DELETE SET NULL,
  outcome       text NOT NULL CHECK (outcome IN ('success','retryable','fatal')),
  status_code   int,
  error_excerpt text,
  occurred_at   timestamptz NOT NULL DEFAULT now()
);

-- Set only for a model call the agent container cut off or that broke off
-- mid-stream: how long it ran, and what had arrived by then (reasoning,
-- text, tool arguments; possibly empty).
ALTER TABLE inference_events ADD COLUMN IF NOT EXISTS duration_ms int;
ALTER TABLE inference_events ADD COLUMN IF NOT EXISTS partial_output text;

CREATE INDEX IF NOT EXISTS inference_events_agent_run_idx
  ON inference_events (agent_run_id);
CREATE INDEX IF NOT EXISTS inference_events_model_time_idx
  ON inference_events (model, occurred_at DESC);
CREATE INDEX IF NOT EXISTS inference_events_occurred_at_idx
  ON inference_events (occurred_at DESC);

-- ───────── tool_calls ─────────
--
-- Append-only record of every tool invocation an agentrun attempted,
-- tagged with the resolved handler markdown path and whether the call
-- threw. Written by the tool wrapper in the container's ToolsFactory on
-- each execute() outcome. Read by the heuristic tool-preloader
-- (ToolCallBus.topToolsForHandler): the tools a handler successfully
-- used across its recent non-error runs get loaded up front on the next
-- run, so warm handlers rarely need a tool_list / tool_call round-trip.
-- NULL agent_run_id survives a parent-event cascade so the historical
-- usage signal outlives the run row.
CREATE TABLE IF NOT EXISTS tool_calls (
  id           bigserial PRIMARY KEY,
  agent_run_id bigint REFERENCES agentruns(id) ON DELETE SET NULL,
  handler_path text NOT NULL,
  tool_name    text NOT NULL,
  successful   boolean NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS tool_calls_handler_run_idx
  ON tool_calls (handler_path, agent_run_id DESC);
CREATE INDEX IF NOT EXISTS tool_calls_created_at_idx
  ON tool_calls (created_at DESC);

-- ───────── file_reads ─────────
--
-- Append-only record of every workspace file an agentrun read with
-- fs_read (workspace-relative path; scratch files are not recorded).
-- Written fire-and-forget by the container's fs_read tool, read on the
-- host through ctx.workspaceReads (e.g. the memory plugin ranks wiki
-- files by how often they are read). The host's FileReadsGc deletes
-- rows older than core.fileReadRetentionDays. One row per fs_read call,
-- so a file read in several chunks appears several times; consumers
-- count distinct agent runs.
CREATE TABLE IF NOT EXISTS file_reads (
  id           bigserial PRIMARY KEY,
  path         text NOT NULL,
  agent_run_id bigint REFERENCES agentruns(id) ON DELETE SET NULL,
  event_id     bigint REFERENCES events(id) ON DELETE SET NULL,
  handler_path text NOT NULL,
  read_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS file_reads_path_idx
  ON file_reads (path, read_at DESC);
CREATE INDEX IF NOT EXISTS file_reads_read_at_idx
  ON file_reads (read_at);

-- ───────── web_login_tokens / web_sessions ─────────
--
-- Authentication state of the host webserver (host-only; the container
-- never reads these). A login token is a one-time link minted by
-- \`familiar web login\`; redeeming it deletes the row and creates a
-- session. Only sha256 hashes of tokens are stored, never the tokens.
CREATE TABLE IF NOT EXISTS web_login_tokens (
  token_hash  text PRIMARY KEY,
  login       text NOT NULL,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS web_sessions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash    text NOT NULL UNIQUE,
  login         text NOT NULL,
  user_agent    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL
);

-- ───────── banners ─────────
--
-- Short-lived notes the agent leaves for every later agentrun (e.g. "the
-- user is setting up a new phone today"). Active banners are rendered
-- into each prompt via the core {BANNER_LIST} placeholder; a banner
-- disappears once \`expires_at\` passes (expired rows are deleted lazily
-- by \`BannerBus\` on read / create). The created_by_* columns are the
-- audit trail: which run (and topic) left the note.
CREATE TABLE IF NOT EXISTS banners (
  id                      bigserial PRIMARY KEY,
  text                    text NOT NULL,
  expires_at              timestamptz NOT NULL,
  created_by_agentrun_id  bigint REFERENCES agentruns(id) ON DELETE SET NULL,
  created_by_topic        text,
  created_at              timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS banners_expires_at_idx
  ON banners (expires_at);

-- ───────── secret store ─────────
--
-- Encrypted secrets of plugins and host components, owned by the host's
-- secret broker (\`host/src/secrets/\`). Every row is sealed with
-- XChaCha20-Poly1305 under the data key (DEK); the AAD binds name,
-- format and approval, so editing those columns makes the row unreadable.
-- \`secret_keys\` holds the DEK wrapped per unlock path (at most one
-- \`host\` and one \`passphrase\` wrap, any number of \`recovery\` wraps).
-- The access log never contains values. The agent container never reads
-- these tables.
CREATE TABLE IF NOT EXISTS secrets (
  name        text PRIMARY KEY,
  approval    text NOT NULL DEFAULT 'never'
              CHECK (approval IN ('never', 'first_use', 'always')),
  label       text,
  format      smallint NOT NULL DEFAULT 1,
  nonce       bytea NOT NULL,
  ciphertext  bytea NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS secret_keys (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  wrap        text NOT NULL CHECK (wrap IN ('host', 'passphrase', 'recovery')),
  label       text,
  wrapped_dek bytea NOT NULL,
  kdf_params  jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS secret_keys_one_unlock
  ON secret_keys (wrap) WHERE wrap <> 'recovery';

CREATE TABLE IF NOT EXISTS secret_access_log (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  name        text NOT NULL,
  action      text NOT NULL CHECK (action IN ('get', 'set', 'delete', 'denied')),
  actor       text NOT NULL,
  detail      text
);

CREATE INDEX IF NOT EXISTS secret_access_log_name_at_idx
  ON secret_access_log (name, at);

-- ───────── approvals ─────────
--
-- The approval gate (host/src/approvals/): one row per tool call of an
-- approval-level tool the user has to allow. Owned by the host; the agent
-- container never reads or writes it — it only receives the
-- approvals_decided NOTIFY that wakes the parked run.
--   hash          sha256 over origin event id, tool key and canonical args;
--                 a replayed run finds its earlier approval through it.
--   waiting_*     the run (and tool call) currently parked on the approval;
--                 re-pointed when a replay attaches.
--   prepared_at   summary run finished (or failed); ready for delivery.
--   delivered_at  request reached the chat channel.
--   message_ref   channel-specific reference of the request message.
CREATE TABLE IF NOT EXISTS approvals (
  id                    text PRIMARY KEY,
  hash                  text NOT NULL,
  origin_type           text NOT NULL CHECK (origin_type IN ('chat', 'handler')),
  origin_id             bigint NOT NULL,
  origin_topic          text NOT NULL,
  tool                  text NOT NULL,
  args                  jsonb NOT NULL DEFAULT '{}'::jsonb,
  summary               text,
  status                text NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'allowed', 'denied', 'expired', 'superseded', 'consumed')),
  feedback              text,
  channel               text,
  message_ref           text,
  waiting_agentrun_id   bigint,
  waiting_tool_call_id  text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  expires_at            timestamptz NOT NULL,
  prepared_at           timestamptz,
  delivered_at          timestamptz,
  decided_at            timestamptz,
  decided_by            text,
  decided_via           text
);

CREATE INDEX IF NOT EXISTS approvals_hash_idx ON approvals (hash, created_at DESC);
CREATE INDEX IF NOT EXISTS approvals_status_idx ON approvals (status, expires_at);

CREATE OR REPLACE FUNCTION approvals_notify_decided() RETURNS trigger AS $$
BEGIN
  IF OLD.status = 'pending' AND NEW.status <> 'pending'
     AND NEW.waiting_agentrun_id IS NOT NULL AND NEW.waiting_tool_call_id IS NOT NULL THEN
    PERFORM pg_notify(
      '${APPROVALS_DECIDED_CHANNEL}',
      NEW.waiting_agentrun_id::text || ':' || NEW.waiting_tool_call_id
    );
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS approvals_notify_decided_trg ON approvals;
CREATE TRIGGER approvals_notify_decided_trg
  AFTER UPDATE OF status ON approvals
  FOR EACH ROW EXECUTE FUNCTION approvals_notify_decided();

-- ───────── tool waits ─────────
--
-- Suspended host tool calls (shared/src/ToolSuspend.ts): a host tool that
-- has to wait (e.g. for the user) returns a suspension instead of blocking
-- its HTTP call; the container parks the run until the host settles the
-- wait. The settle UPDATE NOTIFYs tool_waits_settled with
-- <agentrunId>:<toolCallId>, the same payload format as approvals_decided.
CREATE TABLE IF NOT EXISTS tool_waits (
  id            text PRIMARY KEY,
  agentrun_id   bigint NOT NULL REFERENCES agentruns(id) ON DELETE CASCADE,
  tool_call_id  text NOT NULL,
  tool          text NOT NULL,
  state         text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'settled')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  settled_at    timestamptz
);

CREATE INDEX IF NOT EXISTS tool_waits_agentrun_idx ON tool_waits (agentrun_id);

CREATE OR REPLACE FUNCTION tool_waits_notify_settled() RETURNS trigger AS $$
BEGIN
  IF OLD.state = 'pending' AND NEW.state = 'settled' THEN
    PERFORM pg_notify(
      '${TOOL_WAITS_SETTLED_CHANNEL}',
      NEW.agentrun_id::text || ':' || NEW.tool_call_id
    );
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS tool_waits_notify_settled_trg ON tool_waits;
CREATE TRIGGER tool_waits_notify_settled_trg
  AFTER UPDATE OF state ON tool_waits
  FOR EACH ROW EXECUTE FUNCTION tool_waits_notify_settled();

-- ───────── secret input ─────────
--
-- Requests of the core tool ask_secret (host/src/secret-input/): the user
-- types a secret into the chat UI, the host writes it into the secret
-- store. The value is never stored here (nor anywhere outside the secret
-- store). wait_id is the tool wait the parked ask_secret call waits on;
-- apply_report is the markdown report of the reload that applied the new
-- secret to the running daemon.
CREATE TABLE IF NOT EXISTS secret_input_requests (
  id               text PRIMARY KEY,
  wait_id          text,
  origin_event_id  bigint NOT NULL,
  agentrun_id      bigint NOT NULL,
  secret_name      text NOT NULL,
  title            text NOT NULL,
  description      text,
  pattern          text,
  is_overwrite     boolean NOT NULL DEFAULT false,
  channel          text NOT NULL,
  message_ref      text,
  status           text NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'stored', 'cancelled', 'expired', 'superseded')),
  apply_report     text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL,
  settled_at       timestamptz,
  settled_by       text
);

-- One-time values (a 2FA code a plugin needs during a run): is_one_time
-- requests hand the value to the waiting plugin and never store it;
-- secret_name then only labels the request. Plugin requests may have no
-- agentrun (e.g. a browser test run started from the web UI).
ALTER TABLE secret_input_requests ADD COLUMN IF NOT EXISTS is_one_time boolean NOT NULL DEFAULT false;
ALTER TABLE secret_input_requests ALTER COLUMN agentrun_id DROP NOT NULL;

CREATE INDEX IF NOT EXISTS secret_input_requests_status_idx
  ON secret_input_requests (status, channel, created_at);

CREATE OR REPLACE FUNCTION secret_input_notify_changed() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('${SECRET_INPUT_CHANGED_CHANNEL}', NEW.channel || ':' || NEW.id);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS secret_input_notify_changed_trg ON secret_input_requests;
CREATE TRIGGER secret_input_notify_changed_trg
  AFTER INSERT OR UPDATE OF status ON secret_input_requests
  FOR EACH ROW EXECUTE FUNCTION secret_input_notify_changed();
`;

/**
 * SQL fragment that flips the parent event's terminal state when the
 * **root** agentrun settles. Run inside the same transaction as the
 * agentrun's terminal UPDATE.
 *
 * The event's outcome mirrors the root agentrun's outcome. Non-root
 * agentruns — `start_subagent` children that surface their result back
 * to the parent, and `schedule_subagent` immediate-mode children that
 * the parent fired and forgot — are out-of-band side effects. They
 * never flip the event on their own; the root decides.
 *
 * Settling a non-root agentrun is therefore a no-op for this update
 * (the EXISTS guard fails). Settling the root writes the event's
 * terminal state to the root's terminal state directly.
 *
 * Parameters (in order):
 *   $1 = event_id (bigint, as string)
 *   $2 = id of the just-settled agentrun (bigint, as string)
 *   $3 = state of the just-settled agentrun ('done' | 'failed')
 */
export const EVENT_TERMINAL_UPDATE_SQL = `
UPDATE events
SET state = $3, updated_at = now()
WHERE id = $1
  AND state = 'running'
  AND EXISTS (
    SELECT 1 FROM agentruns
    WHERE id = $2
      AND event_id = $1
      AND parent_agentrun_id IS NULL
  )
`;
