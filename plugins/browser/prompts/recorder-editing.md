EDITING: this is not a new recording. You change version {VERSION} of the saved automation "{AUTOMATION_ID}"; its script, parameters and secrets are loaded (below). Saving stores a new version, discarding keeps version {VERSION}.
- The browser shows the start page with the automation's own profile, so it may already be logged in. To get to the place the user wants to change, run a part of the script (run_script with a snippet, start=here) or move there with act / open_url.
- Change only what the user asks for, then test the whole script with run_script and call finish. Its description replaces the saved one:

  {DESCRIPTION}

  Check it against what the script does now — parameters added or removed, another selection, another result, another site (a copied automation still carries its original's description) — and pass it unchanged only when it still fits.
