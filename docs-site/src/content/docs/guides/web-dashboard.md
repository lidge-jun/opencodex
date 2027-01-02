---
title: Web Dashboard
description: The opencodex GUI for proxy health, providers, models, delegation guidance, auth pools, usage, and logs.
---

opencodex ships a local web dashboard (a Vite/React app under `gui/`) served from the proxy. It is the
shortest path to managing providers, Codex/ChatGPT accounts, catalog models, sidecars, sub-agent
settings, and request traffic.

## Opening it

```bash
ocx gui
```

This opens the running proxy's address in your browser: `http://127.0.0.1:<port>` by default,
or `http://[::1]:<port>` for a literal IPv6 loopback bind. These literal addresses preserve the
configured origin required for local browser pairing. With hub management ingress enabled, it opens
`http://127.0.0.1:<management port>`. The proxy starts automatically first if needed. In development
you can run the GUI dev server separately against a running proxy:

```bash
ocx start
```

Keep the proxy running in that terminal. In a second terminal, start the GUI dev server:

```bash
bun run dev:gui
```

## Sign-in

On the default loopback bind (`localhost` / `127.0.0.1`) the dashboard never asks for a token:
the proxy mints short-lived GUI sessions into the served page and renews them silently when
they expire or the proxy restarts. Only a dashboard bound to a non-loopback hostname requires
the admin token (`OPENCODEX_ADMIN_AUTH_TOKEN`, or the auto-generated
`~/.opencodex/admin-api-token` file).

When a remote dashboard needs that credential, it presents a standard password form so a browser
password manager can offer to save and autofill it. The dashboard itself still keeps the token only
in memory and does not write it to `localStorage` or `sessionStorage`; whether it is saved is entirely
the browser or password manager's decision.

**Remember this device** is off by default. On a direct HTTPS dashboard (or local loopback), it exchanges the admin token for a server-issued HttpOnly, SameSite=Strict device cookie plus a separate device proof stored in this site's localStorage. HTTPS cookies are Secure and host-only. Neither the cookie nor the proof is the admin token, and neither works alone. Cookies are shared across ports of the same hostname; the origin-scoped proof binds the remembered device to this dashboard origin. Still prefer a dedicated hostname. The admin token is never written to localStorage or sessionStorage. If browser storage is unavailable or cannot save the proof, Remember reports unavailable. On a standalone dashboard behind a TLS-terminating reverse proxy, OpenCodex sees a plain HTTP request, so by default it refuses Remember for that address; the sign-in dialog says so and turns the option off, and signing in without Remember still works. To allow it, name that one proxy with `dashboardTrustedProxy` (see [Remember behind a reverse proxy](#remember-behind-a-reverse-proxy)). A trusted Hub management listener can also remember devices.

The private dashboard-sessions.json stores hashes of the cookie, proof, admin credential and browser identity, the server origin and a fixed 30-day expiry. Relaunching the Safari home-screen app resumes a short-lived GUI session while that device record is valid. Remembered sessions cannot approve consent actions: GitHub stars, reset-credit consumption, prompt-layer edits, Meta Muse sign-in, desktop compatibility changes or quota validation. Use a fresh local or paired session for those actions. The reset dialogs disable spending and say so when the current sign-in cannot do it. A standalone proxy that listens on every interface (`0.0.0.0` or `::`) starts no such session by itself; see [Use resets when the proxy listens on every interface](#use-resets-when-the-proxy-listens-on-every-interface). One bound to a single non-loopback address cannot issue either session, so use the [hub role](/guides/remote-hub/) with HTTPS pairing or Tailscale sign-in there. On a shared host, do not switch to a loopback bind just for this: a loopback bind does not check proxy API keys, so every local user could use the proxy. Cross-origin/relayed dashboards and remote plaintext HTTP do not support Remember. Expiry, a browser identity change, or rotating the admin token and restarting the server requires sign-in again.

Successful **Forget this device** in the sidebar or mobile action bar (and session logout) immediately revokes the record and all sessions resumed from it, and removes the browser proof. Failed logout keeps the proof so you can retry. The server syncs the record contents before publishing the change; directory-entry durability after a crash is best effort. Older remembered bearer-token keys are removed without being read or migrated. Use only on a device you trust. This does not make Safari offer password AutoFill.

An already-issued session that is otherwise valid can still **Forget this device** after a browser User-Agent change; ordinary access and resumption continue to require the original browser identity.

### Remember behind a reverse proxy

This is opt-in and applies to a standalone instance only. Tell OpenCodex the exact origin the browser
uses and the addresses the proxy connects from:

```json
"dashboardTrustedProxy": {
  "origin": "https://ocx.example.com",
  "proxyAddresses": ["192.168.1.20"],
  "trustHeaders": ["x-forwarded-proto"]
}
```

- `origin` must be one exact `https://` origin. An `http://` origin, a wildcard, a path or
  credentials are refused.
- `proxyAddresses` are the proxy's own IP addresses as this machine sees them (`127.0.0.1` when the
  proxy runs on the same host). Ranges, wildcards and host names are refused. A request from any
  other address is never treated as proxied, whatever headers it carries.
- By default the browser's host is read from `Host`, so the proxy must pass the original `Host`
  through (Caddy does by default). List `x-forwarded-host` in `trustHeaders` to read it from
  `X-Forwarded-Host` instead, and `x-forwarded-proto` to also require `X-Forwarded-Proto: https`.
- An `X-Forwarded-Host` or `X-Forwarded-Proto` value that contradicts the configured origin, or that
  lists more than one hop, refuses the request even when that header is not trusted.
- If the origin carries a non-default port and you trust `x-forwarded-host`, the proxy must forward
  the port as well (in nginx, `$http_host` rather than `$host`); otherwise the request is refused.
- If the same proxy also answers plain HTTP for this host, trust `x-forwarded-proto` so a plaintext
  request is refused instead of being treated as the HTTPS origin.
- The setting is honored only on a non-loopback bind, where the admin token is required. A Hub
  ignores it and uses its management listener instead.

Remember still needs the admin token; a client certificate checked by the proxy grants nothing on its
own. The Origin checks, the 30-day expiry, Forget and the consent restrictions above are unchanged.
`ocx config set` refuses a malformed value with the reason, and a malformed hand edit disables the
setting. Restart OpenCodex after changing it.

### Finding the admin token

