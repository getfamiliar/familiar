# Browser automation — Phase 0 spike results

Spike date: 2026-12-06. Stagehand `@browserbasehq/stagehand@4.5.0` (extension 1.4.0, protocol 3.2.0), Debian bookworm Chromium 156.0.8078.129, dev host WSL2 (6 cores), models through the running daemon's bastion reverse proxy. Run any experiment with `npm run spike -w @getfamiliar/plugin-browser -- <e01…e10> [args]`; artifacts land in `tmp/browser-spike/`.

## Summary

| # | Question | Result |
|---|---|---|
| E1 | Image, realistic browser | ✅ amd64 + arm64 build. Headful under Xvfb, Chromium sandbox **on** (custom seccomp profile, no `--no-sandbox`, no setuid helper), `webdriver=false`, normal UA, `de-DE`, 1440×900, WebGL via SwiftShader. Only sannysoft flag left: the SwiftShader renderer string — since covered by `TargetPersona` (WebGL vendor/renderer, "Google Chrome" client hints; PDFs download via `Content-Disposition` so the viewer and its plugins stay). |
| E2 | Extensions | ✅ `--load-extension` works in Debian Chromium with `--disable-features=DisableLoadExtensionCommandLineSwitch`. Stagehand finds the preloaded engine, no stale reload. Extension ids are path-derived and fixed. |
| E3 | Gateway | ✅ No published port; CDP only on the container's loopback. 401 without token (HTTP and WS), port unreachable from host, same network and `familiar-net`. WS handshake ~160 ms (one `docker exec` each), command RTT ~3 ms. |
| E4 | Model bridge | ✅ `generate()` → AI SDK → bastion `/llm/<provider>/`. DeepSeek V4 Flash: 16/16 structured outputs valid, extracts complete (20/20, 19/19, 10/10), `act` p50 ~1.3–1.9 s. Vision extract with Kimi-K3 correct. |
| E5 | Replay / heal / secrets | ✅ Recorded actions replay with an LLM that throws when called (3 steps in ~130 ms). Broken selector + `selfHeal` → 1 LLM call, healed, new action returned. Canary secret typed via `%var%` reaches no prompt (0/6 captured requests). |
| E6 | Domain enforcement | ✅ Stagehand `setDomainPolicy` blocks navigations, redirects, JS navigation, iframes, popups **and subresources**. Egress proxy sidecar + `--internal` network blocks everything else at network level, refuses private addresses, logs every host. |
| E7 | Pi performance | ✅ Raspberry Pi 5 (8 GB): sandbox **on** with the seccomp profile, container start → CDP ready ~0.83 s, faster than the dev host. Memory not measurable there yet (no memory cgroup), see below. |
| E8 | Consent | ⚠️ Consent-O-Matic handles classic CMPs (chefkoch). German consent-or-pay ("Pur-Abo") walls (heise, spiegel, kicker, t-online) have no reject path — COM gets stuck or does nothing. `act` reports success for clicks swallowed by the banner. |
| E9 | Screencast | ✅ `Page.startScreencast` on a second CDP connection alongside Stagehand without interference. ~12–16 fps while scrolling, ~72 KB per JPEG frame (q60, 1440×900). |
| E10 | Downloads | ✅ `Browser.setDownloadBehavior({ behavior: "allowAndName", downloadPath: "/downloads", eventsEnabled: true })`: GUID file names on the host with the host uid, begin/progress/completed events with `suggestedFilename`. |

## Findings that shape Phase 1

### Stagehand API facts (verified in the 4.5.0 code, not just docs)

