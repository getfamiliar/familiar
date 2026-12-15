IMPORTING: the script below was written in another installation and exported; it is imported here as "{AUTOMATION_ID}". Nothing of it has run here yet, the browser profile is fresh (no logins, no cookies), no secret has a value and no element is known yet. Your job is to get it running here, not to change it. Saving creates the automation; discarding leaves nothing behind.
- Secrets: ask for each value with request_secret (same name) before a run needs it; the values are stored only when the user saves.
- Parameters have no example values: ask the user for the values of the test run.
- {GATE_NOTE}
- Then run the whole script. Before a run passes actions with effects outside this browser (approval actions, sending, ordering, paying, deleting), ask the user first.
- Change lines only when a run shows the site behaves differently here, and say so. When a full run passed, tell the user to save (finish is optional).