You only need this on a non-loopback bind. A local dashboard never asks, and if a local one
*does* ask, the token is not the problem — see [When a local dashboard cannot start a
session](#when-a-local-dashboard-cannot-start-a-session) below.

The proxy generates the token for you the first time it starts. It is not printed anywhere,
by design, so read it from the file:

```bash
cat ~/.opencodex/admin-api-token
```

If `OPENCODEX_HOME` is set, the file lives at `$OPENCODEX_HOME/admin-api-token` instead. On
Windows that is `%USERPROFILE%\.opencodex\admin-api-token`. A generated token looks like
`ocx_admin_` followed by 43 characters; the proxy refuses a file that does not match that
shape rather than silently regenerating one.

To choose the value yourself, set `OPENCODEX_ADMIN_AUTH_TOKEN` before starting the proxy. It
takes precedence over the file, and the file is then neither read nor created. Pick something
distinct from your data-plane credential (`OPENCODEX_API_AUTH_TOKEN` or a configured API key) —
reusing one is rejected.

There is no CLI command that prints the token. `ocx doctor` deliberately reports whether a
credential is present without ever revealing its value.

### When a local dashboard cannot start a session

A dashboard on `localhost` mints its own session, so it will not prompt you for a token. If it
reports that it could not start a session, the cause is the address you are using rather than a
missing credential — the proxy did not recognise the request as loopback. Open the dashboard at
the address the proxy prints on startup (usually `http://127.0.0.1:<port>`), and prefer that exact
host and port over a LAN IP or an alias.

### Use resets when the proxy listens on every interface

A standalone proxy with `hostname` set to `0.0.0.0` or `::` accepts connections from other machines, so it never
signs a browser in by itself. You can still spend a Claude reset, a Codex reset credit or a Grok coupon from its
dashboard by pairing one browser over loopback:

1. If the proxy runs on another computer, forward its port from the computer you are using. Keep the same port
   number on both sides: `ssh -L 10100:127.0.0.1:10100 my-server`.
2. Open `http://127.0.0.1:10100` and open the reset dialog of the account.
3. In your own terminal on the computer that runs the proxy, run
   `ocx gui pair --origin http://127.0.0.1:10100`. It prints a code that works once and expires after five minutes.
4. Enter the code in the dialog, then confirm the reset.

`http://localhost:<port>` works the same way, and so does `http://[::1]:<port>` when `hostname` is `::`. A proxy on
`0.0.0.0` does not listen on IPv6. A code belongs to the exact address you gave the command. The paired session lasts five minutes and is not extended by use. After that the dashboard asks
for its usual sign-in again.

The proxy checks where the connection comes from when it issues the code, when you enter it, and on every request
of the paired session. It accepts only a loopback connection without reverse-proxy headers, whatever the `Host`,
`Origin` or `X-Forwarded-For` header says. This has consequences for some setups:

| Setup | Result |
|---|---|
| SSH tunnel to a proxy running directly on the server | Works |
| Container with host networking | Works |
| Container with a published port (`-p`) | Refused, because the proxy sees the bridge address. Use host networking |
| Reverse proxy that adds forwarding headers such as `X-Forwarded-For` or `Via` | Refused |
| Connection from an address listed in `dashboardTrustedProxy` | Refused. With `127.0.0.1` in that list, no browser can be paired |
| Another machine opening `http://<server>:<port>` | Refused |
| `hostname` set to one LAN or tailnet address | Not available. Use the [hub role](/guides/remote-hub/) |

A forwarder on the same machine that adds no such headers looks like a local connection, as an SSH tunnel does. A
code from your terminal is still needed, so enter codes only in your own browser.

The admin token and a remembered device still cannot spend resets.

While it lasts, the paired session counts as you being present, so it can also do the other things that need a
human session: show stored API key values, join this machine to another one through Remote Link, change telemetry
consent and star the repository. It cannot apply a Codex CLI update or change Desktop compatibility, which need a
proxy bound to loopback.

## Dashboard

The dashboard opens on **Home**. Its sidebar groups pages into **Everyday** and
**Fine-tuning**. **Route** opens client integrations and has a separate setup tab. Bookmarks to
the retired `/classic` routes receive an HTTP 302 redirect to `/`.

The sidebar rows described under [Dashboard layout](#dashboard-layout) are the modern
dashboard's.

### Collapsible sidebar rail

On viewports wider than `760px`, collapsing the sidebar (via the top strip toggle or `Cmd+B` on macOS / `Ctrl+B` on Windows and Linux in the desktop app) shrinks the navigation column from `232px` to a persistent `56px` left icon rail rather than hiding navigation:

- **Top mark and toggle**: Windows, Linux, and browser sessions center the brand mark in the `56px` top strip and place the expand toggle at the bottom of the rail. macOS desktop keeps traffic lights and the collapse toggle in the top strip.
- **Navigation and Search**: The rail centers the menu search button (`Cmd+K` / `Ctrl+K`, closed with `Escape`, the close button, or clicking outside) above centered **Everyday** route icons with tooltips and a left active indicator bar.
- **Fine-tuning flyout**: Selecting the collapsed **Fine-tuning** button opens a portaled menu listing **Proxy details**, **Engine & runtime**, **Advisor**, and **All settings** with arrow-key navigation, `Tab` exit, and `Escape` dismissal.
- **Footer popovers**: Condensed **Proxy** and **Preferences & links** (`...`) buttons open portaled popovers containing proxy status/controls (including stopping and reloading labels), the language picker, theme switch, GitHub/version row, and update indicator. Narrow screens (`760px` and below) keep the slide-out mobile drawer.

## Dashboard layout

The sidebar has eight daily rows in order: **Home**, **Route**, **Providers**, **Models**, **Accounts & limits**, **Subagents**, **Usage & Logs**, and **Remote Link**. A second **Fine-tuning** tier contains **Proxy details**, **Engine & runtime** (`#engine`), **Advisor**, and **All settings**. **Home** includes Startup (`#startup`). **Route** opens client integrations and includes the setup checklist plus Claude as a tab. **Providers** opens provider configuration, while **Models** manages the model catalog. **Accounts & limits** is the Codex account pool. **Subagents** opens Subagents. **Usage & Logs** groups Usage, Logs, Sessions, and Storage. **Remote Link** groups Remote Link (`#remote`) and Remote Workspace (`#remote-workspace`, when available). Preserved URLs include `#codex-set`, `#claude`, `#claude/code`, and `#claude/desktop`; the former `#claude/settings` bookmark opens Code, and the former `#claude/account` bookmark redirects to `#providers?provider=anthropic&tab=accounts`.

Responses first-output timing includes streamed function arguments and custom-tool input, as well
as text and reasoning. A tool-only turn can therefore have a first-output time even without prose.
Empty deltas and tool-start notifications do not start this timer. It measures the proxy's first
observed output, not the start of hidden model reasoning or exact model decoding throughput.

Overview uses matching status cards and full-width settings rows. On wide screens, labels share
one column and model/effort controls share another. On narrower screens, controls move below their
labels in the same reading order. Long version labels are shortened visually; hover the version
badge or the version value to read the full value.

### When opencodex was updated while the dashboard was open

An open tab keeps the dashboard it was loaded with. If the running opencodex changes, the version in
the sidebar shows both numbers and a banner explains what to do:

- **The running opencodex is newer.** The page becomes read-only. You can still look around, but
  changes are not sent until you choose **Refresh page**.
- **The running opencodex is older**, for example after a rollback. Changes that version supports
  still work. Newer ones are not sent.

The page does not refresh by itself while it may hold something you typed or changed, because a
refresh clears it. Copy what you need first. If a part of the dashboard is missing after an update
and nothing is unsaved, the page refreshes itself once. If that does not help, it says so and leaves
the next step to you.

If the versions still differ after a refresh, restart opencodex. If the message stays, reinstall it.
See [Update failed](/troubleshooting/update-failed/).

When you manage a Hub directly, the Hub's version is compared as well. If it is newer than this
dashboard, Hub settings are read-only here: update opencodex on this device or use the Hub's own
dashboard.

### Quota summary bar

At the top of every page except Startup, the summary shows each provider's remaining
quota, for example `OpenAI 31% left` and `Claude 54% left`. It reads the same reports as the
Providers workspace (`GET /api/provider-quotas`, every 60 seconds while the tab is visible)
and never forces an upstream refresh.

- Each chip shows the preferred reported window: weekly first, then monthly, then 5-hour, then a
  provider-named window or prepaid credits.
- When 10% or less of the prepaid credits remain, the chip shows the credit balance unless
  the preferred regular window is also critical. In that case, the regular window takes priority.
- A chip turns amber at 30% left and red at 10% left.
- A **Model** row shows the remaining quota for that model. For example, Opus can have `0% left`
  while the account still has `80% left` for the week. The account card and provider summary use
  the shared allowance. When only model limits are available, the card shows those readings
  without marking the account as exhausted.
- Hover or keyboard-focus a chip to see each reported window, its observation time and any
  reported reset time. The details stay open as the pointer moves from the chip into the popover,
  including across the small visual gap. On a touch screen, the first tap shows those details.
- Click a chip (or tap it a second time) to open that provider's Accounts tab in Providers, where
  its accounts or API keys are managed. The popover's **Open account management** link opens the
  same tab; keyboard users can Tab from the chip to this link and press Enter. Escape closes the
  popover and returns focus to the chip when focus was inside the popover.
- The bar always stays on one line. When the chips do not fit, scroll it sideways or use the « and
  » buttons at either end.
- After an eligible proxied API-key response from OpenAI, xAI, Groq, Anthropic, or Mistral, the bar
  groups readings by key and model. Each window shows **remaining / limit** or labels the one
  available count, including zero. Windows without either count are omitted. Prior measured values
  retain their original observation time and become stale at their reset. The server retains each
  observation for at most 24 hours. A failed dashboard poll can still show the previous snapshot.
  These display-only readings do not trigger probes or affect routing. For a keychain-backed key,
  the reading is tied to the credential already cached by routing and is withheld when that identity
  cannot be verified. An external keychain replacement is not visible until routing's cache is
  invalidated; until then routing and the reading still use the cached credential. When that cache
  is cleared, readings are withheld until routing rereads each key. A matching reread can restore
  retained readings; responses received while the key is unverified are discarded.
- Providers without a quota report or a measured API-key count are left out. The bar is hidden
  when neither is available.
- The right edge shows when the dashboard last read the reports. It turns amber when the latest
  read failed and the previous reading is still shown.

## What you can do

| Area | What it does |
| --- | --- |
| **Dashboard summary** | Multi-agent mode, online state, version, uptime, provider count, 30-day token total, active providers, and available native/routed models. |
| **Native reasoning retention** | Independently opt into reasoning ciphertext forwarding on native model or account changes. Both default off; account retention is experimental. See [the configuration scope](/reference/configuration/server/#native-reasoning-retention). |
| **Sub-agent delegation** | Choose a native or routed model and optional reasoning effort shared by OpenCodex delegation guidance and the separate native-default opt-in. This is not a proxy-side per-spawn router; see below. |
| **Sidecars** | Choose the web-search model and effort plus the vision-description model. Changes apply on the next request. |
| **Maintenance** | Resync the Codex model catalog, inspect project-local config bypass warnings, check the latest or preview release, and run an update with optional proxy restart. In **Update opencodex**, select **Release notes** beside **Latest** to open the GitHub release for the displayed version in a new tab. With restart on, Codex routing and its model catalog stay in place while the package is replaced, so a Codex app that loads them during the update still sees your routed models; the restarted proxy takes them over, and `ocx stop` restores native Codex if it never comes back. In the desktop shell, its update entry opens the native app update page instead of running the package updater. |
| **Startup safety** | Show whether injected Codex routing survives a restart, with separate service and launcher-shim health plus exact repair commands. |
| **Windows tray** | Install a per-user login tray for one-click proxy start, stop, restart, dashboard access, and status. The tray is a controller, not a proxy restart service. A healthy connected Remote Link client appears Online even when restart-safety diagnostics are unavailable and shown with a warning icon; Stop and Restart report completion from the CLI result within bounded watchdogs. |
| **Codex autostart** | Allow an already-installed Codex launcher shim to run `ocx ensure`. This toggle does not install a shim or background service. |
| **Telemetry** | Toggle **Share anonymous usage statistics** and inspect **Preview the JSON** under **Proxy details** (`#proxy-telemetry`). On first run or after an update while undecided, the consent popup saves a choice only when **Continue** is clicked (`PUT /api/telemetry`); dismissing it records nothing. See [Telemetry and Privacy](/guides/telemetry/). |
| **Providers** | Add, edit, set the default (enabled providers only), enable/disable, and remove providers; manage OAuth account pools and API-key pools where supported. Removing the current default switches to the first remaining enabled provider when one exists; otherwise deletion is refused and the current default is kept. Provider Settings can disable live model discovery for endpoints with missing, slow, or oversized `/models` catalogs. For Claude (Anthropic) OAuth pools, each logged-in account shows its own 5-hour and weekly rate-limit bars (usage is per credential); a failed probe keeps the last-known bars and marks them unavailable until the next successful refresh. An account pool settings card (Claude, Claude Pool 2, and Codex usage-based switching) shows only its title and on/off switch; select the title to show its other settings, and the dashboard remembers which cards you opened. Claude accounts show five-hour, weekly and model limits together in full-width rows, with the percentage left and the reset time when available. Providers with multiple quota pools group their bars by pool. Refreshing quota skips paused OAuth accounts and disabled API keys; skipped rows without a cached reading remain unavailable but do not affect the refresh result. Refreshing reports failure when an unpaused OAuth account or enabled API key that supports quota reads has an unavailable reading. The Provider Overview shown when no provider is selected carries a **Refresh all quotas** control that forces one server-side re-read of every configured provider; a provider whose upstream probe fails keeps its last-good row, so the status line reports that the check completed rather than claiming every value is fresh, and each row's own age stays the per-provider freshness signal. Unsaved Settings and JSON edits are kept in memory per logical dashboard server: switching servers parks the draft, saving writes only to the server where editing began, and a changed saved configuration asks you to keep your draft or use the saved values. Keeping a JSON draft merges only your changes into the latest config and names any field changed on both sides; Settings saves only the fields you changed. On a relay that predates target-bound saves, the dashboard checks the target immediately before sending but cannot verify it atomically, and says so once; update the proxy for the stronger guarantee. Closing or reloading the dashboard discards these drafts. |
| **Add provider** | One search above the tabs reaches all five at once — ACP / SDK, Accounts, Free API, Paid API, Local. While a query is live the results are grouped by tab with a count each, and the selected tab stays put rather than jumping. Press ArrowDown in the search box to focus the first available result action, skipping disabled buttons; if no action is available, focus stays in the search box. Subscription CLI and ACP presets (Antigravity CLI, Claude Code CLI, Cursor CLI, Mistral Vibe, StepCode CLI) live under **ACP / SDK** with consistent **Manage** and **+ Add account** actions and a one-time delegation/ToS notice; selecting one warns that it bills the locally signed-in subscription CLI and never uses an API key (for Claude key billing, use `anthropic-apikey` under **Paid API**, which notes claimable monthly API credits included with Claude plans). Local runtimes (Ollama, vLLM, LM Studio, oMLX, Rapid-MLX, LiteLLM) sit in the **Local** tab at the end, and a long provider note clamps to two lines with the full text one click away. |
| **Codex Auth** | Add ChatGPT/Codex pool accounts, select the next-session account, refresh 5h / weekly / 30d quotas, enable or disable quota auto-switch, set its 1–100% threshold, and configure transient-failure failover. |
| **Subagents** | Set the first 16 `spawn_agent` priorities through `subagentModels`, using bare native or namespaced routed models. This is not an allowlist: unused positions may be filled from visible catalog rows. A saved model that is turned off or missing from the catalog keeps its position and carries a note saying so. The **Workflow limits for subagents** panel sets how many turns one task may run in parallel and how many model requests and distinct subagents it may use per 10-minute window. See [workflow limits](/reference/configuration/server/#workflow-limits). |
| **Models** | Toggle native GPT and routed models, set provider allowlists and context caps, choose v1/base/v2, and configure the v2 thread limit. The page distinguishes a catalog saved on the hub, a catalog fetched by this client, and activation in a running client. A fetch timestamp does not prove it includes the latest hub save, and runtime activation is shown as unverified. Configured providers stay visible as zero-model groups when discovery is off or returns no rows. |
| **Logs** | Auto-refresh recent requests with tokens, requested effort and (when available) effective outbound effort, resolved model, provider, status, request id, duration, and error details. The detail view includes the exact reasoning wire field when the adapter emits one. Filter by opaque conversation/session id (when the client sends one), and by Auto Mode classifier stage, within the selected bounded log view. The Modern dashboard also provides an indexed **History** tab at `#logs/history` for durable request filtering and route-decision explanations, including candidate evidence and upstream attempts. |
| **Remote Link** | Inspect SSH paths and route status for each Home link, recover forced-revoke residuals, inspect operation journal details and resolve eligible residual operations, and inspect Child operation history and diagnostics. Destructive path removal, recovery and operation resolution require explicit confirmation. |
| **Usage / Debug** | Inspect token-usage coverage and trends. Usage can aggregate the selected period for all marked classifier stages or one stage; **All traffic** remains distinct from both marked stages and includes legacy/unmarked traffic. The Models table also breaks each model down into input tokens, output tokens, cache hits, cache writes, and cache hit rate; a dash means cache telemetry for that metric is unavailable. Or enable opt-in provider transport and usage-extraction diagnostics. |
| **Storage** | Read-only CODEX_HOME disk breakdown (sessions, archives, DBs, attachments). Optional archived cleanup: preview the oldest N%, then quarantine to `CODEX_HOME/.trash` (default) or permanently delete behind an explicit checkbox. **Auto-cleanup policy** is opt-in and **default OFF** (`storageCleanupPolicy.enabled`); configure threshold/target/schedule/mode on the Storage page, or trigger **Run now**. Quarantined entries can be restored from the Storage page (JSONL + threads). Active sessions stay read-only. Cleanup and restore are refused while Codex holds the newest/active `state_*.sqlite` locked. |
| **Engine & runtime** | Read-only runtime status at `#engine` under **Fine-tuning**, showing six operational cards backed by `GET /api/system/runtime` and `GET /api/feature-safety`, with engine switching locked to Bun TypeScript (`ts`). See [Engine & runtime](#engine-and-runtime). |
| **Stop** | Gracefully stop the proxy and installed background service, restore native Codex, and exit (`POST /api/stop`). On Windows with the Task Scheduler backend the dashboard refuses and asks you to run `ocx stop` instead: that wrapper can respawn the proxy after the task ends, and only a stop running outside this process can verify the restart window before restoring your client config. Nothing is changed when it refuses. It also refuses for a proxy the OpenCodex desktop app runs, which the app would start again: use the app's tray **Stop proxy** or **Quit** there. |

If some usage records cannot be included, the Usage page, Dashboard, provider workspace, provider
catalog, and API key views show a warning even when no readable records remain. Counts, dates, and
usage rankings reflect readable records only. **Models → Most used snapshot → Apply order** refuses
to save an incomplete snapshot; choose another order or repair the history before retrying.

<a id="engine-and-runtime"></a>

### Engine & runtime

Open **Fine-tuning → Engine & runtime** (`#engine`) — also reachable from the collapsed **Fine-tuning** flyout and menu search — to inspect a read-only snapshot from `GET /api/system/runtime` and `GET /api/feature-safety`.

Bun TypeScript (`ts`) remains the default runtime. The **Switch engine (locked)** control stays locked on this screen and displays server-supplied `blockers[]` verbatim rather than computing eligibility in the browser.

Six operational cards report each area independently across loading, error, unknown, and reported states, displaying **Unknown** for missing or null fields instead of fabricating `0` or a healthy status:

1. **Engine**: active runtime (`Bun TypeScript runtime (ts)`), version, build commit, start time, runtime role, home lease state and epoch (local scope), and the locked switch control with server `blockers[]`.
2. **Core compute (`ocx-core-wasm`)**: backend, ABI version, enabled/loaded flags, manifest status, build commit/version, artifact SHA-256, fallback reason, active/supported responsibilities, and a **Copy diagnostics** action that copies secret-free JSON.
3. **Helper processes**: tracked `ocx-acp` and helper process counts, `ocx-child` Remote Link role/listener/tunnel summary, and **Open Remote Link** (`#remote`).
4. **Storage**: state manifest status and schema, last writer, recorded/known store counts, `ocx.db`, `usage-index.sqlite`, and usage ledger format versions, and **Open Storage** (`#storage`).
5. **Updates & recovery**: installer, release channel, update job state, boot/rollback journal and eligibility summary, and a direct **Open /recovery** link to `/recovery`.
6. **Feature safety & kill-switches**: `feature-safety.json` status, active kill-switches from the file and `OCX_DISABLE_FEATURES`, degraded/unreadable safety-file warnings, stale-refresh error alerts, and a restart-required indicator.

When viewed over a remote scope (`scope: "remote"`), the server omits local-only fields such as `blockers[]`, home-lease details, `ocx-core-wasm` manifest hashes, owned-process counts, and per-store format versions. The page shows the server-reported blocker count when available, explains that detailed blocker reasons require a local session, and marks omitted fields as **Unknown**.

### Account selection

For a provider's OAuth accounts, finish the current sign-in or account removal before starting
the other operation. If the account list and sign-in status cannot be refreshed, the status remains
unverified and **Log out** is available to explicitly retry recovery.

Account selection is shared with request routing. Selecting an OAuth account takes effect on the
next request even when a pool is enabled. A healthy selection is not replaced merely because
another generic OAuth account has more unused quota. If the account returns 429, automatic
failover can still select another usable account with the pool off. A committed automatic
selection updates the dashboard immediately; account changes do not wait for the quota refresh
timer. Requests already sent upstream retain their original credentials.

### Usage by app

Usage opens with **All apps**, **All devices**, and **30d** selected within
the current access scope. You can narrow the app, device, or time range while the page is
open; reopening it restores these defaults.

On dashboards that load app counts, **Orca**, **GOAT** and **T3 Code** become
selectable once the proxy confirms support. Older proxies may leave them disabled.

With **All apps** selected, **Apps** appears after Models and Providers. It shows each app's
share of total tokens, token count, estimated API list-price cost, request count, and measured
request count for the selected devices and time range. Codex CLI, desktop, and IDE usage is
grouped under Codex. Requests identified by `orca_desktop` appear separately as **Orca**
in the picker, Apps table and Logs. Older **Unknown** rows keep their original classification.
Historical records without client attribution appear as **Unclassified**,
separately from **Unknown** and **Other**. Selecting one app hides this breakdown. A proxy
that does not supply the breakdown shows it as unavailable; an empty breakdown means no app
usage in the report.

### Inspecting sessions and subagents

Open **Usage & Logs → Sessions** to inspect prompts, responses, tool calls and cache estimates.
Capture starts off. Enable it before sending the requests you want to compare. A link from
Logs can open a captured session, but cannot recover a request made before capture started.

The session list groups captured subagents under their parent. In the request timeline,
expand **Subagents** to open a child or use **Parent session** to go back. Each agent has its
own timeline and token counts. A child remains accessible when its parent is no longer in
the retained history.

A request can send only the latest messages. The inspector follows a recorded response or
message ID and can infer a link from an unambiguous tool result. It labels uncertain or
partial history. For [Responses](https://developers.openai.com/api/reference/resources/responses/methods/create),
check the current request for instructions and tools. [Messages threads](https://platform.claude.com/docs/en/build-with-claude/message-threads)
retain the initial system prompt and tools. The reconstructed view is an estimate based on
what the proxy observed. The raw JSON view, when available, shows the captured request
before reconstruction, subject to redaction and size limits. A prefix change alone does
not establish that a provider missed its cache.

Captured material may include private messages and tool output. Redaction covers known
patterns only. Disk persistence stores compressed, unencrypted files under
`OPENCODEX_HOME/session-inspector/sessions`. Turning off capture stops new recordings.
If the newest capture exceeds the disk limit after compression, it can stay in memory
while it fits the memory budget.

The inspector estimates the expanded size of saved diagnostics. It allows up to 16 MiB
per turn, 64 MiB per session and 128 MiB across sessions. It can discard raw copies and
older completed turns, omit a response or skip a new capture when active turns fill the
budget. These limits apply only to the inspector. The client still receives its response.
If a saved session is too large to load, **Clear all** can still remove it from disk.
Losing a session from memory can leave a saved copy on disk. To remove one
such copy, use its session ID if the inspector can verify the file. Reducing
the session or turn limits also applies to saved copies within the read
budget. Check the saved files if the inspector cannot read them.

If a single delete returns 409, the inspector could not verify cleanup. Turning off
disk persistence does not remove earlier files. If a turn moved after you turned it off,
the inspector keeps the live session when the original is still saved. A previous copy
may still exist outside the list. Keep the current proxy version while resolving the
conflict. If the session limit excluded the original, raise the limit so both copies can
load on restart, then retry. A 501 response means this build cannot safely complete
the operation. A lower limit that would hide a protected capture can also return 501
without changing the settings.

Before switching to an older proxy, finish any pending cleanup and check the saved
captures. Older builds can read a moved session without checking its previous location.
Deleting it there may leave an earlier copy behind. Use **Clear all** only if you intend
to remove every capture.

Delete a single session to remove its capture. **Clear all** also removes saved captures
that the dashboard could not load. It keeps your settings and leaves files outside the
snapshot naming rules, such as `session.backup.json.gz`, untouched. A file named
`backup.json.gz` still counts as a snapshot. If one file cannot be removed, Clear continues
with the others and reports the error. In-memory captures are cleared even if the folder is
unavailable. The error stays visible during refresh. Once storage is available, retry **Clear all**.
Retry before restarting the proxy, since it can load files left on disk at startup.

On Linux, Clear needs read access to the open directory through `/proc/self/fd`. If that
access is unavailable, restore it or use a supported environment with the same data folder
before retrying. Clear will not delete files by an unchecked path.

On Windows ARM64, **Clear all** on the native proxy clears memory but cannot remove saved
snapshots. Stop the
proxy before inspecting `session-inspector/sessions` in the OpenCodex data folder. The Windows
x64 build can clear ordinary snapshot files there. When native file attributes are available,
the dashboard excludes reparse points from loading, storage totals and removal. ARM64 may
list some of those files as regular captures. Check the folder for remaining captures before
restarting ARM64, even after a successful x64 Clear. Leave redirected targets untouched.

On older proxies, **Clear all** only clears loaded sessions and requires at least one loaded session.

### Filtering request logs

For Codex requests, the reasoning column labels the client's initial `disabled` effort as
**Persistent**. Hover over the label to see the recorded value. A later change appears as a
separate step, such as **Persistent → high**. This identifies the requested mode and does
not confirm how the provider ran the request. An outbound `disabled` value alone can also
come from a provider mapping.

In **Logs**, open a Codex login request and check **Basic information → Daybreak Blue request** alongside the served model. A saved chat preference does not prove that the client requested Blue on this turn. The row explains whether the incoming request omitted Blue, selected Standard, lacked a confirmed eligible account, stopped before dispatch, or lost the selection before transmission. After a Blue send, only the response can confirm Blue, report standard, omit confirmation, or report conflicting values. HTTP 200 alone and older records without this field cannot establish which program ran.

To request Blue, use the Daybreak alias or send `access_programs.cyber=daybreak_blue` with a supported base model. For a concrete model, Pool filters accounts by the confirmed grant for that exact model before applying its normal preferences. A retry must meet the same requirement. Direct and pinned routes keep their credential restrictions.

If a local Codex login request omits the program, OpenCodex checks the current thread's saved Daybreak switch. This covers automatic goal turns and native compaction. The active thread ID, OpenAI provider and model must match. Switching Daybreak off takes effect on the next request. Explicit Standard, Blue and Red choices take precedence. A child cannot inherit this preference from its parent. If the thread cannot be verified, the original request is preserved. This lookup does not apply to API keys, policy redirects or other providers.

Request details prefer a recognized upstream failure cause over generic proxy-error copy. Physical sends are always shown when valid; missing or invalid accounting shows **Unavailable**, not zero. **Retries** counts sends after the first only when one fully settled, consistent attempt is recorded. Multi-attempt, unresolved, inconsistent, or lossy-normalized records omit retries instead of inventing them. Unknown persisted causes use the status-based headline without raw attribution. **Upstream reason** shows a classified provider condition (for example rate limited, quota or credits exhausted, context window exceeded, location not supported, account verification required, or model unavailable), and **Failure detail** shows text written by the proxy, such as a stall timeout or byte-cap limit. When the provider names a published error class or finish reason (for example Gemini or Vertex `INVALID_ARGUMENT`, or `MALFORMED_FUNCTION_CALL`), Failure detail also shows that token; new rows do not store the provider's own error text. Older `usage.jsonl` files may still contain it, but the dashboard drops it when reading them.

For `upstream_reset_replay_refused`, both the default HTTP 429 and the opt-in HTTP 502
carry the request and attempt failure cause `transport-ambiguous`, with resend permission
`refused-ambiguous`: the upstream may already have processed the turn. A genuine provider
429 remains `rate-limit` with resend permission `permitted`.

A Codex move to another account after HTTP 402 appears as **Account quota exhausted (402)**
in the attempt's recovery details and counts as a quota recovery in exported metrics.

Logs shows all apps together, with an icon-only client chip on each request instead of
app tabs. Recognized clients use their SVG logos; unknown or other clients use a neutral
question-mark icon. App names remain available to screen readers without visible text.
Missing client attribution does not imply Codex or a request failure. The chip identifies
the client app, independently of the provider and protocol, and is not an app filter.

Logs filters combine intercepted requests, provider, exact model, status, time,
speed, conversation ID, and Auto Mode classifier stage in a bounded live request view.
Changing the stage reloads the server's live ring and may include requests received since the previous snapshot.
Choose **All traffic** to keep requests without a recognized stage marker; choose **Both classifier stages**
to include only requests marked stage1 or stage2, or select an individual stage. Missing markers
are not inferred. Provider and model
choices also include fallback attempts; model matching ignores case and surrounding spaces
but does not match partial names. Choices that disappear from the ring reset to All.
The conversation field also accepts a pasted `codex://threads/<id>` deep link, the form a
Codex "copy session link" puts on the clipboard — the wrapper and any link metadata such
as `?hostId=…` are ignored and the bare thread id is matched, the same value an
`ocx logs filter --conversation` search unwraps.
It also accepts a remote Claude Code turn's `metadata.user_id`: the per-turn `tk` token
is ignored, so any turn of a session finds the whole session.

Time windows cover the last 15 minutes, hour, or day and refresh every 30 seconds while the
Logs tab is active, even with auto-refresh off. Windows use the proxy timestamp from
the logs response and advance with elapsed browser time, so a different browser clock
does not shift the cutoff. Older proxies without that timestamp retain the browser-clock
fallback until a valid sample is available. Speed uses output tokens per second over the
full request duration: below 15, 15 to below 50, or at least 50. Unavailable speed values are
excluded when a speed filter is active. Success means 2xx; errors mean 4xx or 5xx.

Logs labels each decode estimate **Generation window** or **After visible output** in the list
and attempt table, and uses **Output rate during generation (est.)** or
**Output rate after first visible output (est.)** in request details. Older cached responses
without a timing method show **Timing unknown** and **Output rate (est.; timing method unknown)**
in details. A visible caption below the detail rate explains the timing method; an unavailable
rate has no caption. When the proxy observed both ends, it is
output tokens over the generation window: from the first output item or block, reasoning included,
to the last output delta. Older rows without that window use the time after the first visible
token until the end of the request instead. Both are proxy-side observations, not the provider's internal token timing, so the
value is always an estimate, and a window under one second shows as unavailable. Both numerators
include reported reasoning output tokens, so the two timing bases are not directly comparable.
Historical logs are not rewritten and missing generation timestamps are not invented. The end-to-end
tok/s column and speed filter above are not affected.

Active filters show the matching count out of the loaded total. Reset filters restores all
rows; “No matching requests” differs from an empty log ring. These controls do not query
historical records beyond the bounded live ring. Changing the stage reloads that live view;
it is not a complete history search. Both CLI `ocx logs list --classifier-stage all`
and `ocx logs filter --classifier-stage all` filter bounded live views. Use
`ocx logs history --classifier-stage all` to filter the indexed archive. Replace `all` with `stage1` or `stage2` to select one stage, or omit the option for all traffic. Neither records checks performed only inside the client: log rows describe requests
observed by the proxy and cannot establish that every Claude Code check is visible.

Usage is separate from Logs: its **7d** range aggregates persisted usage for the period,
not the visible page or live buffer. Its stage selector distinguishes **All traffic** (no
restriction, including rows without a recognized marker), **Both classifier stages** (marked stage1 and
stage2 only), and each individual stage. Missing markers, including legacy or unrecognized
values, remain unclassified; the proxy does not guess. Input totals include cache reads;
non-read input is reported only for rows with an observed cache measurement, not by
subtracting known reads from all rows, and can include cache writes. Coverage is shown, and average latency uses only requests with a latency metric.
These are usage measurements, not money spent or a billing statement. Dashboard Usage supports stage filtering on a local proxy or through direct management access to the hub. Hub relay and Remote Link Child do not support stage-filtered Usage; open the hub Dashboard directly to filter by stage. Separately, `ocx usage --classifier-stage stage1` is unavailable on a connected client: run it locally or on the hub, or omit the option.

The language picker includes **Português** (Brazilian Portuguese, `pt-BR`). Portuguese browser languages select it automatically unless a supported language preference is already saved.

**Español** uses neutral Spanish. Spanish browser locales such as `es-BO`, `es-MX` and `es-ES` select it automatically unless a supported `ocx-lang` preference is already saved. The document language is `es`, and quota dates use Spanish regional formatting.

### Linking to a section

Dashboard sections have direct links: `#dashboard` opens Overview, and `#dashboard/providers` and
`#dashboard/models` open the other two. Reload, bookmark, and Back all keep the section you were
on. **Logs** works the same way with `#logs`, `#logs/debug` and the Modern indexed history tab at `#logs/history`. An older `#providers/workspace`
bookmark now lands on `#providers`.

Cost values in **Logs** and **Usage** are API list-price equivalents calculated from reported tokens.
An OpenAI Ultrafast request uses the published Ultrafast multiple of the Standard rate for its
model and request date, in place of the Priority premium. An authoritative tier in the upstream
response decides the price, so an authoritative Standard response keeps the Standard price, and so
does an explicit refusal of Ultrafast. Only when the response neither reports an authoritative tier
nor refuses does the price follow the Ultrafast tier the proxy sent, and **Logs** marks that value
as an estimate. A tier that was only requested keeps the Standard price.
For a **Logs** Combo that mixes credit and token charges, `≥` means at least one token-priced
attempt has a known lower bound and every other token-priced attempt is either a known lower
bound or has a non-estimated amount with observed cache detail.
For a custom usage interval, the server must confirm the exact requested start and end times.
If an older running proxy does not support those bounds, the dashboard and CLI reject its report;
upgrade and restart that proxy before retrying. Resetting a manual model price affects only that
model, preserving other rates saved independently.
The **Usage** summary and Models/Providers tables show end-to-end output throughput from usage history for the selected range and filters: summed output tokens divided by summed wall-clock seconds, not an average of individual rates. The sample count is measured attempts (or requests for legacy rows without attempts); samples lacking positive finite output tokens or duration are excluded. An em dash means no sample qualified or the server returned an unusable rate. This includes pre-decode waiting and is not estimated decode speed.

The **Usage** Models and Providers tables show the estimated priced portion for each row.
Requests without a matching price or usable usage count as excluded beside that amount when
the proxy reports pricing coverage fields. Partly measured usage (`unreported` or `unsupported`)
is not priced; one potentially billable, unpriceable part excludes the whole request from that
row's priced count. A usage-less leg that never reached an upstream, or was refused with an
HTTP error before any output and without an aborted stream, is a known zero: it adds no cost
and does not exclude another measured part of the same request. A client cancellation (499),
or a leg whose response began or ended without a status and reported no usage, may have been
billed; its unknown cost does exclude the request from the priced count. A refusal followed
by a measured successful send contributes that send's cost to the summary even when the
aggregate usage status is `unreported`. In the overall summary, requests containing only known-zero
refusals remain unmetered, rather than becoming confirmed zero-dollar estimates. A row with only excluded
requests shows an em dash with that count instead of a zero-dollar estimate. A displayed
zero-dollar value is a confirmed priced estimate. An older proxy that reports no coverage
fields keeps a bare em dash with no count, distinguishing missing coverage, an all-excluded
row, and a confirmed zero estimate. These are price-list estimates, not billing receipts or
evidence of an actual charge; subscription usage or provider credits may apply instead.

Provider model rows may include **unresolved requested model usage**: the saved route sent the
requested name unchanged to the default provider. These tokens belong to that serving provider,
not necessarily the vendor named in the request. The dashboard preserves the original name and
usage rather than guessing which model ran. For slash-containing unresolved names, a different
vendor's model price alone is not enough to estimate cost; an exact provider or configured price
still applies. Model shares are calculated within the selected provider. Requests for an unknown
reserved `policy/` name now fail before reaching an upstream provider; historical usage is retained.

The selected provider's **Overview** and **Usage** tabs show **Current account usage** below the
usage statistics. **Accounts** and **API keys** show each supported credential's own quota,
including credit balances. The provider-wide overview still shows pooled capacity where available;
it is not substituted for a missing current-account reading. Unsupported lookup, no passive
observation yet, loading, failed lookup with last-known values, and measured zero are separate
states. **Quota check completed** means the read settled—not that a passive observation became
new or that every upstream measurement was refreshed.

## Model visibility

The **Models** switches show final Codex visibility: a routed model is on only when its provider allowlist includes it (or no allowlist is set) and it is not disabled. Turning a model on reconciles both filters atomically; **All on** clears the provider allowlist so newly discovered models are also on.

Switches respond immediately so you can keep changing models while saves run in the background in
click order. Saved feedback appears after the queue finishes and the list is reconciled with the
server. Failed saves restore the server's state when it can be read and show an error. Wait for that
feedback before leaving Models or changing servers: unsent queued changes are discarded on departure.

The **Overall** tab (`#models/overall`) lists every model from every provider in one list, in the
catalog's order, with a search box, an **All** / **On** / **Off** filter, and the same switch. Both
tabs read the same state and share one save queue, so a change made on one tab shows on the other at
once.

When a provider lists at least one model with known pricing, **Free only** shows models with complete, zero rates. OpenCodex checks `pricing`, `metadata.pricing` and `cost.text` together. Any positive rate, including a cache charge, excludes the model. Unknown or incomplete pricing also excludes it. Only OpenCode Go can qualify on `cost.text` alone.

### Managing models in a provider workspace

A provider’s **Models** tab lists every model of that provider, including models that are off,
each with the same on/off switch as the **Models** page; the two pages read and write the same
state. A switch saves at once. Until that save and the reload after it finish, the tab’s other
switches, **Add**, and **Delete** wait, so one change is in flight at a time; selecting another
provider does not cancel it, but leaving the **Providers** page before it finishes can cancel the
request; the next load shows whether it was saved. Turning a model off changes catalog visibility only: it does not
delete the definition or change direct routing policy. **Manage visibility in Models** opens the
**Models** page.

**Delete** removes the stored custom definition. An underlying native or live-discovered model may
then appear again, so the model count can stay the same.

**Add** saves a custom definition; it does not clear an existing off state or provider selection
rule. A saved model can therefore stay off; turn it on with its switch. A confirmed save with a
failed catalog refresh is still saved: follow the refresh
message instead of adding it again. If the change cannot be confirmed, refresh the model state
before retrying.

The provider’s model count is the number of unique, non-disabled entries in the current model
inventory returned by the server, before search or display truncation. It is not the provider
allowlist size, a live-discovery count, or proof that an entry was discovered upstream. Selection
badges and discovery information remain separate from that count.

That count appears in the provider list. The provider's **Models** tab header instead shows how
many models are on out of the total: the total counts every listed entry, including models that
are off, and a model is on under the same rule as the **Models** page: it is not disabled, and it
is a native model, its provider has no allowlist, or the allowlist includes it.

## Delegation picker vs spawn routing

The Dashboard's **Sub-agent delegation** picker stores advisory `injectionModel` and optional `injectionEffort` preferences. **OpenCodex multi-agent guidance** independently controls whether they appear in delegation guidance on eligible v2 turns. The built-in text names preferences without ordering model overrides; it does not guarantee what Codex passes to `spawn_agent`. Clearing the model also clears the effort.

The default-off **Use as native Codex subagent defaults** switch applies the same selection to Codex's
native `[agents]` defaults on the next sync/restart when OpenCodex manages the active Codex routing.
External user-managed provider configs remain untouched. Those defaults affect newly created Codex tasks
and do not themselves cause delegation. Existing user-owned `[agents]` defaults are preserved rather
than overwritten, so they may continue to override the requested defaults.

:::caution
Neither control is a proxy-side cross-model spawn router. OpenCodex guidance asks Codex to pass
overrides to `spawn_agent`; native `[agents]` defaults apply only when Codex creates a new task after
they have been synchronized. See
[Sub-agent Surface](/guides/sub-agent-surface/) for the canonical v1/base/v2 behavior.
:::

## Remote Hub sessions, keys, and usage

In **Route → API Keys**, the key table marks a disabled or expired key and, for a key with budgets, shows its most used budget. Every row of the key table has its own delete button, which asks for confirmation in place. Clicking a key can show its full value with a **Copy** button only from an independently authorized session.

The selected key's header has **Disable** (or **Enable**) beside **Rename** and **Delete key**. A disabled or expired key is refused like an unknown key until it is enabled again or its expiry is moved. **Consumption** shows the key's requests, input and output tokens and estimated cost over 7 days, 30 days or all time, with a table by model and provider, followed by the date the key was last used and the date attribution began. **Budgets** lists each budget with its progress, limit and reset date and adds one by measure (estimated cost, tokens or requests), limit, UTC period and the provider or model it applies to. When a budget runs out, the requests it covers are refused until it resets, and a combo moves on to its next target. **Access** chooses the models and providers the key may reach and whether a combo may use targets marked as metered. The **Expires** row of **Key details** sets or clears the expiry date. Each section saves its own change. The CLI equivalents are under [Limit what a shared key may reach and spend](/reference/cli/agents/#limit-what-a-shared-key-may-reach-and-spend).

### Applying a Codex CLI update from the dashboard

**Codex → Codex CLI** checks and updates the CLI that OpenCodex uses. OpenCodex and the Codex desktop app are updated separately. **Check for update** is read-only. It shows the installer, whether OpenCodex manages the CLI, the installed and available versions, the process check and any reason the update is unavailable.

**Codex processes** counts detected processes, including the desktop app. A process can block the update even if it uses a different installation. If Codex is running, finish your work, quit the desktop app, close any CLI sessions and check again. If OpenCodex cannot read the process list, try the check again later. If either condition blocks the update after you confirm, the dashboard hides the earlier process result and install command until you check again.

An update is offered only for an applicable plan, and **Update Codex CLI** stays disabled until you tick the confirmation that only this installation changes. The dashboard applies exactly the plan on screen, then follows the job to its result (updated, not updated, refused, or unclear). An unclear result is never retried or rolled back, and a process of that update may still be running. Once it has ended, run the updated `codex` with `--version` to see which version is installed. If a later update or a Codex setting is refused because an update left something behind, `ocx doctor` names it, says whether a process may still be running, and gives the steps to clear it. Running **Check for update** again discards the previous plan and confirmation. A dashboard connected to a Remote Hub shows a notice instead, because the update must run on the computer that owns the installation.

The apply route requires a current explicitly paired browser session on trusted loopback ingress, matching Origin and CSRF headers, and `confirmed: true`. Automatic local sign-in, a remembered admin session, an admin token or Tailscale sign-in alone cannot authorize this action.

Open the dashboard at the configured `http://127.0.0.1:<port>` or `http://[::1]:<port>` on the computer that runs OpenCodex. In **Codex → Codex CLI**, select **One-time pairing code**. Run the displayed `ocx gui pair --origin "<browser-origin>"` command on that computer and enter the code in the same tab. Pairing clears the confirmation and never starts the update. Review the version and confirm the installation. A server configured with hostname `localhost` or a connected-client role cannot issue this local pairing authority. A wildcard bind can [pair a loopback browser](#use-resets-when-the-proxy-listens-on-every-interface), but that session does not satisfy the apply route. Remote pairing does not remove the apply route's trusted-loopback requirement.

The tab offers `ocx system codex-cli-update apply` only for plans the terminal can use. Windows Desktop can manage an installation through its registered wrappers even when the standalone terminal cannot verify it. In that case, finish in the paired dashboard. Pairing establishes protected configuration access and does not protect against unrestricted processes running as the same user.

### Reading an existing API key

Showing a stored key's full value requires a dashboard session established by explicit pairing or
trusted Tailscale identity. An automatic local dashboard session can still show the masked key list,
but cannot reveal existing values; a raw admin token cannot call this session-only action either.
Use the existing [dashboard pairing flow](/guides/remote-hub/#pairing-this-browser-with-a-hub) to establish an
operator-authorized session before requesting a stored value; a refused reveal states the requirement
on the page. The local pairing form is offered only by a same-origin standalone dashboard opened
over HTTP at the literal `127.0.0.1` or `[::1]` address. The origin must match the server's
configured literal loopback bind, or use its port when the server listens on every interface. On `http://localhost:<port>` (or another localhost alias),
check the server's bind: reopen `http://127.0.0.1:<port>` for a `127.0.0.1` bind or
`http://[::1]:<port>` for a `::1` bind, then pair there. A server configured with hostname
`localhost` has no eligible local pairing origin. The dashboard cannot infer the configured
bind from an alias URL, so it shows the generic denial without suggesting a replacement URL.
Use the existing remote-hub pairing flow or trusted Tailscale sign-in where available.
Pair again if the authorized session expires or is revoked. Ordinary dashboard sign-in,
key creation, rotation, and deletion are unchanged.

After pairing, click the key again to request its value. Pairing itself never reveals a key.
Displayed key values and copy feedback are cleared when the shared session is cleared or replaced,
pairing starts, you leave this panel, hide the browser tab or desktop window, or switch servers.
This also clears newly created and replacement values, so copy a one-time value before leaving
the panel. If creation or rotation succeeds after the session or view changes, its one-time
value stays hidden. After switching servers, returning to the
original server revalidates its key list. Pending rotations remain available for explicit commit or abort.

The dashboard's management plane is separate from direct client→hub model traffic. **Route → API Keys** shows pending rotations, displays a replacement secret only once, and requires explicit commit or abort. Browser logout invalidates only the current remote session. Connected usage is the hub store filtered by the client's `apiKeyId`; disconnected usage is local, with no mirroring.

The **built-in** v2 guidance presents advisory preferences, not a guaranteed spawn override. A custom `injectionPrompt` replaces that text entirely and must include `{{model}}` and `{{effort}}` placeholders, and optionally `{{roster}}`, for those values to appear.

The picker offers enabled native and routed models plus the global Codex effort ladder. The API
validates the selected effort globally; Codex still validates a spawn effort against the target
catalog entry.

## Codex Auth and account pools

The **Codex Auth** page manages the native ChatGPT/Codex route.

Each account's 5-hour and weekly bars show how much quota remains. A full bar reads `100% left`
after a reset. It shrinks with use, so `10% left` fills one-tenth of the bar and `0% left` leaves
it empty. The reset time appears separately. The provider's **Overview** and **Usage** tabs and
the quota summary bar also show the remaining percentage.

Pool mode selects across the main and added Codex accounts; Direct uses only the caller/main login.
In-flight requests keep their captured credentials, and a 401/403 reauthentication or 429 cooldown
may clear affinity and rotate to another eligible Pool account. This is separate from `openai-apikey`
and other providers.

:::caution[Provider-policy responsibility]
The account pool is a technical account-management, routing, and resilience feature. It does not
claim that having multiple accounts is itself prohibited; compliance depends on the account setup and
use pattern. OpenCodex does not endorse using additional accounts to circumvent rate limits, quotas,
plan limits, or other provider restrictions, or sharing account credentials between people. You are
responsible for complying with the provider's current terms for every connected account and use
pattern. Provider restrictions, suspension, or termination are outside OpenCodex's control;
maintainers do not provide policy advice and cannot resolve provider enforcement. Review
[OpenAI's current Terms of Use](https://openai.com/policies/terms-of-use/).
:::

- Manually choosing an account applies immediately: an already-bound thread moves to it on its next
  request, and only requests already in flight keep the account they captured. A manual choice is also
  pinned: the card shows a **PINNED** badge, and a higher selection order cannot preempt that account
  until it is drained, you select another account, or you change any account's selection order.
  Selecting the badge again asks to release the pin: confirming clears the selection, bound threads
  keep their captured account, and new or unbound requests return to the selection order and
  thresholds.
  If the pin changes while confirmation is open, that confirmation cannot release the newer pin. After a refused or uncertain release, the account view is refreshed; review the current selection before confirming again.
- Each account card carries a **Selection order** control (First, Earlier, Normal, Later, Last).
  Higher order is used first, and the pool drops to a lower order only once every account above it is
  drained or unavailable. A changed order applies from the next unbound request and never moves a
  thread that is already bound. The Codex Desktop (main) account is ordered like any other, so it can
  be set to **Last** and kept as the reserve. An order set from `ocx account priority` outside those
  five presets stays visible and selectable on the card.
- Thread affinity prevents per-request flapping. With `pool.cacheAffinity` on (the default), a
  long-running thread is not rebound merely because usage crossed the threshold; it stays until the
  account is exhausted or cannot serve, and then only onto an account with genuine quota headroom
  and strictly lower usage. Set the flag `false` to restore threshold rebinding, still only onto
  such a destination.
- New sessions can choose the lowest-usage eligible account. Paid plans score the hottest known 5h,
  weekly, or 30d window; Go/Free plans use the 30d window only.
- When WHAM supplies `limit_window_seconds`, Codex Auth classifies a primary window of at least 28
  days as 30d instead of assuming every primary window is weekly. Responses without a duration keep
  the legacy weekly interpretation.
- **Refresh quotas** re-reads account usage immediately so routing and the account cards use the same
  values.
- Pool request logs use opaque labels such as `p3fa91c`, never account emails.
- Each account card also shows that stable log label, the observed 30-day token total, an approximate
  API-equivalent cost using currently configured display pricing, and the fraction of attempts with
  measured usage. Active user `modelCosts` overlays take priority over bundled verified catalog and
  price fallbacks, and historical usage is re-estimated from the pricing active when the summary is
  read. The cost is an estimate for reconciliation, not a ChatGPT Plus/Pro subscription invoice.
  A model with no bundled price is priced from the public models.dev or OpenRouter list when that
  list has a matching price, and marked as an online-list estimate; otherwise its price stays
  unknown. A manual price always wins.
  Historical bare `openai` rows that predate explicit attribution remain ambiguous rather than being
  assigned to the current main account.
- **Target a specific Codex account from the model picker** is an explicit opt-in. When enabled,
  ordinary supported GPT picker rows are replaced by one entry per public account selector.
  Choosing one locks that conversation to the mapped account: it does not rotate, fall back, or
  change the active Pool account. The built-in Codex App login has its own selector; generated maps
  normally use `main`, with a collision-safe suffix such as `main-2` when needed. Added accounts
  receive stable, privacy-safe labels, and existing custom selector labels are preserved.
  Existing conversations and saved model selections continue routing. Turning the setting off
  hides generated picker entries without deleting accounts, selectors, or exact routes. Plain GPT
  model ids continue to use the configured Pool or Direct behavior.
- Account add, remove, and picker-setting changes are saved before the model catalog is refreshed.
  If that bounded refresh cannot finish, the dashboard shows an amber success-with-recovery notice;
  run `ocx sync` to retry. The account or setting change itself remains saved.

In Pool mode, the Providers overview shows a weighted estimate of remaining pool capacity,
the effective account's remaining quota and the next capacity recovery. The estimate is for display only. See
[Providers overview pool capacity](/guides/providers/#providers-overview-pool-capacity) for the
visible fields, incomplete-coverage meaning, and routing boundary.

## Accounts & limits · Multi-auth

- Open **Show more actions** on an account to enable **Use remaining included quota**. The account stays eligible past its switch threshold. Paid credit settings stay unchanged. On the built-in Codex Desktop sign-in slot this also bypasses the main quota lock, even after you switch logins.
- In **Advanced settings**, **Preserve signed-in quota** prefers other accounts for new sessions. Fallback and exact-account requests can still use signed-in quota. Existing sessions keep their bindings by default.
- Confirm **Release existing bindings** separately to release session bindings and any matching pin for the next request. The preview can change. The server uses the live Desktop account, linked accounts and pin when you submit. Turning off the preference won’t restore them.
- Paused Codex pool accounts and supported Anthropic OAuth accounts offer **Resume if healthy**. If the fresh usage check fails, the dashboard explains why the account stayed paused. Manual **Resume** remains available.
- Open **Quota history** under **Show more actions** on a stored pool account or **Pool windows** below the pool to read cached observations on demand. The five-hour comparison schedules no activity and neither view spends quota.

## Starring is yours to decide, not an agent's

On headless Linux without a session bus, the star check does not launch a new D-Bus session. If `gh` needs a desktop keyring to authenticate, the button can appear signed out; use an existing session bus or open the repository in a browser.

The sidebar's star button — and the one-time question `ocx start` asks in an interactive
terminal — goes through **your own `gh` login**. opencodex holds no GitHub token, and the
only thing it learns is your yes or no.

Because that writes to your GitHub account, agent-driven callers are refused rather than
allowed to answer for you:

- `ocx start` and `ocx service install` **skip the prompt entirely** when an agent or CI
  harness is driving them (`CLAUDECODE`, `CODEX_THREAD_ID`, `CURSOR_TRACE_ID`, `CI`, and
  similar). The one-time marker stays unwritten, so the real prompt still shows up on your
  next hand-typed run. The agent is told to ask you instead — and to ask as a plain Yes/No
  choice you have to answer, not as a soft aside it can slip past you. If you never get
  around to answering, silence remains deferred: the agent must not repeat the question in
  later replies or sessions. A later version may re-arm the CLI deferral under the timing
  policy in `AGENTS_INSTALL.md`.
- `POST /api/github/star` answers `403` with `code: "agent_consent_required"` when the proxy
  runs under an agent session and the request has no dashboard browser session. Possessing
  the admin token is not consent: an agent on your machine can read that file.
- The dashboard button keeps working normally. A real click carries same-origin session
  evidence, so it is recognized as you even when an agent started the proxy.
- Saying no ends it. Nothing is persisted and nothing is added to any model prompt to nudge
  you later.

## How the dashboard talks to the proxy

The GUI is a thin client over the proxy's JSON management API. Useful endpoints include:

| Endpoint | Purpose |
| --- | --- |
| `GET` / `PUT /api/settings` | Read settings or update Codex autostart, stream/memory settings, and account-targeting picker visibility. |
| `GET` / `POST /api/github/star` | Read the `gh`-derived star state, or star the repository. The POST is refused with `403` `agent_consent_required` for agent-driven callers without a dashboard session. |
| `GET /api/startup-health` | Read secret-free routing, service, shim, and restart-safety diagnostics. |
| `GET /api/system/runtime` | Read secret-free runtime, `ocx-core-wasm`, helper-process, storage-manifest, and update/rollback status (`scope: "local"` or reduced `"remote"`). |
| `GET /api/feature-safety` | Read active emergency kill-switches from `feature-safety.json` and `OCX_DISABLE_FEATURES` plus restart-required state. |
| `POST /api/startup-action` | Install the background service or Codex launcher shim through fixed, allowlisted actions. |
| `GET` / `POST /api/windows-tray` | Read or change the Windows tray installation and visible-process state. POST accepts `install`, `start`, `stop`, or `uninstall`. |
| `POST /api/sync` | Rebuild the shared model catalog and stale the Codex model cache. |
| `GET /api/update/check` · `POST /api/update/run` · `GET /api/update/status` | Check, run, and monitor self-update jobs. Worker PIDs are persisted so a crashed job recovers automatically; legacy no-PID jobs recover after ten minutes. |
| `GET` / `PUT /api/sidecar-settings` | Read or set search/vision sidecar model settings. |
| `GET` / `PUT /api/injection-model` | Read or set the shared sub-agent model/effort selection and the independent guidance/native-default switches. |
| `GET` / `PUT /api/v2` | Read or set the surface mode, Codex feature flag, and v2 thread limit. |
| `GET /api/providers` · `POST /api/providers` · `PATCH /api/providers?name=...` · `DELETE /api/providers?name=...` | List, add/replace, enable/disable, set the default, or remove providers. `PATCH` uses standalone `{ "setDefault": true }` on an enabled provider; `POST` may include `setDefault` when creating/replacing (also enabled-only). Deleting the current default reassigns to the first remaining enabled provider when one exists; otherwise the API returns `409` with `code: "last_provider"` and keeps the current default. |
| `GET /api/models` · `PUT /api/disabled-models` | List native/routed model rows and update the shared disabled-model set. |
| `GET /api/selected-models` · `PUT /api/model-visibility` | Read provider allowlists and atomically change the final visibility of one model or provider group. |
| `GET /api/key-providers` · `GET /api/oauth/providers` | Read the API-key and OAuth provider catalogs. |
| `GET /api/oauth/accounts?provider=...&quota=1` · `GET /api/providers/keys?name=...&quota=1` | Read each account or key's quota where supported, without changing the active credential. Add `refresh=1` to bypass settled quota cache; an in-flight same-credential read can be shared. Omit `quota=1` for a cheap local list with each row's `quotaMode`: `probe`, `passive`, or `unsupported`. Passive reads return existing observations without a network probe. No reading is not the same as 0% used, and quotas for multiple keys are not summed. |
| `POST /api/oauth/login` · `GET /api/oauth/status` | Start a provider OAuth flow and poll for completion. |
| `GET /api/codex-auth/accounts?refresh=1` | List main and pool accounts, force quota refresh, and report main-account `hasCredential` / terminal `needsReauth` state. |
| `PUT /api/codex-auth/active` · `PUT /api/codex-auth/auto-switch` · `PUT /api/pool/settings` | Select the account for the next request and configure pool routing. |
| `GET /api/codex-auth/active` · `PUT /api/codex-auth/accounts/priority` | Read the effective account (including `pinned` and which account is `pinnedAccountId`) and set one account's selection order. |
| `POST /api/codex-auth/login` · `GET /api/codex-auth/login-status` | Add a pool account through browser login. |
| `GET /api/logs?tail=50&limit=20&offset=0&provider=...&status=5xx` | Read recent request metadata with optional tail, provider, and exact/class status filters. With `limit`/`offset`, paging walks backward from the newest row (`offset=0` returns the latest page). Response shape: `{ timeZone, generatedAt, total, logs }` where `total` is the filtered row count before pagination. |
| `GET` / `PUT /api/subagent-models` | Read or set the featured `spawn_agent` override models, up to 16. |
| `POST /api/stop` | Stop the proxy/service, restore native Codex, and exit. Refused with `respawnable_service` on the Windows Task Scheduler backend, with `self_unload_service` when this proxy is itself the installed launchd/systemd job, and with `service_state_unknown` when the Task Scheduler state cannot be read; nothing is changed in any of those cases. A dashboard session is also refused, with `desktop_supervised`, while the OpenCodex desktop app runs the proxy. |

Stop rechecks connection ownership before restoring configuration. A new hub connection keeps its routing, catalog and Grok configuration. If ownership is still changing or cannot be confirmed, the API returns HTTP 409 with `sharedTeardown: "refused"` and keeps serving; finish the connection operation and retry. See the [Remote Link stop workflow](/guides/remote-link/).

:::tip
Adding **Ollama Cloud** or another catalog provider from the dashboard copies its text-versus-vision
classification into the saved provider config, so the [vision sidecar](/guides/sidecars/)
is gated correctly without manual classification.
:::

### Pairing this browser with a hub

Machine enrollment and browser authentication are separate. The pairing panel names the hub and displays an `ocx gui pair --origin` command for the exact origin currently open in your browser. Run that command on the hub, or send it to the hub operator and request a one-time pairing code. Paste that code into the panel; a data API key or admin token is not a pairing code.

While browser authentication is pending, the dashboard does not recommend restarting a healthy connected client. Completing pairing refreshes the dashboard data immediately, including a previously cached authentication failure. Session expiry returns to pairing; permission denial keeps its own access-settings guidance. Other failed refreshes may show the last received data with a stale-data notice and retry action.

### Usage chart keyboard and touch controls

Usage heatmap days have one Tab entry point. Use Up/Down for adjacent days and Left/Right for adjacent weeks. Weekly bars expose the same day details on keyboard focus, pointer hover, or touch. Day labels include the date, request count, and token count. A focused bar keeps its own coverage description while another bar is hovered, then returns to the visible tooltip; tooltip overlays stay within the viewport. Daily model rows show localized **Unavailable** when no token usage is known, a numeric total when every attribution is known, and a known subtotal with a visible unavailable or partial marker and an accessible measured/total count when coverage is unavailable or incomplete; an older proxy without coverage fields keeps its previous rendering.

### Claude

**Claude** is a tab inside **Route**, whose tab strip places Codex, Claude, Claude Desktop, and Grok Build in that order. Claude has no sub-tabs: it shows the Claude Code settings directly. The page starts with **Claude Code CLI first-party**, followed by **Get started**, **General**
(compatibility, agent instructions, and context controls), **Background helper model**,
**Model interception**, **Available models**, and finally **Claude connection**. A sticky Save bar
shows **No changes** or **Unsaved changes**, with **Revert** to discard edits and **Save** to commit
them. Both switches apply immediately; **Save** never changes them. When interception is stopped, the page shows why and offers **Start interception**, which starts it in place without restarting OpenCodex. The former Code, Settings, and Account sub-tabs are gone; everything the read-only Settings view showed except the intercept port number is on this page.

**Claude Desktop** is its own Route tab at `#claude/desktop`. It contains the Desktop mode picker, a per-model list of what Claude Desktop shows (see [Choose which models Claude Desktop lists](/guides/claude-code/#choose-which-models-claude-desktop-lists)), and model families under **Advanced**. One status row shows whether Claude Desktop runs the profile, with a separate chip for whether dashboard edits are saved, and **Save** and **Save & apply** beside it.

On the Route overview, select **Update needed** on an enabled Claude Desktop card to re-apply its settings. If the settings apply but OpenCodex cannot save the integration state, the card warns that the displayed status may be out of date.

Claude/Anthropic accounts are managed only on **Providers > Anthropic > Accounts**: login and the browser option, the account roster with switch, pause, remove, and reauthentication, the paste-code field, account pool settings, and quota. Claude no longer has an Account sub-tab. Provider-level controls such as the default provider, removal, and the enabled switch stay on Providers.

If an account change is still in progress, wait for it to finish before retrying logout. After an account removal, the dashboard rechecks the provider's login status; if it cannot verify the result, refresh the account list before retrying the removal.

The bookmarks `#claude` and `#claude/code` open this page, and the former `#claude/settings` redirects to `#claude/code`; `#claude/desktop` selects the separate Claude Desktop tab. The old `#claude/account` bookmark redirects to `#providers?provider=anthropic&tab=accounts`. Legacy `#integrations/claude` and `#integrations/claude/desktop` bookmarks still redirect to `#claude/code` and `#claude/desktop`, respectively. Arrow keys move between tabs; Home and End select the first and last tab.


## Test one provider model

In **Providers**, **Test connection** checks discovery connectivity. Use the
separate **Test completion** control to check whether a selected model answers.
Choose a model and accept the confirmation that the request may incur provider
charges. Cancelling the confirmation sends nothing. Changing the provider or
model, or leaving the page, cancels the test and discards a stale result.

The completion test sends `Reply exactly OK.` once with a 32-token output cap,
a 20-second deadline and a 64 KiB stream limit. It reports TTFT at the first
non-empty text delta, total latency, the upstream-reported model and a match,
mismatch or unknown comparison against the wire model id. Missing or conflicting
metadata is unknown; upstream metadata does not verify model identity. The panel
shows the applicability reason when authentication, adapter or transport settings
cannot be tested. No generated text is displayed, and the diagnostic does not
update routing health, request history or the provider catalog.

The authenticated management endpoint is
`POST /api/providers/test-completion?name=<provider>` with exactly
`{"model":"<model>","confirm":true}`. Dashboard sessions require their usual CSRF
token. Invalid input returns 400, unknown providers return 404 and a concurrent
test for the same provider returns 409. Completed diagnostics and applicability
results return 200, including a structured error when inference fails. Destination
policy and provider egress settings apply; redirects, retries and failover are disabled.
For the CLI workflow, see [Providers and accounts](/reference/cli/providers-accounts/).

**Test all models** runs the same completion test for every configured, listed and
default model of the provider, one request at a time, after a single confirmation that
states the maximum number of requests; some models can be skipped before sending. The
single-model **Test model** control and **Test all models** share one guard per provider, so
each stays disabled while the other is confirming or running. **Stop** cancels the in-flight request and sends no
more. Each model is reported as passed, failed (the upstream answered with an error or
timed out) or not tested. The latter covers management API refusals such as a concurrent
test, admission refusals before sending (missing or changed credentials or a refused
destination), and upstream HTTP 401/403/429 authentication, access or quota refusals
returned in a structured result with HTTP 200. None of these categories becomes a disable target. An unsupported
effective adapter marks only that model as not tested and continues, because one provider
can use different wires for different models. Provider-wide applicability refusals, such as
OAuth authentication or unsupported transport settings, stop the run. When any model failed, **Disable failed models** asks a second
confirmation and then removes only those models from the model catalog and picker through the
same visibility setting as the **Models** page, where they can be re-enabled. Like any hidden
model, they stay callable by exact id. Models are never disabled
without that confirmation. Leaving the page or changing the provider connection withdraws
pending disable consent and aborts its request. A new batch waits until disable consent or
the visibility write has settled, so an older response cannot hide the newer batch's action.

## Choose OpenRouter's inference providers

OpenRouter serves most models through several inference providers that differ in price,
quantization and prompt-cache rates. On a provider that points at `https://openrouter.ai/api/v1`,
the **Settings** tab shows **OpenRouter provider routing**:

1. Select **Add rule** and pick a model. A model from the list shows its providers at once; for an
   id the list does not offer, press Enter. The table comes from OpenRouter's public endpoint list:
   provider, endpoint tag, precision, input, cache-read and output prices in USD per million tokens,
   context window and recent uptime. Select a price column header to sort by it; the lowest price in
   each column is in bold. For agent sessions that resend a long cached prompt, the cache-read price
   usually decides the bill.
2. Select a row to add that provider. In the two ordered modes the first one is tried first; with
   **Only these**, OpenRouter picks the order. Drag a provider by its handle to
   change the order, or focus the handle and use the up and down arrow keys.
3. Choose a **Routing mode**: try these first and then let OpenRouter use another provider, use only
   these providers in this order, or use only these providers in an order OpenRouter picks.
4. **More options** holds **Use as the default for models without their own rule**, which saves a
   provider-wide preference instead of a per-model one, and a field for a provider slug the table does
   not list (a plain slug such as `deepinfra` covers every DeepInfra endpoint, while a tag such as
   `deepinfra/fp8` selects one).
5. Select **Save rule**. The editor closes into the saved rule. **Edit** reopens a rule in place,
   Escape closes the editor without saving, and removing a rule takes effect at once with **Undo**
   available for a few seconds.

Each rule saves on its own, without waiting for the other settings on the tab. OpenRouter only
receives routing preferences on the Chat Completions wire, so when the provider's adapter is still
`openai-responses` (rows created by older releases), the editor says so next to **Save rule** and the
save also switches the adapter to `openai-chat`. Rules are stored as `openRouterRouting` and
`modelOpenRouterRouting`; see
[OpenRouter provider routing](/reference/configuration/providers/#openrouter-provider-routing).
A rule that sets `order` and `only` together, or turns fallbacks off without an order, has no
equivalent in the panel: it is listed read-only with **Edit in config.json** and can still be removed.
**Add rule** never replaces a stored rule: a model, or the default, that already has one is edited
or removed from its own row.