- `localBrowser.connect({ cdpUrl, headers?, extensionCdpUrl? })`. Transport is Node's built-in `WebSocket` — TCP only, no Unix socket, no pipe, no custom transport. `headers` are sent on `/json/version` and the WS handshake **only if** the advertised WS URL has the same host:port as `cdpUrl` (`canForwardCDPHeaders`) → the gateway must rewrite `/json/version`.
- The Stagehand extension **dials CDP itself** from inside Chromium (`extensionCdpUrl`, default = client URL) → Chromium needs a TCP debug port reachable from within its own container (loopback is enough). We pass the container-internal browser WS URL.
- `STAGEHAND_EXTENSION_DIRECTORY_PATH` (read at import) must name the path *inside the browser container*; the image must carry the extension from the exact installed npm version (fingerprint check). `prepare-context` copies it from `node_modules`.
- **One attached client per browser.** A second `connect()` fails ("A Stagehand client is already connected"). `Stagehand.close()` releases only the instance; the handle stays attached. Model switch = `Stagehand.create({ browser: sameHandle, model })` (8 ms). Better still: one `generate()` bridge that routes per call (e.g. calls with images → vision model).
- `act(instruction)` returns the actions it performed in `data.actions` → recording needs no separate `observe`. Recorded selectors are absolute XPaths (`/html[1]/body[1]/div[2]/…`) — brittle, hence healing matters.
- Deterministic `act(action)` skips Stagehand's DOM-settle wait. The **expected-outcome check must poll** (login outcome held after ~460 ms).
- `act` reports `success: true` whenever its mouse events were dispatched — also when an overlay swallowed the click (verified with `elementFromPoint` at the click point: consent iframe / `cmpboxbtns`, no new tab, URL unchanged). **`success` is not a failure signal; the expected outcome is.**
- Clicks are real `Input.dispatchMouseEvent`s at the element's centre. A cheap, deterministic **occlusion pre-check** (`elementFromPoint` at the centre ∉ element) can detect banners/overlays before clicking, without an LLM.
- Variables: the LLM sees only `%name%` and the description; values are substituted locally. Recorded actions keep `%password%`.
- Local caching is gone in v4 (Browserbase-only). Irrelevant: we store our own action strand.
- `Stagehand.create({ model: { generate } })` gets MCP-sampling-style messages; structured calls carry `responseFormat: json_schema`. DeepSeek via openai-compatible has no `json_schema` → bridge sends `json_object` + schema in the system prompt (AI SDK warns, harmless).

### Image and container

