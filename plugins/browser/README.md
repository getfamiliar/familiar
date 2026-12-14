# Browser automations (`@getfamiliar/plugin-browser`)

Recorded, self-healing browser automations. You record an automation once in the web UI by telling a browser, step by step, what to do; the assistant later runs it by id and gets text, data or files back. It never gets a free browser: only the automations you recorded exist, and each one may only reach the domains you allowed.

An automation can do all of it at once: read information, fetch files and change something. Every run returns a markdown answer, plus the raw data its steps extracted, the files it downloaded (they land in the event's scratch folder) and — when it has one — the outcome of its **control check**, a final look at the page that proves the change worked (a failed check fails the run). The assistant adds a control check when the automation changes something.

## Enabling

Add the package to `config/plugins` and restart the daemon (or `familiar config reload`). The first start builds (dev) or pulls (installed) the `familiar-browser` image. Settings: [`docs/config.md`](../../docs/config.md#browser-automations). The web UI gets a menu item **Browser**.

## Recording

**Browser → New automation**: give an id (`a-z0-9_-`; the assistant calls it by this) and the start page. A browser starts; you see it live and type instructions into the chat beside it (or below it — a toggle next to the tabs switches between side by side and stacked; stacked, the live view sticks to the top while you scroll the chat and shrinks to a quarter of the height at most) — "log in", "open the invoices", "for every invoice of the list: download the PDF".

- The assistant performs each instruction as small steps. Every step that ran is recorded, and its **expected outcome** is derived afterwards from what changed on the page: a new URL, a text that disappeared (a closed cookie banner) or a stable text that appeared — never dates, amounts or counts. The assistant sees that change and may replace the expectation or drop it. That check, not the click itself, decides later whether a run worked; a step without one is checked by the step after it.
- Steps can carry a condition **"only if"** (URL matches / text is shown), e.g. a cookie banner that may already be answered: a run skips the step when that state isn't there.
- **Paths:** the browser profile is kept between runs, so later runs are often still logged in. A login is recorded as a path ("if *Anmelden* is shown: log in"), and the assistant then looks at the logged-in case and adds it as a second path ("if *Abmelden* is shown: nothing to do"). A run waits until one of the known states shows, takes the first path whose state it sees and checks that every path ends in the same state. Before finishing, the assistant is reminded once if it has not looked at the logged-in case.
- **Your turn:** when you have to do something outside the browser — approve the login in your banking app, click a link in a mail — the automation gets a step that tells you so (as an approval request in your chat) and goes on by itself once the page shows it is done, e.g. when "Please approve" has disappeared. Deny the request to stop the run.
- Every step keeps two strands: your **intent** (straightened, e.g. "Open the invoice overview") and the **concrete actions** (selectors, typed values as `%variables%`). Runs replay the actions without any model call; the intent is what healing works from. Each action keeps a short selector such as `li.nav-banking a.nav_messages` next to the full XPath; runs try the short one first.
- **Act or find:** an *action* step replays the one element it recorded, which is right for everything that is the same in every run (menus, buttons, form fields — typing a `%variable%` into a field included). When the run decides *which* element — a value of the request ("the course starting at `%start_time%`"), the page's content ("the song with the most plays") or a loop entry ("the PDF of the invoice from `%inv_date%`") — the assistant records a **find & act** step instead: a search (`query`) plus what to do with the element (click, type, choose, press a key). Every run searches again (one model call), so nothing about one run's element is stored or "healed" into the plan; a miss is searched once more, then the run fails. The assistant chooses between the two; an action step refuses an instruction whose `%variable%` could only pick the element. Checks may name `%variables%` too (`visibleText: "%start_time% Uhr"`), so a wrong pick fails at its step.
- **Logins:** when a page wants a user name, password or authenticator seed, a protected input appears. The value goes straight into the secret store under `browser/<id>/<name>`; the model only ever sees `%password%`. For codes sent by SMS or app ("request a code"), the automation gets a step that asks you for the code on every run.
- **Steer the browser yourself first:** right after the browser is ready, the chat offers *Take control of the browser* — for a captcha or a login you would rather do by hand. The live view then fills the window, and your mouse moves, clicks, wheel, keys and pastes (from your own clipboard) go to the browser; Escape goes to the page too, only *Stop direct control* ends it. The recording then starts on the page where you stopped: that becomes the first step (a goto; every run opens the start page, then this one), its check derived from the difference to the start page. The offer is gone with your first instruction. What you did stays in the automation's browser profile, so it only helps when the site keeps you logged in. Many sites keep a login in *session cookies*, which every run loses because it starts a new browser. So when the browser holds session cookies after you stop, a dialog lists them (domain, name, path; never values), and the ticked ones are kept as persistent cookies with an expiry 400 days ahead, the longest Chromium allows. Whether the site still accepts them later is up to the site. A *restarted* test run shows whether the login survives. The step that depends on what you did by hand — the goto to the page you stopped on, or, when you stopped on the start page, the first mandatory step recorded after it — is marked as **access gate** (`accessGate` in the plan): once the site no longer accepts your login or captcha, runs stop there and the access can be renewed without recording again (see *Renewing access* below).
- **Native dialogs:** an `alert` or a "leave this page?" dialog is confirmed with OK at once, while recording and in runs. A `confirm` ("Really cancel the booking?") or `prompt` is a decision: the assistant sees it as part of the page, the action that opened it is recorded with the dialog's text as its check, and its answer — OK or Cancel, both can be what the automation needs — becomes a step of its own (*Answer dialog*) that later runs repeat. A run that meets a confirm no step answers cancels it (the answer that changes nothing) and notes that in the run log.
- **PDFs are always downloaded**, never shown in the PDF viewer (a PDF document response gets `Content-Disposition: attachment`): a click on a PDF link saves the file and the page stays where it was; a tab opened only for the PDF is closed again. Files a page builds in memory and opens as a `blob:` document — PDF, CSV, images, anything but HTML; e.g. a "Download invoice" button that fetches the PDF by script and opens it in a new tab — are downloaded from that tab, which then closes (the automation's own tab returns to the page it showed). Nothing is patched in the page for this.
- When an action opens another tab anyway, the assistant is told its URL: the automation always stays in its own tab.
- **Stop button:** while the assistant works, a stop button next to Send ends its turn: the model call, a test run or loop trial (before their next step — a click under way still finishes) and a pending input request. What was recorded so far stays.
- **No endless trying:** after five tool calls in a row that neither change the plan nor the page (looking at the page, extracts, clicks without effect — clicking back to an earlier page counts as progress), the assistant's tools are switched off for one answer and it has to tell you what it tried and ask how to go on.
- **The browser looks like an ordinary Linux desktop Chrome**: client hints name "Google Chrome", WebGL reports an Intel GPU instead of the software renderer, the PDF viewer's plugins are present (bot.sannysoft.com passes). Deep fingerprinting (WebGL limits, canvas hashes) still sees a GPU-less machine.
- **Values that change per run** (month, search term) become parameters; the assistant fills them from its request, e.g. `run_automation(stadtwerke-rechnungen, "invoices for October 2026")`.
- **Repeat until:** pages that step through sections — a course calendar with a "next week" arrow, a month view, a paged list — get a *repeat* step instead of single clicks: the action (e.g. "click the next week arrow") is done again and again until the target state shows, usually a parameter in the page's own format (`until: { visibleText: "%day%" }` with `day` = `Fr 19.12.`). The calling assistant turns "next Friday" into that value. A run checks the target first (zero clicks when it is already there), waits for the page to change after each click and fails after `maxRepeats` clicks (default 10) or when a click changes nothing, so it never clicks on forever. While recording, the assistant tries it out right away exactly like a run, which is why the recording's value has to lie a few clicks away. A lost button is healed like any other action. Where the URL carries the target (`?date=2026-12-19`), a `goto` with the parameter in the URL is preferred.
- **Loops:** "for all …" extracts the list, records the steps for the first entry — ending with the way back to the list — and repeats them for every entry. When the loop starts, the assistant reads every entry the list shows once and finds the list's rows from them, so the rows are known even if only one entry is to be processed (only unread messages). Steps that act on the entry's own element (its link, its download button) are *find & act* steps naming the entry: a run looks for the element in the entry's own row first (found by the entry's texts, with the element's place in the row noted while recording), and searches the whole page with the entry's values when the row gives none — e.g. when the list could not be found and you agreed to go on. Steps that are the same for every entry (back to the list) stay action steps. Closing the loop reads the list again and runs the steps for all other entries right away, so you see whether it works; a list that shrinks as entries are done (only unread messages) is read again after every entry. If the loop changes something (marks as read, deletes), the assistant asks first.
- **Cookie banners:** Consent-O-Matic is preinstalled and handles classic banners. On consent-or-pay walls ("Pur-Abo") nothing rejects for you — decide once while recording; the automation's browser profile keeps the decision.
- Right before the assistant acts for the first time, the live view of the start page is kept as the automation's **preview** (a small JPEG, at most 320×240, stored as data URL in `automation.json` under `thumbnail`). Once the assistant has closed a cookie banner, it replaces the preview with the clean page (tool `save_thumbnail_screenshot`; you can also ask for it). The automation list shows it on each tile; a missing or broken preview shows a placeholder.
- **Test runs:** before finishing, the assistant suggests test runs and starts them itself once you agree (tool `test_run`). A test run plays the recorded plan like a later run — from the start page, with the recorded actions, checks, paths, loops (two entries each by default) and repairs — and reports every step. It starts in one of three browser states: *restarted* (session cookies and the tab's session storage gone, the profile's persistent cookies and site data kept — like the next real run, usually logged out but with a remembered device still remembered), *as-is* (e.g. still logged in) or *fresh* (every cookie and the visited sites' data gone, like a first run). It can stop after a given step (a step in a path the page doesn't lead to fails the run at the branch) and take parameter values. Repairs are kept in the plan; on a failure the browser stays where it stopped and the assistant fixes the plan. Steps marked "ask me" are let through without asking in a test. Every recorded step also shows up as a green note in the chat; the steps themselves are on the **Steps** tab.
- The chat notes every recorded step, every new placeholder or secret and every newly visited domain; a click opens the tab that lists them (**Steps**, **Placeholders & secrets**, **Domains**).
- When the goal is reached, the result (data, files and the control check, if any) appears in the chat and the **Save** button next to Discard becomes active. Saving opens a dialog with the description the assistant will read and the **visited domains**, folded into an allowlist (`*.cdn.example.net` for numbered CDN hosts) you can edit.

### Editing by chat

**Edit in chat** on an automation's page opens it in the recording view again: its steps, placeholders and secrets are loaded and the browser starts on the start page with the automation's own profile (so possibly still logged in). Tell the assistant what to change — "make the cookie banner step optional", "add the logged-in case", "also download the receipt". It works with the same tools as in a new recording; to reach a place in the middle of the plan it plays the plan up to a step with a test run or moves there without recording, and appends new steps before moving them to their place. Loaded steps have no recorded page states, so changes to their conditions and checks are confirmed by a test run instead.

- **Save as new version** becomes active as soon as something changed (finishing is optional). The dialog is filled with the saved description, domains (plus newly visited ones) and privilege setting; saving stores the next version (`changeReason: "edited"`) and refuses when the automation was saved elsewhere in the meantime (e.g. on its page).
- Secrets entered while editing replace the stored ones only when you save — **Discard** leaves the saved version, its browser profile and its secrets as they were.
- While an automation is being edited, its runs wait (one browser per automation profile); its page links to the open edit instead of starting a second one.

### Renewing access

Logins and captchas you did by hand expire sooner or later (cookies run out, the site asks again). A run that fails at the access gate is not healed — no model can solve a captcha for you — but stops at once with *access expired*. The assistant is told to ask you to renew it (`BrowserAccessExpired`), and `browser_list_automations` marks the automation as needing attention.

- **In the list** an automation whose newest finished run failed gets a badge — *Access expired — renew it* (amber) or *Last run failed — needs a look* (red) — and moves to the top. Its page shows the reason with *Renew access*, *Edit in chat* and the failed run.
- **Renew access** (on the automation's page; there whenever a step is marked as access gate, also to renew ahead of time) opens the browser with the automation's own profile and offers *Take control of the browser*. Solve the captcha or log in, go to the page the automation needs and stop direct control; keep the session cookies the dialog offers.
- Then a check runs the plan up to the access gate the way the next run starts (*restarted*: session cookies gone, profile kept). If it gets through, the access is renewed: the check is stored as a run of its own (*Access renewal*), which clears the badge. The steps and the version stay as they are. If not, try again by hand, or switch to *Edit in chat instead* when the site changed.
- Older automations without a marked gate: ask the assistant in *Edit in chat* to mark the step that needs the access (`accessGate`).

### Export and import

**Export** on an automation's page downloads `<id>.automation.json` to pass the automation on — to another person or to another Familiar installation. The file holds the plan (steps, start URL, allowed domains, parameter and secret names, privilege setting, control check). It is stripped mechanically: no secret values or secret store names, no browser profile (logins, cookies), no runs or version history, no preview image, no example values of the parameters, no timestamps or heal marks. Step texts, URLs and checks stay **as recorded** — they can contain what the recording saw (names in check texts, account numbers in URLs, typed search terms). Look through the file before passing it on.

**Import** in the list asks for the file and the id it gets here (the exported one, or with `-2` appended when taken), then opens the recording view to set it up by chat. Nothing is stored yet:

- The assistant asks for every secret before the first step that needs it. The values are stored only when you save.
- It asks for the parameter values of the test run.
- When the plan relies on access unlocked by hand (an access gate), log in via *Take control of the browser*. In an import this is offered at any time and records nothing; the assistant then checks the login with a test run up to the gate.
- Then it test-runs the plan, and asks first before steps with effects outside the browser. It changes steps only when the site behaves differently here.
- **Save** creates the automation as version 1 (`changeReason: "imported"`); the dialog is filled from the file — check the allowed domains. **Discard** leaves nothing behind (no automation, profile or secrets).

The format (`store/AutomationExport.ts`: `format: "familiar-browser-automation"`, `formatVersion`) ignores unknown fields, so files from other plugin versions stay readable. A file from a newer format version is refused with a hint to update.

## Runs

The assistant uses `browser_list_automations` and `browser_run_automation({ id, prompt })`. A run starts a fresh, sandboxed browser with the automation's persistent profile (so logins usually survive; the browser is asked to quit before its container is removed, so fresh cookies reach the profile), replays the steps and verifies each expected outcome. Results go back to the waiting agent run.

**Lists that load late.** Many pages fill their lists after the URL has changed. When a read returns an empty list, the run waits a second and reads again (logged as a second read); a list that is still empty counts as empty.

**Self-healing.** When a step's outcome doesn't hold, the run climbs a ladder, once per step:

1. A cookie banner covers the target → reject optional cookies (never consent, never pay) and retry.
2. Stagehand's `selfHeal`: re-find the element of the recorded action (one model call).
3. Re-act from your intent.
4. If the step before had no check of its own, it may have missed silently (a swallowed click): redo it from its intent, then try this step once more.

If the whole run then succeeds, the healed steps are saved as a new version (marked "healed"; every version is kept and can be restored). Otherwise the run fails with the step, the reason and a screenshot.

**Your checkboxes** (detail page, per step): *Ask me before this step* sends an approval request (same gate and chats as tool approvals, see [`docs/approvals.md`](../../docs/approvals.md)); *Optional* skips a step that can't be done. **Allow only in privileged runs** restricts an automation to privileged runs (your own chats), not to runs triggered by mails or other outside input. It is off by default; turn it on for automations that change something.

**Test runs** from the detail page (*Test run* top right, with an optional request) behave like the assistant's; approvals and code prompts then go to `core.defaultChatChannel`. A test run opens its own page: the browser live, what the run is doing, and its full log — every step, heal and download, and every model call with prompt and answer (secret values shown as `%variable%`). A click on a run that is still going opens the same page; a finished run shows its result, with a link to its log.

## Security model

- **Sandbox.** Chromium runs in its own container with its sandbox on (a seccomp profile allows the user-namespace sandbox; no `--no-sandbox`, no extra capabilities), as non-root, with a memory limit, password manager and Google services disabled by policy.
- **Network.** The browser container sits on an egress-less docker network. Its only way out is a per-run proxy sidecar that resolves DNS itself, refuses private, loopback and link-local addresses (no LAN, no host, no Familiar services) and, during runs, every host outside the allowlist. Stagehand's in-browser domain policy is a second layer (popups never open). While recording, all public hosts are allowed and logged.
- **Control channel.** The DevTools port exists only on the container's loopback. The host reaches it through a gateway on `127.0.0.1` that requires a per-session token and tunnels via `docker exec`.
- **Secrets** stay in the secret store and the host process; Stagehand substitutes them locally, so no prompt contains them (verified in the spike with a canary value).
- **Data** lives in `data/browser/automations/<id>/` (`automation.json`, `history/`, `profile/`, `runs/`) — host-only, the agent container never sees it.

## Models

Configured once for all automations in `config.yml` under `browser.models` (model refs or `inference.aliases` keys; no choice per automation):

| Role | Does | Default |
| --- | --- | --- |
| `recorder` | the chat agent that records and edits automations — plans every step, the heaviest reasoning | `smart` |
| `pilot` | in runs: fills the parameters from the request and summarizes the result | `fast` |
| `executor` | every Stagehand call: finding elements, acting, reading data, healing, the control check | `fast` |
| `vision` | reads extract steps marked **screenshot** | – |

Stagehand reads the page's accessibility tree, so text models work; it needs structured output. Only one kind of call carries an image: an extract step with `screenshot` (the recorder sets it when a normal read comes back empty or wrong because the content exists only as an image — a chart, a scanned document, a canvas). Such a call gets a screenshot of the visible part of the page and goes to the vision model; without `browser.models.vision` the recorder refuses it. All calls go through the bastion's model proxy.

## Raspberry Pi

A Pi 5 starts a browser in ~0.8 s and handles runs fine; keep `browser.maxConcurrent` at 1–2 (~0.3–0.6 GiB per browser). Raspberry Pi OS boots without the memory cgroup, so `browser.memoryLimitMb` is only enforced after adding `cgroup_enable=memory` to `/boot/firmware/cmdline.txt`.

## Development

- `npm run build` — host code, page bundle.
- `npm test` — unit tests (runner with a fake browser, store, egress policy, TOTP, domains).
- `npm run e2e [-- login heal download loop blocked]` — real browser against public test sites (the-internet.herokuapp.com, books.toscrape.com); scenarios with model calls need a running daemon.
- `image/` — Dockerfile, entrypoint, `cdp-ready`, Chromium policy, seccomp profile; `stage-extension.sh` stages the Stagehand extension for CI (the image must carry the extension of exactly the pinned Stagehand version).
- `pi-bench/` — startup/memory benchmark for other hosts.
- `docs/spike-results.md` — what the Phase 0 spike measured and why things are the way they are.
