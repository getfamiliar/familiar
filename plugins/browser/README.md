# Browser automations (`@getfamiliar/plugin-browser`)

Recorded, self-healing browser automations. You build an automation once in the web UI by telling a browser in a chat what to do. The assistant explores the site and writes a small **script** for it, and later runs it by id to get text or files back. It never gets a free browser: only the automations you recorded exist, and each one may only reach the domains you allowed.

An automation can read information, fetch files and change something. Every run returns the script's answer text (markdown) plus the files it downloaded, which land in the event's scratch folder.

## Enabling

Add the package to `core.plugins` in `config/config.yml` and restart the daemon. The first start builds the `familiar-browser` image (dev) or pulls it (installed). Settings are in [`docs/config.md`](../../docs/config.md#browser-automations). The web UI gets a menu item **Browser**.

## Recording

**Browser → New automation**: give an id (`a-z0-9_-`; the assistant calls the automation by it) and the start page. A browser starts and you see it live. You type instructions into the chat beside it, such as "log in", "open the invoices" or "download the PDF of every invoice". A toggle next to the tabs puts the chat below the browser instead; stacked, the live view sticks to the top and shrinks to at most a quarter of the height.

**Exploring records nothing.** The assistant looks around with `open_url`, `act`, `read_page`, `observe` and `extract`. When you have to do something meanwhile, such as approving the login in your banking app, it asks you in an amber *Your turn* bubble and waits until the page shows it is done (`request_user_intervention`, at most 5 minutes by default) instead of polling the page. What it says between its tool calls stays in the chat as quieter side remarks; whatever you have to read, decide or do comes in its answer at the end of the turn. Once it understands the flow, it writes the automation as a script, tests it with `run_script` and rewrites it until it works. Every `act` / `open_url` result tells it what changed on the page (a new URL, a text that vanished or appeared) and suggests the script line for it, including a check.

**The script** is a small subset of JavaScript that never runs as JavaScript. It is parsed with acorn, checked against a whitelist and evaluated by the plugin's own interpreter, so it has no globals, no functions of its own, no `new`, no methods and no `while`. It has `const`/`let`, `if`/`else`, `for … of` over lists and `range(n)` (n ≤ 100), `break`/`continue`, operators, template strings and `return "answer"`. It also has a few methods of lists and texts, all implemented by the interpreter itself and never JavaScript's own:

- lists: `push`, `includes`, `join`, `slice`;
- texts: `includes`, `startsWith`, `endsWith`, `toLowerCase`, `toUpperCase`, `trim`, `split`, `replaceAll`, `slice`.

They take texts only, no regular expressions. The only function calls are the browser API:

```js
const state = wait_for({ text: "Anmelden" }, { text: "Abmelden" });
if (state === 0) {
    fill("the user name field", secret("username"));
    fill("the password field", secret("password"));
    click("the Anmelden button", { expect: { text: "Abmelden" } });
}
open("https://portal.example.com/invoices", { expect: { url: "*/invoices" } });
const invoices = extract("every invoice in the table", { type: "array", items: { type: "object", properties: { month: { type: "string" }, url: { type: "string" } } } });
for (const invoice of invoices) {
    if (invoice.month === params.month) {
        click(`the PDF link of the invoice from ${invoice.month}`, { expect: { downloads: 1 } });
        return `Downloaded the invoice of ${invoice.month}.`;
    }
}
fail(`No invoice for ${params.month}.`);
```

The calls are:

- **Pages:** `open`, `url`, `shows`, `extract`, `observe`.
- **Choosing from data:** `pick(list, instruction)` chooses entries of a list the script already read, by meaning ("die neueste", "alle ungelesenen", "die zur Zinsänderung"). The model only names positions; the script gets the original entries back, so text on the page can at most sway the choice, never change the data.
- **Actions:** `click`, `fill`, `select`, `press`, `act`.
- **Waiting:** `wait`, `wait_for`.
- **Dialogs:** `answer_dialog`.
- **You:** `request_user_intervention`, `ask_code`.
- **Ending:** `fail`, plus the pure helpers `range`, `number` and `json`.

The recorder's system prompt carries the full reference, generated from the same table as the implementation (`src/host/script/ScriptApi.ts`). Budgets cap a run: 100,000 evaluation steps, 1,000 calls, strings of 100,000 characters and lists of 10,000 entries, besides the run timeout.

- **Checks.** Every click needs an `expect` (text shown, text gone, URL, downloads, dialog), unless a `wait_for` or `return` follows directly. The check, not the click, decides whether the step worked. It is what catches a wrong element. While recording, a test run warns when a check already held before the action, because such a check cannot tell whether the action worked.
- **Fixed and variable targets.** A target written as a plain string (`click("the Anmelden button")`) is searched once by a model. The element (XPath, short CSS selector, the text it showed) is stored in the automation's element cache, and later runs replay it without a model call. A target built from values (`` click(`the course at ${params.start_time} on ${params.day}`) ``) and `act("…")` are searched anew in every run. While recording, a warning appears when other elements show the same values (the same time on another day of a week view).
- **Label guard.** A stored element that now shows a different text ("Abmelden" where "Anmelden" was) is not clicked; that counts as a miss. Case and a trailing counter in parentheses are ignored, so "Filter" and "Filter (1)" are the same label. When another part of the label changes, the call says what stays, with as much text as possible: `label: { contains: "Transactions of account" }` (substring) or `label: { matches: "^Cart( \\d+)?$" }` (regular expression as text); both ignore case. `textMayChange: true` turns the check off, for labels without any constant part (a clock).
- **States, not guesses.** Runs keep the browser profile, so a later run is often still logged in. The script tells the states apart with `wait_for(…)` before the steps only one state needs.
- **Your turn.** When you have to do something outside the browser, such as approving the login in your banking app, `request_user_intervention(notice, until)` sends you an approval request in your chat. In a test run while recording, it appears as the amber *Your turn* bubble instead, so logins with an app approval can be tested (best with *fresh*, the cold browser). The script goes on by itself once `until` holds. Deny the request to stop the run. `ask_code("SMS code")` asks you for a one-time code on every run.
- **Logins.** When a page wants a user name, a password or an authenticator seed, a protected input appears. The value goes straight into the secret store under `browser/<id>/<name>`. The script only names it, as `secret("password")`, which can be typed with `fill` and nothing else: it cannot be joined, compared or returned. The model never sees the value.
- **Parameters.** Values that change per run (month, search term, course time) become parameters (`params.month`). The assistant fills them from its request, e.g. `run_automation(stadtwerke-rechnungen, "invoices for October 2026")`. Each parameter has a type: *text* (used as a whole: in a URL, a search, an `extract` instruction), *number* (a count) or *choice* (fixed options the script branches on). Before a run, a model maps the request onto them, so "die neueste" becomes the option `newest` or the count `1`; a value that fits no option fails the run with a message naming the options. The script uses parameters as they are and never takes them apart itself: when it does (`params.filter.toLowerCase()`, `params.filter === "alle"`, `number(params.filter)`), the recorder gets a warning and fixes it. A parameter the script no longer reads is removed (`remove_parameter`); the recorder cannot finish while one is left over.
- **Steer the browser yourself first.** Right after the browser is ready, the chat offers *Take control of the browser* for a captcha or a login you would rather do by hand.
  - The live view then fills the window. Your mouse moves, clicks, wheel, keys and pastes (from your own clipboard) go to the browser, and Escape goes to the page too. Only *Stop direct control* ends it. The offer is gone with your first instruction.
  - What you did stays in the automation's browser profile. Many sites keep a login in *session cookies*, which a new browser loses. So a dialog lists the session cookies (domain, name, path; never values), and the ticked ones are kept as persistent cookies for 400 days, the longest Chromium allows. Whether the site still accepts them later is up to the site.
  - The assistant gets the page you stopped on with a suggested first line, `open(url, { expect, gate: true })`. `gate: true` marks the call that depends on what you did by hand as the **access gate** (see *Renewing access*).
- **Native dialogs.** An `alert` or a "leave this page?" dialog is confirmed at once. A `confirm` or `prompt` is a decision the script makes with `answer_dialog(true|false)`. A run cancels a confirm the script doesn't answer, and notes that in the log.
- **PDFs are always downloaded**, never shown in the viewer, and so are files a page builds in memory and opens as a `blob:` document (anything but HTML). The automation's own tab returns to where it was.
- **Cookie banners.** No consent extension is installed (Consent-O-Matic froze tabs on some sites): the script handles banners itself and rejects optional cookies, and a run that finds an element hidden behind a banner rejects it while healing. On consent-or-pay walls nothing rejects for you: decide once while recording, and the profile keeps the decision.
- **The browser looks like an ordinary Linux desktop Chrome** (client hints, an Intel WebGL renderer, PDF viewer plugins present). Deep fingerprinting still sees a machine without a GPU.
- **Test runs** (`run_script`) run the whole script from the start page, in one of three browser states:
  - *restarted*: session cookies gone, profile kept, like the next real run;
  - *as-is*: e.g. still logged in;
  - *fresh*: every cookie and site datum gone, like a first run.

  A snippet can also run on the current page (`start: "here"`). `approval` calls are let through without asking. The report lists every call with its line, result and URL change, plus heals, new elements and warnings. On a failure, the browser stays where the run stopped.
- **Stop button.** While the assistant works, a stop button next to Send ends its turn: the model call, a test run (before its next call) and a pending input.
- **No endless trying.** After five tool calls in a row that change neither the script nor the page, the assistant's tools are switched off for one answer. It then has to tell you what it tried and ask how to go on.
- **Preview.** Right before the assistant acts for the first time, the start page is kept as the automation's preview (a JPEG of at most 320×240). After a cookie banner is closed, the assistant replaces it with the clean page (`save_thumbnail_screenshot`).
- **Notes in the chat.** The chat notes every script change, every new placeholder or secret and every newly visited domain. A click opens the tab that lists them: **Script** (read-only, with line numbers), **Placeholders & secrets** or **Domains**.
- **Finishing.** `finish` requires a script that parses and a passing full test run of the current version.
  - The first time, it also points out once what no test run has reached since the last change: `if`/`else` branches and loop bodies that use the browser or ask you (pure logic such as choosing or counting does not count), and fixed targets that have no stored element yet.
  - The recorder tests what it can reach, e.g. the logged-in case. It tells you what it cannot reach and why, e.g. a step only a new device triggers. Its next `finish` then passes.
  - A later run searches an unreached fixed target the first time it gets there, and keeps the element after that run succeeded.

  Then the result appears in the chat and **Save** becomes active. Saving keeps only the stored elements the script still uses. Saving opens a dialog with the description the assistant will read and the **visited domains**, folded into an allowlist you can edit (`*.cdn.example.net` for numbered CDN hosts).

### Editing by chat

**Edit in chat** on an automation's page opens it in the recording view again. The script, the element cache, the placeholders and the secrets are loaded, and the browser starts on the start page with the automation's own profile, so it may still be logged in. Tell the assistant what to change, e.g. "add the logged-in case" or "also download the receipt". It edits the script (`edit_script`) and tests it like a new recording.

- **Save as new version** becomes active as soon as something changed. Saving stores the next version (`changeReason: "edited"`). It is refused when the automation was saved elsewhere in the meantime.
- Secrets entered while editing replace the stored ones only on save. **Discard** leaves the saved version, its profile and its secrets as they were.
- While an automation is being edited, its runs wait (one browser per profile).

### Renewing access

Logins and captchas you did by hand expire sooner or later. A run that fails at the access gate (the call with `gate: true`) is not healed, because no model can solve a captcha for you. It stops at once with *access expired*: the assistant is told to ask you to renew it (`BrowserAccessExpired`), and `browser_list_automations` marks the automation as needing attention.

- **In the list**, an automation whose newest finished run failed gets a badge and moves to the top. The badge is either *Access expired — renew it* (amber) or *Last run failed — needs a look* (red).
- **Renew access** opens the browser with the automation's profile and offers *Take control of the browser*. It is on the automation's page whenever the script has a `gate: true` call. Log in or solve the captcha, then stop direct control.
- A check then runs the script up to the access gate in the *restarted* state. If it gets through, the check is stored as an *Access renewal* run, which clears the badge. The script and the version stay as they are.

### Export and import

**Copy** (detail page) asks for a new id and copies the automation under it: the current version with its script, settings and element cache, its own copies of the secrets you entered and the browser profile with its logins. Older versions and the run history stay with the original. It is refused while a run or recording of the original has its browser open, so the copied profile is consistent.

**Export** downloads `<id>.automation.json` (`formatVersion` 2), which holds the script, the start URL, the allowed domains, the parameter and secret names and the privilege setting. It holds no secret values, no browser profile, no runs or history, no preview, no parameter examples and no element cache; the importing side finds the elements again on its first run. The script's texts, URLs and checks are **as written**, so they can contain what the recording saw. Look through the file before passing it on.

**Import** in the list asks for the file and the id it gets here, then opens the recording view to set it up by chat:

- the assistant asks for every secret and the test values;
- you log in by hand where the script has an access gate;
- the assistant test-runs the script.

**Save** creates version 1 (`changeReason: "imported"`). **Discard** leaves nothing behind. Files of the old step format (`formatVersion` 1) are refused, because such an automation has to be recorded anew.

## Runs

The assistant uses `browser_list_automations` and `browser_run_automation({ id, prompt })`. A run works like this:

1. The pilot model fills the parameters from the prompt.
2. A fresh, sandboxed browser opens the start page with the automation's persistent profile, so logins usually survive. The browser quits before its container is removed, so fresh cookies reach the profile.
3. The browser runs the script. `open` only reaches the allowed domains.

The script's `return` text and the downloaded files go back to the waiting agent run. A failure reports the script line, the reason and a screenshot.

**Self-healing.** When a stored element is missing, shows another text or its `expect` doesn't hold, the run climbs a short ladder:

1. Close a cookie banner (reject optional cookies, never consent, never pay) and retry. Before a click, the run checks that nothing covers the element. The visible box of a styled checkbox or radio, which lies over the hidden input in the same label, does not count as covering it. When something does cover it, the failure names what that popup or layer says, e.g. `covered by div.bootbox showing "Nicht genügend Guthaben OK"`.
2. Search the target anew and retry. A replacement showing another text than the stored element is refused.

If the whole run then succeeds, the replaced elements are saved as a new version, marked "healed"; every version is kept and can be restored. The script itself never changes in a run. An empty list from `extract` is read once more after a second, because many pages fill their lists late.

**Approval and privilege.** A call with `approval: true` sends an approval request first, through the same gate and chats as tool approvals (see [`docs/approvals.md`](../../docs/approvals.md)). **Allow only in privileged runs** (detail page) restricts an automation to privileged runs, i.e. your own chats, and keeps out runs triggered by mails or other outside input. Turn it on for automations that change something: a parameter is only a string, but a value-built target goes into a model's search.

**Test runs** from the detail page (*Test run*, top right, with an optional request) behave like the assistant's. Approvals and code prompts then go to `core.defaultChatChannel`. A test run opens its own page with three parts:

- the browser, live;
- the current script line;
- the full log: every call with its line, every element taken, every heal and download, and every model call with prompt and answer (secret values shown as `%variable%`).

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
| `recorder` | the chat agent that explores sites and writes and edits the scripts — the heaviest reasoning | `smart` |
| `pilot` | in runs: fills the parameters from the request | `fast` |
| `executor` | every Stagehand call: finding elements, acting, reading data, healing; and `pick` | `fast` |
| `vision` | reads `extract(…, { screenshot: true })` | – |

Stagehand reads the page's accessibility tree, so text models work; it needs structured output. Only one kind of call carries an image: `extract` with `screenshot: true` (the recorder uses it when a normal read comes back empty or wrong because the content exists only as an image — a chart, a scanned document, a canvas). Such a call gets a screenshot of the visible part of the page and goes to the vision model; without `browser.models.vision` the recorder refuses it. All calls go through the bastion's model proxy.

## Prompts

The prompts for recording, parameter binding and `pick` are workspace files in `system/browser/`. Edits apply from the next model call on.

## Raspberry Pi

A Pi 5 starts a browser in ~0.8 s and handles runs fine; keep `browser.maxConcurrent` at 1–2 (~0.3–0.6 GiB per browser). Raspberry Pi OS boots without the memory cgroup, so `browser.memoryLimitMb` is only enforced after adding `cgroup_enable=memory` to `/boot/firmware/cmdline.txt`.

## Development

- `npm run build` — host code, page bundle.
- `npm test` — unit tests (runner with a fake browser, store, egress policy, TOTP, domains).
- `npm run e2e [-- login heal download loop blocked]` — real browser against public test sites (the-internet.herokuapp.com, books.toscrape.com); scenarios with model calls need a running daemon.
- `image/` — Dockerfile, entrypoint, `cdp-ready`, Chromium policy, seccomp profile; `stage-extension.sh` stages the Stagehand extension for CI (the image must carry the extension of exactly the pinned Stagehand version).
- `pi-bench/` — startup/memory benchmark for other hosts.
- `docs/spike-results.md` — what the Phase 0 spike measured and why things are the way they are.