- Chromium sandbox: Docker's default seccomp blocks the user-namespace sandbox. `image/seccomp-chromium.json` = moby default profile (pinned commit) + unconditional `clone`/`unshare`. No `--no-sandbox`, no extra capabilities, no setuid `chrome-sandbox`.
- Managed policy `image/policies.json`: no sign-in/sync/component updates/telemetry/translate, **password manager off** (secrets only in Familiar's store), download dir `/downloads`. Plus flags against background networking. Remaining background hosts: `accounts.google.com`, `update.googleapis.com` → infra filter list in the recorder; blocked anyway in run mode.
- `--remote-allow-origins` restricted to the Stagehand extension origin (`chrome-extension://bfblecmobljdkdgcacaknjddhcajojcc`); host clients send no `Origin`.
- Consent-O-Matic opens its options page on first start → close `chrome-extension://` pages on session start. It fetches rules from `raw.githubusercontent.com` → infra allowlist entry (or bundle the rules).
- DevTools HTTP quirks: refuses HTTP/1.0; keeps the connection open despite `Connection: close`; often drops a request whose socket was half-closed (FIN). Readiness probe = `cdp-ready` (bash `/dev/tcp`, reads until the answer). Gateway HTTP = parse by `Content-Length`, no half-close.
- Gateway must catch EPIPE on tunnel streams (a dying tunnel crashed the process before the fix).
- Never delete a bind-mounted folder while the container runs (downloads silently cancel). Create the per-run download folder before the container starts.

### Domains (E6 matrix: allowed `books.toscrape.com`, `*.toscrape.com`, `httpbin.org`)

| Probe | Stagehand policy | CDP Fetch (documents) | Egress proxy |
|---|---|---|---|
| navigate to non-allowed | blocked | blocked | blocked |
| `*.x` subdomain / apex `x` | allowed / blocked | allowed / blocked | allowed / blocked |
| redirect to non-allowed | blocked | blocked | blocked |
| JS `location.href` | blocked | blocked | blocked |
| iframe | blocked | blocked | blocked |
| popup | never created | error page | blocked |
| subresource (img, fetch) | **blocked** | reached | blocked |
| host bastion / private IP | blocked | blocked | blocked (`private-address` even with `*`) |
| direct egress bypassing Chromium | n/a | n/a | impossible (`--internal`) |

Wildcard semantics are identical everywhere: `*.example.com` = subdomains only, apex needs its own entry.

**Recommendation:** two layers. (1) Egress proxy sidecar as the network guarantee: browser on an `--internal` network, the plugin's proxy is the only way out, resolves DNS itself, refuses private/loopback/link-local/CGNAT ranges, enforces the allowlist in run mode, allows all public hosts in record mode — and its JSON-line log *is* the visited-domain list (incl. CDNs/subresources). (2) Stagehand `setDomainPolicy` in run mode as the in-browser layer (popups never open). Because both layers also block subresources, the allowlist must contain CDN hosts — which the recording log supplies.

### Consent (E8)

- COM on 5 German sites: 1 clean (chefkoch), 4 consent-or-pay walls with no reject option.
- LLM fallback ("close the banner, rejecting optional cookies") chooses "Einstellungen", which on Pur walls leads nowhere; chefkoch: rejected via settings + "Auswahl speichern", but the retried click still did not navigate (unexplained, open).
- **Phase 1 consequence:** a consent-or-pay decision is the user's, made once during recording; the persistent profile keeps it. The automatic fallback (on failed expected outcome, or on a positive occlusion pre-check) should reject where possible and otherwise stop and ask, never consent on its own.

### Performance

| Measure | Dev (WSL2, 6 cores) | Raspberry Pi 5 (4 cores, 8 GB) |
|---|---|---|
| `docker exec` overhead | 310–390 ms | 73–99 ms |
| new container → CDP ready (incl. one exec) | 1.6–2.7 s | 0.81–0.86 s (fresh and existing profile alike) |
| extra Chromium in running container → CDP ready | 1.3–2.1 s | 0.59–1.63 s |
| RAM: 1 Chromium idle / 4 Chromium idle | ~300 MiB / ~1.1 GiB | not measured (see below) |
| RAM after 4 page loads (spiegel, heise) | ~450–600 MiB | not measured |
| page load books / spiegel / heise | 0.6–1.5 s / 2.4–4.9 s / 3.2–4.1 s | 0.8–1.2 s / 2.7 s / 4.7 s |
| CDP round trip p50 / dispatched click | 3–7 ms / 26–56 ms | 2.5 ms / 19 ms |
| deterministic replay step | 35–60 ms | (not run; CDP figures suggest similar) |
| LLM `act` (DeepSeek V4 Flash) | p50 ~1.3 s, max ~5.9 s | provider-bound, same |
| screencast | 12–16 fps, ~72 KB/frame | 17.2 fps |
| CPU idle | ~1–2 % | ~0.3–0.7 % |

**Pool strategy decision: one container per run.** On the Pi a whole container start (0.83 s) is as fast as or faster than an extra Chromium in a running container (0.6–1.6 s) — far below the 1.5 s threshold. Container per run also gives the cleanest isolation (own profile mount, own download folder, own network namespace for the egress proxy) and no profile-lock juggling.

**Pi memory:** Raspberry Pi OS boots without the memory cgroup (`cgroup_enable=memory` missing in `/boot/firmware/cmdline.txt`), so `docker stats` shows `0B` — and `docker run --memory` limits would not work either. The bench now falls back to the anon+shmem PSS of the container's processes (validated on dev: 293 MiB PSS vs 306 MiB cgroup); rerun with `BENCH_ONLY=mem ./pi-bench.sh`. For Phase 1: document enabling the memory cgroup on the Pi if we want a memory limit per browser container (recommended, e.g. 1 GiB), and cap concurrent browser runs (`browser.maxConcurrent`, 1–2 on a Pi given ~0.3–0.6 GiB per browser on dev).

## Open points

- Pi RAM figures (`BENCH_ONLY=mem`), and whether to require the memory cgroup on the Pi.
- chefkoch: click after banner rejection still did not navigate — investigate when building the fallback.
- Consent-O-Matic rule updates vs strict allowlist: allow `raw.githubusercontent.com` for the extension only, or bundle rules.
- Platform contracts still needed (unchanged from the design): `ctx.inference.languageModel(ref)`, waiting `ctx.approvals.request`, generic ask-user-and-wait.
