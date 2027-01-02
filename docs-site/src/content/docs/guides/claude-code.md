---
title: Claude Code
description: Use any routed model from Claude Code — opencodex serves the Anthropic Messages API and gateway model discovery on the same port.
---

opencodex serves `POST /v1/messages` (plus `count_tokens`) alongside `/v1/responses`, so Claude
Code can use every routed provider — OAuth logins, account pools, key failover and sidecars
included — with zero extra auth work.

When OpenRouter reports no endpoints for a configured or cached free model, Messages returns a
retryable overload response. The model may become available again as endpoints change.

On Devin routes (including SWE-2) reached through the Messages API, text and tool calls wait
for the upstream turn to complete so its late reasoning signature can precede the answer. This prevents Claude Code's final
result from becoming empty; reasoning and keepalive progress still flow during generation.
The buffer shares the request's 32 MiB translation limit and cancellation stops the producer.
This output-order fix does not resolve Cognition's separate refusal of some generated system
text. It preserves system instructions and safety constraints.

For an Anthropic route on stored OAuth or an Anthropic API key, native Fast is available on
`claude-fable-5-2`, `claude-opus-5-5`, `claude-opus-5`, and `claude-opus-4-8`: pick the model's `--fast` row (listed
when Fast rows are enabled) or set `fastMode: true`. Anthropic does not offer Fast for Opus 5.6 on the Claude API. Claude Code's own `/fast` toggle is not
translated on routed requests: the `speed` field it sends does not survive translation. The proxy sends Anthropic's Fast request and records the returned `usage.speed`; only
confirmed Fast usage gets the 2x API-equivalent cost estimate. A recognized Fast-specific refusal
in the main adapter request path gets one budgeted standard-speed resend, and a
new turn may incur that refused round trip again. Pro/Max subscription accounts need usage credits;
Team/Enterprise accounts need organization enablement, and API keys need provisioned
research-preview access. See
[Anthropic Fast configuration](/reference/configuration/providers/#anthropic-fast-anthropic-speed). Renamed API-key providers at `https://api.anthropic.com` (including the `/v1` base path) use the same switch and Fast model list as `anthropic-apikey`.
for the exact model and recovery scope.

## Claude OAuth client-version errors

If an Anthropic OAuth request returns `claude_code_version_too_old`, check which provider you use.
For Codex routed through the `anthropic` adapter, OpenCodex supplies its own Claude Code
compatibility profile. Updating a separately installed `claude` executable does not update that
profile; update OpenCodex and restart the proxy instead. For the `claude-cli` provider or Claude
Code used directly, update the CLI instead. First-party native Messages requests with an observed
Claude client identity retain that client's version, and configured header overrides take precedence.

For example, the error reported for `claude-fable-5-2` required Claude Code 2.1.290 or newer;
the profile in this version of OpenCodex presents 2.1.321. A newer upstream requirement may need
a later OpenCodex profile. Updating the profile does not grant model access or change subscription limits.

## Tier defaults for CLI and external launchers

In the Claude Code tab, select an Opus, Sonnet, Haiku or Fable default and **Save**.
These `claudeCode.tierModels` defaults are passed to new `ocx claude` launches. They do not
change the currently selected main model, reasoning effort or Desktop family assignments.
Saving tier defaults keeps independent changes made since the proxy loaded its settings,
such as a separate `ocx config set claudeCode.compactGuidance true`. The dashboard replaces
all four known tier defaults together. Use `ocx claude config set --tier-model` to edit one.

Applications that launch `claude` directly do not receive the `ocx` launcher's environment.
After saving, choose **Preview Claude settings**, review the `ANTHROPIC_DEFAULT_*_MODEL`
changes, then **Apply to Claude settings**. This changes the OpenCodex host's Claude user
settings, not a remote browser's computer. Start a new Claude process to use the new values;
the operation does not stop or restart existing sessions. It does not configure routing or
authentication, so the direct caller must already be connected to OpenCodex.

In a terminal, `ocx claude config set --tier-model <tier>=<model> --yes` saves a default and
`ocx claude config tier-defaults` shows the same preview. Add `--yes` to apply it
([reference](/reference/cli/agents/#set-the-claude-code-tier-defaults)).

Selected routing aliases are paired with `ANTHROPIC_DEFAULT_*_MODEL_NAME` labels, using the
same readable names as the model picker. Preview includes both IDs and label changes; the
alias remains the submitted model ID. An existing label is managed only if it exactly matches
the generated name for its current alias. Other labels, including empty values, are preserved.
A manually entered label identical to that generated name is indistinguishable from a managed label.

Only explicitly selected tier IDs are applied. An unset tier leaves its existing model ID
and its display label untouched. Replacing an alias with a first-party
ID or another non-alias also removes its matching generated label. Preview shows label removal
as an empty replacement; custom labels and unrelated settings remain intact.
Missing files are supported, but existing empty or corrupt files are
refused. Changes since preview require a new preview. Apply briefly moves the current
document into a private `model-default-backups/apply-*/settings.json` directory under the
Claude config directory, validates the captured document, then publishes exclusively.
It never replaces a concurrent writer's new file, including during rollback. Avoid editing
or launching Claude while applying: another reader can see the brief missing-file interval.
The filesystem must support same-volume moves and hard links; unsupported operations fail
without an overwrite fallback. After an interrupted apply or a failed automatic restore,
inspect this backup location and reconcile newer edits before restoring. Windows/Linux
filesystem behavior must be verified separately; a local test is not cross-platform proof.
Verify the resolved provider/model in request logs: selecting a tier is not proof of the
actual model served. This is especially useful for external classifiers requesting Sonnet.

## Weekly subscription reserve

To reserve weekly Claude subscription quota for interactive work, enable
[`subscriptionReserve`](/reference/configuration/#claude-subscription-reserve) and configure a
routed destination. Set `x-ocx-priority: background` in your client or wrapper on individual
`/v1/messages` requests you want to divert when quota is high. An unmarked request is interactive,
including Haiku turns, subagents, and short requests without tools.

The proxy learns weekly utilization from passthrough replies for the same subscription credential
and upstream. It only steers requests that would otherwise use that passthrough. Requests carrying
a message thread keep their original upstream. Observations expire
after 30 minutes or when the weekly window resets, whichever comes first, and are cleared on restart.
Requests already routed through proxy-managed credentials use their normal routing. The alternate
provider receives marked requests selected for diversion under its own normal routing and billing
policy.

## Claude OAuth account pool (experimental)

Native Anthropic subscription passthrough retains recognized, valid `anthropic-ratelimit-*`
observations with normalized values on streaming, JSON and upstream-error responses.
Unrecognized names and invalid values are omitted; missing observations are not filled in.
Tests check the forwarded-header contract used by Claude Code statusLine consumers, including
fractional utilization and reset times. Account selection and retry behavior are unchanged.

When every usable Claude account has spent its quota and OpenCodex knows the reset times and which limit reopens first, the 429 answer
also names the limit and the earliest reset. Claude Code then reports a usage limit instead of a
temporary server limit, and its **Continue automatically at usage limit** setting works through the
proxy. If a reset time or that limit is unknown, the answer omits both.

Usage reads support Ultra (formerly Max 20x). Pro, Max 5x and Team keep their measured weekly
meter whichever limit is currently binding. When Anthropic marks the session limit inactive, the
five-hour bar is tagged "Not in effect now" and does not affect routing or exhaustion; the legacy
five-hour reading cannot restore it, although cooldown recovery still uses the session's real
percent when that legacy reading is present. An Ultra null five-hour limit leaves that meter absent unless Anthropic marks a finite
session meter active. Current `limits` counters take precedence over legacy duplicates; the
shared weekly limit affects routing even when inactive, while only active model-specific weekly
limits affect that model family. An inactive
model-specific limit, such as Fable while the shared week is the binding limit, still appears on
the account's quota bars tagged "Not in effect now". A Fable bar also shows the share Anthropic
reports, for example "Up to 50% of your weekly limit". A plan whose usage has no Fable row shows
no Fable bar.

On the Accounts tab, each Claude account shows its five-hour, weekly and model limits together.
All bars use the same width. Each percentage shows the share left of that particular limit.
The dashboard uses the authenticated profile to label plans such as Pro 1x, Max 5x and Ultra.
When the rate-limit tier is `default_claude_ai`, the organization type identifies the plan.
If neither identifies a plan, the dashboard shows **Unknown plan**. Both `ultra` and `claude_max_20x` display as Ultra
(the existing `ultra` and `max_20x` tier aliases are retained). Unfamiliar validated tiers retain their original name without
failing the usage read. Claude account rows prefer your alias, then a masked email, and
fall back to a numbered label when no safe identity is available. The provider Overview shows the
same label as a separate current-account field when its account list is verified. Set
`privacy.maskEmails` to `false` to show the full email in these rows instead.

You can log in multiple Claude accounts via the Providers dashboard (`ocx login anthropic` /
add-account). By default every request uses the **active** account only.

An **experimental, opt-in** Claude account pool (`anthropicAccountPool.enabled`) adds sticky
session affinity and usage-aware new-session selection across those OAuth accounts. It does
**not** gate 429 failover: with two or more usable accounts stored, a rate-limited request moves
to another account whether the pool is on or off, and the toggle does not switch that off; pause
an account to keep it out of failover. For **new**
sessions,
`anthropicAccountPool.strategy` selects among eligible accounts: `quota` (default) keeps the active account until its usage in the window set by `quotaWindow`
(`five-hour` by default, or `weekly` / `max-utilization`) reaches `autoSwitchThreshold`
(default 80), then moves to the least-used account, preferring accounts still under their own threshold; `round-robin` spreads unbound new sessions evenly across candidates still under their effective `autoSwitchThreshold` in `quotaWindow` (unknown usage and effective `0` count as headroom; candidate filtering prefers accounts passing both the `weekly` 5-hour and model-exhaustion checks, falls back to window-available accounts if the model filter leaves none, and widens to all eligible accounts only if the window filter also leaves none, then applies the threshold headroom preference to that set; `stickyLimit`, default `1`); `fill-first` drains the active account until cooldown,
reauthentication, or threshold, then advances. It is **off by default** and experimental.

Each account row also has a **Selection order** (First, Earlier, Normal, Later, Last). While the pool
is enabled, new sessions and recovery from the ordinary pool use the earliest order that still has an
account under its threshold, and the strategy above chooses inside it. Sessions already bound to an
account stay where they are, a manual account choice is honored for its next dispatch, a model route
that declares its own account list keeps that list's order, and a disabled pool ignores the order. The
same setting is available as `ocx account priority anthropic <account-id|alias> <first|earlier|normal|later|last|reset>`.

The dashboard lists the conditions the pool is meant for: subscriptions you own or are authorized
to use, the genuine Claude Code client, and a person supervising the session. Anthropic has not
endorsed automated account pooling, accounts in one organization may share a quota (so another
account may not add capacity), and switching accounts does not protect against provider
enforcement. OpenCodex sends no keep-warm requests and, by default, neither refreshes Claude tokens
nor reads usage in the background: usage is read when the dashboard, the menu bar app, or an `ocx`
command asks for it. Thresholds are selection preferences, not usage or billing caps. This is
product guidance, not legal advice; check Anthropic's current terms.

To bind a model to particular stored Claude accounts, add ordered `anthropicAccountPool.routes` rules while the pool is enabled. Each rule has a safe `name`, a full case-sensitive `match` glob, an `accounts` array of stored account IDs, and optional `fallback` (default `false`). The first matching rule limits active, manual, affinity, strategy and 429 recovery picks to its accounts. A healthy affinity outside that rule is ignored for this request but kept for other models; the routed choice does not overwrite it. Without fallback, an empty route returns a local 401, or 429 with `Retry-After` when all its declared accounts are cooling, before contacting Anthropic. The client response does not name the route; the proxy log records `route:#<n>`, where `n` is the rule’s 1-based position. `fallback: true` uses the ordinary pool only when the route has no eligible account, including its ordinary fill-first successor order; if its stored accounts are all cooling, the returned 429 uses the earliest cooldown across that expanded pool, even if a saved route account has been removed. An unmatched model follows the existing pool policy; disabling the pool leaves saved rules inactive and restores active-account and presence-driven 429 behavior. A rule is an operator allowlist, not proof of model entitlement.

Operational contract when enabled:

- Upstream **429** cools that account, clears its affinities, and may rotate to another eligible
  account within the same request (bounded). The cooldown uses a usable `Retry-After` when present,
  otherwise the latest valid reset time among windows Anthropic marks `rejected`, including
  weekly windows. Valid upstream deadlines are not shortened to a fixed cooldown ceiling.
  A refusal with no usable deadline falls back to a 60-second default backoff.
- Responses report the serving account's 5-hour and weekly utilization, and whichever of those
  two the response carries is recorded for that account — each window independently, and a
  refusal counts as well as a success. Usage-aware selection works from ordinary traffic,
  without waiting for a dashboard poll. Headers preserve model-specific quota windows and do
  not postpone usage probes or clear a failed usage probe's unavailable status. Measurements
  whose known reset time has passed are discarded as unknown, including retained model-specific
  windows. Values without a known reset are preserved; missing data is never reported as zero usage.
- Affinity survives proxy restart within the same config home and provider instance (24-hour idle lifetime, newest 2,000 bindings). The private snapshot stores session digests and login fences, never raw session keys or tokens. Legacy accounts without a persistent login identity remain process-local until their next login. Token refresh preserves affinity; replacement login, account removal, pause/reauthentication and explicit runtime account selection invalidate it. A transient throttle detour preserves the original binding even when its pause expires before the retry commits.
- A complete, structured **403** account-entitlement or billing refusal can rotate before
  output. Recognized cases include no Claude Code access, an expired/inactive subscription,
  and an insufficient Anthropic credit balance. The refused account loses its affinities and
  cools for `Retry-After`, or ten minutes without a deadline. Generic permission, model/resource
  access, policy and unrecognized errors stay terminal. Recovery respects model routes and
  send limits; if no replacement is eligible, the original 403 is returned. This also works
  with proactive pooling off. A 403 after assistant output starts never switches accounts.
- Before output, an exact structured **401** authentication_error with no error code and the message
  “OAuth access token has been revoked.” marks the sending OAuth account as requiring
  a new login and clears its session affinities. Before output, an eligible account in
  the same pool may take over within existing send limits. With no eligible replacement,
  the original 401 is returned; the refused account remains excluded until login.
  Other 401 errors retain their existing behavior.
- Token-refresh credential failures retain the existing `needsReauth` policy. Subscription
  renewal does not require reauthentication, but the account waits for its cooldown to expire.
- If every eligible account is cooling, the proxy returns **429** (not 401) with `Retry-After`
  when known.
- Recovery, including 429 failover, uses `quotaWindow` to rank eligible replacements without
  changing the existing cooldown or failover limits; `round-robin` keeps plain ring order for
  failover alternates, while unbound new-session placements evaluate each candidate's effective
  `autoSwitchThreshold` in `quotaWindow` (preferring candidates that pass both the `weekly` 5-hour
  and model-exhaustion filters, falling back to window-available candidates if the model filter
  leaves none, and widening to all eligible accounts only if the window filter also leaves none,
  then skipping accounts at or over their effective threshold within that set while any has
  headroom — unknown usage and effective `0` count as headroom — and falling back to that set when
  none does).
- `autoSwitchThreshold: 0` turns off **proactive** usage-based switching and `round-robin`
  placement headroom filtering for accounts whose effective threshold is `0`. A positive
  per-account override still applies. Under `quota`, replacement selection and 429 recovery still
  consult `quotaWindow`; in the `weekly` window, an effective `0` also skips the 5-hour exhaustion
  exclusion, while model-exhaustion filtering still applies. `fill-first` evaluates its drain
  threshold in the selected window.

See [Configuration](/reference/configuration/providers/#anthropicaccountpool-experimental).

### Native Messages with account pooling

Managed native Messages show validated caller effort in Logs and `usage.jsonl`, including each
attempt: an explicit effort such as `xhigh` or `low`, `none` for disabled thinking, or
`budget:<tokens>` for an enabled thinking budget. An explicit effort takes precedence over the
thinking fallback. Adaptive thinking without an explicit effort stays blank. These labels describe
request controls; they do not confirm what effort the upstream applied or change the wire body.

An enabled Anthropic account pool prefers native Messages for eligible direct Anthropic routes
and eligible key-auth Anthropic-compatible or first-party Anthropic children of strict failover combos without a default effort
when neither native rollout flag explicitly disables that path. In Providers → Anthropic →
Account pooling → **How account selection works**, **Preserve native Claude requests** stores
`anthropicAccountPool.nativeMessages` (default true). Turning it off selects the legacy bridge
for pooled requests. With pooling off, the explicit native rollout settings keep their behavior.

Explicit `protocols.rollout.managedMessagesNative: false` disables both native paths;
`managedMessagesNativeOAuth: false` disables native OAuth. Invalid present settings fail closed.
The checkbox shows the saved preference, so an enabled checkbox does not override these flags
or a route that requires proxy translation. Native requests retain history/cache breakpoints,
session affinity, model routes, pause/cooldown exclusions and bounded pre-output recovery.

Recognized native CLI and Desktop Code requests retain their billing/identity preamble and
supported feature beta headers. Generated requests keep the SDK identity shape. Declared custom
tools use consistent names across deferred references and inline additions/removals, while
arguments, schemas and cache markers remain unchanged. Ambiguous declarations are rejected.
An account switch may start a cold cache; this does not transfer caches or guarantee cache hits.
For inline tool changes in system messages, send the required `inline-tools-2026-09-15` beta;
the first-party native builder preserves it with typed blocks independently of client recognition.
On a translated route the provider gets the resulting tool list: added tools are included, a new
definition replaces the old one, and tools removed for good are left out. If every tool was removed,
the list stays and `tool_choice` becomes `none`. Forcing a removed tool is an invalid request.
See [Claude’s inline tool contract](https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages).

## Quickstart

```bash
ocx claude
```

`ocx claude` ensures the proxy is running, then launches Claude Code with the environment wired:

| Variable | Value |
| --- | --- |
| `ANTHROPIC_BASE_URL` | `http://127.0.0.1:<port>` |
| `ANTHROPIC_AUTH_TOKEN` | Only when the proxy requires an API key — otherwise it is NOT set, so your claude.ai login (subscription + connectors) stays active |
| `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY` | `1` (native `/model` picker discovery) |
| `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | Auto-context compaction threshold (default `829800`); when smaller catalog windows need per-model limits, routed `ocx claude` uses session-only `--settings` instead |
| `ANTHROPIC_MODEL` | `claudeCode.model` (optional) |
| `ANTHROPIC_DEFAULT_HAIKU_MODEL` | `claudeCode.tierModels.haiku ?? claudeCode.smallFastModel` (optional; legacy `ANTHROPIC_SMALL_FAST_MODEL` too) |
| `ANTHROPIC_DEFAULT_{OPUS,SONNET,FABLE}_MODEL` | `claudeCode.tierModels.*`. On a local subscription launch with `nativePassthrough` enabled and 1M accounting (the default), an unset slot that qualifies for automatic marking gets its native model: `claude-opus-5-6[1m]` / `claude-sonnet-5-6[1m]` with Claude Code 2.1.354 or newer, and `claude-opus-5-5[1m]` / `claude-sonnet-5-5[1m]` when the version is older or unknown. Fable gets `claude-fable-5-2[1m]` with Claude Code 2.1.290 or newer, and `claude-fable-5-1[1m]` when the version is older or unknown. Setting `claudeCode.contextAccounting` to `200k` disables automatic `[1m]` marking and leaves unset slots empty. |
| `ANTHROPIC_DEFAULT_{OPUS,SONNET,FABLE,HAIKU}_MODEL_NAME` | The `/model` label for a tier slot that OpenCodex sets to a routed alias, such as `gpt-6.1-sol (native)` for `ocx-claude-native--gpt-6.1-sol`. Without it, Claude Code labels that row with the alias. The alias stays the selected model id. When system env is on, the launchd environment and the shell hook get the same slot and label pair. A slot or label you set yourself is left alone |
| `CLAUDE_CODE_ALWAYS_ENABLE_EFFORT` | `1` when `alwaysEnableEffort` is on (conditional) |
| `ENABLE_TOOL_SEARCH` | `claudeCode.toolSearch` when set (conditional; not injected by default, so Claude Code's own default applies — see [MCP tool schemas fill the context](#troubleshooting)) |
| `CLAUDE_CODE_MAX_CONTEXT_TOKENS` | Legacy context override when `maxContextTokens` is set (conditional) |
Variables you export yourself always win. Extra arguments pass through: `ocx claude -p "hello"`.

One exception is about *where* a variable comes from, not about precedence. The bundled Bun
runtime auto-loads a project `.env` / `.env.local`, so a stray `ANTHROPIC_API_KEY` in the
directory you happen to launch from used to look identical to a deliberate export — and it
silently disabled a healthy claude.ai subscription in favour of API billing. `ocx claude` now
ignores Anthropic credentials that only a project dotenv introduced. A value you exported in
your shell still wins, in every auth mode. To use an API key deliberately, export it
(`export ANTHROPIC_API_KEY=...`) rather than leaving it in a project file.

The same holds for every other variable a project dotenv introduces, such as a `PORT` or a
database URL kept for the project's own tooling. Claude Code launched directly never loads a
project dotenv, so `ocx claude` keeps those values out of both the routed and the native
session; OpenCodex can still read them for its own config interpolation. Export a variable in
your shell when the agent session should see it. For per-project Claude Code settings, use the `env` block in the project's
`.claude/settings.json`, which Claude Code applies itself.
The filtering relies on the variable-name list the published `ocx` launcher hands to the
Bun runtime. A direct `bun src/cli/index.ts` launch, or an environment too large to list (on
Windows, close to the 32,767-character environment block limit), leaves project dotenv values
in place, and `OCX_*` names are never filtered.

### Native fallback when Claude routing is off

`ocx claude` used to exit with an error when Claude routing was disabled. It now launches the
native `claude` binary instead, so the command stays useful with routing off:

| Where routing is off | What happens |
| --- | --- |
| `claudeCode.enabled: false` in config | Native launch, with a notice that routing is disabled |
| The running proxy reports `enabled: false` from `GET /api/claude-code` | Native launch; re-enabling starts interception on demand |
| `claudeCode.enabled` absent or `true` | Routed through the proxy, unchanged |

Only an explicit `false` triggers the fallback, so a proxy predating the field stays routed. A
missing proxy is not a trigger either — with routing on, `ocx claude` still starts the proxy.

A native session must not inherit proxy state, so the fallback removes values it can **prove**
OpenCodex owns: `ANTHROPIC_BASE_URL` only when it points at this proxy's own loopback address
and configured port *and* the paired admission token is one the proxy issued; the
`CLAUDE_CODE_*` discovery and auto-context levers; and model slots that only resolve through the
proxy (routed aliases and `provider/model` ids). Anything else is yours and is preserved — an
unrelated `http://localhost:8080` gateway and your own `sk-ant-` credential both survive.

If your saved `/model` picker default is a proxy-only model, the native session falls back to
`claudeCode.model` when that is natively usable, and otherwise warns you to pass
`--model <Anthropic model>`. An explicit `--model` argument always wins.

## Auth mode

Claude Code needs a token in `ANTHROPIC_AUTH_TOKEN` to talk to a gateway, but setting that
variable also disables your claude.ai login and its connectors. Which of the two you want
depends on something opencodex can look up, so by default it does.

Leave **Auth mode** on **Auto** (the default) in **Connect → Claude** and opencodex
decides at each launch:

| What it finds | What it does |
| --- | --- |
| A Claude login (`~/.claude.json` OAuth account, `.credentials.json`, the macOS keychain, or an exported `ANTHROPIC_API_KEY`) | Leaves the token unset, so your subscription and connectors keep working |
| No Claude auth at all | Injects a placeholder token, so Claude Code stops asking you to log in and routes through the proxy |
| It cannot tell (unreadable keychain, corrupt file) | Assumes subscription and prints a warning — it never moves a paying subscriber onto the proxy on a failed read |

A locked macOS keychain counts as "cannot tell". opencodex waits up to 1.5 seconds for the
keychain to answer, never cancels the unlock prompt, and a running proxy does not ask the keychain
again for 60 seconds after a lookup times out, so dashboard refreshes do not stack prompts. Each
new `ocx claude` process asks once on its own. With `authMode` set to proxy or subscription, the
keychain is not asked at all.

This is recomputed every launch, not remembered, so logging in or out is picked up on the
next `ocx claude` with nothing to reconfigure.

Pick **Subscription** or **Proxy** explicitly when you want it fixed. An explicit choice is
stored in `claudeCode.authMode` and detection never overrides it — including after you log
in or out later. Switch back to Auto to hand the decision back.

On macOS, auto-connect (`claudeCode.systemEnv`) follows the same resolution, so a plain
`claude` launched outside `ocx` behaves the same way. That file is a snapshot refreshed when
the proxy starts or you save settings, while `ocx claude` always resolves live.

## System environment integration (macOS)

## Claude Desktop modes: gateway (default) and first-party

Claude Desktop can use OpenCodex in one of two mutually exclusive modes. Pick it in
**Connect → Claude Desktop → Connection mode** in the dashboard or with `ocx claude desktop apply
--first-party|--gateway`.

> Desktop library profiles and `_meta.json` must be regular files of at most
> 4 MiB. OpenCodex also refuses generated profile or metadata output above that
> limit before replacing files. Back up and reduce oversized configuration
> manually; a size refusal does not truncate the existing data. Connection-owned
> stores retain their existing tighter limits.

### Gateway (default)

New installs use **gateway** by default. Its third-party profile, described below, switches the
whole app to OpenCodex as its inference gateway. Chat runs locally through OpenCodex and the
claude.ai-only features are unavailable. The legacy `--static` / `--hybrid` /
`--discovery-only` flags also select gateway.

Gateway profiles use distinct model aliases with a `claude-fable-5-` prefix so
Claude Desktop 2.31226 can offer its effort control without treating every routed
model as the same active model. These aliases do not change the upstream model or
your displayed labels and family defaults. Previous aliases remain decodable for
existing sessions. Reapply the gateway profile and fully quit/reopen Desktop to
load the new list. The static picker uses Desktop's fallback effort menu; it does
not advertise an authoritative per-provider ladder, and the selected provider's
normal effort normalization still applies. This remains a client-version-specific
compatibility mechanism.

Gateway apply refuses unreadable or non-regular configuration files, including dangling metadata
links, before creating a new profile. If the metadata update fails, apply restores the profile's
previous contents, or removes a profile it had just created, but only while the profile still holds
what apply wrote; if another program changed it in the meantime, apply keeps that version and
reports "profile rollback skipped". Apply rechecks the profile before
backup and replacement; if it detects a concurrent edit, it refuses with `desktop_profile_changed`.
Review the edit and reapply. If restoring the profile also fails after a metadata error, the
reported reason includes both failures; reconcile the profile and metadata before retrying.

#### Choose which models Claude Desktop lists

**Connect → Claude Desktop → Desktop model list** has a checkbox for each model. Search by name or
filter by provider, then use **Select all matching** or **Clear all matching** to change every match,
including rows behind **Show more**. Click
**Save & apply** to write the list to Desktop. Only Claude Desktop's list changes: provider model
settings, Claude Code, Codex and other clients keep every model.

**Newly discovered models** sets what happens when a provider later adds a model. **List
automatically** adds it to Desktop. **Keep hidden until selected** leaves it out until you check it.
The selection is saved in `claudeCode.desktopModelVisibility` and survives catalog refreshes and
reapplies. Tier families under **Advanced** stay optional and do not affect which models are shown.
A hidden model keeps its Desktop id, so a conversation that is already using it keeps working.

The card shows the selected, available and applied counts separately. A selected model that is no
longer available is counted on its own and is not written. If the selection leaves no available
models, the writer falls back to every available model, including normally hidden routes. Update
the selection and apply again to narrow it. Before you apply, the card previews the model IDs the
selected profile file will gain and lose. Its applied count reads that file; it does not verify
which models the Desktop process has loaded. The status bar shows **Saved — apply to update Desktop**
until the saved list reaches the profile. Restart Desktop to load profile changes.
Applying replaces the model list in OpenCodex's Desktop profile,
including a list edited there by hand. Discovery-only mode (`--discovery-only`) writes no list, so
it does not use this selection. The dashboard will not save a selection that hides every
available model.

### First-party (opt-in)

:::caution[Account risk]
First-party mode sends your Claude subscription traffic through a local interception proxy.
Anthropic may treat this as a violation of its terms and suspend the account. Gateway is the
default; choose first-party only if you accept that risk.
:::

Desktop itself is not reconfigured: it stays
signed in to claude.ai, and the Chat tab, connectors, cloud sessions and remote control keep
working. OpenCodex only writes these variables into the `env` block of `~/.claude/settings.json`
(honoured by `CLAUDE_CONFIG_DIR`):

```json
{
  "env": {
    "HTTPS_PROXY": "http://opencodex:<per-install token>@127.0.0.1:10200",
    "NODE_EXTRA_CA_CERTS": "<home>/.opencodex/claude-intercept/ca.pem",
    "NO_PROXY": "127.0.0.1,localhost,::1,0.0.0.0"
  }
}
```

The example uses public port `10100` and the default CONNECT port `10200`.
OpenCodex adds 100 to the public port. For public ports `65436` through `65535`,
set `claudeCode.intercept.port` to an available TCP port on this machine to use
first-party mode. Otherwise the intercept and picker stay off and `ocx doctor`
skips the connection check. The main proxy keeps running.

`NO_PROXY` keeps loopback traffic, such as a local HTTP MCP server on `127.0.0.1`, `localhost`,
a `*.localhost` name, `::1` or `0.0.0.0`, off the proxy, which only tunnels HTTPS to remote
hosts. A server on another `127.x` address needs that address added to `NO_PROXY` yourself.
If you already set `NO_PROXY`, OpenCodex appends
only the missing loopback entries and records its change in `opencodex-no-proxy.json` next to
`settings.json`. Turning first-party off puts your original value back when OpenCodex could
record it and you have not changed it since; otherwise the current value, including the added
entries, is kept.

Claude Desktop first-party routes its Code tab and subagents through OpenCodex. The standalone Claude Code CLI has a separate first-party switch. Both clients read the same `~/.claude/settings.json` proxy and CA settings: if only one switch is on, the other client still transits the local proxy, where TLS terminates, but its Messages requests relay to Anthropic unchanged. Other Anthropic paths relay unchanged and unrelated hosts remain blind tunnels. With the CLI switch on, the standalone `claude` also lists routed models in `/model`; see [Model picker in the CLI](#model-picker-in-the-cli).

Remote Control WebSocket connections to the Anthropic API are relayed through the intercept. With `claudeCode.anthropicBaseUrl` set, the connections OpenCodex routes go to that base the same way HTTP requests do, with its path kept in front: a base of `https://gateway.example/anthropic` receives `/anthropic/v1/session_ingress/ws/...`. Connections relayed natively go to `api.anthropic.com`; on a Linked Child, every Remote Control WebSocket upgrade does. If Remote Control remains unavailable, check Claude Code's [Remote Control requirements](https://code.claude.com/docs/en/remote-control#requirements): settings such as `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` can disable its feature checks independently of OpenCodex routing.

:::note[Windows system proxy (Clash, v2rayN, corporate proxies)]
When picker intent is off at OpenCodex startup, its Windows relay stays unbound. Turning picker
mode on later starts it within the running service; OpenCodex does not need a restart.
For picker-off installs or pending installs with no applied picker profile, a Windows system proxy
is handed to the Code tab as `HTTPS_PROXY`, and
that value takes precedence over the OpenCodex proxy in `~/.claude/settings.json`. The Code tab
then goes around OpenCodex and routed models fail there, while the standalone CLI keeps working.
An applied selected picker profile uses Desktop's fixed egress proxy while it is available, even when
missing trust leaves the picker pending and `claude.ai` relays blindly. System-proxy bypass advice
applies when there is no selected available picker profile. Add `api.anthropic.com` to your proxy client's system-proxy bypass list (in Clash Verge,
`system_proxy_bypass`), then fully quit and reopen Claude Desktop. `ocx doctor` reports this
under "Claude Desktop first-party vs Windows system proxy". It cannot evaluate a PAC script or
automatic proxy detection (WPAD, "Automatically detect settings"), so it reports those as unknown;
with either, make the script return `DIRECT` for `api.anthropic.com` or turn detection off. If the
first-party settings are stale, it asks you to run `ocx ensure` instead of reporting `ok`.
:::

Subagents on routed (non-Claude) models do not use Claude Code's server-side message threads, because only Anthropic stores that state. OpenCodex declines a threaded request for such a model, and Claude Code resends that turn, and the turns after it, with the full conversation.

Mode is persisted as `claudeCode.desktopMode`. Installs that already applied either mode retain it,
including first-party installs from before the mode was persisted. An explicit mode takes priority;
otherwise an owned selected gateway row, an applied gateway fingerprint, or owned first-party
settings in `~/.claude/settings.json` determine the existing mode before the gateway default.
A catalog sync or roster update never writes a gateway profile over a resolved first-party install.
A CLI-only first-party env is not evidence that Desktop is in first-party mode.
Switching first applies the replacement,
then removes the other mode's configuration (only values OpenCodex wrote — a foreign `HTTPS_PROXY` or
`NODE_EXTRA_CA_CERTS`, for example a corporate proxy, is never overwritten and the apply is
refused instead). A failed replacement preserves the previous connection. If retiring the old
configuration fails after the replacement was written, the command reports incomplete cleanup;
resolve that error before restarting Desktop. A committed gateway keeps its saved mode and profile
marker even when first-party settings cleanup fails. Fully quit and reopen Desktop after a successful switch. `ocx ensure` refreshes a stale
first-party env when the integration is ON and removes it when OFF. Set
`claudeCode.intercept.enabled: false` to disable the proxy entirely; first-party then cannot be
applied. An apply for an existing first-party install is refused when the intercept is disabled;
new installs apply gateway. On a connected client the proxy runs on the
hub, so `ocx claude desktop apply` there uses the gateway profile.

### Picker mode: opencodex models in the first-party Code-tab picker

Picker mode is part of first-party mode. On macOS, Windows and Linux it is on by default when first-party is selected,
unless `claudeCode.intercept.picker: false` is set. It changes the first-party Desktop Code-tab picker
so it lists available opencodex models by name. The first time it is enabled, macOS may ask you to
trust a local certificate authority in the login keychain, and Windows may ask you to trust it in the current-user Root store. That authority is constrained to `claude.ai`
and its subdomains. OpenCodex protects its exportable signing identity in the OS credential store
and reuses the same validated certificate and key across normal restarts. No plaintext picker signing
key is stored in the OpenCodex config directory. The full constrained CA validation and OS trust
verification still apply, including the exact fingerprint with a verified leaf on Windows. With the same approved identity and an available credential store, restarting
OpenCodex does not add or remove macOS Certificate Trust Settings. Restart and status never install trust:
if trust is missing, revoked or unknown, the picker stays pending. Run `ocx claude desktop picker on`
or `ocx claude desktop picker trust` explicitly to grant trust, including the Windows confirmation when needed.
Startup also attempts to remove a legacy on-disk picker signing key before checking whether
interception is enabled. Cleanup is best-effort and does not enable interception or block startup.

One-time migration from an older picker identity may require consent to remove its previous trust.
If cleanup cannot finish, the picker stays unavailable and the applied profile uses a blind relay
until cleanup succeeds; `ocx claude desktop picker status` reports that state. macOS may separately
ask you to unlock the keychain or approve an application's access to stored credentials. These native
access prompts can still occur on restart or upgrade. On Windows, explicit `on` or `trust` may show a confirmation to add the root.

On Linux, explicit picker activation uses `certutil` to trust the constrained picker CA
in Chromium’s user NSS database. Chromium uses an existing `~/.pki/nssdb` first, then
`${XDG_DATA_HOME:-$HOME/.local/share}/pki/nssdb`. OpenCodex remembers the database used to install
the CA. If that database is unavailable or removal cannot be confirmed, OpenCodex keeps the
removal pending and retries at the next start.
For older removal records, OpenCodex saves the NSS database identity before deleting the CA so
it can verify removal there on retry. If cleanup reports that the original NSS database is
unknown, restart OpenCodex with the `XDG_DATA_HOME` that was set when you installed the certificate.

Picker mode allows up to 64 KiB of headers on incoming requests and ordinary HTTP
responses, preserving browser session cookies. Larger upstream response headers return
502 and log `upstream:headers-too-large`, without cookie values or request paths.
Upgraded connections continue to relay bytes directly after the request handshake.

Picker mode uses HTTP/2 with Claude Desktop so long-lived chat streams no longer use up
Desktop's connections to claude.ai. Earlier versions could leave chat stuck on
"Timed out loading session" while picker mode was on. If chat stops loading with picker mode
on, turn it off with `ocx claude desktop picker off` and report the problem.

While picker mode is on, Claude Desktop reaches the network through OpenCodex. If OpenCodex stops,
Desktop is offline until you fully restart it or turn picker mode off. Check the state with
`ocx claude desktop picker status`; use `ocx claude desktop picker trust` to repeat the trust step,
or turn it off with `ocx claude desktop picker off`. The dashboard has the same picker toggle under
**Connect → Claude Desktop**. After the picker profile is selected, fully quit and reopen Claude Desktop.

Picker mode is part of first-party mode, so the [first-party account risk](#first-party-opt-in)
applies to it as well. Desktop and CLI catalog rewrites share bounded row and metadata limits:
if adding routed models would exceed a limit, OpenCodex returns the original Anthropic catalog
unchanged rather than publishing a partial list.

Before the first upstream response, a picker upload that makes no progress for 60 seconds is closed. An expired upload fails without a success response; HTTP/2 resets only the affected stream. This idle timer pauses when the upstream applies backpressure and is removed when the upload completes or the upstream first responds. This idle guard adds no overall upload-duration limit; existing runtime and protocol limits remain in effect. Response streams are excluded from this timer.

### Use opencodex models from the Desktop Code tab (first-party bindings)

In first-party mode the Code tab's model picker belongs to claude.ai: its rows (Opus 5.5,
Sonnet 5, Haiku 4.5, and the older models under **More models**) come from your account, and no
local setting can add an opencodex row. What reaches OpenCodex is the picker's Anthropic model id on
every request, so you bind a picker row to an opencodex route instead:

```bash
ocx claude desktop bind claude-sonnet-4-6 xai/grok-4.7
ocx claude desktop bind claude-opus-4-6 native/gpt-6.1-sol
ocx claude desktop unbind claude-opus-4-6
```

or use **Connect → Claude Desktop → Code tab model bindings** in the dashboard. Picking **Sonnet 4.6** in
the Code tab is then served by `xai/grok-4.7`. The picker keeps Anthropic's label, and the model is
still introduced to itself as that Claude model by Claude Code's system prompt, so prefer rows you
do not otherwise use (the **More models** entries are good candidates). Bindings take effect on the
next request; Desktop does not need a restart.

- Routes use the Desktop route vocabulary: `provider/model`, or `native/<slug>` for the native
  OpenAI pool. A route must be one the dashboard lists as available.
- A dated picker id (`claude-haiku-4-5-20251001`) matches an undated binding (`claude-haiku-4-5`),
  and `[1m]` and fast-mode selections follow the same binding.
- Bindings are stored in `claudeCode.intercept.modelMap` and apply only to Claude Code traffic that
  arrives through the local intercept proxy: Desktop's Code tab and the standalone `claude` CLI in
  first-party mode. `ocx claude` sessions and the public `/v1/messages` endpoint ignore them; the
  global `claudeCode.modelMap` still applies everywhere, and a binding wins over it for the same id.
- `ocx claude desktop status --json` reports the bindings in effect under `firstParty.modelBindings`.

### Claude Code CLI first-party

Turn on the CLI switch in Connect → Claude, or run `ocx claude config set --first-party on`; use `off` to disable it. The switch is immediate and refuses `{enabled:false, cliFirstParty:true}` before any field is saved; it may also refuse to turn on if the local intercept is unavailable, the CA cannot be prepared, settings cannot be read, or a foreign proxy setting owns the keys. Off persists even when the intercept is unavailable; disabling Claude routing alone leaves an owned settings env untouched. For fully native terminal traffic with only Desktop first-party on, set `NO_PROXY='*'` in the shell. This still carries the first-party account risk stated above.
Disabling Claude routing leaves the owned settings env untouched. While the bound listener still runs, every Messages request relays unchanged; after it stops, plain `claude` cannot connect until OpenCodex runs or Desktop/CLI first-party is turned off. Native `ocx claude` sets `NO_PROXY=*` only for an owned env without a foreign inherited `HTTPS_PROXY`/`https_proxy`. With a foreign proxy it preserves that value and warns that the settings-owned intercept still applies; turn Desktop/CLI first-party off or unset the setting.
The UI distinguishes uncertainty about whether settings still point at its proxy (unknown), a token-bearing opencodex proxy with a foreign CA (foreign: fix HTTPS_PROXY / NODE_EXTRA_CA_CERTS manually), and a tokenless loopback proxy beside a foreign CA (local: ownership is unconfirmed; remove HTTPS_PROXY if unused). With matching applied settings and a bound listener but Claude routing off, disabled means requests relay unchanged while it is bound; turn first-party off to remove settings. An owned URL with no listener is stopped; a bound listener with an owned CA but mismatched port or token is broken even when routing is off. With an intent on, stopped or broken plus ineligible interception displays routingOff: Claude routing or the intercept is off, or this machine is a client of another opencodex hub; enable interception on this machine or turn first-party off to remove the settings. When interception is stopped, use **Start interception** or `ocx claude intercept start` to retry within the running OpenCodex service. Saving first-party settings also starts it automatically. A refusal reports disabled routing, client role, an ephemeral public port, an occupied port, or a startup failure. For an occupied port, free it or set `claudeCode.intercept.port`. Startup refreshes an existing managed Claude proxy environment only after the intercept proxy binds successfully, using its bound port; an occupied port leaves Claude settings unchanged. If a pair is already bound on a different port, the response names both ports; use the bound port or restore the configured value. CLI intent with no proxy is not applied; one intent with a live proxy gets the shared-relay notice; any remaining proxy with neither intent is residual, unless unknown, foreign, or local takes precedence.

- Gateway discovery (`/model` → "From gateway") is not used, because Claude Code only queries
  `GET /v1/models` on a configured gateway. Routed models reach the picker another way; see
  [Model picker in the CLI](#model-picker-in-the-cli). You can also bind a built-in Anthropic
  model id to a route (`ocx claude desktop bind`, above) or use `modelMap`.
- `ANTHROPIC_SMALL_FAST_MODEL` and `CLAUDE_CODE_SUBAGENT_MODEL` are chosen by the CLI before the
  request is sent. Plain first-party `claude` uses your `settings.json` values. Routed
  `ocx claude` also offers the [subagent force setting](#forced-claude-code-subagent-model)
  on the Subagents page and through the CLI.
- `ocx claude` and first-party coexist: a session started with `ocx claude` talks to
  `ANTHROPIC_BASE_URL` (plain HTTP on loopback), which `HTTPS_PROXY` does not cover, so that
  process reaches OpenCodex directly and the proxy simply sees no traffic from it.
- Claude Code honours `HTTPS_PROXY`/`NODE_EXTRA_CA_CERTS` as documented for corporate proxies;
  a CLI release that stops doing so would stop routing, not break login.

#### Preview before turning it on, and Claude homes

When you turn the dashboard switch on, OpenCodex first lists the keys it would add or change in the default home's `settings.json` (for example `env.HTTPS_PROXY`, `env.NODE_EXTRA_CA_CERTS`, `env.NO_PROXY`) and waits for you to confirm. Values are never shown, and the preview writes nothing; cancelling, or a preview that fails, leaves the switch off and sends no change. The switch can still refuse afterwards while it starts the intercept or prepares its certificate and token. Scripts can read the same preview from `GET /api/claude-code/first-party/preview?enabled=true`.

The switch only ever writes the default Claude home (`CLAUDE_CONFIG_DIR`, else `~/.claude`). If you keep other Claude homes, list them under `claudeCode.extraConfigDirs` (for example `ocx config set claudeCode.extraConfigDirs '["~/.claude-work"]' --json`) and the Claude Code page and **Connect → Client connections** show where each one routes. OpenCodex only reads those homes and never searches the disk for others.

**Client connections** on the Route overview shows, for Codex, Claude Code (per home) and Claude Desktop, where the client is wanted to go, where its files point now, who owns them, why the two differ, and which keys switching it back would change. `ocx connections` prints the same view in a terminal, except on a [Remote Link Child](/guides/remote-link/), where it is refused.

#### Model picker in the CLI

With the CLI first-party switch on and Claude routing enabled, start a new `claude` and open
`/model`. Your opencodex models appear next to the Claude models from your account, labelled
like "Grok 4.7 (xai)" and described with their route (`opencodex · xai/grok-4.7`). Picking one
routes that session to the model, just like a binding.

- Only new `claude` sessions pick up the list. Restart any session that was already running when
  you turned the switch on or off.
- Claude Code saves the list for about an hour. Turning the switch on or off, and `ocx ensure`,
  clear that saved copy, so the next `claude` launch fetches a fresh one. If the routed models
  are missing (the first launch after OpenCodex starts can miss them while models are still being
  discovered), run `ocx ensure` and restart `claude`.
- The rows use Claude-style ids (for example `claude-opus-4-8-…`), because the CLI only offers
  ids shaped like Claude models. Claude Desktop's Code tab is unaffected; it keeps using
  [first-party bindings](#use-opencodex-models-from-the-desktop-code-tab-first-party-bindings).

## Claude Desktop profile (gateway mode)

The profile below is written only in gateway mode. Claude Desktop uses a separate profile from Claude Code. Open **Connect → Claude Desktop** in the
dashboard. The **Models** card has the two choices most people need: **Default model** is listed
first in Claude Desktop and sent as the Opus tier, and **Quick task model** answers Desktop's
Haiku-tier requests. Picking a model there moves it into that family and makes it the family
default. To place every route yourself, open **Advanced: Claude tier assignment**, where each
available route sits in one of four families: Opus, Fable, Sonnet, or Haiku.
All routes start in Opus on a new profile. The first Opus route becomes the initial overall
default, and every non-empty family always has one family default.

Drag a row to another family if you like. Dragging is optional: every row also has a visible move
control that works with a mouse, touch, or keyboard. Use **Make default** to choose a family's
default, then select **Save and apply to Desktop**. Empty families are allowed. If a saved default
is temporarily unavailable, the first available route in that family is used until it returns.

You can also manage the same profile from the command line:

The profile-editing instructions below describe the local profile. Connected remote apply is described separately below.

```bash
ocx claude desktop [apply]
ocx claude desktop show [--json]
ocx claude desktop status [--json]
ocx claude desktop move <route> <opus|fable|sonnet|haiku> [--default]
ocx claude desktop default <opus|fable|sonnet|haiku> <route|none>
ocx claude desktop export <path|->
ocx claude desktop import <path> [--apply]
```

`ocx claude desktop` and `apply` apply the selected mode: first-party writes the Claude Code proxy
env, gateway writes the current profile to Claude Desktop. `show` gives a
readable summary; `status` reports the effective mode, the applied profile or proxy env, drift,
request activity, and (gateway mode only) Windows managed-policy health. Add `--json` for scripts. `export -` writes versioned JSON to standard output.
Import validates the complete file before saving, so an invalid file leaves the current profile
unchanged. Add `--apply` to write a valid imported profile to Desktop immediately. Use `none` only
for an empty family; every non-empty family must keep one default.

On Windows, a machine-managed Claude policy can make Desktop ignore the local third-party profile.
OpenCodex reports this as `present`; a policy it cannot read is `unknown`, which is also a warning
rather than a clean result. The diagnostic reports only that state—it does not expose policy value
names or data, and it never removes or bypasses policy. Resolve the policy with your administrator,
then fully quit and reopen Claude Desktop. Applying again also preserves profile keys that OpenCodex
does not own while refreshing its gateway and model fields.

Apply writes to Claude Desktop's real Electron user-data `configLibrary`: `~/Library/Application
Support/Claude/configLibrary` on macOS, `%APPDATA%\Claude\configLibrary` on Windows, and
`${XDG_CONFIG_HOME:-~/.config}/Claude/configLibrary` on Linux. Set
`OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR` for an explicit library override or
`CLAUDE_USER_DATA_DIR` for an alternate Desktop user-data root. The legacy `Claude-3p` directory is
not read or deleted automatically.

Non-Anthropic routes receive stable aliases such as `claude-fable-5-p01q`, with a `p`-prefixed
four-character code. Previous `claude-opus-4-8-p...` profile IDs remain decode-only compatibility
IDs; new profiles use the Fable form. OpenCodex keeps a separate synthetic date slot internally so existing profile
assignments stay stable, but it does not expose that date as the Desktop model id: current Desktop
builds strip terminal dates when comparing active-session models, which can suppress model changes.
Real Anthropic Claude routes keep
their real ids. New routes default to the Opus family, but moving a route does not change the
provider or model it calls. The legacy apply flags `--static`, `--hybrid`, and `--discovery-only`
remain available for existing scripts.

## System Environment Integration

When `claudeCode.systemEnv` is set to `true` (default: **off**), `ocx start` uses `launchctl setenv`
to inject `ANTHROPIC_BASE_URL` and the related Claude Code environment variables system-wide.
New terminal windows and tabs therefore route plain `claude` commands through the proxy without
requiring the `ocx claude` wrapper. Already-open shells are unaffected and must be reopened.
Changing a model slot or lever (`smallFastModel`, `tierModels`, `maxContextTokens`, auto-context,
`autoCompactWindow`, `alwaysEnableEffort`) re-applies the injection right away: a key opencodex injected earlier is
updated, or unset once the setting no longer produces it. A value you set yourself with
`launchctl setenv` before opencodex injects that key is never overwritten or removed; a key
opencodex injected stays opencodex-owned (refreshed, unset, and removed by `ocx stop`) even if
you change its value by hand.

`ocx stop` and proxy shutdown **unset the injected keys** (it does not restore previous values —
only the keys opencodex injected are removed). The proxy also writes `~/.opencodex/claude-env.sh`;
`ocx start` installs a `.zshrc` source hook that loads it automatically only when an executable
Claude Code CLI is present on `PATH`. Startup and `ocx ensure` remove the OpenCodex-owned hook when
Claude Code is absent or system environment integration is inactive. Claude Desktop uses its
separate profile and does not cause shell-hook installation.

While the Opus and Sonnet slots are unset, the shared values follow the Claude Code version the
proxy finds. If a new shell's own `claude` is older than 2.1.354, `claude-env.sh` switches that
shell to `claude-opus-5-5[1m]` and `claude-sonnet-5-5[1m]`. It reads the version from the
installed files without starting Claude Code, using `PATH` as it is when the file loads. If it
cannot tell the version, the shared values stay. Apps that get their environment only from
`launchctl` always use the shared values. If such an app runs an older Claude Code, set both slots
in OpenCodex. A value you exported in your shell, or set with `launchctl` before opencodex
injected that key, still wins, so change or remove it first.

Each slot is handled on its own. `claude-env.sh` switches it only while it is unset in OpenCodex and
holds exactly the automatic value. A value you export yourself is kept, unless it is identical to the
automatic one.

Disable with `claudeCode.systemEnv: false` in the configuration or with the GUI toggle. This
feature is macOS-only; on other platforms, use `ocx claude`.

## Native Claude passthrough (subscription pierce)

With no auth override set, Claude Code keeps its claude.ai OAuth login and sends it to the proxy.
Requests for genuine `claude*`/`anthropic*` models that no alias or model map claims are forwarded
**verbatim** to `api.anthropic.com` with your credential — betas, thinking signatures, prompt
caching and billing identity stay fully native, and routed models keep working in the same session
via the picker aliases.

**Header handling:** hop-by-hop headers plus `host`, `content-length`, `accept-encoding`,
`x-opencodex-api-key`, and `origin` are always stripped before forwarding. On a non-loopback bind,
native passthrough also requires a valid proxy credential in `x-opencodex-api-key`; `Authorization`
and `x-api-key` then belong only to Anthropic. A proxy admission secret found in either provider
header is removed, while a genuine provider credential in the other header is preserved. Ambiguous
comma-joined credential headers are not forwarded.

The passthrough fires when all of these conditions are met: `nativePassthrough` is not `false`;
the model begins with `claude` or `anthropic`; the bearer token or `x-api-key` starts with `sk-ant-`;
alias/model-map resolution returns the same model unchanged; and, on a non-loopback bind, the
dedicated proxy admission header is valid. This also means the
"claude.ai connectors are disabled" warning no longer appears with `ocx claude`.

The one change to the body is tool-call ids. A `tool_use.id` or `tool_result.tool_use_id` that Anthropic would reject (characters outside `a-zA-Z0-9_-`, or longer than 64), such as one a routed model minted earlier in the session, is rewritten to a conforming id with its call/result pairing kept. Conforming ids are sent unchanged, and an empty id is answered with a local 400.

Disable with `claudeCode.nativePassthrough: false`, `ocx claude config set --native-passthrough off`,
or the **Native Claude passthrough** switch under the Claude account pool in Providers → Anthropic
Claude → Accounts; point elsewhere
with `claudeCode.anthropicBaseUrl`. Claude picker and Desktop ingress aliases resolve before
`modelMap`. A `modelMap` entry keyed by a raw model ID routes to its cross-provider target in either
state. With passthrough off, an unmapped raw Claude model ID proceeds to the router. The router first
checks for routing policy aliases, then combo aliases. If neither matches, it checks, in order,
an enabled provider whose `defaultModel` is that ID, an enabled `anthropic` or `anthropic-*`
provider, a provider whose model list includes the ID, a provider-model alias, and finally the
default provider. When the route is an Anthropic OAuth provider, the Anthropic accounts stored in OpenCodex serve the request; a second
stored account adds 429 failover, and the proactive
[Claude OAuth account pool](#claude-oauth-account-pool-experimental) applies once `anthropicAccountPool.enabled` is on. Routing follows
the setting from the next request; relaunch Claude Code sessions that are already running so their
model slots and context windows match.

**Rate limits on passthrough.** A passthrough request uses the credential the caller sent, so it is
subject to that login's limits. When the login answers 429, OpenCodex returns the 429 with its
rate-limit and `Retry-After` headers; it does not resend a request authenticated with your credential
through another provider or account.
Claude Code sends some requests on its small-fast model, such as WebSearch on `claude-haiku-5-5`,
so those can fail on a rate-limited login while routed main turns keep working. To move that traffic
to a managed provider, map the model id with `claudeCode.intercept.modelMap` (or
`ocx claude desktop bind`) for first-party Desktop and CLI traffic, or `claudeCode.modelMap` for every
entry point. A mapped id no longer resolves to itself, so the passthrough condition above is not met
and the request is routed like any other. In `ocx claude` sessions, `claudeCode.tierModels.haiku` can
instead make Claude Code request a routed model id for that slot; a plain `claude-*` id there still
passes through, and an `ANTHROPIC_DEFAULT_HAIKU_MODEL` you export yourself wins
([#7912](https://github.com/lidge-jun/opencodex/issues/7912)).

## Claude Desktop on a connected remote hub

When this machine is connected to a hub, `ocx claude desktop apply` (or `ocx claude desktop`)
uses the hub's Desktop model snapshot. It writes the connected hub origin and the hub-issued
model IDs into the local Desktop configuration without generating replacement aliases locally.
Static and hybrid modes copy the snapshot entries; discovery-only mode uses the hub origin
without embedding the model list.

The hub owns the Desktop profile, family assignments and defaults. Change those on the hub,
then apply again on the connected client and reselect the model in Desktop. Old aliases created
only on the client require reapply/reselection; they are not automatically migrated. Local `show`,
profile edits, and import/export remain local views and operations, not hub-profile management.
While connected, `ocx claude desktop import <path> --apply` is unsupported and refuses the import
before saving. Import without `--apply` remains local.

Apply reads the snapshot using the existing connection's data credential. It needs no admin token
and uploads no profile. If the hub is too old to support the snapshot, the response is invalid,
or no Desktop models are available, apply fails without substituting a local catalog or loopback
origin. Upgrade/configure the hub and apply again.

This alias change does not fix the separate `thinking` / `redacted_thinking` replay and prompt-cache
request in [#3719](https://github.com/lidge-jun/opencodex/issues/3719). Proxy admission alone does not enable native Anthropic passthrough; translated
Anthropic routes can still use prompt caching. Replay fidelity and cache-hit comparisons remain
separate work.

### Key rotation, recovery and disconnect

Key rotation and recovery update the credential stored in the connection-owned Desktop profile
alongside the local connection credential. No manual Desktop reapply is required just to migrate
the key. Existing model IDs, family/default choices and the user's current profile selection are
preserved; rotation does not select the managed profile again or re-enable a disabled integration.
CLI JSON `rotation: "committed"` means the new key is active. `rotation: "rolled_back"` means the
previous key was retained or restored, not that a new key was committed or the previous key revoked.
Uncertain or incomplete recovery is reported as such, rather than as successful rotation.

The first connected apply records the prior managed settings and selection for restoration.
Repeated apply and key rotation retain that original baseline. `ocx disconnect` restores the
connection-owned settings while preserving current user-added fields and unrelated profiles.
The previous selection is restored only if the managed profile is still selected; a later valid
user selection stays selected. A newly created profile with user additions is retained in readable
standard mode instead of deleting those additions. `--keep-catalog` keeps the catalog, not the
Desktop connection credential.

For an older managed profile without an original record, OpenCodex can migrate it when it
unambiguously belongs to the current hub and a recognized connection key. Apply, rotation/recovery
or direct disconnect can handle this case without a new flag or prerequisite reapply. A warning
explains that disconnect will use standard mode because the previous settings were not recorded.
That fallback removes only the connection-owned gateway settings, preserves user fields and a
separate valid selection, and is reported as standard fallback, not original restoration.

Conflicting managed fields, unrecognized credentials or damaged restoration records are preserved
and reported for resolution. Interrupted cleanup can resume for the same connection; it does not
clear a newer connection or claim completion while restoration remains incomplete. Finish pending
rotation recovery before starting disconnect, and retain the same catalog choice when retrying it.

Fully quit and reopen Claude Desktop after apply, rotation/recovery or restoration: changing files
does not replace a credential already held by the running app. OpenCodex does not kill/restart the
app automatically. Disconnect works locally without automatically revoking the hub key or erasing
arbitrary external copies; revoke separately on the hub if desired.

## The /model picker ("From gateway")

Claude Code 2.1.129+ discovers gateway models via `GET /v1/models?limit=1000` and lists them in
the native `/model` picker. A row without a `description` reads "From gateway"; opencodex sends one
for every Claude Code CLI row (`Routed by OpenCodex to <provider>/<model>`; native rows use `Routed by OpenCodex to native <model>`, Fast rows append ` · Fast`, and 1M rows keep the base description), which Claude Code
2.1.257+ shows in its place. Claude Code 2.1.278 accepts a picker id that contains `claude` or `anthropic`. An unrecognized id that starts with `claude-` is accounted at 200k unless compact is disabled, so opencodex exposes routed models as stable, reversible aliases that contain `claude` but do not start with `claude-`:

| Surface | Format | Example |
| --- | --- | --- |
| Claude Code CLI | `ocx-claude-<provider>--<model>` (plain) or `ocx-claude2-…` (escaped) | `ocx-claude-native--gpt-5.6-sol` |
| Claude Desktop 3P | `claude-fable-5-p<code>` (3-char base36 profile slot) | `claude-fable-5-p01q` |

The proxy picks the family per request: `?ids=cli` or `?ids=desktop` wins; otherwise the
`claude-code/*` user-agent gets the readable CLI form and other clients get the Desktop code.
Both families decode forever — a model saved in `settings.json` under either form keeps working.
Each entry carries an honest display name such as `gemini-3-pro (gemini)`, plus full model
capabilities (reasoning-effort ladder, thinking types) in the official ModelInfo shape so Claude
Desktop's third-party gateway mode can offer its effort selector. Real Anthropic models keep their
canonical ids. The synthetic 2026 date is an internal slot, not a release date. Legacy hash aliases and `claude-ocx-<provider>--<model>` / `claude-ocx2-<provider>--<model>` ids from older configs still resolve. A legacy id configured in an OpenCodex model slot (`claudeCode.model`, `tierModels`, `smallFastModel`) is sent to Claude Code in its current spelling automatically. A legacy id saved by Claude Code's own picker still routes, but Claude Code keeps its 200k accounting for that id. Pick `ocx-claude-` for a saved `claude-ocx-` id, and `ocx-claude2-` for a saved escaped `claude-ocx2-` id, so the effective catalog context window and compact both apply.

Older managed profiles exposed their internal `YYYYMMDD` slots directly. Affected Desktop builds strip
that terminal date when comparing active-session models, so two distinct routes can look identical
and no `set_model` control request is sent ([#3782](https://github.com/lidge-jun/opencodex/issues/3782)).
Current profiles expose non-date codes instead. After upgrading, reapply the Desktop profile and fully
quit and reopen Desktop; an already-running worker can still retain its old date-shaped id. The proxy
continues decoding those old ids for migration, but it cannot make Desktop emit a suppressed switch.

You can also try selecting the intended default model in the OpenCodex Claude Desktop profile,
reapplying the profile, and starting a new conversation. This is a troubleshooting step, not a
guaranteed fix. OpenCodex cannot observe picker state; it routes the model id carried by each
request. Confirm what the client sends under **Logs → requestedModel**.

Models with a long context window (1M, or at least the 829,800-token default compaction threshold;
Claude models on an Anthropic route need a genuine 1M) get an extra `…[1m]` picker row: selecting it makes
Claude Code account a full 1M context for that model (auto-compaction stays on) — the proxy strips
the marker before routing.
Fast-eligible native OpenAI models also get a `…--fast[1m]` row labelled `· Fast · 1M`
when they meet the same long-context rule. This combines the native Fast tier with Claude
Code's long-context accounting; it does not raise the upstream input limit. The row keeps
the native model's input ceiling and the existing auto-compaction policy.
Selecting one persists it to Claude Code's `settings.json` `model` field; inbound requests resolve
the alias back to the routed model. On older Claude Code versions the picker stays native — set
slots via
`ANTHROPIC_MODEL` or type any routed id with `/model` (Claude Code passes strings through).

**Alias grammar rules:** provider must not contain `/` or `--` or equal `native`.
Plain model ids (no `/` or `~`) keep the v1 prefix `ocx-claude-…`. Model ids that contain `/` or
`~` mint the v2 prefix `ocx-claude2-…` with escapes (`/` → `~s`, `~` → `~t`), e.g.
`openrouter/anthropic/claude-opus-4-8` → `ocx-claude2-openrouter--anthropic~sclaude-opus-4-8`.
v1 aliases decode literally (so a historical model id that contained the two-char sequences
`~s` / `~t` is preserved); v2 aliases expand the escapes. Routes that the readable form cannot
express fall back to the hashed alias. Model ids MAY contain `--` (resolution splits on the first
`--` only); native slugs containing `--` fall back to the hashed form.

**Model resolution order:** `[1m]` marker stripped → readable alias decoded → Desktop hashed
alias decoded → `modelMap` exact match → date-stripped match (`-20250514` removed) → passthrough.

<a id="desktop-alias-resolution"></a>

An unresolved date-shaped Desktop ID can also be a genuine native model missing from discovery.
Messages and count-tokens return HTTP 503 with the fixed `desktop_model_mapping_unavailable` error when the available
evidence cannot resolve that ID; this does not establish that the model is invalid. Unknown legacy
hash aliases still return HTTP 400. Neither case strips the date or falls back to another route.
Known IDs, registered mappings and exact `modelMap` matches keep their existing behavior, including
recognized real native IDs. Refresh model discovery or reapply the connected hub profile before
trying again; retrying alone does not guarantee resolution.

Each entry carries a display name like `gemini-3-pro (gemini)`, plus full model capabilities
(reasoning-effort ladder, thinking types) in the official `ModelInfo` shape. Real Anthropic models
keep their canonical ids on both surfaces.

### Context-variant `[1m]` marker

These checks use the effective catalog window, which can include a [custom-provider estimate](/reference/configuration/providers/#context-windows-on-custom-providers).
An estimate does not verify the relay's actual capacity.

Models with an effective catalog context window of 1M, or at least the 829,800-token default
compaction threshold, get an extra `…[1m]` picker row; the floor is fixed, so a custom compaction
value does not lower it, and Claude models on an Anthropic route need a genuine 1M. Turning
auto-context off limits the row to 1M windows. Selecting it makes Claude Code
account a full 1M context. The proxy strips the case-insensitive `[1m]` suffix before alias
resolution and routing.

## Auto context (big-context models without the 200k ceiling)

Claude Code accounts 200k tokens for any model it does not recognize. **Auto context** (on by
default) fixes that:

1. Launch env slots get the `[1m]` marker when the model's effective catalog window is above 200k
   **and** at least the configured auto-compact threshold. Discovery and Desktop picker rows do not follow
   that threshold: they use the fixed 829,800-token floor (a genuine 1M for Claude models on an
   Anthropic route).
2. The default compact window is `829800` (range `100000`–`1000000`). When the live catalog
   includes smaller windows, `ocx claude` passes session-only `--settings`: the default stays
   unchanged and each smaller model selector gets 95% of its known window, provided that value
   is within the client's supported range. Switching with `/model` selects the corresponding
   compact window. No Claude Code settings file is written. With no eligible smaller window,
   the launcher retains the existing `CLAUDE_CODE_AUTO_COMPACT_WINDOW` injection.
   Generated keys are limited to gateway-discovered model IDs and the launcher's model slots.
   The launcher uses the existing environment variable if the generated JSON exceeds 4,000
   characters on Windows or 32,000 elsewhere. On Windows it also falls back if the escaped
   arguments together exceed 7,000 characters, leaving room for the command shim and shell wrapper.

Generated JSON uses Claude Code's command-line settings scope, above local, project, and user
files and below managed settings. Passing `--settings <file>` or `--autocompact` skips the
generated JSON. The launcher forwards explicit `--settings` arguments as supplied and leaves
file handling to Claude Code.

When either flag skips JSON generation, the launcher keeps the legacy
`CLAUDE_CODE_AUTO_COMPACT_WINDOW` if auto-context supplies it. An explicitly exported value
also skips generation and stays in the launch environment. Claude Code gives a usable
value of this variable precedence over `--autocompact` and saved compact settings.
To use the compact policy from a file, set `claudeCode.autoContext` to `false` to stop automatic
injection, unset any exported `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, and pass `--settings <file>`.
See [Claude Code's auto-compact precedence](https://code.claude.com/docs/en/model-config#set-the-auto-compact-window).

Generated per-model settings apply to routed `ocx claude` sessions. The launcher skips them and keeps the original arguments and launch environment if any argument
exactly matches a Remote Control command or alias (`remote-control`, `rc`, `bridge`, `remote`, or `sync`),
including option values and arguments after `--`.
The `--remote-control` session option still supports generated settings. The `modelUsage.contextWindow`
accounting field can differ from the working compact window shown by `/context`.

Three config states:

- **absent / `true`:** enabled (default)
- **`false`:** disabled — no markers, no compaction window injection
- **legacy `maxContextTokens` set:** auto-context is implicitly disabled

The compaction value is adjustable on the Claude page. **Warning:** raising it past a model's real
window breaks that model — the chat errors out before the summary can fire.

A model's advertised context window does not guarantee that a tool-heavy request fits the
upstream input limit. A classified input-limit rejection reaches Claude Code as
`invalid_request_error` with `context_length_exceeded`, worded the way Anthropic words it
(`prompt is too long: …`), so Claude Code
compacts the conversation and retries on its own; a non-streaming response uses HTTP 400 instead
of a retryable 502. Providers on the native Messages lane get the same wording.

Messages error-response normalization uses fixed proxy-written wording. A recognized context
rejection uses `prompt is too long: The request exceeds the model's context window.` instead of
provider prose or token counts. Throughput errors keep a separate fixed rate-limit sentence.

On native and caller-forward Messages streams, only blocks whose first non-comment field is
exactly `event:error` or `event: error` have their error data normalized. The full diagnostic within
the 1 MiB error hold determines recovery wording. Above that bound, the stream emits
`The provider stream reported an error.` without a compaction phrase (OVERSIZE-1M), preserving its
issued HTTP status. Separately, native non-stream folds of collected error events return 502 where
an untyped proxy-built error envelope previously returned 200 (FOLD-502). See the
[Messages format contract](/reference/proxy-formats/#post-v1messages-and-count_tokens) for field
ordering, rename replay and the scope of these two exceptions.

If compaction itself still exceeds the limit, preserve the original
history and try compacting a fork with fewer enabled tool or MCP schemas, if your client supports
that workflow. A `[1m]` marker or larger client accounting setting does not raise the upstream
limit, and OpenCodex does not silently remove history or tools to make it fit.

Sub-1M native Anthropic models are never auto-marked. A compact window you export yourself wins
for launch-slot marking (the proxy uses YOUR value to decide which models are safe to mark).
Discovery rows ignore that export and keep the fixed floor. Invalid hand-edited config values
fall back to 829,800.

### Context accounting (1M by default, 200k opt-in)

`claudeCode.contextAccounting` decides what opencodex picks by default. Absent (`1m`, the
default), long-window models are offered at 1M in the launch env slots, the Desktop pickers,
Desktop 3P (`prefer1m`) and generated subagents. Set `200k` to opt out: nothing is marked `[1m]`
automatically, `CLAUDE_CODE_AUTO_COMPACT_WINDOW` is not injected, and Desktop 3P drops `prefer1m`
while keeping `supports1m`. A selector you mark `[1m]` yourself stays available (generated and
forced subagents still drop a marker the model's window cannot carry), and discovery still lists
the `· 1M` rows of models with catalog windows of at least 1M. `200k` wins over auto-context: a
compact window you export no longer turns automatic marking on, though opencodex leaves your own
export in place.

```bash
ocx claude config set --context-accounting 200k
```

### Effective model environment

`effectiveModelEnv` computes six slots injected by `ocx claude` / system env / shell file:
`ANTHROPIC_MODEL`, four `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU,FABLE}_MODEL`, and legacy
`ANTHROPIC_SMALL_FAST_MODEL`. The effective Haiku is `tierModels.haiku ?? smallFastModel`, fed
to both Haiku variables.

When `ocx claude` launches in subscription mode, Claude Code's own login carries a bare Claude id
such as `claude-sonnet-5` straight to Anthropic, so those ids take their context windows from the
provider registry, whatever another provider lists under the same id. An unset Opus, Sonnet or Fable
slot then gets the native id Claude Code resolves that alias to, with the `[1m]` marker, because
behind a gateway Claude Code accounts an unmarked id at 200k. An `anthropic` row capped below 1M or
a `claudeCode.modelMap` entry keeps its id unmarked, and Haiku is never filled or marked. When the
launch uses proxy auth or `nativePassthrough` is off, the router decides, and only a routed row's
window counts. System env, the shell file, and the dashboard's manual environment block export
Fable only when its slot is configured. When the slot is unset, `ocx claude` chooses the automatic
Fable fill using the CLI on its own PATH. The manual block leaves Fable selection to the Claude Code
installation in the shell where you paste it.

When both `tierModels.haiku` and `smallFastModel` are absent, OpenCodex leaves both helper variables unset; Claude Code then chooses its native helper model (currently Sonnet), which may incur native-provider charges.

## Roster agents (injectAgents)

Proxy startup/ensure, `ocx claude`, and relevant dashboard saves sync your featured subagent roster
(Subagents tab, up to 5 models) plus `ocx-self` into `~/.claude/agents/ocx-*.md`.

- **`ocx-self`** pins your `/model` picker default (falling back to `claudeCode.model`); omitted
  when neither exists. It does NOT use model inheritance.
- Each agent body contains an `<!-- ocx-route: <model> -->` directive — the proxy uses this to
  pin the real route. The Agent tool's `model` argument is therefore inert; pass `"haiku"` as a
  placeholder.
- Frontmatter carries the alias; routing is directive-driven.
- Only marker-verified `ocx-*.md` files containing `generated-by: opencodex` are ever
  overwritten or pruned; your own agents are never touched.
- Files are atomically synced per file (write + rename).
- `enabled: false` or `injectAgents: false` prunes all verified-owned definitions.
- Turning Claude Code off with the dashboard's integration toggle also prunes them right away
  (best effort), so a native `claude` session started afterwards stops seeing proxy-only agents.
  A file that cannot be deleted stays, and while a sibling OpenCodex instance owns
  `~/.claude/agents` nothing is touched; turning it off again retries and also removes
  definitions an older version left behind.
- Successful CLI first-party saves and persisted Desktop first-party setup also attempt best-effort
  roster sync, including repeated setup to repair missing definitions. Refused setup and rollback
  do not sync agents. Turning first-party off alone does not disable agent registration.
- GUI PUT and roster changes resync immediately; every foreground or background proxy start/ensure
  reconciles the owned files before a later Claude Code launch reads them. Start a new Claude session
  after registration so it loads the generated definitions.

Dispatch: `subagent_type: "ocx-gpt-5-6-sol"`. 1M-capable targets carry `[1m]` automatically.

## Bundled-skill elision (blockedSkills)

Claude Code's bundled `claude-api` skill injects ~840KB (~136k tokens) of Anthropic documentation
that auto-triggers on Claude model mentions. Routed models are not trained on that bundle, so by
default opencodex replaces the skill's content with a short stub on **routed** requests. Native
Anthropic passthrough is untouched.

**Two carriers are handled:**

1. **Tool-result carrier:** assistant `Skill(...)` calls — the paired `tool_result` body is
   replaced by a stub when the lowercased JSON input contains a blocked name.
2. **Text-block carrier:** a user text block ≥10,000 characters starting with
   `Base directory for this skill: ` — matched when the directory basename equals a blocked name
   (case-insensitive). The directory line is inspected only up to 4,096 UTF-16 code units;
   a longer line is sent unchanged, including when it has no terminating newline.

Configure with `claudeCode.blockedSkills` (default `["claude-api"]`; `[]` disables elision
entirely). The stub keeps tool call/result pairing intact.

## Model map (interception)

`claudeCode.modelMap` rewrites inbound Anthropic model ids before routing:

```json
{
  "claudeCode": {
    "modelMap": {
      "claude-sonnet-4-5": "gemini/gemini-3-pro",
      "claude-haiku-4-5": "gemini/gemini-3-flash"
    }
  }
}
```

Lookup order: discovery alias → exact id → id with date suffix stripped (`-20250514`) → passthrough.

See [Desktop alias resolution](#desktop-alias-resolution) for the rejection policy.

## Sidecar matrix: web search and image understanding

Routed models do not all have the same hosted tools or image support. opencodex fills those gaps
before the main model answers:

- The **web-search sidecar** runs the real hosted search, then gives the routed model the answer and
  sources as a tool result.
- The **vision sidecar** describes an attached image before calling a model listed in
  `noVisionModels`, then replaces the image with that description.

Both sidecars can use either backend:

| Backend | How it runs | What it requires |
| --- | --- | --- |
| `openai` | A small GPT model through the ChatGPT `forward` provider | A ChatGPT login and an enabled `authMode: "forward"` provider |
| `anthropic` | Claude through stored Anthropic OAuth; web search uses `web_search_20250305` and vision sends the image to Claude for description | An enabled `adapter: "anthropic"`, `authMode: "oauth"` provider whose active stored account is not marked `needsReauth` |

An explicit `backend` always wins. When it is omitted, the **web-search** sidecar always selects
`openai` (`anthropic` runs only when explicitly configured), while the **vision** sidecar selects
`anthropic` if a usable stored Anthropic OAuth account exists, otherwise `openai`. Explicitly selecting
`anthropic` without a usable credential **fails closed**: opencodex does not silently borrow
ChatGPT credentials or switch backends. The OpenAI backend likewise stays off without both login
auth and a forward provider.

Claude-inbound routed replays attach the main ChatGPT login to the internal request, so OpenAI
sidecars remain reachable even though Claude Code's inbound bearer is only the proxy credential.
That bearer is never forwarded to the routed main provider.

```json
{
  "webSearchSidecar": {
    "backend": "anthropic",
    "model": "claude-sonnet-5",
    "maxSearchesPerTurn": 3
  },
  "visionSidecar": {
    "backend": "anthropic",
    "model": "claude-sonnet-5",
    "maxDescriptionsPerTurn": 8
  }
}
```

`maxDescriptionsPerTurn` limits new image descriptions in one main-model turn. Cache hits and
duplicate in-flight descriptions do not consume the cap. Successful descriptions for `data:`
images are cached by backend, model, detail, image bytes, and request context, so the same
image-and-context pair is not described again on every replay. Remote `https:` images are never
cached because their contents can change.

See the [configuration reference](/reference/configuration/server/#sidecars) for every key.
Anthropic-OAuth web search and image description reuse the repository's existing Claude Code OAuth
fingerprint precedent, but should still be soak-tested with your account and workload before you
depend on them for long unattended runs.

<!-- TODO(WP5 GUI): Add the sidecar settings-screen walkthrough after the GUI controls ship. -->

## Client tools on Cursor routes

When Claude Code uses a Cursor-backed model, OpenCodex preserves recognized client tool names
such as `Bash`, `Read`, `Write`, `Edit`, `Grep`, `Glob`, and `Task` in the Cursor catalog, tool
guidance, and replayed calls. This keeps the names consistent with Claude Code's instructions.
Denied Cursor-native execution frames direct the model to the client tools available that turn.

A mixed catalog containing a bare Codex `exec_command` or `shell_command` bridge uses wire
aliases such as `ocx_client_Read` to avoid Cursor tool collisions; calls returned to Claude Code
still use its original tool names. Namespaced MCP tools keep their namespaced identities.
OpenCodex includes these aliases in Cursor's transport byte budget, so a tool whose definition
would exceed the limit is omitted for that turn.

## Reasoning effort

On translated Messages → Responses requests, Claude Code's `/effort` setting maps as follows:

| Wire format | Mapping |
| --- | --- |
| `thinking.type: "adaptive"` + `output_config.effort` | Effort passed directly (`minimal`\|`low`\|`medium`\|`high`\|`xhigh`\|`max`\|`ultra`) |
| `thinking.type: "enabled"` + `budget_tokens` | ≤4096→`low`, ≤16384→`medium`, above→`high` |
| `thinking.type: "disabled"` | `reasoning: { effort: "none" }`; summary omitted |

For translated requests, the resolved tier appears in the request log's **Reasoning effort** column.
Managed native Messages log enabled thinking budgets as `budget:<tokens>` when no recognized
`output_config.effort` is present; this logging does not change the wire body.

### Codex Persistent

This section describes requests from Claude Code to native-capable routes. For Codex as the client and Claude as the model, see [OpenCodex Persistent](/guides/codex-app-models/#opencodex-persistent).

Claude Code has no Persistent level, so OpenCodex offers two ways to request Codex Persistent on a
supported route. Use native `gpt-6.3-astra` or an OpenAI-compatible Chat or Responses route
that accepts Codex’s Persistent effort and lists `persistent` in the model’s `modelReasoningEfforts`.
Adding that label to a CLI session, an ACP agent or a Messages route cannot enable this mode.

- **Main session:** pick the `· Persistent` row in `/model`, or type the base id with a
  `--persistent` suffix, such as `ocx-claude-native--gpt-6.3-astra--persistent`. The row is listed for
  native models only; a routed opt-in model is selected by typing its suffixed id. The proxy strips
  the suffix and routes the base model. The suffix is not decoded when the full id names a real
  model (a `claudeCode.modelMap` entry, or a model the catalog or provider lists), or when the base
  route cannot run Persistent; such an id routes as written.
- **Persistent on the Fast tier:** pick the `· Fast · Persistent` row, or add both suffixes in this
  order: `ocx-claude-native--gpt-6.3-astra--fast--persistent`. The row is listed for native models that
  also have a `· Fast` row; for a routed opt-in model, type both suffixes. As with `--fast` alone, a
  route without a Fast tier ignores that part and runs Persistent only. With `fastRows: false`, the
  combined suffix is not decoded.
- **Generated subagents:** set `claudeCode.subagentEffort` to `persistent`.

Either way the request is sent with Codex's Persistent effort and replaces the `/effort` setting.
When the settled route is a native model, OpenCodex also adds the catalog's persistent-mode and
turn-budget instructions after the system prompt, as the Codex CLI does, and `count_tokens` counts
them. Their 24-hour deadline renews every 12 hours. A route without Persistent gets neither.

## Inbound translation (Messages → Responses)

The proxy translates every Anthropic Messages API request into the Codex Responses API format:

| Messages input | Responses output |
| --- | --- |
| Top-level `system` | `instructions` (text blocks joined with `\n\n`). For GPT-6.2 Sol/Astra and GPT-6.3 Astra via Codex login, sent as the first `developer` message so it can be cached. |
| `messages[].role: "system"` | Translated to `developer` messages at their original positions. |
| User text / image | `input_text` / `input_image` (base64 → data URL) |
| Assistant text | `output_text` |
| Assistant `tool_use` | `function_call` (`input` → JSON-stringified `arguments`) |
| User `tool_result` | `function_call_output` (`is_error` → `[tool error]` prefix) |
| `tool_reference` in a tool result | Text `Tool loaded: <tool_name>` in the paired result by default. The [append-only opt-in](#preserve-cache-prefixes-when-client-tools-load) may place a currently declared deferred function at its successful client discovery result on an eligible final Responses route; a reference alone never grants a tool or enables server-side search |
| `thinking` / `redacted_thinking` replay | `reasoning` items with bounded `ocxr1` envelopes for signatures and redacted payloads |
| Function tools | `{type: "function"}` (`web_search*` → `{type: "web_search"}`). On a route to `api.anthropic.com`, the typed `web_search_*` and `web_fetch_*` declarations are also sent to Anthropic as declared, minus the caller's `cache_control` and `defer_loading` (OpenCodex may add its own cache breakpoint), and run server-side, unless the web-search sidecar supplies `web_search` itself. A search or fetch with a matching call and complete input comes back to the client as its `server_tool_use` block and its `web_search_tool_result` or `web_fetch_tool_result`, verbatim. Orphan results are dropped without synthesizing a call, while the surrounding text is preserved. When the client sends a complete pair back in its history, the next `api.anthropic.com` request carries it in place only if the following block uniquely identifies its original turn. Repeated anchors, unmatched or duplicate call/result ids, malformed call input, or a result appearing before its call drop the exchange. Call input must be an object with a nonempty search query or fetch URL string; other destinations never see the exchange. The typed `advisor_*` declaration follows [its own destination rules](#anthropics-advisor-tool-on-translated-routes). Hosted search with `allowed_domains`, `blocked_domains` or `user_location` is omitted on translated Responses/Chat routes; forcing omitted search returns 400. Valid `defer_loading` function definitions remain callable as ordinary functions. See [translation limits](#search-restrictions-and-deferred-tools-on-translated-routes). |
| `tool_choice` | `auto`→`auto`, `none`→`none`, `any`→`required`, named function→`{type:"function",name}`, hosted WebSearch/web_search→`{type:"web_search"}` |
| `max_tokens` | `max_output_tokens` |
| `stop_sequences` | `stop` |

Claude Code auto-mode always sends `stop_sequences`. For models in the routed provider's `noStopModels` list, OpenCodex omits `stop` on both the Chat Completions and Responses wires, so xAI reasoning models such as grok-4.7 and grok-4.6 do not return `400 invalid-argument` and get marked temporarily unavailable. See [`noStopModels`](/reference/configuration/providers/).

Replay preserves non-hidden signed blocks (including empty thinking) and opaque redacted blocks on the intended Anthropic adapter. `hideThinkingSummary` remains unchanged: locally hidden signed text is not exposed to Claude clients, and lossless replay through that hidden Claude boundary is not established. Older combined reasoning envelopes cannot recover original block order once streaming text has been emitted. `claudeCode.compatibility: "enforce"` still rejects thinking replay. This does not establish live Anthropic acceptance or cache-hit improvements; [#3719](https://github.com/lidge-jun/opencodex/issues/3719) remains open.

**Error cases (400):** malformed JSON; missing/empty `model`; missing/empty `messages`; unsupported
role; `tool_result` without `tool_use_id`; `tool_use` without id/name; named `tool_choice` without
name.

### Search restrictions and deferred tools on translated routes

When a `web_search*` tool supplies `allowed_domains`, `blocked_domains` or `user_location`,
OpenCodex omits hosted search from the translated Responses/Chat catalog, including combo
fallbacks and search sidecars. Those destinations cannot uniformly preserve the constraints;
search is never silently widened. Duplicate search declarations cannot bypass this rule.
A forced hosted-search choice with no surviving declaration returns HTTP 400.
First-party Anthropic destinations still receive the typed declarations, without the caller's
`cache_control` and `defer_loading`, through the existing server-tool lane when translation proceeds. Native passthrough forwards them
directly, except that under the first-party default 1-hour retention a `cache_control` breakpoint
without a `ttl` gains `ttl: "1h"` unless the caller pinned another breakpoint to a different TTL.
Unrestricted translated search remains available under the existing sidecar and admission rules.

Valid function definitions with `defer_loading: true` remain callable as ordinary functions on
translated combo routes. This eager-loading degradation does not itself cause compatibility
rejection. Enforce mode still rejects unsupported top-level deferral, schema-less deferred tools,
server-executed discovery and unsupported discovery history. Eligible direct Responses routes
can use the [append-only opt-in](#preserve-cache-prefixes-when-client-tools-load).

### Anthropic's Advisor tool on translated routes

Recent Claude Code builds declare Anthropic's Advisor server tool (`advisor_20260301`) with the
`advisor-tool-2026-03-01` beta. Anthropic runs the advisor model server-side inside the same
request and returns a `server_tool_use` block named `advisor` followed by an
`advisor_tool_result`. On the translated path OpenCodex handles it this way:

- A destination whose selected adapter is `anthropic` on first-party `https://api.anthropic.com` receives the
  declaration as sent and the beta header, minus the caller's `cache_control` and `defer_loading`
  (this path sends every tool eagerly, and OpenCodex may place its own cache breakpoint on the
  Advisor). An Anthropic-compatible gateway receives them only when
  its provider sets [`forwardAdvisorTool: true`](/reference/configuration/providers/), because a
  gateway without the Advisor would reject every Claude Code request that declares it.
  `forwardAdvisorTool: false` turns it off for first-party Anthropic too. This uses the model's
  selected wire, including after a key or account replacement.
- When the tool is optional, GPT, Gemini and gateways without the opt-in drop the declaration
  and run the turn without hosted advice. Explicit selections require a compatible destination.
- When the OpenCodex [Advisor](/reference/configuration/advisor/) is active for a turn, its own
  `advisor` tool owns the name and the declared tool is not forwarded. The request log records
  the protocol reason `advisor-tool-shadowed-by-proxy-advisor`.
- A declaration whose `model` the caller's API key scope does not admit is not forwarded, and the
  request log records `advisor-tool-outside-model-scope`. The managed native Messages lane
  refuses such a request instead.
- If the request's captured policy has an applicable root, identity or provider-pool token spend
  ceiling for the current send's selected target, the hosted Advisor declaration, completed history
  and beta are withheld from that send onward. When the tool is optional, the main turn continues.
  On directly routed requests the log records `advisor-tool-withheld-by-spend-policy`.
  Completed search or fetch exchanges beside the Advisor history remain available to destinations
  that already permit them.
  If `tool_choice` explicitly names the hosted declaration, OpenCodex refuses the capped target
  before sending. A combo or routing profile can try a compatible candidate. If none can serve the
  selection, OpenCodex returns HTTP 400 before streaming, or a terminal error during streaming.
  This uses the policy captured for that request, including
  its selected account and pool; later configuration changes do not alter that policy. A retry on
  a replacement key or account checks the same policy before building its request. Once withheld,
  the hosted Advisor stays withheld for the rest of the turn. Earlier sends on an unlimited
  account are unaffected. Requests
  without an applicable ceiling keep the forwarding rules above.
- The `server_tool_use` and `advisor_tool_result` blocks reach Claude Code unchanged, with their
  `srvtoolu_` ids, for streaming and non-streaming requests. That covers the plaintext
  `advisor_result`, the encrypted `advisor_redacted_result` and `advisor_tool_result_error`.
  OpenCodex does not read, rewrite or log the encrypted content.
- When Claude Code sends a completed exchange back in its history, the next request to a
  destination that receives the declaration carries it in place, with the beta. The call input
  must be an empty object and the result one of the three documented variants; anything else is
  dropped, as it is for every other destination.
- An Advisor call still pending when Anthropic ends the response with `pause_turn`, or with
  `tool_use` for a client tool, is not surfaced or resumed. The next request still carries the
  declaration and the beta, so the model can consult again.
- When the OpenCodex Advisor owns the name for a turn, Claude Code's earlier Advisor exchanges are
  also withheld for every request of that turn, so the prompt does not change partway through it.
- OpenCodex does not independently account for the hosted advisor model's tokens in its usage log,
  key spend or the usage Claude Code receives. This is why token ceilings withhold that optional
  tool. When it is forwarded without a ceiling, check Anthropic's console for the advisor cost.

### Unicode-property patterns in tool schemas

A JSON Schema `pattern` written for JavaScript may use Unicode property escapes such as
`\p{Cc}` or `\P{L}`. OpenAI-family backends validate `pattern` by compiling it with Python's
`re`, which does not support those escapes, and a schema they cannot compile is refused whole —
so a single such pattern on one built-in tool fails every request in the session, not just calls
to that tool.

To keep ordinary Artifact parameters working, the `openai-chat` and `openai-responses` adapter
paths omit scalar `pattern` constraints containing Unicode property escapes in ordinary positive
schema positions. Sibling constraints, `required`, literal data and supported regexes remain.
A tool implementation must validate its own inputs because an omitted constraint is not enforced
by this proxy.

`patternProperties` matchers and their value schemas remain unchanged. Removing a matcher can
change which keys are evaluated by an ancestor's `unevaluatedProperties`, so local openness is
not enough to prove a safe transformation. Patterns under `not`, `oneOf`, `if`, `contains`,
`$defs` and `definitions` also remain unchanged: relaxing those subtrees can change negation,
branch selection, match counts or the meaning of a reference.

The destination validates these preserved schemas. An ECMA-compatible destination can use the
original regex; a destination that cannot compile it may reject the schema. OpenCodex does not
silently replace that contract with one that forbids previously valid arguments.

This is normalization on the selected adapter path, not a provider-wide guarantee. Provider
configuration and authentication are untouched, and a provider on a different adapter is
unaffected.

It is a compatibility measure, not a claim that every custom OpenAI-compatible backend rejects
these patterns. What it costs is worth knowing: an omitted regex is not preserved anywhere and is
not enforced upstream, so a tool implementation should validate its own inputs rather than relying
on the schema to reject a malformed argument.

## Outbound translation (Responses → Messages SSE)

| Responses event | Messages SSE |
| --- | --- |
| `response.created` | `message_start` + `ping` |
| Heartbeat | `ping` |
| Text deltas | `content_block_start` → `content_block_delta` (text) → `content_block_stop` |
| Reasoning summary/text | `thinking` block with the replayed signature, or a bounded `ocxr1` fallback envelope |
| Redacted reasoning | `redacted_thinking` blocks replayed from the reasoning envelope |
| Function-call frames | `tool_use` block with `input_json_delta` |
| Refusal deltas | Text, sent just before the terminal event |
| Terminal event | `message_delta` → `message_stop` |
| EOF before terminal | 502-style `api_error` |

**Stop reason mapping:** `completed` → `tool_use` (if it has a client `tool_use` block), `refusal` (if the
upstream sent refusal text, [details](/reference/proxy-formats/#post-v1messages-and-count_tokens)) or `end_turn`;
`incomplete/max_output_tokens` → `max_tokens`; `incomplete/content_filter` → `refusal`.

**Error taxonomy:** 400 `invalid_request_error`, 401 `authentication_error`,
402 `billing_error`, 403 `permission_error`, 404 `not_found_error`, 409 `conflict_error`,
413 `request_too_large`, 429 `rate_limit_error`, 504 `timeout_error`, 529 `overloaded_error`,
other 5xx `api_error`. `Retry-After` is sent as whole seconds (an HTTP date becomes the remaining seconds, carrying a month-end `23:59:60` leap second into the following UTC day), capped at eight days.

### Turns that only produce hidden reasoning

Some Responses models return hidden reasoning as an empty signed `thinking` block. OpenCodex delivers
these blocks and sends them back on the next request so the model keeps its reasoning. If a provider
streams more than 256 of them in a row, counting `redacted_thinking` blocks too, with no visible text
or tool call, OpenCodex stops the turn with the
error code `empty_reasoning_loop_detected`. Claude Code would otherwise show no progress while its
history kept growing. The error is marked as not retryable. Send a new message to continue, or choose
another model with `/model` if it happens again.

## Prompt caching and token usage

**Anthropic-routed requests:** the adapter manages cache breakpoints for tools, system content,
and the penultimate user message, plus top-level automatic `cache_control`. Stable turns normally
produce about a 99.9% cache hit rate.

**Native OpenAI/ChatGPT routing:** derives a `prompt_cache_key` for cache affinity, and a
`session_id` header only from a session identity, never from the shared fallback key. When
`metadata.user_id` is a string, the key is session-scoped. Remote Claude Code puts a JSON object in
that string and adds a per-turn attribution token (`tk`) to it; when the object has other keys,
`tk` is dropped before hashing, so every turn of one session keeps one cache key and one
conversation id. Any other string (not JSON, a JSON array, or a JSON object holding only `tk`) is
hashed unchanged, and the `user` field is still derived from the raw string. Without a string
`metadata.user_id`, and when system content is present, the key falls back to a hash of the
resolved model, system prompt and full tool schemas: a cohort key shared by requests with the same
values, not a session key.

**Token math:** Anthropic output subtracts `cached_tokens` and `cache_write_tokens` from
`input_tokens`, exposing them as `cache_read_input_tokens` and `cache_creation_input_tokens`.
Request logs map those back to inclusive `inputTokens`, with reads in both `cachedInputTokens` and
`cacheReadInputTokens`, writes in `cacheCreationInputTokens`. The Usage page reports cache hits
and cache creation separately.

**count_tokens:** routed models use an approximation (serialized system + messages + tools).
Native Anthropic models with an `sk-ant-` credential pass the request through to the real
Anthropic `/v1/messages/count_tokens` endpoint.

## Debug capture

`ocx debug claude on|off|status|reset`, `OCX_CLAUDE_DEBUG=1`, or `PUT /api/debug {"claude": true}`
controls inbound capture. `GET /api/claude/inbound-debug` returns `{enabled, entries}` (newest
first, ring of 20).

Each entry records: `at`, `endpoint`, `model`, `resolvedModel`, `stream`, `maxTokens`,
`thinkingType`, `thinkingBudgetTokens`, `outputConfigEffort`, `metadataKeys`,
`hasMetadataUserId`, `hasSystem`, raw `anthropicBeta`, and eight-character HMAC equality tags for
user id / system. **No prompt text, raw object, or stable cross-run hash is stored.** Disabling
Claude debug immediately clears the ring.

## GUI (Claude page)

Open **Connect → Claude** for the one-page Claude Code settings. The page shows these controls
and sections in order:

1. **Claude Code CLI first-party** switch
2. **Get started** with `ocx claude` and the manual environment block
3. **General** with compatibility, agent instructions, Fast Mode, and context controls
4. **Background helper model** selector
5. **Model interception** editor
6. **Available models**, the live preview of Claude Code's `/model` picker aliases
7. **Claude connection** switch, also available on the Claude card in the Connect overview

The sticky Save bar shows **No changes** when the saved settings match the page, or
**Unsaved changes** after you edit them. **Revert** discards unsaved edits; **Save** commits the
editable settings. The **Claude connection** and **Claude Code CLI first-party** switches apply
immediately. **Save** never changes either switch.

**Claude Desktop** is a separate tab under **Connect**. Its **Connection mode** selector offers
gateway (default) or first-party, with the running proxy port in first-party mode. Only
**Save & apply** switches modes; **Save** alone stores the gateway profile lanes for a later
gateway apply and leaves the current mode as is.

A model whose route is no longer in the catalog stays in the profile and shows **Unavailable**,
because a provider that is only briefly offline reads the same way. **Remove unavailable (N)** above
the model list, or **Remove** in an unavailable row of the Advanced lanes, drops those assignments
and their aliases from the page. A family whose default was removed falls to its first available
model; when none is left, the family's other unavailable models are removed with it, because a
family's default must be available, and the row says so before you click. Nothing changes until **Save** (or **Save & apply** to rewrite Claude Desktop's list), and
nothing is ever removed automatically.

`GET /api/claude-code` returns effective defaults, config, context-window registry, effective env,
available route ids, aliases, and port. `PUT /api/claude-code` is partial and preserves omitted
fields; `null` resets context/blocklist/compact-window values.

## Troubleshooting

**Claude Code says Anthropic requires account verification** — Open the
[Anthropic Verification Portal](https://portal.anthropic.com/verify) and sign in to the affected account.
OpenCodex keeps the HTTP 403 and records `account_verification_required` in its request logs for this notice.

**A Claude Code response looks stuck** — Open the request in the dashboard Logs and check **Client delivery** (#9692). Active translated requests appear under **Active requests**; open one for **Live request** details, which poll the authenticated logs read until completion. `stream` shows what Claude Code asked for (`true`, `false`, `omitted` or `unknown`). **Collected JSON** means OpenCodex returns the whole answer at the end, so no progress before completion is expected. A collected answer sent to a streaming client in one piece shows as a single SSE event stream, where buffering is also expected. On an **SSE stream**, the text delta count and the first and last text times (from the request start) show when OpenCodex queued visible text for Claude Code; heartbeats, thinking and tool input are not counted. These are counters and times only. They describe what the proxy queued, not what Claude Code displayed. **Upstream generation** separately shows estimated generated output bytes and rate, plus the last upstream output age; these include reasoning and tool input and are not token counts. Absent live measurements read **Not measured**, while 0 is an observed zero. Requests recorded before this field say **Not recorded for this request**. Native Anthropic passthrough, managed native Messages routes and the direct Antigravity lane record only the `stream` value, so their delivery shows as not measured.

### Windows Desktop apply reports `client_lifecycle_lock_failed`

Update OpenCodex if Desktop apply stalls while many old lock files are present. Lifecycle acquisition
now verifies an already-private runtime directory before repeating its permission changes. It still
refuses apply when required permission hardening fails. Keep the existing runtime lock files in place;
removing them while clients are running can break coordination between processes.

**Claude Code says "Did 0 searches"** — Current builds translate completed Responses
`web_search_call` items into paired Anthropic `server_tool_use` and `web_search_tool_result` blocks,
including `usage.server_tool_use.web_search_requests`. Update opencodex if an older build completed
the search but Claude Code still counted zero.

**A sidecar does not activate** — For `backend: "openai"`, confirm you are logged into ChatGPT and
have an enabled `authMode: "forward"` provider. For `backend: "anthropic"`, confirm the active stored
Anthropic OAuth account is not marked `needsReauth`. An explicit Anthropic selection without that
credential intentionally fails closed.

**"claude.ai connectors are disabled"** — An `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` is set
in your shell. `ocx claude` deliberately does NOT set `ANTHROPIC_API_KEY`; if you have it exported,
unset it. `ocx claude` injects `ANTHROPIC_BASE_URL`, discovery, auto-context, and configured model slots — but never `ANTHROPIC_API_KEY`.

**Models not showing in /model picker** — Verify `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1` is
set (automatic with `ocx claude`). If you intend to use the gateway, first turn on Messages on the API page
(`apiSurfaces.messages.enabled`) and make sure Claude routing is enabled (`claudeCode.enabled` is not `false`).
For model listing, an explicit Messages setting takes precedence. If unset, the legacy fallback enables listing unless `claudeCode.enabled` is `false`. `claudeCode.enabled` independently controls routing.
Then run `ocx claude` to refresh the gateway model cache at `~/.claude/cache/gateway-models.json`.

**Stale environment after port change** — If the proxy port changed, old shells may have a stale
`ANTHROPIC_BASE_URL`. Open a new terminal, or re-run `ocx claude`.

**200k context ceiling despite big model** — Select the `[1m]` variant in the picker, or enable
auto-context (on by default). If the picker shows no `[1m]` row, the model's effective catalog context
window may be below the fixed 829,800-token floor. If `ocx claude` reports a timeout loading model
context information, it skips automatic `[1m]` marking for that launch. The warning does not mean
that the provider reduced the model's context limit.

**High token count from skill loads** — The bundled `claude-api` skill (~136k tokens) auto-loads
on Claude model mentions. This is normal for native passthrough; on routed models, opencodex stubs
it by default (`blockedSkills: ["claude-api"]`).

**MCP tool schemas fill the context on turn one** — Whether Claude Code defers MCP tools behind a
gateway depends on its version. From v2.1.304, tool search is on by default when
`ANTHROPIC_BASE_URL` points to a gateway, which includes every `ocx claude` session, so MCP tools
are deferred and loaded through `ToolSearch`. Earlier versions turn deferral off behind a gateway
and inline every tool schema before you type anything. On those versions, re-enable it with:

```json
{ "claudeCode": { "toolSearch": true } }
```

`ocx claude` injects `ENABLE_TOOL_SEARCH` only when `claudeCode.toolSearch` is set to an enabling
value; with the setting unset, the client's own default applies. `toolSearch: false` injects nothing,
so it does not turn tool search off. On a translated Chat route (DeepSeek, GLM and
similar providers), each `ToolSearch` load changes the tool list and the system message, so the
next request re-reads most of the conversation instead of hitting the provider's prompt cache
([#7963](https://github.com/lidge-jun/opencodex/issues/7963)). To trade first-turn context for a
stable cache prefix there, export `ENABLE_TOOL_SEARCH=false` before running `ocx claude`; a value
you export yourself always wins. To keep tool search on and the prefix stable instead, opt a
verified direct Chat route into [`claudeCode.chatToolDispatchModels`](#chat-routes).

**Native Anthropic passthrough** preserves Anthropic's server-side
tool search: the client still sends deferred definitions, and Anthropic keeps them out of the
model context until discovery. The default translated path does not implement that server tool;
it drops the typed search declaration and ordinarily sends function schemas eagerly, which can
make the client's context accounting undercount the provider's input.

There is a separate, narrow exception for **client-executed `ToolSearch`** on a verified Responses
destination selected by [`claudeCode.appendOnlyToolLoadingModels`](#preserve-cache-prefixes-when-client-tools-load),
or on a verified Chat destination selected by [`claudeCode.chatToolDispatchModels`](#chat-routes).
For that final physical route, the opt-in keeps unused deferred definitions out of the initial
catalog and adds current definitions at successful structured discovery results. Client-side
search must already work and an eager `ToolSearch` function must be declared. The launcher
`toolSearch` setting can enable client discovery where the client supports it, but does not by
itself activate the opt-in or provide server-side search. Verify this client-and-gateway combination
before enabling it; leave it off on other third-party routes. Compatibility-enforcement admission
is unchanged and can still reject unsupported deferral requests. Neither setting guarantees
cache hits or full native-tool-search parity.

Accepted values follow Claude Code's own parser: `true`, `"auto"`, `"auto:N"` (N at least 100)
and `"force"`. A value you export yourself always wins over the injected one.

**Subagent dispatches to wrong model** — Roster agents (`ocx-*`) use `<!-- ocx-route: ... -->`
directives, not the Agent tool's `model` argument. Make sure the directive matches the intended
route. Pass `"haiku"` as the model placeholder.

Set `claudeCode.stabilizePromptCache` to `true` in `config.json` to peel supported trailing Claude harness notices from system instructions on translated routes. Recognized `<total_tokens>N tokens left</total_tokens>` footers are dropped, including repeated footers. TaskCreate reminders still move to a trailing user message; if only token footers were peeled, no input message is added. The default is `false`. Enable it only when this role change is appropriate for your clients. It preserves fenced examples and unmatched text; native Anthropic passthrough is unchanged. The metadata-less prompt-cache key then follows stabilized instructions. This does not create conversation identity or guarantee upstream cache hits.

Set `claudeCode.compactGuidance` to `true` in `config.json` to ask for a concise Claude Code `/compact` summary on translated routes, such as native GPT models (#9691). When the final user message is Claude Code's complete compact prompt, OpenCodex adds one paragraph that targets about 3,000 to 5,000 tokens. The paragraph also says to keep pending tasks, the current work and the next step. It goes before any `/compact <instructions>` you typed, and your instructions win if they ask for a different length or detail. Output is never cut off, ordinary messages are unchanged, and native Anthropic passthrough and native Messages routes never see it. The default is `false`. A message that is a verbatim copy of the whole compact prompt is treated as a compact.

On every translated Chat route, timeline reminders keep their position in the
conversation, after any pending tool results. This prevents a newly appended
reminder from rewriting the leading system prompt, and stops a mid-conversation
instruction from arriving ahead of the turns it was written to follow. The role
that slot carries is decided separately: a reminder is sent as `system` unless
the provider records `foldDeveloperRoleToSystem: false`, which states that the
upstream accepts the `developer` role and forwards it in the same position. An
upstream that does not accept it answers `400 role 'developer' is not allowed`
and the turn never starts, so an unrecorded destination folds. This applies with or without
`stabilizePromptCache`, and native Anthropic passthrough is unchanged. Cache
reuse still requires stable session identity and upstream cache availability.
Changes to earlier instructions or tools, and conversation compaction, can still
affect cache hits; preserving reminder order alone does not guarantee reuse.

### Preserve cache prefixes when client tools load

For a **direct Responses route verified to accept `additional_tools`**, an opt-in can preserve
client ToolSearch loading history instead of adding each discovered function to the initial
catalog:

```json
{
  "claudeCode": {
    "appendOnlyToolLoadingModels": ["my-gateway/gpt-example"]
  }
}
```

Selectors match resolved `provider/model` names, not picker aliases. A single trailing wildcard
such as `my-gateway/gpt-*` selects a verified model family; a global `*` is not accepted. The
list defaults to off, with a maximum of 128 entries of 512 characters each. Only a request whose
final physical route is a direct Responses provider gets the outbound rewrite. The destination
is checked again when the adapter is bound after a late subagent fallback or replacement; selecting
the original route does not authorize a different fallback. The request's original catalog remains
available to other attempts. A combo or policy request keeps the original catalog even when
selected, because its fallbacks may not keep the chronological placement.

OpenCode Go's Responses endpoint and the official xAI Responses hosts keep the
original complete tool catalog even when selected. These destinations flatten or reject
`additional_tools`, so they cannot preserve this chronological loading prefix. Keep this opt-in
off for any other gateway that promotes discoveries to top-level `tools`.

The optimization needs a string `metadata.user_id` and an eager declared `ToolSearch` function.
Unused deferred definitions stay out of the initial catalog before discovery as well as after it;
a successful structured ToolSearch result adds their currently declared definitions at that position.
It never grants tools from reference text or restores revoked definitions. Tools used before
being discovered and explicitly forced undiscovered tools remain in the initial catalog. Schemas, strictness and call/result pairing are
preserved. Missing metadata, absent/empty configuration, and native Anthropic passthrough keep
existing behavior. Malformed configuration is rejected on write; load recovery disables only
this optional setting rather than discarding providers.

This is not server-side deferred-tool-search support and does not change compatibility-enforcement
admission or turn on tool search in the client. It applies when the client already discovers tools.
It does not guarantee cache hits: schema changes, revocations, model switches, compaction and
upstream cache availability can still require a new prefix.

A Responses provider that accepts `additional_tools` but silently drops it is not verified for this
opt-in: the loaded definition never reaches the model. DeepSeek's official Responses API behaved this
way when measured on 2026-10-31. Use the Chat-route opt-in below for DeepSeek instead.

#### Chat routes

A Chat Completions route has no equivalent of `additional_tools`. On a translated Chat route, each
client ToolSearch load changes the tool catalog and the tool-name list in the system message, so the
next request misses the provider's prompt cache for the whole conversation. You can turn tool search
off with `ENABLE_TOOL_SEARCH=false` (see [MCP tool schemas fill the context](#troubleshooting)), or
keep it on and use a separate opt-in that keeps both stable for **direct Chat routes verified with
the models you use**:

```json
{
  "claudeCode": {
    "chatToolDispatchModels": ["deepseek/deepseek-flash"]
  }
}
```

Selectors, limits, the metadata and eager `ToolSearch` prerequisites, and the combo, policy and
late-fallback rules are the same as for `appendOnlyToolLoadingModels`, applied to a final physical
route that is a direct `openai-chat` provider. On a selected route:

- From the first request, the catalog carries one extra function, `use_loaded_tool`, and leaves
  unused deferred tools out. Loading a tool changes neither the catalog nor the system message.
- A discovered tool's name, description and parameter schema are appended as text to the ToolSearch
  result that loaded it. The model calls the tool through `use_loaded_tool` with
  `{"name": ..., "arguments": {...}}`, and earlier calls are replayed in that same shape.
- opencodex rewrites every well-formed `use_loaded_tool` call to the tool it names before Claude
  Code sees it, so Claude Code receives real tool names. A declared tool runs exactly as if the model
  had called it directly, and a name Claude Code does not know is reported as an unknown tool under
  that name. A malformed wrapper call, or one with extra keys, reaches Claude Code unchanged and fails
  as an unknown tool.

Limitations: the definitions are text, so provider-side strict schema enforcement does not apply to
them and an invalid argument costs a turn; the instruction sits inside a tool result, which some
models may not follow, so verify each model before selecting it. A request that forces a hidden tool,
restricts the allowed tools, or has an ambiguous history is sent unchanged. If a model calls a
deferred tool that ToolSearch has not loaded, directly or through `use_loaded_tool`, that tool
returns to the catalog and the cached prefix is lost once. Absent, empty or unlisted configuration
sends exactly the same request bytes as before. This does not guarantee cache hits either. Claude
Code receives a wrapper call's arguments when the call completes; that is how every tool call on a
translated Chat route arrives, so the option changes nothing there.

An `allowed_callers` list other than exactly `["direct"]` on any tool preserves the original
catalog, and the Chat route rejects the request before sending it upstream because it cannot
carry that restriction. Tools with no caller list or only `["direct"]` remain eligible.

#### Claude models behind a gateway that also serves GPT

`appendOnlyToolLoadingModels` cannot fix Claude models that are routed through a Responses
gateway. Such a gateway can lift `additional_tools` back into Claude's initial `tools` array, and
Claude caches tools before the system prompt, so the request that loads a tool still misses. For a
key-authenticated gateway that also serves Anthropic Messages, send Claude models natively and keep
the other models on Responses with `modelAdapters`:

```json
{
  "protocols": { "rollout": { "managedMessagesNative": true } },
  "providers": {
    "my-gateway": {
      "adapter": "anthropic",
      "modelAdapters": { "gpt-example": "openai-responses" }
    }
  }
}
```

List every non-Claude model the provider serves in `modelAdapters`; an unlisted one would be sent
as Messages. Native Messages keep Claude Code's deferred tool definitions and `tool_reference`
results in place, so loading a tool adds to the cached prefix rather than replacing it.
`claudeCode.stabilizePromptCache` does not apply on that path and is not needed there; it still
helps any Claude request that stays on the bridge. Combos, policies, pinned efforts, synthetic
rows, the web-search sidecar and vision preprocessing keep requests on the bridge, as listed under
[rollout switches](/guides/protocol-paths/#rollout-switches). Third-party compatible providers do
not receive caller `anthropic-beta` values, so the gateway must accept these requests without them.

### Intercept token recovery

The running authenticated proxy validates the current token for each new CONNECT request.
An explicit first-party apply recreates a missing token and refreshes the owned settings without
requiring a proxy restart; existing tunnels are not revoked. Invalid, linked, oversized or
non-token files are refused rather than overwritten. Inspect such an entry before removing only
the confirmed obsolete token file and applying first-party mode again; never delete its link target.

### First-party picker context markers

The Desktop Code-tab picker adds `[1m]` to routed models whose effective catalog context window is at least one million tokens or at least the 829,800-token default compaction threshold (for example a native GPT-6 model opted into its 872k window), so Claude uses its 1M accounting instead of the smaller custom-model fallback. Claude models on an Anthropic route still need a genuine 1M. Labels, profile order, and provider routes stay unchanged. Unknown and shorter windows remain unmarked. The picker cannot guarantee that a Desktop or remote runner receives the matching compaction environment, so a long-window model that outgrows its real window gets a `prompt is too long` error, which Claude Code answers by compacting. Desktop 3P `supports1m`/`prefer1m` and generated subagents follow the same rule. The paired auto-context setup for `ocx claude` is unchanged. An existing conversation keeps its saved selector until you select the model again from the refreshed picker.

### Forced Claude Code subagent model

The Subagents page offers **Force all subagents onto one model**, off by default. Select an exposed roster-style id, such as `combo/tev-auto`, then enable the switch. The roster is offered first; unavailable saved roster entries cannot be force targets.

`ocx agent subagents force combo/tev-auto` sets `claudeCode.subagentModelForce`; `ocx agent subagents force -` clears it. `ocx agent status` reports the setting. `GET /api/subagent-models` returns `force`, `forceAvailable`, and `forceStatus`; `PUT` accepts `{ "force": "combo/tev-auto" }` or `{ "force": null }` without changing the roster. Omitting `force` leaves it unchanged. Invalid or unexposed targets are rejected on write; stale targets are reported and skipped at launch.

This takes effect on the **next routed `ocx claude` launch**, injecting `CLAUDE_CODE_SUBAGENT_MODEL` as an explicit proxy alias (with `[1m]` when the effective catalog window reaches the fixed 829,800-token floor, and only for a genuine 1M window on Anthropic Claude models and bare `claude-*` selectors; native Claude targets use a reversible native alias) and `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`. Each nonempty shell-exported variable independently wins. Native launches inject neither variable; plain `claude` is not affected. No plugin files or `settings.json` are modified by this setting.

Claude Code **2.1.257 or newer** is required for FORCE. Plugin and built-in agents (including Explore/Plan) and per-call model arguments are overridden. Forks and subagent skills with `model: inherit` keep the main conversation model. The main loop and Haiku/small-fast sidecars are unaffected. Existing roster files remain available.

The dashboard warns about old or unknown CLI versions, unavailable targets, and either variable already present in `settings.json` → `env` (which overrides launch env). Detection is read-only and server-local: it cannot inspect another launch shell, another machine, or project-local settings. An unknown result is not proof of force support.

Explicit gateway selectors on a generated agent request take precedence over its legacy `ocx-route` fallback, even if the saved force setting changes after launch. For shell or settings overrides of generated roster agents, use an explicit gateway alias; bare Claude ids retain the older-client fallback behavior. Native aliases restore their bare model before the existing credential and model-map checks. Connected launches validate force targets against a fresh authenticated gateway catalog; failed discovery skips automatic force injection, and cached context windows alone never prove availability.
