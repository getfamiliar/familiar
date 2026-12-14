---
name: browser
description: When and how to use the user's recorded browser automations (browser_list_automations, browser_run_automation).
---

# Browser automations

The user records browser automations in the web UI (Browser page). Each one does one well-defined job on specific websites: read information (extract), fetch files (download) or change something (action). You cannot browse freely — only these automations exist.

- Look at `browser_list_automations` when a request needs something from a website, a portal or an account the user has (invoices, statements, order status, bookings). Pick by the description.
- Run with `browser_run_automation({ id, prompt })`. Say in `prompt` what you need, including every value the automation's parameters ask for (e.g. "invoices for October 2026"). Never put passwords or codes in the prompt — logins come from the secret store, and the run asks the user itself when it needs a code or an approval.
- Results: extract → an `answer` plus raw `data`; download → `files` in this event's scratch folder (pass them on, e.g. as mail attachments); action → what was done plus a `controlCheck`. Report a failed control check as a failure.
- If a run fails, tell the user briefly which step failed; they can see the screenshot on the Browser page. Don't retry the same run more than once.
- If no automation fits, say so and suggest recording one (Browser → New automation) — do not try to work around it.
