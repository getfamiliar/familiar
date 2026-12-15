# Research

Web research for your familiar without handing your data to the web. The agent asks a question with `research_query`; a separate, **isolated** researcher run searches and reads pages and writes a short report with sources. The researcher sees only the question — not your files, chat, memory or identity — and the report is cleaned before it comes back.

## How it works

1. **`research_query({query})`** (every handler, level `default`). The query is the only data that leaves the house, so it is checked first (see "Query check"). A refused query returns `QueryRejected` with the reasons; nothing is sent.
2. The plugin emits the exact, unprivileged event `research:run` with the query and the budget, and parks the calling run (no slot, no step timer).
3. The handler `research/run.md` runs with `isolated: true`: exactly the tools `research_search`, `research_fetch` and a `fs_read` restricted to its own `/scratch/<event-id>/`, no `tool_call`, no `PROMPT.md` / `SOUL.md`, no plugin prompt content. Its template `prompts/research.md` adds only the current date, time and time zone (`{CURRENT_TIME}`, after the cache marker).
4. Its final text is the report. The plugin sanitizes it (see "Report check") and wakes the caller, which gets `{report, sources, warnings, pageViews, searches, engines}`.

The researcher's tools carry the tool namespace `research`, so no other handler sees them, and they refuse every call that doesn't come from a running research request whose handler file is still `isolated: true` (`NotAResearchRun`).

## Query check

Deterministic, egress-DLP style. Allowed: names, companies, places, topics, up to 5 email addresses and 5 phone numbers, any number of http(s) URLs up to 64 characters each. Refused:

- longer than `research.maxQueryChars` (400) or more than 3 lines; invisible or text-direction characters; code blocks, JSON, CSV-like rows;
- credentials: PEM blocks, JWTs, known key formats (AWS, GitHub, GitLab, Slack, Google, Stripe, `sk-…`), `password=` / `token:` style assignments, long hex / base64 strings, random-looking tokens (Shannon entropy);
- payment card numbers (Luhn), IBANs (mod 97), other long digit runs;
- URLs with credentials, non-http schemes, `data:` URIs, URLs over 64 characters.

The researcher's own searches and fetches are not checked this way — it knows only the already checked query.

## Fetching pages

`research_fetch({url})` connects only to public addresses: the host is resolved by the plugin, every address must be public (no loopback, private, link-local, CGNAT, metadata or IPv6 equivalents) and the connection goes to exactly that address, so DNS rebinding doesn't help; ports 80 / 443 only, no credentials in URLs, every redirect hop checked again (at most 5). Requests look like a desktop Chrome following a link from a Google result page: Chrome's full header set in Chrome's order (client hints, fetch metadata, `Referer: https://www.google.com/` — Google sends only its origin), HTTP/2 when the server offers it, no cookies. Sites that recognize clients by their TLS handshake still refuse. Bodies are read up to `maxFetchBytes` (gzip, deflate, brotli, zstd). HTML is reduced to readable markdown: scripts, forms, embedded content and text hidden by attributes or inline styles (`display:none`, `font-size:0`, off-screen, …) are removed, the main content is extracted (Readability), images become their alt text, links are made absolute and only http(s) links stay, invisible characters and HTML comments go. Plain text, markdown and JSON are supported; PDFs and other types are refused. The answer is the markdown with YAML frontmatter (`url`, `finalUrl`, `title`, `chars`, `pageViewsLeft`); a page longer than `inlineFetchChars` is saved to the run's scratch directory (`savedAt`, `truncated: true`) and the researcher reads the rest with `fs_read`.

## Report check

Invisible characters, HTML comments and tags are removed; markdown and HTML images are removed (chat clients load them — an exfiltration channel); `javascript:` / `data:` links lose their target; links lose credentials and long or random query strings; chat-template tokens (`<|im_start|>`, `[INST]`, …) are removed and `system:` lines quoted; typical injection phrases are flagged; long encoded blobs are removed; the report is cut to `maxReportChars`. Every change is listed in `warnings`.

## Search providers

`research.search.engine`: `duckduckgo` (default, no key, the plugin's own client for the HTML endpoint), `tavily` or `firecrawl`. Keys live in the secret store:

```bash
familiar secrets set research/tavily-api-key
familiar secrets set research/firecrawl-api-key
```

Without a key, or when the provider fails, the search falls back to DuckDuckGo; the result names the engine and the reason.

## Settings

All optional, under `research:` in `config/config.yml` (see `config/config.example.yml`): `search.engine`, `maxPageViews` (6), `maxSearches` (4), `maxQueryChars` (400), `maxReportChars` (12000), `maxFetchBytes` (5 MiB), `fetchTimeoutMs` (20000), `timeoutMinutes` (10), `inlineFetchChars` (12000). Keep page views + searches well below the agent's 15 steps per run.

## Audit

Requests and every outbound access (search query or URL, engine, outcome, bytes) are stored in the postgres schema `research` (`requests`, `accesses`).

## Limits

- The query itself is the channel: whatever the agent puts into an allowed query reaches the search provider. The check stops structured data, not a sentence that paraphrases something private.
- Search providers and the fetched sites see the queries and URLs.
- Restarting the plugin (daemon restart or a config reload of `research.*`) fails research that is still running; the agent can ask again.
- Whoever can edit `research/run.md` decides what the researcher does; the tools refuse to work if it stops being `isolated: true`.
