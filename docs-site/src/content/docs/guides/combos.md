---
title: "Combos: failover and load balancing"
description: Route one virtual model to several providers for failover or weighted load balancing.
---

A **combo** is one virtual model that fronts an ordered list of real provider/model targets. Your
client requests `combo/<id>`; opencodex chooses a target, rewrites the request to that concrete
`provider/model`, and can try another target when the first one has a retryable failure.

This is useful when you want either:

- **Failover:** prefer one model, but keep backups ready.
- **Load balancing:** spread successful requests across models or providers in weighted batches.

Combos sit in front of normal provider routing. Read [Model Routing](/guides/model-routing/) first
if `provider/model` selectors are new to you.

## Show which model answered

In **Models → Combos**, turn on **Show the model that answered**. It starts off.
One switch covers existing and new combos, routing profiles, and model redirects.
A completed Codex answer can end with `Combo · GPT-6.2 Sol · Routed effort Low`.
The model comes from the final successful attempt, including after failover.
A routed effort describes the routing request. A sent value is marked unconfirmed.
If the effort is unknown, the label says so.

Enabling uses the current dashboard language. Changing it explicitly sets the language
for new labels across this hub. Opening a different browser leaves that choice in place.
The switch shows the active language and offers to apply your language if they differ.
Model names and effort codes stay unchanged.

The label is part of the text, so copies and history keep it. Disabling leaves earlier
answers alone. Recognized final assistant labels are removed on supported history replay.
An identical hand-written ending can match too. This works on the local loopback
Responses HTTP path (streamed or collected). A successful WebSocket connection,
a fixed model selection, tool calls, structured output, cancellation or an ambiguous
result gets no label.

## Advanced routing in the dashboard

Open **Models → Combos**, select or create a combo, and expand **Advanced routing** under
**Config**. **Reset all advanced routing settings** clears the overrides in this section.
Save the combo to apply your changes.

- The catalog shows shared capabilities and the smallest context window by default.
  To advertise the largest window, choose **Supported by any target (union)** and **Largest window**.
  [Union capabilities](#union-capabilities-capabilitypolicy) also affect which targets can serve a request.
- To allow one retry pass when every eligible target is cooling down, turn on the retry switch.
  Leave the interval blank for 300,000 ms or enter a whole number from 1,000 to 86,400,000 ms.
  Turn the switch off to clear the override.
- With **JEV**, choose whether JEV decides reasoning effort or uses the client and combo settings.
  You can require confirmed subscription exhaustion before paid API targets become eligible.
  Paid-call consent still applies separately.
- To share advisory quota levels with JEV, enable quota signals. Thresholds are percentages
  used, in increasing order from 0 to 100. **Reset thresholds** removes the optional moderate
  level and restores the limited and nearly exhausted thresholds to 70% and 90%.

## Fallback when quota runs out

In **Models → Combos**, choose **OpenAI first** or **Claude first** when both subscription and API
providers are available. Each preset starts with the selected subscription and its API key, then
adds the other subscription and its API key. Drag a target by its handle or use its arrow buttons
to reorder it. The **Fallback preview** identifies the first blocked step and shows the steps
beyond it. The paid-call switch sits below the preview status and starts off for both presets.
Use **Subscriptions only** when creating a preset to remove both API targets.
Send requests to the saved `combo/openai-first` or `combo/claude-first` to use the route.

**Switch only when quota runs out** (`quotaOnlyFallback`) follows the declared order after confirmed
quota or billing exhaustion. When the attempted target fails with a temporary limit, an
unknown quota state, an invalid credential or an incompatible request, the chain stops there. A target
without a quota reading is still tried in declared order. Scoped fallback rules, account rotation, send limits and paid-call consent
continue to apply. A target backed by several API keys advances once every enabled key reports a
spent quota or credit. One exception applies to a matching OpenRouter 402 budget refusal
(weight_exceeds_budget, or its maximum-cost wording on a 402). That refusal prices this single
request above the remaining balance, so a quota-only combo advances for this request only and
records no target or provider cooldown, including from a multi-key pool. A bare 402 and every
other exhaustion keep the ordinary spent-proof rules. In quota-only mode, every destination
outside a recognized subscription or an
explicit local loopback route requires consent. The policy covers custom API keys, unknown billing,
and redirects. An unauthorized step stops with `combo_metered_consent_required`. The client may
have its own admission key settings. A tool continuation with an unavailable or unrecognized serving
target stops with `409 combo_tool_target_unavailable`. Reaching a model's output ceiling leaves it
available for the next turn.

**Keep the same model on fallback** (`preserveFallbackModel`) requires the same resolved model ID
across a hop, including between providers. A model change returns `409 combo_model_change_refused`.
Leave the setting off for a route that changes model families.

```bash
ocx combo set openai-first --quota-only-fallback on
ocx combo set exact-model --preserve-fallback-model on
```

## Metered fallback consent

Mark a pay-per-use combo target with `"metered": true` when it follows subscription targets. Omitted or false consent denies metered dispatch. Choose consent for your deployment:

- **Local Claude Code or Codex:** on a loopback-only proxy, set `"allowMeteredTargets": true` on the combo, or run `ocx combo set <id> --allow-metered-targets on`. This explicitly permits local callers to use its marked targets. The default is false; `off` clears consent. Loopback authentication does not read API keys.
- **Network or linked callers:** the caller's configured `apiKeys[]` entry must have `"allowMeteredComboTargets": true`. A proxy with a non-loopback listener ignores the combo flag, including on its secondary loopback listener. Linked callers also retain their configured-key consent requirement when the primary listener is loopback. The environment token never qualifies.

Request headers cannot grant consent. Model/provider scopes still apply. This covers initial selection, failover and recovery across combo strategies, compaction, Messages, Chat Completions and WebSocket requests, and a subagent model fallback naming a combo alias. Outside quota-only mode, a collapsed fallback tries a usable unmetered target before refusing. A collapsed quota-only Combo stops at the first paid target without consent with `combo_metered_consent_required`. Outside quota-only mode, only the operator's `metered` flag makes a target need consent. In quota-only mode, an unmarked target also needs consent when its destination is outside a recognized subscription or an explicit local loopback route.

A request rechecks consent and its key's model scope immediately before each paid send: the JEV
decision call and every target attempt, including failover, retries and pinned sends. Revoking
consent or narrowing a key's scope therefore stops sends the request has not made yet. A target that
no longer qualifies is skipped and another eligible target may serve the request; when none remains,
the request ends with the usual `combo_unavailable` or scope refusal. A quota-only Combo does not
skip a target that lost consent. It returns `403 combo_metered_consent_required`, and so does a
quota-only tool continuation whose pinned target lost consent. Other combo edits, such as
capabilities, the Vision Sidecar, protocol settings or the target list, apply from the next request.
A request already in progress keeps the settings it started with. A pinned quota-only tool continuation
still rechecks its target's Combo membership and route before it sends.

For example, a failover chain can target Anthropic OAuth, then Cursor, then `{ "provider": "anthropic-apikey", "model": "claude-opus-5-5", "metered": true }`. In an ordinary failover Combo without consent, exhaustion returns the last unmetered error, with exceptions for [confirmed context overflow](#context-window-refusals) and quota refusals: an earlier 429 or 402 quota refusal from a dispatched target takes precedence over a later 400, 401 or 403. A quota-only Combo that reaches a paid target without consent returns `403 combo_metered_consent_required` instead. If the subscription target returns 429 and Cursor then refuses with 401 or 403, the caller receives the subscription's 429, because the spent subscription explains the failure and Cursor's credential refusal does not. Dashboard saves retain omitted target metering and combo consent; explicitly setting either to false clears it. Edit consent and target metering in the current dashboard, config file or API. The combo flag is also available through the CLI.

## 60-second quickstart

This example creates `combo/main` with Anthropic first and OpenAI second. Both providers must
already exist and be enabled.

```bash
ocx combo set main --targets anthropic/claude-opus-4-8,openai/gpt-5.6-sol
```

The default strategy is failover, so a normal request goes to
`anthropic/claude-opus-4-8`. If that attempt has a retryable failure, opencodex can hop to
`openai/gpt-5.6-sol`.

Use the virtual model anywhere you would normally provide a model id:

```json
{
  "model": "combo/main",
  "input": "Explain why the sky looks blue."
}
```

Confirm the saved definition:

```bash
ocx combo show main
```

:::tip
Start with failover and equal weights. Switch to round-robin only when you intentionally want to
distribute traffic, and add weights only when equal distribution is not appropriate.
:::

## How combo names work

The combo id in `ocx combo set <id>` must start with a letter or number. It may then contain
letters, numbers, `.`, `_`, or `-`, up to 64 characters total. Its canonical model id is always
`combo/<id>`; for example, id `main` becomes `combo/main`.

The `combo/` namespace is reserved while combos are configured. A provider named `combo` cannot
occupy it, and a combo id cannot duplicate a configured provider name.

An optional alias gives the combo a different public model name. An alias:

- uses the same characters as an id;
- may be bare, such as `daily-fast`, or contain one `/`, such as `team/daily-fast`;
- cannot be `combo` or start with `combo/`;
- cannot duplicate another combo alias; and
- cannot normally be a bare native OpenAI-family name beginning with `gpt-`, `o1-`, `o3-`, `o4-`,
  or `codex-`. The explicit Desktop compatibility mode below is the only exception.

Even when an alias is set, the canonical `combo/<id>` form still resolves. Canonical lookup runs
before alias matching, so an alias cannot take over another combo's canonical id.

:::note
Aliases change the public name clients request; they do not change the combo's stored id or the
concrete provider/model selectors behind it.
:::

## Codex account namespace targets

A target's `provider` may name a configured `codexAccountNamespaces` selector instead of a
physical provider key. OpenCodex resolves it through the same account owner as a direct
`<selector>/<model>` route: the target uses the canonical `openai` provider with only the mapped
stored Codex account and sends the bare native model id upstream. Only bare native OpenAI-family
model ids are valid, and the canonical `openai` forward provider must be configured and enabled. Validation rejects namespace targets when `openai` is configured as an API-key provider or another noncanonical destination.

```json
{
  "combos": {
    "two-accounts": {
      "strategy": "failover",
      "targets": [
        { "provider": "team-a", "model": "gpt-5.6-sol" },
        { "provider": "team-b", "model": "gpt-5.6-sol" }
      ]
    }
  }
}
```

The same target shape works with the CLI `--targets-file`, the management API and `config.json`.
Two selectors can address the same model on different accounts; duplicate validation separates
different bindings while repeated ordinary `provider/model` targets stay duplicates. A binding
whose account is missing, removed, paused, spent, cooling, reauthenticating or otherwise unusable
is treated as unavailable and fails over only to another combo target, never to the default
account or another account inside the same target. The resolved account stays pinned through
dispatch. Changing a namespace mapping applies to the next request. Removing the selector from
saved configuration fails combo validation and the loader drops that combo, as with any
unconfigured target provider. Physical-provider targets keep their existing behavior.

## Compaction after switching combos

When a client compacts using a bare model name after switching combos, opencodex can recall the
combo that most recently completed successfully on that conversation lane. The model must match
the completed response, and the combo and its target must still exist in the current configuration.
The request then follows normal combo selection and failover.

Explicit provider/combo selectors and configured combo aliases take precedence over this recall.
Failed, incomplete, or cancelled responses do not replace the last successful selection. Recall is
process-local and bounded to 256 conversations for 30 minutes, and to 1 KiB per remembered model
name and 64 KiB in total; expired entries are also cleaned up in the background. A response whose
model name is too large to retain leaves the previous selection untouched rather than clearing it.
Recall does not store account credentials.
Without usable conversation identity or valid remembered state, normal compaction routing applies.
A restart clears the remembered state.

## Codex Desktop native-allowlist compatibility

Some Codex Desktop releases apply a remote native-only `available_models` allowlist after the
app-server has already loaded `model_catalog_json`. Normal routed ids such as
`Nova1/codex-gpt-5.6-sol` are then usable by the CLI but absent from the Desktop picker. This is the
upstream [Codex Desktop bug](https://github.com/openai/codex/issues/19694) tracked by
[opencodex #241](https://github.com/lidge-jun/opencodex/issues/241).

When you control an equivalent routed target, a combo can explicitly take over one native slug:

```bash
ocx combo set nova-sol \
  --targets Nova1/codex/gpt-5.6-sol \
  --alias gpt-5.6-sol \
  --native-alias \
  --display-name 'Nova1 - codex-gpt-5.6-sol'
```

This mode is deliberately opt-in and requires both `--native-alias` and a non-empty display label.
The alias must be one of the native model ids supported by this opencodex release; a native-family
prefix alone is not accepted because removal must be able to restore authoritative metadata.
When the routed target's discovery response supplies only a model id, the compatibility row fills
missing context, modality, and reasoning metadata from the native id it replaces. Explicit target
limits still win, so this fallback never raises a context cap or overrides declared capabilities.
It changes exact routing precedence: requests for `gpt-5.6-sol` resolve to `combo/nova-sol` before
the canonical OpenAI native-family route. The catalog contains one bare row with the configured
display label, not duplicate native and combo rows. Only the bare `gpt-5.6-sol` slug is captured.
Account-qualified rows such as `main/gpt-5.6-sol` and provider-qualified rows such as
`openai-apikey/gpt-5.6-sol` remain distinct OpenAI routes; the provider-qualified API-key route
never falls through to the native alias.

Visibility keys stay unambiguous:

- `combo/nova-sol` hides the compatibility combo from discovery.
- The bare `gpt-5.6-sol` entry in `disabledModels` continues to mean the dormant native OpenAI row;
  it does not hide the combo that currently owns that public slug.
- While at least one native alias is configured, disabled bare native rows are omitted from the
  effective Codex catalog instead of retained as `visibility: "hide"`. This prevents Desktop's
  allowlist from resurrecting rows it should not show. The Models page still lists unshadowed native
  switches, and re-enabling one restores its preserved or current native metadata.

:::caution
A native alias intentionally takes over a first-party-looking model id. Use it only when the target
is operationally equivalent and label the picker row honestly. Removing the combo restores normal
native routing and catalog identity on the next sync.
:::

## Fast and Ultrafast in Codex

With [Auto speed](/guides/codex-app-models/#auto-speed) enabled, a Combo that offers a speed
choice also offers Auto. The selected target and account stay the same. Auto respects the
target’s speed permissions and uses Standard until the selected account has enough
history for the model sent upstream. Direct and Combo requests to that model count together.

In the current dashboard, open **Models → Combos**, turn on **Set speeds per target**, and check
**Fast** or **Ultrafast** on each target where you want to allow those speeds. Leave both unchecked
for Standard. For example, you can allow Ultrafast on your subscription target and use Standard
on an API fallback.

Codex offers a speed when at least one target is allowed to use it and supports it. The Combo keeps
its routing strategy and uses Standard when the selected target has no permission for the
requested speed. A redirect to a different provider also uses Standard when target speeds are set.
Ultrafast requires either an `ultrafast → ultrafast` mapping on the routed provider or a supported
native Codex target with `ultraFastTier` enabled. The provider and account determine access.

Turn off **Set speeds per target** to restore automatic behavior. In that mode Codex offers
speeds shared by every target. The same rules apply to aliases and both capability policies.

In config, the management API, and the CLI's `--targets-file` input, set `speedTiers` on a target
to allow `"fast"`, `"ultrafast"`, or both. Once a target declares `speedTiers`, targets with an
empty or omitted list use Standard. Omit the field from every target to restore automatic behavior.

Leave OpenCodex's global Fast mode on **Auto** to use the speed selected in Codex. If Codex still
shows the old menu, refresh the catalog and restart Codex. JEV Combos offer speed choices only
in `jevEffortMode: "client"`.
[Provider setup and catalog refresh](/guides/codex-app-models/#selecting-ultra-fast-in-codex-desktop)

## Choose a strategy

### Failover: ordered primary and backups

For Responses requests that require a tool, Meta Responses targets are skipped before sending
because Meta does not support mandatory `tool_choice`. An eligible later target receives the
original choice, subject to its existing adapter compatibility rules. This includes hosted choices
such as `web_search`, `tool_search`, `computer_use` and `image_gen`, and MCP choices with a
nonempty `server_label` and an omitted, null or nonempty name, including inside required allowed-tools lists. Chat translation preserves a forced `tool_search` as the synthetic function choice. If every target is incompatible for this reason,
the combo reports the constraint. Chat targets that cannot preserve a mandatory selector, including models configured for auto-only tool choice, are also skipped before sending. Registered OpenAI API virtual models use the actual wire model's adapter and tool-choice policy for this decision. Malformed or unknown choices retain the provider's ordinary error path.

`failover` selects the first eligible target in configuration order. A target is eligible when its
provider exists, is enabled, is not cooling down, and can handle any special request constraint.
Weights and `stickyLimit` do not affect this strategy.

Given this order:

1. `anthropic/claude-opus-4-8`
2. `openai/gpt-5.6-sol`
3. `google/gemini-3-pro`

each request starts with Anthropic. A retryable Anthropic failure moves that request to OpenAI; a
retryable OpenAI failure can move it to Google. A terminal error stops immediately instead of
trying the remaining targets.

A provider's HTTP 400 response can still be target-specific. OpenRouter's opaque provider wrapper
(`Provider returned error` with numeric `code: 400`, no `type`, and `metadata.raw: "ERROR"`) is
treated as target-local and allows the combo to try the next target without cooling the failed one.
Typed uncoded 400s, known malformed `response_format` schema errors, and an envelope whose root
states its own terminal code remain terminal; a root that states a hop signal of its own
(`model_not_found`, `insufficient_quota`, `usage_limit_exceeded`, `free_rate_limited`,
`input_admission_refused` or `unsupported_input_modality`) adds no new verdict, and an empty
code is treated as no code. Recognized target incompatibilities described later in this guide
still advance.

A streamed error event that carries no status of its own but an integral numeric `code` between
400 and 599 is judged with that code as its HTTP status, so it gets the same decision and cooldown
as the matching HTTP response. Before output starts, a generic streamed 400, 409 or 422 therefore stops
the combo as it does over HTTP, a provider 413 advances to the next target, a 401, 402 or 403 cools the provider, and a recognized context
overflow still advances.

### Round-robin: smooth weighted batches

`round-robin` uses smooth weighted round-robin. A larger target weight gives that target a larger
share over time without sending all of its share as one long block. `stickyLimit` controls how many
successful requests stay on the selected target before the next weighted selection.

Create a 2:1 combo with batches of two successful requests:

```bash
ocx combo set balanced \
  --targets anthropic/claude-opus-4-8:2,openai/gpt-5.6-sol:1 \
  --strategy round-robin \
  --sticky 2
```

Calling the targets **A** (weight 2) and **B** (weight 1), the first six weighted selections are
`A, B, A, A, B, A`. Because `stickyLimit` is 2, each selection stays active for two successful
requests:

| Successful request | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Target | A | A | B | B | A | A | A | A | B | B | A | A |

The long-run share is still 2:1. A retryable failure ends the current sticky batch, cools that
target, and selects another eligible target for the same request.

:::caution
Weights are relative, not percentages. Weights `2,1` and `200,100` express the same ratio. Prefer
small values that communicate intent.
:::

### Random: weighted draw per request

`random` draws one eligible target per request, with odds proportional to `weight`. Every request
is an independent draw, so traffic spreads across targets without the deterministic pattern or
stickiness of round-robin. `stickyLimit` does not affect this strategy.

### Least-used: favor the target with fewest successes

`least-used` routes each request to the eligible target with the fewest successful requests
recorded by this opencodex process. Counts start at zero on restart, and ties keep configuration
order. Weights and `stickyLimit` do not affect this strategy.

### Reset-window: follow the soonest quota reset

`reset-window` routes each request to the eligible target whose cached provider quota snapshot
shows the soonest upcoming window reset (five-hour, weekly, monthly, or custom). This spends the
provider that refreshes first. Targets without fresh quota data, and ties, keep configuration
order. Weights and `stickyLimit` do not affect this strategy.

This ranking and provider exclusion before dispatch require fresh model-inference limits that apply to the current single API key as a whole. OAuth/current-account summaries, caller-forward routes, multiple keys, and snapshots with changed credentials or destinations are display-only for this early decision. The same applies when `Authorization`, `x-api-key`, or `x-goog-api-key` headers override credentials; search-only and MCP-only windows are excluded. If no eligible target has an applicable reset, configuration order wins. Account selection and retries still enforce their normal limits.

### Advisory quota signals for JEV

Quota evidence is separately opt-in **per JEV Combo**, for all three decision methods:

```bash
ocx combo set coding --decision-quota-signals on --json
ocx combo set coding --decision-quota-tiers '{"moderate":40}' --json
```

Only enable this on an existing `strategy: "jev"` Combo. `decisionQuotaSignals: true` adds
subscription quota tiers to the decision request, not a hard eligibility rule. The decision
backend is asked to prefer healthier quota among adequate options; it still chooses only from
configured eligible targets and effort allowlists. Unknown is not exhausted, and ordinary
fallback, cooldown, account selection and provider limits remain unchanged.

Defaults are `limited: 70` and `nearlyExhausted: 90`, inclusive percentages used. There is no
moderate tier unless you set it explicitly (for example, `moderate: 40`). Partial overrides merge
with those defaults, then all thresholds must be finite, within 0–100 and strictly ascending.

Auto speed and JEV share an in-memory snapshot of quota readings from existing collectors,
accepted response headers and account or credential updates. The snapshot stays active while
Auto speed is on or at least one JEV Combo enables `decisionQuotaSignals`, `jevSubscriptionFallback` or `jevQuotaPacing`. Each Combo uses
these readings only if its own switch is on. For example, a Combo can immediately use a fresh
Codex reading that Auto collected before you enabled the switch. If neither feature was active,
quota stays unknown until the next reading.

Reading advisory quota evidence never resolves
credentials, loads auth stores or quota files, reads a keychain, probes upstream, or starts a
refresher. Normal decision-backend credential resolution is unchanged. Cold, missing, stale (over
30 minutes), future, invalid or reset-expired evidence is unknown. Each account uses its worst valid
relevant five-hour, weekly, monthly or structurally model-scoped window. An enabled usable
Anthropic/Codex pool uses its healthiest account tier; unknown ties healthy. A pool is nearly
exhausted only if every usable account has known nearly-exhausted evidence. Reserve models
without separately attributable bars remain unknown. Active-account summaries, multiple-key
display reports, credits and API/Spark/USD meters are not quota evidence for this decision.
The separate Anthropic · Pool 2 (`anthropic2`) account pool is not a source of this evidence, so its targets stay unknown.

Antigravity contributes Gem/Cla five-hour and weekly buckets only after a fresh authenticated probe
for its sole active, usable OAuth account, and only to the `google-antigravity` provider that signs in
with that account. A renamed provider row reads unknown and never reuses that account's quota. Quota
follows the resolved native `gemini-*` or `claude-*` model, not its display alias. Account, credential, project or destination
changes withdraw the old observation. A display-only refresh can retain matching family counters
only with their original timestamps; per-model and Argon rows never become decision evidence.

:::caution[Additional decision data]
Opting in sends quota tiers, and available used percentage/window/reset delay, to your selected
decision backend, including hosted TypeSafe. No account ids, tokens or credential fingerprints
are sent or logged by this feature. Local decision records retain only bounded tier counts and
the selected tier. If quota would exceed the 64 KiB request cap, it is removed before retrying
serialization; an ordinary oversized decision still fails open.
:::

`--decision-quota-signals off` disables evidence while retaining configured tiers; `-` clears
the switch. `--decision-quota-tiers -` clears overrides, restoring defaults. API `null` clears;
API `false` disables the switch. Omitted fields survive JEV updates, target replacement and
rename, including saves through the existing editor. Switching away from JEV removes both
quota settings. See [Advanced routing in the dashboard](#advanced-routing-in-the-dashboard).

<a id="subscription-fallback-and-quota-pacing-for-jev"></a>

### Subscription fallback and quota pacing for JEV

Two independent JEV-only options are off by default:

```bash
ocx combo set jev-auto --jev-subscription-fallback on --jev-quota-pacing on --json
```

- `jevSubscriptionFallback` keeps paid API targets out of JEV choices until every usable account reachable through each matching enabled, unmetered subscription target in `combo.targets` is confirmed exhausted. Anthropic fallback-enabled routes can include reachable ordinary-pool siblings, while strict routes stay scoped to their routed accounts. A matching subscription pool outside `combo.targets`, such as an `anthropic2` target not listed in the combo, does not block fallback. Supported pairs are the canonical `openai` Codex pool with `openai-apikey`, and the `anthropic` OAuth pool with `anthropic-apikey`, for the same resolved model; `anthropic2` (Pool 2) also matches as an `anthropic` subscription peer when included as an enabled, unmetered target. Each matching peer is checked: an available `anthropic2` keeps paid fallback blocked when the primary pool is exhausted, and `anthropic2` uses its routing-refusal evidence rather than the primary pool snapshot. Missing or stale quota, transient failures, advisory scores and speed forecasts never unlock paid inference. Confirmed exhausted subscription targets are skipped, and after a reset restores quota they return to JEV. Existing paid-call consent, fallback policy and destination constraints still apply to the actual paid send.
- `jevQuotaPacing` chooses the fastest permitted speed predicted to last through every applicable reset, using the same local history and 5% default reserve as [Auto speed](/guides/codex-app-models/#auto-speed). A manual speed does not override it. Missing, stale or insufficient evidence, unsupported routes and metered API fallbacks stay at Standard. Native Chat and Messages routes also use Standard. The decision backend receives no account identifiers, usage history or forecasts. If you separately enable `decisionQuotaSignals`, it receives only advisory quota: tier, available usage percentage, window and reset delay.

Omitted fields survive unrelated JEV saves; `false` or API `null` clears a switch, and switching away from JEV removes both fields.

### Operator model profiles and cost tiers for JEV

Each JEV target can carry an optional `modelProfile` note (up to 512 characters; see
[Shared limits, state, and statistics](#shared-limits-state-and-statistics)). By default, a
target without a built-in profile is still described as capability unspecified. TypeSafe, System
One and model decisions receive a note as `state.operator_notes` evidence, while Decisions choice
descriptions append the raw note. Set `decisionTrustModelProfiles: true` on a JEV Combo to apply
the trusted profile contract by backend:

- TypeSafe and System One: the trimmed note fills that target's `instructions.model_profiles`
  entry when no built-in profile exists. Built-in profiles remain authoritative, so an operator
  note supplements rather than replaces them.
- Decisions endpoints: each choice description uses the resolved profile (the built-in profile,
  or the operator note when none exists) instead of the raw note.
- opencodex model: each option description includes the resolved profile only when the switch is
  enabled. If the expanded model payload or serialized invoker envelope (including optional
  reasoning overhead) exceeds 64 KiB, the backend retries from the original quota-bearing rows
  without trusted profile expansion so the model can still decide from bounded state notes and
  fitting quota guidance. The model receives the rebuilt request only if it fits within 64 KiB;
  otherwise JEV returns the invalid fail-open fallback without invoking the model.

The default and explicit `false` add no trusted-profile expansion; with cost tiers also omitted,
the decision payload is unchanged.

`targets[].costTier` is an optional operator-assigned relative resource-cost tier: `"low"`,
`"medium"`, or `"high"`. When present, it is added as `cost_tier` to structured criteria and as a
relative-cost clause to descriptive criteria, Decisions choice descriptions, and model-backend
option descriptions, with a short preference instruction when any target declares a tier. It gives
the existing "prefer lower resource use only among adequate options" objective a value to compare.
It never makes a target ineligible, changes fallback order, widens effort allowlists, or replaces
provider billing and quota policy. Omit it, with `decisionTrustModelProfiles` unset or false, and
the decision payload is unchanged. `null` clears a target tier through the API and CLI
`--targets-file` input.

```json
{
  "strategy": "jev",
  "decisionTrustModelProfiles": true,
  "targets": [
    { "provider": "qwen-cloud", "model": "deepseek-v4.1-flash-1214", "costTier": "low",
      "modelProfile": "Default for light turns: greetings, short factual answers, translations, short summaries." },
    { "provider": "qwen-cloud", "model": "qwen4-max", "costTier": "medium",
      "modelProfile": "Medium work: explanations, longer prose, routine app code." },
    { "provider": "anthropic", "model": "claude-opus-5-5", "costTier": "high",
      "modelProfile": "Architecture, design trade-offs, long-form writing." }
  ]
}
```

```bash
ocx combo set jev-auto --decision-trust-model-profiles on --json
```

Run that command on an existing JEV Combo. Both settings are JEV-only and opt-in.
`--decision-trust-model-profiles off` or API `false`
disables the profile switch; `-` or API `null` clears it. Omitted settings survive JEV updates,
target replacement and rename, and switching away from JEV removes the profile switch. Target
`costTier` metadata stays with the target. Both fields reach the selected decision backend with
each decision, so only put information there that may be disclosed to that backend; they cannot
expand the target allowlist or reasoning-effort limits. These fields count toward the 64 KiB
decision cap; trim notes or tiers if a large candidate set exceeds it and fails open. No new
editor controls are added for these two fields; configure them in the config file, management API,
or CLI.

### Session pin for JEV

A JEV Combo decides a target for every request, so consecutive turns of one conversation can move
between providers, and each move starts with a cold provider prompt cache. `sessionPin` is an
opt-in setting per JEV Combo, off by default, that keeps a client session on the target JEV chose
for it while the session stays active:

In the dashboard, open the JEV Combo editor's **Decision method** section and enable
**Keep a session on its decided target**, then set **Idle window (ms)** and save. The range is
60000–86400000 ms (1 minute–24 hours); newly enabled pins start at 60000 ms. Disable the checkbox
and save to turn pinning off. Invalid or empty enabled windows block saving; failed saves keep
your edits for retry. Older responses without this setting leave it omitted until you change it.

```bash
ocx combo set jev-auto --session-pin 20m --json
```

```json
{ "strategy": "jev", "sessionPin": { "ttlMs": 1200000 } }
```

The first request of a session is decided normally. Once the target JEV applied for it completes a
response, later requests of the same session reuse that target and effort without another decision
call. `ttlMs` (1 minute to 24 hours) is an idle window: every completed turn on the pinned target,
tool-call continuations included, starts it again, and a session that stays quiet longer is decided
afresh.

A session is identified by the client's own session headers (`thread-id`, `session_id` or
`session-id`, `x-codex-parent-thread-id`, or a promoted `x-session-id`) together with the API key
that admitted the request and the Combo. Requests without a session header are never pinned,
`prompt_cache_key` is never used as a session identity, and two API keys never share a pin.

JEV decides again, and the new decision replaces the pin, when:

- the pinned target is not offered for this request: disabled, removed from the Combo, cooling
  down after a 429 or another failure, out of cached quota, metered, or otherwise ineligible;
- the pinned effort is no longer offered for that target;
- `decisionQuotaSignals` is on and the target's quota evidence reads nearly exhausted;
- any send of a pinned session fails (that request still fails over as usual);
- the configuration has changed since the pin was written.

#### Deciding effort on every pinned turn

A pin keeps the effort of the first decision by default. A session that starts with a planning
request and continues with small edits then pays for that effort on every turn. Set
`effort: "per-turn"` to keep the pinned target, and its prompt cache, while JEV chooses the effort
again on every turn:

```bash
ocx combo set jev-auto --session-pin 20m --session-pin-effort per-turn --json
```

```json
{ "strategy": "jev", "sessionPin": { "ttlMs": 1200000, "effort": "per-turn" } }
```

When the pinned target offers multiple efforts, a reused turn sends one decision request with
only that target and its efforts. If JEV picks one of those efforts, the turn uses it and the pin
keeps it. A failed or unusable decision uses the effort the turn read from the pin. A concurrent
turn can still update the stored effort. If the pinned target becomes unavailable during the decision,
the Combo falls back to an eligible target. Usage records retain the effort decision telemetry,
including tokens the decision model reports when it ends with a failed or incomplete response.
The turn counts as a regular decision. A single-effort target skips the decision.
With `jevEffortMode: "client"`, reused turns follow the client effort policy
and skip the decision. `--session-pin-effort pinned` restores the default. Changing the idle window
with `--session-pin` keeps the mode.

A cancelled request keeps the pin. A fail-open decision (timeout, missing key, invalid answer)
never creates one. Pins live in the proxy's memory, at most 512 sessions, and do not survive a
restart.

Usage records mark a reused turn with `jevDecision.pinned: true` and `pinReason: "session"`, or
`pinReason: "session_effort"` when JEV tried to decide its effort. A
decision that replaced a released pin records why in `pinReason` (`expired`, `config_changed`,
`target_unavailable`, `effort_unavailable` or `quota_nearly_exhausted`). `ocx combo stats`
counts every reused turn as pinned. It also counts `session_effort` turns as decisions, including
failed decisions. Reused turns still count toward successful requests, model fallbacks and per-model tokens.

A pin makes provider cache reuse possible; whether the provider actually serves cached tokens still
depends on the provider, the account and a stable prompt prefix. `--session-pin -` (API `null`)
turns it off, switching away from JEV removes it, and saves from the dashboard editor keep it.

### Decision method

`strategy: "jev"` asks a decision backend to choose the first eligible target and a compatible
reasoning effort for the current request. It is opt-in: create a JEV Combo and select that Combo
to use it. Adding a decision credential does not change existing models, aliases, or defaults.

| Method | Combo selection | Backend reported in stats |
| --- | --- | --- |
| TypeSafe (default) | Omit both selectors, or set `decisionProvider: "jev"`. | `typesafe` |
| System One-compatible server | Set `decisionProvider` to a configured `jev-decision` row id other than `jev`. | `systemone` |
| opencodex model | Set `decisionModel` to an ordinary opencodex route, such as `ollama/qwen3:4b`. | `model` |

`decisionProvider` and `decisionModel` are mutually exclusive. The backend is derived from those
fields; there is no stored `backend` setting. Every method uses the same eligible target and effort
allowlist, bounded decision state, timeout, cancellation, and fail-open policy.

#### TypeSafe default

The quickest setup is:

1. Open **Providers**, add **TypeSafe JEV**, enter the TypeSafe API key, and test the connection.
2. From that provider's Overview, choose **Create JEV Auto**. You can also use the same action under
   **Models → Combos**.
3. Review the prefilled Astra → Sol → Luna targets. Add, remove, reorder, or replace them before
   creating the Combo. The first currently eligible row is marked as the fail-open target, and each
   known reasoning ladder is shown beside its row.

The template creates id and alias `jev-auto`, uses adaptive reasoning capability, and remains an
ordinary editable Combo. It does not become the default model. Its targets are the complete
allowlist: JEV can never select a provider/model pair outside that list, and the original target
models remain available in their normal picker groups.

For headless setup, store the key explicitly or reference the TypeSafe environment variable:

```bash
ocx provider add jev --api-key '${TYPESAFE_API_KEY}'
```

Keep the single quotes so the shell passes the reference instead of the secret. Set `TYPESAFE_API_KEY` in the proxy's startup environment and restart it if it is already running; a background service needs its own configured environment.

When the provider has no saved key, the decision client also accepts `TYPESAFE_API_KEY` directly and
the standard provider-derived alias `JEV_API_KEY` printed by `ocx provider add`.

```json
{
  "providers": {
    "jev": {
      "adapter": "jev-decision",
      "baseUrl": "https://api.typesafe.ai/v1/systemone",
      "authMode": "key",
      "apiKey": "${TYPESAFE_API_KEY}",
      "liveModels": false
    }
  },
  "combos": {
    "jev-auto": {
      "alias": "jev-auto",
      "strategy": "jev",
      "reasoningEffortMode": "adaptive",
      "targets": [
        { "provider": "openai", "model": "gpt-6-astra" },
        { "provider": "openai", "model": "gpt-5.6-sol" },
        { "provider": "openai", "model": "gpt-5.6-luna" }
      ]
    }
  }
}
```

With the default method, OpenCodex sends one bounded decision request to the fixed
`https://api.typesafe.ai/v1/systemone` endpoint with model `jev-latest`. Only currently eligible
configured targets are offered. JEV chooses the target and effort together; the effort is still
constrained by that target's advertised ladder. JEV is not asked again if the selected target has a
retryable failure—the existing Combo cooldown and fallback loop continues through the remaining
configured targets.

#### System One-compatible server

A JEV Combo can ask a hosted or self-hosted server that implements the System One wire contract.
For example, an Ollama server with System One support can serve `tev1` at
`POST /v1/systemone` without an API key. Add a provider row with
`adapter: "jev-decision"` whose `baseUrl` is the **full** decision endpoint, then name it in the
Combo's `decisionProvider`:

```json
{
  "providers": {
    "ollama-tev1": {
      "adapter": "jev-decision",
      "baseUrl": "http://127.0.0.1:11434/v1/systemone",
      "allowPrivateNetwork": true,
      "defaultModel": "tev1:4b",
      "liveModels": false
    }
  },
  "combos": {
    "jev-local": {
      "strategy": "jev",
      "decisionProvider": "ollama-tev1",
      "decisionTimeoutMs": 60000,
      "reasoningEffortMode": "adaptive",
      "targets": [
        { "provider": "openai", "model": "gpt-6-astra" },
        { "provider": "openai", "model": "gpt-5.6-sol" },
        { "provider": "openai", "model": "gpt-5.6-luna" }
      ]
    }
  }
}
```

- Set `baseUrl` to the full decision endpoint. HTTPS allows any path, including `/v1/decisions`.
  For local HTTP, the path must end in `/systemone`. Decision URLs cannot include userinfo,
  query strings, or fragments.
- For a custom row, OpenCodex uses `defaultModel` or, if it’s missing or blank, `models[0]`.
  If neither names a model, the Combo falls back to the first eligible target without sending a
  decision request. A custom row uses `jev-latest` only when explicitly configured to do so.
  The row is a decision service only: it is never published as a routable model and cannot be a
  Combo target.
- A loopback or LAN endpoint needs `allowPrivateNetwork: true` set explicitly on that row. Use a
  literal loopback, RFC 1918, or IPv6 ULA address for plain `http:`; every resolved address must stay
  in the allowed set and no outbound proxy may apply (add the
  host to `NO_PROXY`). Every other destination must use HTTPS. Redirects still fail open.
- Only the row's own `apiKey` is sent, and only when it is set; a keyless row sends no
  `Authorization` header. A row whose `apiKey` references `${TYPESAFE_API_KEY}`/`${JEV_API_KEY}` or
  another provider's keychain entry is refused as unusable, so `TYPESAFE_API_KEY`, `JEV_API_KEY`, and
  the `jev` row's key are never sent to a self-hosted endpoint. The `jev` id itself (explicit or
  omitted) always means the TypeSafe endpoint with model `jev-latest`.
- Self-hosted services receive each target/effort option as a plain description string (for
  example `Target openai/gpt-5.6-sol (provider openai, model gpt-5.6-sol) with low reasoning
  effort.`), because Ollama accepts only string or `null` option descriptions. TypeSafe keeps
  receiving the structured option objects. When targeting Vercel AI Gateway (`ai-gateway.vercel.sh`)
  or the exact native OpenAI endpoint (`https://api.openai.com/v1/decisions`),
  route options include both `value` and detailed `description` fields. Other self-hosted endpoints,
  including a custom `/decisions` path, keep the System One request format.
- A self-hosted System One endpoint may receive a heuristic input-token estimate as `signals.estimated_tokens` when available; hosted TypeSafe and Decisions endpoints do not receive it.
- OpenCodex offers 2–26 options to a System One-compatible row (`SELF_HOSTED_MIN_OPTIONS = 2`, `SELF_HOSTED_MAX_OPTIONS = 26`).
  Each target contributes one option per offered reasoning effort; use per-target `reasoningEfforts` to trim them.
  Fewer than 2 or more than 26 options fail open without a request. For Vercel AI Gateway, whose
  [OpenAI-compatible Decisions reference](https://vercel.com/docs/ai-gateway/sdks-and-apis/openai-decisions)
  supports 1..255 choices, and for the native OpenAI endpoint, the upper bound expands to 255 options (`DECISIONS_MAX_OPTIONS = 255`); OpenCodex
  enforces the 2-choice minimum as local routing policy to select among candidate targets.
- To use [OpenAI Decisions API](https://developers.openai.com/api/docs/guides/decisions) directly,
  configure a dedicated `jev-decision` row with `baseUrl: "https://api.openai.com/v1/decisions"`,
  `defaultModel: "gpt-6-luna"`, and that row’s own OpenAI API credential; then select the row in
  `decisionProvider`. This is API billing, not ChatGPT subscription quota.
- Vercel AI Gateway endpoints (`https://ai-gateway.vercel.sh/v1`) automatically normalize to `/decisions`.
  OpenCodex projects structured conversation context into a formatted plain-text `input` string
  (`Task:`, `Signals:`, `Recent Assistant:`, `Recent Tool Call:`, and `Tool Output:`). Route answers are accepted
  from object (`answers.route`) or choice-array formats, resolving from either `choice` or `value`. Probability
  distributions are accepted as key-value maps or probability records; duplicate choice keys or invalid distributions
  strictly fail open to the first eligible target.
- A cold model load can take tens of seconds, and an aborted decision request makes Ollama abandon the
  load. Pre-warm the model and keep it resident (`OLLAMA_KEEP_ALIVE=-1`, or `keep_alive`), and raise
  `decisionTimeoutMs` (1000–120000 ms, default 4000) when the service is slower than four seconds.
  Every timeout or error still fails open to the first eligible target.

The provider's **Test connection** sends a bounded probe decision to its endpoint.
**Create JEV Auto** on a System One provider (keyless rows included) prefills that row as the
decision provider. Disabled rows, invalid decision URLs, and rows without a model
are shown with a reason and cannot be picked.

For an alternative hosted service with the same decision request/response contract, add a separate
provider row and select it with the Combo's `decisionProvider`:

```json
{
  "providers": {
    "alternative-decider": {
      "adapter": "jev-decision",
      "baseUrl": "https://decisions.example/v1/decisions",
      "apiKey": "${ALTERNATIVE_DECISION_KEY}",
      "defaultModel": "decision-model-v1",
      "liveModels": false
    }
  }
}
```

Set `decisionProvider: "alternative-decider"` on the existing JEV Combo. Its own credential and
model accompany the bounded decision state; TypeSafe environment credentials are never inherited.
The `jev` id remains canonical. HTTPS/TLS, outbound destination restrictions, redirect refusal,
request/response bounds, timeout, cancellation, and the eligible-choice allowlist still apply.

[Laya MLX](https://github.com/mizorewww/laya-mlx) runs typed decisions on Apple Silicon. To use it
with this method, expose it through a System One-compatible HTTP wrapper, then configure a row like
`ollama-tev1` above with the wrapper's full `/systemone` URL and accepted model id as `defaultModel`.
The MLX Python runtime alone is not an HTTP decision endpoint. For a loopback HTTP wrapper, keep
`allowPrivateNetwork: true` and use its literal loopback address.

For a hosted example, a contributor reported the following Zen System One endpoint working in
[#6185](https://github.com/lidge-jun/opencodex/pull/6185). Configure it manually as an ordinary row;
this is not an OpenCodex registry preset or a guarantee of current availability:

```json
{
  "providers": {
    "zen-decision": {
      "adapter": "jev-decision",
      "baseUrl": "https://opencode.ai/zen/v1/systemone",
      "defaultModel": "jev-1.13-free",
      "apiKey": "${ZEN_DECISION_API_KEY}",
      "liveModels": false
    }
  },
  "combos": {
    "jev-zen": {
      "strategy": "jev",
      "decisionProvider": "zen-decision",
      "targets": [
        { "provider": "openai", "model": "gpt-6-astra" },
        { "provider": "openai", "model": "gpt-5.6-luna" }
      ]
    }
  }
}
```

Use that endpoint's own key if authentication is required; omit `apiKey` only if the endpoint
accepts keyless calls. Never reuse `TYPESAFE_API_KEY` or `JEV_API_KEY` for it.

#### opencodex model

An ordinary chat or Responses model can make the same routing choice without implementing
`/systemone`. Configure its inference provider as usual and set `decisionModel` to its route:

```json
{
  "combos": {
    "jev-chat": {
      "strategy": "jev",
      "decisionModel": "ollama/qwen3:4b",
      "decisionTimeoutMs": 60000,
      "targets": [
        { "provider": "openai", "model": "gpt-6-astra" },
        { "provider": "openai", "model": "gpt-5.6-luna" }
      ]
    }
  }
}
```

Other examples are `deepseek/deepseek-v4-flash`, `openai/gpt-5.6-luna`, or
`opencode-zen/<model>` for a configured Zen inference model. These are ordinary route strings,
not decision-service presets; the provider and model must be available on your installation.
For `openai/gpt-5.6-luna`, configure credentials the internal call can use, such as a stored Codex
pool login. A caller-owned ChatGPT forward login is insufficient.

The model receives fixed router instructions and one JSON prompt:

```json
{
  "state": { "user_task": "Review the requested change" },
  "options": { "<key>": "Target description and allowed reasoning effort" }
}
```

`state` is the bounded evidence described below; `options` maps generated option keys to plain
descriptions. The reply contract is `{"choice":"<key>"}`, naming exactly one offered option.
The instructions treat state as evidence, prefer lower resource use among adequate options, and
require JSON only. An invalid or unlisted choice, malformed response, or failed call fails open.

The internal decision turn carries **no caller credential**, caller headers, tools, session, or
conversation history. It must use credentials stored for the selected provider, or a genuinely
keyless local provider such as Ollama. Caller-auth-only configurations, such as Cursor without a
stored credential or a caller-owned ChatGPT forward login, cannot serve as decision models and
fail open. Selecting a route is not proof that its credential is usable; test it before relying on it.

A non-JEV Combo can be used as `decisionModel`, but the decision route cannot name this Combo or
any Combo with `strategy: "jev"`. This applies to canonical `combo/<id>` selectors and aliases,
including selectors with effort or Fast variants. Save-time validation rejects recursion and the
runtime also blocks JEV reentry defensively. The decision turn has its own send budget and turn
lease; it is not logged as a separate request, and reported decision usage belongs to the parent
request's `jevDecision`.

#### Shared limits, state, and statistics

`decisionTimeoutMs` applies to all three methods: an integer from 1000 to 120000 ms, default 4000.
Requests and responses are bounded to 64 KiB. The candidate list is bounded to 64 targets; the
model method also caps target/effort options at 64, response text at 4096 characters, and the
decision turn's output at 1024 tokens. The
System One row's 2–26 option limit applies as described above. A timeout or limit failure uses the
first currently eligible target; it never expands the allowlist or retries the decision.

For each JEV target, **Models → Combos → Config** has an optional **Additional model notes for JEV**
field (up to 512 characters; line breaks and tabs are allowed, other control characters are rejected). It is stored as `targets[].modelProfile` in the combo config. The
built-in target profile remains in the trusted `instructions.model_profiles`; by default a
non-empty note is sent separately in the decision state's `operator_notes`, keyed by target, and
supplements rather than replaces that built-in profile. See
[Operator model profiles and cost tiers for JEV](#operator-model-profiles-and-cost-tiers-for-jev)
for the opt-in trusted profile switch and relative cost tiers. Notes can describe
operator-specific context or subscription allowances; do not confuse subscription allowances with
public per-token API pricing. Blank notes are ignored. Operator notes are evidence for the
decision unless the profile switch promotes them, and cannot expand the target allowlist or
reasoning-effort limits. Only put information there that may be disclosed to the selected
decision backend.

By default, each logical model call is decided on its own. Unless you enable the opt-in
[session pin](#session-pin-for-jev), consecutive turns of one session can therefore land on
different targets, and every switch starts a cold provider prompt
cache, so a mix of very different targets can cost more input tokens than it saves. Keep the
allowlist to targets you are content to alternate between. Targets marked `lastResort` are withheld
from JEV under `cooldownWaitPolicy: "before-last-resort"` while any normal target is offered, and
offered only when nothing else is reachable.

The decision boundary fails open when the key is missing, no safe task/tool/image decision state is
available, the configured decision deadline expires, the service redirects or returns an error, or
the response is malformed or selects an unlisted choice. In those cases OpenCodex uses the first
currently eligible target, preferring `medium` when that target supports it. Caller cancellation is
different: it cancels the decision and the model request instead of dispatching the fail-open target.

The decision state is deliberately bounded: up to 500 characters of the current user task, a
240-character previous-assistant tail, a 520-character latest-tool-output tail, the tool name, and
boolean image/tool signals may be sent to the selected decision backend. It excludes credentials,
request headers, raw image bytes, tool arguments, encrypted reasoning, and full conversation history.
For Codex v2 subagents, JEV samples the latest assignment or follow-up and ignores agent
replies. It reads a plaintext task slot only when the requested model allows plaintext
agent messages. An unreadable assignment leaves the task sample empty.
Use a decision method only for content you are willing to send to that backend. Recognized Codex machine-context
envelopes and Claude Code `<system-reminder>` blocks are removed from all three text samples before
clipping, so injected reminders do not displace the actual task. The original model request is
unchanged. This is not a secret scanner: ordinary assistant and tool-output text may still contain
sensitive content. TypeSafe states that Jev is not
trained on customer requests, but its terms set no fixed retention period for submitted state and
offer zero data retention only on enterprise plans
([models](https://docs.typesafe.ai/models), [legal](https://docs.typesafe.ai/legal)). TypeSafe
also documents English as Jev's most accurate language, so check decisions on non-English work
before relying on them. Logs contain only the selected
target/effort, a coarse decision gate, latency, optional confidence/probability, and numeric usage.
Automated tests use mocked TypeSafe responses plus a no-key fail-open smoke; a live TypeSafe decision
requires an operator-supplied key and is not run implicitly.

With `jevEffortMode: "decide"` (the default), JEV's selected effort applies to the first Responses child
and to native Chat children on the opt-in `protocols.rollout.nativeChatCombos` path. It replaces caller
effort and removes conflicting thinking controls and caller `service_tier`; an explicit no-effort choice
removes effort even when the Combo has a forced default. With `"client"`, JEV keeps its selected target
but leaves effort resolution to ordinary Combo policy: the caller and the target ladder, plus
`defaultEffort`, so `defaultEffortMode: "force"` still overrides caller effort in client mode. Provider
effort pins, caps and wire normalization still apply afterward.
Request and attempt logs show a differing applied effort as `high->xhigh` or `high->low`, retaining later
adjustments such as `high->xhigh->medium`. An unchanged effort or a no-effort choice keeps the existing
label. Later fallback targets use ordinary Combo policy from the original request, without another JEV call.

A turn is usually several requests: the model calls a tool, the client runs it, and the next request
returns the result. Those tool-call continuations stay on the turn's target without another decision
call, and in `decide` mode they keep the effort JEV chose for the turn while the target still offers
it; once it does not, ordinary Combo policy applies. In `client` mode they use
ordinary Combo effort policy like every other request: the caller's effort, unless
`defaultEffortMode` is `"force"`.

A fallback target, which JEV did not choose, uses ordinary Combo effort policy. A caller effort takes
precedence unless `defaultEffortMode` is `"force"`. Without one, the Combo's `defaultEffort` applies
when set, and the provider default applies otherwise. A continuation of a turn that a fallback target
answered follows the same policy.

In `decide` mode, the Combo's catalog row advertises no reasoning effort levels, so the Codex
model picker hides its effort control. In `client` mode, the row keeps the shared target ladder
under ordinary Combo policy.

After the Combo has served requests, open **Models → Combos → jev-auto → Stats** to inspect JEV's
picks without replacing the normal model picker or Usage page. The tab separates backend-reported decision
tokens from tokens reported by physical model sends, and shows decision gates, fail-open picks,
reasoning efforts, retries/fallbacks, cache tokens, latency, confidence, and per-model totals for 7
days, 30 days, or all available history. Statistics come from the local append-only usage ledger;
they contain the bounded decision metadata described above, not prompts or credentials. Backend
rows show decision count, applied count, and average latency for `typesafe`, `systemone`, and
`model`; older records without a backend are grouped as `unknown`.

## What happens when a target fails

Combo failures are divided into **hop** failures and **terminal** failures.
To make a combo fail with a clear `fallback_refused` error instead of hopping to another model or
provider, see [Fallback off](/guides/fallback-off/).

| Result | Behavior |
| --- | --- |
| HTTP 401, 403, 404, 408, 429, or any 5xx | Cool the target and hop to the next eligible target. |
| HTTP 410 with an explicit model end-of-life, retired, deprecated, sunset, decommissioned, or no-longer-available signal | Cool that target and hop. Unrelated 410 responses remain terminal. |
| Classified authentication, subscription, quota, rate-limit, overload, or upstream-server error | Cool the target and hop, even when the status alone is not sufficient. |
| Confirmed context-window overflow before output, including HTTP 400 | Try the next untried eligible target without cooling this target; another model may have a larger window. Exhaustion returns the first confirmed HTTP 400 context-length error; a context refusal sent with another status still advances but is not retained. |
| HTTP 400 or 422 moderation verdict from the provider or a gateway (a structured `moderation_refusal` or `content_filter` code; moderation wording without such a code still stops) | Try the next target without cooling this one; another provider's filter may accept the prompt. A body that also carries a terminal refusal (cyber or bio policy, `invalid_prompt`, `content_policy_violation`, safety-system wording) still stops. |
| Client cancellation (499), `origin_rejected`, cyber-policy refusal, or other invalid request | Stop and return the error; another target would not make the request valid. |
| Exact HTTP 400 saying a model is not supported when using Codex with a ChatGPT account | Try the next declared target before output commitment. The message must be the whole refusal in `detail`, `error.message`, or bare text; competing `detail` and `error` envelopes stay terminal. This does not quarantine the account or cool every model on the provider. |
| Structured HTTP 400 rejecting optional `user`, an unsupported reasoning effort, model-scoped image input, or input media the route cannot read (`unsupported_input_modality`) | For an effort refusal, try the next lower published rung on the same target while the send budget allows; if no rung works, hop before output commitment without cooling if the refusal matches a recognized compatibility shape, otherwise stay terminal. Other listed mismatches hop without cooling; see request-local target compatibility below. |
| First tool call of a Responses turn run by an in-process adapter (`runTurn`) that the current request did not declare, before any output or replay-unsafe side effect | Cool the target and hop with the same tool catalog. After visible output or a replay-unsafe side effect the refusal is final. Chat Completions and Anthropic Messages requests are unchanged. |
| Any other unclassified error | Stop and return the error. |

If the shared request send budget refuses the first target, the combo returns a local 429
`request_send_budget_exhausted` without contacting a provider. If it refuses a later target,
the combo returns the last real upstream failure without sending to that target.

When `cooldownMs` is unset, a hopped target uses an upstream fallback: 5 seconds for request-rate
429s with upstream code `1302` or `1305`, 10 minutes for a spent account usage window, and 60
seconds otherwise. A usage window is recognised by upstream code (`usage_limit_exceeded`,
`usage_limit_reached`, `1308`) or by quota exhaustion phrasing (such as `usage limit reached`,
`token-plan ... quota has been exhausted`, or `weekly usage quota exceeded`)
outside 400 and 422 responses, independent of HTTP status — the ChatGPT Codex backend reports a spent
window as a 502 rather than the documented 429. A 400 or 422 response needs a structured code: a
validation error that merely quotes quota wording (e.g. `quota exhausted`) does not hop. Codes
inferred from that prose by the proxy's formatter do not count as upstream structured evidence.
Devin's explicit weekly/monthly/daily or usage-window exhaustion becomes 429 and uses the
10-minute target hold; per-minute/per-hour and MCP configuration `failed_precondition` trailers stay
400 and stop. Raw Devin trailer text is redacted. A spent
window cools only that target, so other accounts of the same provider stay eligible. Credential and
billing failures that already black out the whole provider (`invalid_api_key`, `insufficient_quota`,
`payment_required`, and the other provider-scoped codes) take the same 10-minute hold. When it is set, `cooldownMs`
applies whenever no usable upstream `Retry-After` or Codex reset signal exists, including those
request-rate 429s. Numeric `Retry-After` seconds and HTTP-date values are accepted. Explicit
server delays are capped at 24 hours; reset-derived, configured, and fallback cooldowns are capped
at 10 minutes. The precedence is, from strongest to weakest, explicit
`Retry-After` → Codex reset headers (`x-codex-primary-reset-at`, `x-codex-secondary-reset-at`, or
`x-codex-tertiary-reset-at`) → the combo's `cooldownMs` (when set) → the
10-minute hold for a spent usage window or a credential/billing failure → the 5-second request-rate fallback for upstream
rate-limit codes `1302`/`1305` → the 60-second default. The usage-window hold is tested first, so a
failure that carries a request-rate code *and* usage-limit prose is held for ten minutes rather than
five seconds. A valid immediate
`Retry-After: 0` remains an immediate upstream directive rather than being replaced by a configured
cooldown.

For an Anthropic OAuth or Codex pool, a 429 tied to one account that the pool has cooled does
not cool the whole combo target. Other accounts behind that target remain available. A 429 with
no identified, cooled pool account still cools the target, as do provider-wide failures.
For the Codex pool this includes the main ChatGPT account while the OpenAI provider runs in pool
mode, the default, because pool selection itself skips a cooled main account; when main recovers,
the combo routes to it again without waiting for a target cooldown. In direct mode nothing skips a
cooled main account, so a 429 from it still cools the target.

After a Responses combo stream commits output, an incomplete terminal can cool that target for the
next request. The reason can appear on the terminal event or its `response` snapshot. A refusal on
either carrier takes precedence. `upstream_stall_timeout` cools for 60 seconds. `max_output_tokens`
cools for 10 minutes when the serving attempt reaches the routed model's known output ceiling and
the turn is unpaused. A Combo with `quotaOnlyFallback` skips this output-limit cooldown, so the target
stays available for the next turn.
Devin's preset has no output ceiling, so this output-limit cooldown requires an explicit ceiling
in the provider configuration. An existing longer cooldown keeps its expiry.

During Responses preflight, the combo can try the next eligible target if a replayable terminal
contains only reasoning or commentary text and arrives within 1 second of the first buffered
event, including `response.created`. Refusal content or an error on either terminal carrier commits
the stream to the selected target and preserves the upstream verdict. This also applies when a
native Responses completion lacks the call required by `tool_choice`.
A refusal reason such as `content_filter` in `incomplete_details.reason` also commits it, whether
the reason appears on the terminal event or in its `response` snapshot. Either carrier can also
veto replay with `end_turn: false` or `incomplete_details.retryable: false`. These replay vetoes also
apply when a streamed response completes without the call required by `tool_choice`. A final answer, tool
call, or expiry of the hold also commits the stream.

### Last-resort targets

A brief cooldown on a preferred target otherwise routes straight to whatever
comes next in the list — including a target you only ever wanted used in an
emergency. Mark it, and tell the combo to wait first:

```json
{
  "strategy": "failover",
  "cooldownWaitPolicy": "before-last-resort",
  "waitForCooldownMs": 10000,
  "targets": [
    { "provider": "provider-a", "model": "model-a" },
    { "provider": "provider-b", "model": "model-b" },
    { "provider": "provider-c", "model": "model-c", "lastResort": true }
  ]
}
```

With the policy set, selection tries the normal targets first. If they are only
cooling and the earliest cooldown expires inside `waitForCooldownMs`, the
request waits for that instead of dispatching the last-resort target. That
deferral does not depend on the wait: a `lastResort` target is skipped whenever
any normal target is available, for every strategy, and under `round-robin` or
`random` it does not join the rotation at all. `waitForCooldownMs` only adds the
wait for a cooling normal target, so at the default `0` nothing waits: the last
resort is used as soon as no normal target is available. After a failed attempt,
the next pick follows the same rule.

**The policy only ever defers.** When no normal target can be reached — every
one cooling past the budget, already attempted, or ruled out — the last-resort
target is dispatched as usual. A policy that could withhold it would turn a
fallback into an outage, which is worse than the premature routing it prevents.
The same applies to a combo whose targets are *all* marked `lastResort`: it
dispatches normally.

`lastResort` is inert unless `cooldownWaitPolicy` is set, and both are omitted
by default, so existing combos are unaffected. Only the exact string
`before-last-resort` opts in.

The current request never retries the same attempted target — with one exception: a single-target combo
that sets `waitForCooldownMs` may retry its only target once that target's cooldown expires inside the
same request, since there is no alternate to fail over to. Request-local compatibility rejections still
return without any retry. Later requests skip a cooled target until its
cooldown expires; request-local compatibility rejections do not cool the target. A `Retry-After` HTTP-date that is already in the past is also preserved as an
immediate upstream directive, just like `Retry-After: 0`. Set `waitForCooldownMs` to allow a later
request to wait for the earliest eligible target cooldown, up to that cap on each selection attempt,
and then make one fresh selection. A request may therefore wait up to `hops × waitForCooldownMs`
across multiple failover hops. Before any target is attempted, the default `0` fails closed immediately with HTTP 503 when
every eligible target is cooling; that `combo_unavailable` 503 carries a `Retry-After` header equal
to the earliest remaining cooldown, rounded up to whole seconds with a minimum of 1. Waits are not jittered, so
synchronized wake-ups are possible. An aborted request cancels this wait and returns the normal
`client_cancelled` response; it does not dispatch a backup target after cancellation. A combo target
cooldown is per-combo state, separate from the account-level Codex quota cooldown used by native
account routing. It is saved with its absolute expiry to `combo-cooldowns.json` in the opencodex home,
so a restart keeps it until that expiry; proxies sharing one home never shorten each other's
cooldowns. Saving, renaming or deleting the combo clears its cooldowns.

After a confirmed HTTP 400 context refusal, exhaustion returns the first such refusal as
`context_length_exceeded`, including when the remaining targets cannot replay reasoning or lack
metered-spend consent, or the send budget is exhausted. It takes precedence over later retryable
errors, including quota errors. Cancellation, later fatal refusals and explicit fallback-policy
refusals still stop immediately; no unconsented metered target is sent the request.

:::note
Failover is intentionally bounded. It helps with target-specific availability, authentication,
quota, and overload failures; it does not hide caller errors or policy refusals.
On a non-combo Responses request, an allowlisted xAI policy 403 is rewritten to HTTP 200
`incomplete/content_filter` before Codex retries it as a transport failure; see
[xAI policy refusals](/reference/proxy-formats/#xai-policy-refusals). Combo hops still
classify the original HTTP 403 as a hop.
:::

For streaming requests, the upstream HTTP status is not the final decision. OpenCodex buffers a
bounded pre-output prefix of the selected child's Responses SSE. If the stream reports a retryable
`response.failed` terminal before any text, reasoning, tool call, or other output event, the child
is recorded as failed and the combo may try its next eligible target. Run-turn combo targets buffer
their pre-output reasoning for up to one second instead: if a
zero-output `max_output_tokens` terminal arrives before any visible output and within the hold, the
turn advances to another eligible target without cooling the healthy candidate; once the reasoning
hold expires or visible output begins, the target commits and buffered reasoning is streamed
immediately to the client. A zero-output `response.incomplete` follows the same path when its reason
is missing or is `adapter_eof`, `missing_terminal_event`, `upstream_stall_timeout`, or an explicit
`max_output_tokens` limit before any output is emitted. The `max_output_tokens` exception requires
the turn to look finished: a snapshot that carries `end_turn: false`, or whose
`incomplete_details.retryable` is `false`, stays on its target. An Anthropic `pause_turn` is a paused
long-running turn the client is expected to continue; it reaches you as the same `incomplete` with
reason `max_output_tokens` it always has, and it also stays on its target instead of moving to the
next one. Other explicit semantic reasons such as `content_filter` remain terminal, as do post-output
`max_output_tokens` limits and an explicit null reason.
When every run-turn or SSE target ends with such a zero-output `max_output_tokens` limit, and no
confirmed context refusal was seen (that one still takes precedence), the client receives the last
attempt's HTTP 200 `incomplete` response (reason `max_output_tokens`) with that attempt's usage,
rather than a 502 failure. Non-streaming native JSON is the exception: that body is never inspected,
so its `incomplete` body, empty or not, is returned to you unchanged. A reasonless final snapshot
that already contains output items is also kept. The rate-limit and
response-metadata frames that a native Codex (ChatGPT account) target sends over its WebSocket are
not output, so a retryable zero-output error that follows them while the preflight hold is still open
moves to the next target (they still start the 1-second prelude hold timer on combo SSE preflight).
Minimal single-field JSON `{"type":"keepalive"}` relay heartbeats (with no extra fields and an absent
or matching `event: keepalive` SSE name) are likewise non-output, and additionally do not start the
1-second prelude hold timer (while preserving any deadline already started by an earlier prelude event).
Once any output event begins or the reasoning hold deadline is reached, the target is committed: a later stream failure is
returned to the client and is never replayed on another provider, which prevents duplicate text and tool
execution. If the pre-output buffer reaches its safety cap without a terminal or output boundary,
OpenCodex also commits the current target instead of growing memory without a bound.

A streaming HTTP `POST /v1/responses` request (WebSocket excluded) whose target selection takes longer than 15 seconds gets an HTTP 200
event-stream head and `: keepalive` comments every 15 seconds while the combo keeps choosing, so an
idle-limited proxy does not close it. From that point a failure of every target arrives as an
in-stream `response.failed` with the same `error.code` (for example `combo_unavailable`) instead of
an HTTP error status. Faster selections keep the real HTTP status. See
[Combo selection keepalive](/reference/configuration/server/#combo-selection-keepalive).

## Request-local target compatibility

When routing Claude Code to the canonical ChatGPT Codex backend, OpenCodex removes the unsupported top-level `user` metadata field without changing the session/cache key, input messages, tool schemas, or safety identifiers. Public Responses API and noncanonical forward gateways keep that field.

A combo can also advance after an intact HTTP 400 `invalid_request_error` that specifically rejects `user`, reports `unsupported_value` for `reasoning.effort`/`reasoning_effort`, or reports `param: input` with an exact model-scoped `does not support image inputs` rejection, and after the exact vendor envelope `{"code":"invalid-argument","error":"Invalid reasoning effort."}`. When a combo target refuses the requested reasoning effort, the combo first retries that target at the next lower published effort rung, one rung per refusal and within the shared send budget; this applies to any recognized effort refusal. If no lower rung succeeds, a refusal in one of the shapes above advances to another target without cooling the rejected one, keeping that target's original 400 when the next rung has no send left; other effort refusals stay terminal. A route that refuses the request's media with code `unsupported_input_modality`, such as image input sent to a CLI provider route without a verified multimodal contract, advances the same way. These are mismatches for this request, not evidence that the target is unhealthy. Direct requests retain their single effort-downgrade repair. Compatibility recovery does not silently change `none` into a different effort or broaden the combo hop to arbitrary invalid requests. Policy refusals, cancellation and already-committed output remain non-replayable. A single-target request still returns an unresolved upstream rejection.

## Tool calls stay on one target

When a model asks your client to run a tool, the request that returns the tool result finishes the
same assistant turn. OpenCodex sends that request to the target that issued the tool call, as long
as the target is still enabled, still in the combo, and out of cooldown. This holds for every
strategy, including JEV, which skips its decision for that request. The next user message chooses a
target normally.

Tracking uses the client's thread or session id, so a client that sends neither gets a normal pick.
With `quotaOnlyFallback`, such a client cannot be pinned, and its tool continuation answers
`409 combo_tool_target_unavailable`.
Without `quotaOnlyFallback`, if the original target is unavailable or fails, the combo fails over as
usual, and the new target receives the earlier tool calls in a form it accepts. With
`quotaOnlyFallback`, the continuation of a Combo you request directly stays on the original serving
target and never fails over. A failure returns to the client, and a target that cannot serve the continuation answers
`409 combo_tool_target_unavailable`, or `429 combo_tool_target_quota_exhausted` once its quota is
spent. A target that lost paid-call consent answers `403 combo_metered_consent_required`. A Combo
reached through another route, such as a subagent fallback alias, keeps its serving
target the same way. DeepSeek thinking models get a one-space
reasoning placeholder for a tool call that another model issued without reasoning. Gemini gets
Google's documented signature placeholder. Anthropic gets a plain tool call and result. Earlier
versions could send DeepSeek a bare tool call here and fail with `The reasoning_text in the
thinking mode must be passed back to the API`.

## Default reasoning effort

`defaultEffort` supplies a configured effort when the selected target has a known, nonempty supported ladder. With the default `defaultEffortMode: "fallback"`, an explicit caller effort keeps precedence. `defaultEffortMode: "force"` overrides a valid caller effort with the configured default; it requires a valid, non-null `defaultEffort` and can increase cost and latency. Force mode is an explicit operator choice through combo configuration or management.

The target's advertised ladder remains authoritative. An exact supported value is retained; otherwise the highest supported rung at or below it is selected, or the lowest supported rung when none is lower. Unknown or empty ladders never cause default injection. Force mode does not repair malformed caller effort into a valid expensive request. Other reasoning fields, including `reasoning.summary`, are preserved.

`reasoningEffortMode` remains independent of `defaultEffortMode`: explicit empty ladders remove unsupported effort/thinking controls, and adaptive unknown ladders do so as well, as described below. Strict unknown ladders preserve the caller's request without forcing a default. Supported defaults are `low`, `medium`, `high`, `xhigh`, `max`, and `ultra`; omit `defaultEffort` or set it to `null` to disable default injection in fallback mode.

### Mixed-capability groups (`reasoningEffortMode`)

In `"strict"` mode, a combo advertises the intersection of its known target ladders. A target
that explicitly advertises **no** effort control takes part in that intersection, so a single
no-effort backup empties the effort picker for the whole combo — including for the targets that do
support tuning.

Set `reasoningEffortMode: "adaptive"` to exclude empty ladders from the published ladder. The
picker shows the intersection of the remaining ladders with `capabilityPolicy: "intersection"`
and their union with `"union"`. A target with no effort control stays eligible for routing. Targets whose ladder is simply *unknown* are treated
as wildcards in both modes.

```json
{
  "combos": {
    "mixed": {
      "targets": [
        { "provider": "openai-apikey", "model": "gpt-5.6-luna" },
        { "provider": "local", "model": "no-effort-model" }
      ],
      "reasoningEffortMode": "adaptive"
    }
  }
}
```

The default is `"strict"`, which keeps the original picker behavior. This setting does not change
target order or failover policy. At dispatch, an explicitly empty target ladder has its unsupported
effort/thinking controls removed in either mode while preserving supported non-effort reasoning fields
such as `reasoning.summary`; `"adaptive"` applies the same normalization to an unknown target
capability, while known non-empty targets keep their existing per-target effort resolution.
In the dashboard it is the **Adaptive reasoning ladder** switch in a
combo's Capabilities section.

## Image / multimodal capability

By default a combo publishes the **intersection** of its targets' input modalities (image is
enabled when every target advertises it). A `capabilityPolicy: "union"` combo can advertise image
input when any target supports it. `imageInput: "auto"` uses the selected capability policy.
`imageInput: "disabled"` drops `image` from `inputModalities` and rejects image requests with HTTP 400
before any target is called.

In the dashboard, the **Image / multimodal** switch can be enabled whenever every target has
known image or text input capabilities. Native image members stay unchanged; text-only members are
automatically declared text-only on save (`modelCapabilities[model].inputModalities = ["text"]`)
so the [Vision Sidecar](/guides/sidecars/) describes their images. The switch's hint names the
members that will be enrolled. A member whose modalities are unknown or have no text input (for
example an audio-only model) cannot be covered by the sidecar; it keeps the switch unavailable and
is named in the hint. If the [Vision Sidecar](/guides/sidecars/) is disabled globally, enabling the
switch shows a warning linking to the dashboard: enrollment still saves, but images are replaced
with an omission note and requests continue without image descriptions until the sidecar is
re-enabled. Turning the switch off disables image input for the combo
but keeps those provider declarations, and `PUT /api/combos` accepts the same enrollment as an
optional top-level `visionSidecarTargets` array of exact `{ provider, model }` targets
(request-only; it is never stored on the combo and is rejected while `imageInput` is
`"disabled"` when the enrollment list is non-empty). Entries that already accept image input or
are declared without text are rejected with HTTP 400 rather than overwritten, entries the sidecar
already covers are skipped, and a save refused before publication restores the combo and every declaration together.
Removing a member from the combo does not remove its text-only declaration; clear it in the
provider editor if you no longer want it.

## Union capabilities (`capabilityPolicy`)

The intersection rule exists because the picker sees one row while the combo used to route without
looking at the request. Set `capabilityPolicy: "union"` to advertise what **any** target can serve
and have the combo pick per request instead:

- **Catalog.** `inputModalities` is the union of the targets' modalities, so one text-only backup no
  longer hides image input. Union catalogs omit video because dispatch cannot verify that the selected wire preserves it. With `reasoningEffortMode: "adaptive"` the effort ladder is the union of
  the non-empty target ladders, ordered by rank; `"strict"` keeps the intersection, because strict
  promises every target serves the advertised rung as is. `"intersection"` publishes the smallest
  target `contextWindow`; `"union"` defaults to the smallest as well. With `contextWindowPolicy: "max"` and `"union"`, it publishes the largest target window and derives input and auto-compaction limits from targets sharing that window. Otherwise both policies use the minimum input and auto-compaction limits, bounded by the published window and input limit where applicable. Both
  policies publish the smallest `maxOutputTokens` when every target declares one and omit it otherwise. `imageInput: "disabled"` still
  removes image.
- **Images.** For an image-bearing request each target is native (accepts images), degraded
  (proven text-only, and the [Vision Sidecar](/guides/sidecars/) has a dispatchable plan for the
  request) or unable (proven text-only without such a plan). Native and degraded targets stay in
  their configured order, so a degraded subscription target still serves before a later native
  one; only unable targets are skipped. A target whose image capability is unknown counts as native,
  the same pass-through the target applies on its own.
- **Audio.** A target must declare audio input and use a wire that can carry it. Union Chat
  requests can include inline WAV or MP3 audio. If none of the targets can take the audio, the
  proxy returns HTTP 400 without dropping it. Audio returned by a tool does not exclude an Anthropic
  target: that target receives a short text note in place of the clip. A Google target takes the audio
  of user messages, except for Claude models on Antigravity, and is skipped if a tool returned audio.
  Gemini models are not listed with audio input, so declare it in `modelCapabilities`.
- **Context.** Before picking, the proxy applies the check each combo target's own admission makes
  ([context-window refusals](#context-window-refusals)): the input estimate, with its 1.1× margin,
  must fit the target's input limit, and that estimate plus the output reserve must fit its window.
  A target that fails is skipped, even when its window could hold the input alone. A target with an
  unknown window remains eligible on context. Compaction turns are exempt from the context check.
  The proxy evaluates these limits after checking metered consent.
- **Effort.** Under `"adaptive"`, a caller effort that a target's known ladder lacks maps to
  that target's highest rung at or below it (`xhigh` on a low/medium/high target is sent as `high`).
  A request below the entire ladder uses the lowest supported rung.
- **Order of degradation.** Capability filtering considers only targets that meet metered consent, model scope, mandatory tool selection, and protocol requirements. If a required description fails, the combo skips that send and tries the remaining eligible image-serving targets. It applies `onUnservable` when those choices are exhausted. The proxy logs image omission as a warning and effort adjustments at debug level with the requested and sent rungs.
- **Nothing can serve.** When no target can hold the input and its output reserve, `onUnservable: "degrade"` (the
  default) sends it to the target with the largest window, under the same loose admission a direct
  request gets, and logs a warning. When targets can hold it but every one is unable to take its
  image, `"degrade"` dispatches anyway: the target replaces each image with an omission note and the
  proxy logs a warning. `onUnservable: "reject"` answers HTTP 400 when the request cannot fit or the images cannot be served.

```json
{
  "combos": {
    "claude": {
      "targets": [
        { "provider": "anthropic", "model": "claude-opus-5-5" },
        { "provider": "relay", "model": "deepseek-v4.1-flash" }
      ],
      "reasoningEffortMode": "adaptive",
      "capabilityPolicy": "union"
    }
  }
}
```

The default is `"intersection"`, which keeps the behavior described above. Both fields are stored
only when they differ from their defaults, and a `PUT /api/combos` that omits them keeps the stored
values.

## Encrypted v2 sub-agent tasks

There is one important limitation for Codex v2 sub-agents ([issue #92](https://github.com/lidge-jun/opencodex/issues/92)).
A native parent can send a newly spawned worker's task only as ciphertext minted for the native
ChatGPT backend. An external provider cannot read that payload.

For such a request, a combo filters its eligible targets to canonical native ChatGPT routes,
including after a retryable failure. Direct-key Responses routes explicitly trusted with
`allowEncryptedV2AgentTasks: true` can also receive the encrypted task when selected directly,
outside a combo; the opt-in does not make them eligible combo targets.
If no canonical native target is selectable, or native attempts are exhausted, explicitly enabled
`agentTaskRecovery` may recover an eligible spawned task and continue through an available routed
combo target. The [encrypted v2 task delivery restrictions](/guides/sub-agent-surface/#encrypted-v2-task-delivery)
still apply, including loopback-only operation, the incoming native credential and no plaintext
persistence. If recovery is unavailable or fails and no native attempt has occurred, opencodex
stops before dispatch and returns HTTP 400; after failed native attempts, their last error is retained.
The initial unreadable-task response is:

```json
{
  "error": {
    "type": "invalid_request_error",
    "code": "unreadable_encrypted_agent_task"
  }
}
```

This protects the task from being sent to a provider that would receive no readable instructions.
Readable plaintext tasks use the normal combo strategy.

You have four recovery options:

1. Select a native ChatGPT model for the child.
2. Add a canonical native ChatGPT target to the combo.
3. Use the v1 surface for delegation across different providers.
4. If you control the caller, resend the task as plaintext v2 `agent_message` content.

See [Sub-agent Surface](/guides/sub-agent-surface/) for the v1/base/v2 modes and the full encrypted
task workflow.

## Manage combos

### Dashboard

Open the local dashboard and choose **Models → Combos**. The workspace creates, edits, renames, and removes
combos. Its model selectors include hidden models: catalog visibility only controls external model
lists, not internal Combo selection, and selecting a hidden model does not make it visible externally.
The target picker still excludes disabled providers, nested combos, and the credential-only JEV provider. **Create JEV Auto** opens the same Combo editor with an editable decision target template;
an existing `jev-auto` id or alias is reported instead of creating a duplicate. A JEV Combo also shows
**Decision service** (TypeSafe JEV or a configured `jev-decision` provider) and **Decision timeout
(ms)**, and the Combos overview lists each JEV Combo's decision service, endpoint, and timeout.

Each target also shows a live quota badge: **Available**, **Out of quota**, or **Quota unknown**. The editor blocks Save and Create for quota only when every usable target has a current server-confirmed exhausted inference limit for its configured credential. Display-only account, model, search and MCP quota, or missing or expired routing evidence, does not cause this block. The block expires at the applicable reset or freshness boundary and is rechecked when the page becomes active or visible; Refresh reloads both Combo data and quota. The dashboard
editor does not yet expose `cooldownMs` or `waitForCooldownMs`; use the configuration file or management
API until the follow-up UI work lands.

### CLI

The primary commands are:

```bash
ocx combo list
ocx combo show <id>
ocx combo set <id> --targets provider/model[:weight],...
ocx combo remove <id> --yes
```

`set` also accepts `--strategy`, `--sticky`, `--effort`, `--alias`, `--native-alias`,
`--allow-metered-targets on|off`, `--cooldown-reprobe on|off`, `--cooldown-reprobe-interval`, `--display-name`, `--description`, `--decision-provider`, `--decision-timeout`, and `--rename-from`. Use `-` as the
value of `--effort`, `--alias`, `--display-name`, `--description`, `--decision-provider`, or `--decision-timeout` to
clear that field. The two decision flags apply only when the effective strategy is JEV: `--strategy jev`, or a stored JEV combo when `--strategy` is omitted. On an existing combo, `--targets` replaces only
the target list: without `--strategy` the stored strategy and its JEV settings stay as they are. `--native-alias` requires a currently supported bare native
model alias and a non-empty display name. `create` and `update` are aliases for `set`; `delete` is an alias for
`remove`; and the same subcommands are available under `ocx route combo`.

On proxies that support combo revisions, `set` reports a conflict if the source combo changes
before an edit or rename is saved, or if the rename destination is already in use.
The command exits with code 5. Run `ocx combo list --json` to review the current combos
before retrying.

### Management API

Headless clients use `GET`, `PUT`, and `DELETE` on `/api/combos`. `GET` lists normalized combo
definitions, `PUT` creates or replaces one (and can rename one), and `DELETE` takes the id query
parameter. Authentication and request/response details are in the
[Management API reference](/reference/management-api/). When a `PUT` body omits `cooldownMs`
or `waitForCooldownMs`, the API preserves the value already stored for that combo; send an explicit
value to change it. An explicit `cooldownMs` (even `60000`) is persisted as-is because it overrides
the request-rate fallback. A stored `cooldownMs` can only be removed by editing the configuration file;
`waitForCooldownMs` resets to its default when a `PUT` explicitly sends `0`, because the sparse
serializer omits that default. Omission preserves both values and the dashboard does not expose them yet.
Omitting `defaultEffortMode`, `reasoningEffortMode`, `imageInput`, or `cooldownWaitPolicy` likewise
keeps the stored value. For a request that keeps `strategy: "jev"`, the decision method is kept
only when both `decisionProvider` and `decisionModel` are omitted: sending either one replaces the
stored method, so `decisionModel: null` without `decisionProvider` selects TypeSafe.
`decisionTimeoutMs` is kept on its own whenever it is omitted. A different strategy drops all three,
and a re-sent target without `lastResort` keeps that target's flag (matched by
provider and model). The dashboard always sends `imageInput` and `reasoningEffortMode`, and for a JEV
Combo `decisionProvider`, `decisionModel` and `decisionTimeoutMs` (`null` for the default), so switching them back to
the default there still replaces the stored value.

For the complete persisted configuration, see [Configuration](/reference/configuration/).

## Configuration reference

Combos are stored in the top-level `combos` object, keyed by combo id:

```json
{
  "combos": {
    "balanced": {
      "targets": [
        { "provider": "anthropic", "model": "claude-opus-4-8", "weight": 2 },
        { "provider": "openai", "model": "gpt-5.6-sol", "weight": 1 }
      ],
      "strategy": "round-robin",
      "stickyLimit": 2,
      "defaultEffort": "high",
      "alias": "team/balanced"
    }
  }
}
```

| Field | Required | Default | Rules |
| --- | --- | --- | --- |
| `targets` | Yes | — | Non-empty ordered array of configured `{ provider, model, weight?, lastResort? }` targets. Duplicate provider/model pairs are rejected. |
| `targets[].weight` | No | `1` | Integer from 1 to 10,000. Used by round-robin and random; ignored by failover, least-used, reset-window, and JEV. |
| `targets[].lastResort` | No | `false` | Marks an emergency-only target. Inert unless `cooldownWaitPolicy` is set. Never makes a target permanently ineligible: when no normal target can be reached it is dispatched as usual. |
| `strategy` | No | `"failover"` | `"failover"`, `"round-robin"`, `"random"`, `"least-used"`, `"reset-window"`, or `"jev"`. JEV decides only the initial eligible target and effort; ordinary Combo fallback owns later attempts. |
| `stickyLimit` | No | `1` | Integer from 1 to 100 successful requests per round-robin selection. Applies only to round-robin. |
| `cooldownMs` | No | unset → upstream fallback (5 s for request-rate 429 codes `1302`/`1305`, 10 min for a spent usage window or a credential/billing failure, otherwise 60 s) | Integer from 1 to 600000. When set, applies as the per-target cooldown whenever no usable upstream `Retry-After` or Codex reset signal exists, including request-rate 429s; when unset, uses the upstream fallback. |
| `waitForCooldownMs` | No | `0` | Integer from 0 to 600000. Maximum time to wait for the earliest eligible cooling target before returning `combo_unavailable`; abort cancels the wait. |
| `cooldownWaitPolicy` | No | unset | `"before-last-resort"` defers targets marked `lastResort`: they are used only when no normal target is available, for every strategy, and `waitForCooldownMs` only adds the wait for a cooling normal target, so at its `0` default nothing waits and the last resort is used as soon as no normal target is available. Only that exact string opts in. The deferral wait and the ordinary wait share one `waitForCooldownMs` budget per selection attempt. |
| `defaultEffort` | No | `null` | `low`, `medium`, `high`, `xhigh`, `max`, or `ultra`; resolved against each target's advertised ladder. |
| `defaultEffortMode` | No | `"fallback"` | `"fallback"` preserves explicit caller effort. `"force"` overrides valid caller effort, requires a valid non-null default, and can increase cost and latency. |
| `reasoningEffortMode` | No | `"strict"` | `"strict"` intersects every known target ladder, so one target advertising no effort control empties the combo's picker. `"adaptive"` publishes the intersection of non-empty ladders under `"intersection"` and their union under `"union"`. At dispatch, explicit empty or adaptive unknown ladders remove unsupported effort/thinking controls while preserving supported non-effort reasoning fields such as `reasoning.summary`; known non-empty targets keep existing effort resolution. |
| `jevEffortMode` | No | `"decide"` | JEV combos only. `"decide"` applies the decision effort and lets it override the caller. `"client"` keeps the decision target choice but leaves effort to the caller and the target ladder, so a provider that swaps its upstream model id per tier is not re-tiered by JEV. `defaultEffortMode: "force"` still overrides caller effort in client mode. Cache reuse still needs a stable caller effort, target and prompt prefix, and depends on the provider and account. |
| `capabilityPolicy` | No | `"intersection"` | `"intersection"` advertises shared capabilities and the smallest context window. `"union"` advertises combined capabilities and defaults to the smallest context window, and filters targets by request compatibility. Both publish the smallest declared max output only if every target declares one. See [Union capabilities](#union-capabilities-capabilitypolicy). |
| `contextWindowPolicy` | No | `"min"` | With `capabilityPolicy: "union"`, `"max"` advertises the largest target window and derives input and auto-compaction limits from targets sharing it; `"min"` keeps the minimum. |
| `onUnservable` | No | `"degrade"` | `"union"` combos only. When no target's window can hold the input, `"degrade"` sends to the largest window with a warning; when no enabled target can take the image, it dispatches and omits the images with a warning. `"reject"` answers HTTP 400 in both cases. |
| `imageInput` | No | `"auto"` | `"auto"` or `"disabled"`. `"auto"` publishes image support when every target supports it under `"intersection"`, and when any target supports it under `"union"`. `"disabled"` drops image support and rejects image requests before dispatch. |
| `alias` | No | none | Optional trimmed public model id; use the alias rules above. An empty value is stored as no alias. |
| `nativeAlias` | No | `false` | Explicitly permit a currently supported bare native `alias` to take routing and catalog precedence. Never inferred from the alias. |
| `displayName` | No | none | Bounded display-only catalog label. Required and non-empty when `nativeAlias` is true. |
| `description` | No | none | Display-only catalog row description, bounded like `displayName` (at most 128 characters, no control characters). Unset keeps the generated `Routed via opencodex → combo (combo).` text. Management API writes that omit it keep the saved value; an empty string clears it. |
| `decisionProvider` | No | `"jev"` | JEV only. Provider id of the decision service: `"jev"` (TypeSafe, valid without a provider row; the same as omission) or a configured `adapter: "jev-decision"` row with a full HTTPS decision URL or a local HTTP `/systemone` URL, such as a self-hosted Ollama `tev1`. |
| `decisionTimeoutMs` | No | `4000` | JEV only. Integer from 1000 to 120000: the decision deadline before failing open to the first eligible target. |
| `jevSubscriptionFallback` | No | `false` | JEV only, default off. Paid API targets require paid consent and confirmed exhaustion of every matching enabled, unmetered subscription target in `combo.targets`; an absent `anthropic2` target does not block fallback. Missing or stale quota, transient failures and forecasts never unlock them. |
| `jevQuotaPacing` | No | `false` | JEV only, default off. Choose the fastest permitted speed predicted to last through every applicable reset; use Standard with missing evidence or on a metered API fallback. |

## Troubleshooting

### Why does `combo/<id>` return 404?

The combo id is unknown. The response is HTTP 404 with type `invalid_request_error`. Run
`ocx combo list`, check spelling and case, and confirm your management command wrote to the same
running opencodex instance that receives model requests.

### Why do I get `combo_unavailable`?

Every target is currently ineligible: for example, its provider is disabled, it is cooling down,
it has already been attempted for this request, or an encrypted v2 task excludes it. Check target
provider state and recent upstream errors. When no target was attempted, the error message lists
why each target was skipped, for example
`No available targets for combo (2 targets; target 1 (openai): quota exhausted; target 2 (anthropic): cooldown)`. The client error names targets by position and provider only; the service log records the target's position and provider when it fails or when the proxy waits out its cooldown.
When a cooling target sets the earliest recovery, the response carries it in `Retry-After` and the
message names the same wait, for example `(retry in ~2m)`, so a client that hides the header still
shows it. The Claude Messages listener adds the same wait to its fixed combo sentence.
On `/v1/responses`, the `combo_unavailable` error also carries a machine-readable `combo` object, for
example `"combo": { "cause": "mixed", "targets": 3, "attempted": 0, "causes": { "quota": 2, "permission": 1 } }`.
`cause` is one class shared by every skipped target (a target already dispatched is classified only as `unsupported` after refusing a mandatory `tool_choice`), `mixed` when they differ, or `unknown` when none was
classified. The classes are `quota` (cached quota spent, or a cooldown set by a 429 or 402), `permission` (a
cooldown set by a 401 or 403), `transient` (any other cooldown), `unsupported` (the target cannot serve this
request, including a mandatory `tool_choice` no target preserves) and `unavailable` (provider missing or
disabled). `targets` counts the configured targets, `attempted` the targets dispatched to a child attempt (a child may refuse before any upstream send), and `causes`
how many targets fell in each class. The object never names the combo, a provider, a model or upstream text.
Claude Messages also returns HTTP 503 with `combo_unavailable` in its own error shape. Chat Completions
returns HTTP 503 with type `server_error` and code `server_is_overloaded`.
For cooldowns, follow an observed `Retry-After` value first;
Codex reset headers also take precedence over `cooldownMs`.
If neither upstream signal is usable, the configured `cooldownMs` applies, or the upstream fallback applies
when it is unset (5 seconds for request-rate codes `1302`/`1305`, 10 minutes for a spent usage
window or a credential/billing failure, otherwise 60 seconds). Explicit
`Retry-After` delays are capped at 24 hours; the other cooldowns are capped at 10 minutes.

Validation errors (HTTP 400/422) that quote quota or free-tier cap text do not trigger fallback by that text alone. A structured `free_rate_limited` refusal still tries the next eligible target without cooling the healthy provider or target.

A provider's HTTP 413 says that target cannot take a request this large, not that the request is impossible. Targets have different intake limits (Groq, for example, refuses a turn above the account's tokens-per-minute tier with 413 and `rate_limit_exceeded`), so the combo tries the next untried target and cools nothing. If every remaining target refuses as well, the combo returns its context-size error: HTTP 413 for non-streaming clients, and a `response.failed` event with `context_length_exceeded` for streaming Responses clients. An earlier confirmed HTTP 400 context refusal still takes precedence, as described under [Context-window refusals](#context-window-refusals). A 413 whose body OpenCodex could not read in full also stops the combo. A 413 produced by OpenCodex itself (`translation_buffer_limit`, `inbound_body_too_large`, `outbound_body_too_large`, or the Ollama late-attribution limit) still stops the combo, because every target would hit the same limit.

### Why was my alias rejected?

Check the alias grammar and reserved names first. A duplicate alias or invalid shape is rejected as
HTTP 400. A slashed alias whose first segment is a configured Codex account namespace is rejected
as HTTP 409; choose a different alias namespace. The CLI and dashboard display the server's exact
validation message.

### Context-window refusals

Whitespace-heavy provider errors retain the same overflow and negation rules. Negation-aside processing consumes surrounding whitespace once, so long whitespace runs do not require repeated matching.

Before sending to a Responses combo target with a known context window and input limit,
OpenCodex applies a 1.1× margin to the estimated input tokens and rounds up. The adjusted input
must fit the input limit, and the adjusted input plus the output reserve must fit the context
window. The gate can skip a target even when the caller omits `max_output_tokens`. In that case
it reserves 10% of the target's window, clamped to 1,024–32,768 tokens. A known target output
ceiling caps the reserve, including when the caller specifies an allowance. For targets with an
unknown window, OpenCodex falls back to the standard input check (`checkInputAdmission`).

Combo recovery reuses the bounded context-overflow detector used by Responses recovery. It reads the innermost provider message and recognizes explicit context-window/length overflow wording: a history, conversation, input, prompt, request, turn, or messages that have reached or passed a model's context limit; a prompt, input, request, or messages that are too long for the model's context window; a context window/length/limit that is full, exhausted, at its limit, or has been exceeded; and `context_length_exceeded`, `prompt is too long`, `input is too long for requested model`, and `Please reduce the length of the messages or completion`. The last three count only when the provider message starts with them (Anthropic's with its token counts), so a validation error that quotes one as a parameter value, or an SDK error string that wraps one, does not qualify. A negator that governs the overflow wording -- "does not exceed", "has not been exceeded", or "must not exceed" without a token count showing the limit was crossed -- keeps it out, while a negation in an earlier clause does not cancel a later overflow report. Capacity and availability prose about the service ("the context window is full, retry later", "shards exhausted", "KV cache for the context window is exhausted") describes back-pressure, not this turn's size, and keeps its cooldown. That wording is read in the clause that carries the verdict; a remedy that follows it ("Remove older messages before retrying", "enable prompt caching") does not turn an overflow into back-pressure. On a 5xx, "full", "exhausted" and "at its limit" never count as an overflow; they qualify only on a 4xx that speaks about the request. The detector can read the diagnostic from a string-valued JSON `error` field as well as a structured error message; a code beside an unrelated message, malformed JSON, a parameter validation error, or a generic instruction to shorten a parameter does not qualify. Already-committed output is never replayed. Fallback policy, spend consent and send budgets still apply; each physical attempt retains its own usage. When eligible targets or the send budget run out, the first confirmed HTTP 400 context refusal takes precedence over later retryable errors, including quota errors. A later fatal refusal still stops immediately.

### Why did failover stop after the first error?

The error was terminal rather than target-specific. Fix invalid input,
handle a policy refusal, or correct the rejected request origin. Combos do not hop for those cases.

## Retry all-cooled targets (opt-in)

Combo cooldown recovery is opt-in and disabled by default. To allow one new
failover pass when every otherwise eligible target has a saved combo cooldown:

```sh
ocx combo set review --cooldown-reprobe on --cooldown-reprobe-interval 300000
ocx combo set review --cooldown-reprobe off
```

The corresponding per-combo configuration is:

```json
{ "cooldownReprobe": { "enabled": true, "intervalMs": 300000 } }
```

The default interval is five minutes; accepted values are integer milliseconds
from 1000 to 86400000. Setting the interval alone does not enable recovery.
Recovery is demand-driven: the first eligible request can reserve a pass immediately,
and later passes are separated by at least the configured interval. There is no timer
or background traffic. Each target can be attempted once in the request's existing
failover budget; failures record fresh cooldowns. Account quota checks, disabled
providers, request compatibility, metered-spend permissions and cancellation remain
enforced. Explicit provider Retry-After values may therefore be retried early only
when the operator enables this option. Preview/list operations never clear cooldowns.
Each recovery pass's interval reservation is tracked per combo in memory and resets on proxy
restart or combo selection-state reset; the cooldowns themselves stay persisted. Existing
cooldown-wait behavior is unchanged when disabled.

A recovery pass belongs only to the request that reserved it; other requests still
observe the saved cooldowns. That reservation follows the request through cooldown
waits and JEV selection. A target that becomes usable again during a wait can still
be retried if its cooldown has not changed. A newer cooldown cancels that target's
reservation. Success clears only the unchanged cooldown of the target that answered;
untried targets and newer failures keep their cooldowns.

## Suggested combos

When settings change before a suggestion is saved, Combos refreshes the suggestions and displays a message. Saving checks the current exclusions and spend consent.

The proxy enforces these rules on every save. The dashboard can briefly show an action that the proxy then refuses, for example right after settings change in another tab or through the CLI. The proxy answers with HTTP 409, and the workspace reloads the saved settings and combos so the cards match what the proxy allows.

In the Combos workspace, **Generate** opens a failover draft for a model served by multiple providers. **Add to combo** offers missing targets for an existing combo. Dismissed cards stay hidden in this browser. Use **Exclude providers…** to filter both kinds of suggestions. The proxy stores your selection as `comboSuggestionExcludedProviders` in `config.json`. When appending suggestions, the server uses the more costly tier from the active and saved configurations. It treats existing targets explicitly marked as metered as pay-per-use and preserves the relative order of existing targets. Every suggested target can incur paid usage, including subscription channels such as Codex with purchased credits, Grok with Extra Usage, and Kimi Code with Extra Usage. To save a draft, check **Allow paid targets**. To append, first enable paid targets in the existing combo. The proxy saves every suggested target as `metered: true`. The exclusion control stays available after dismissing all cards. Changing an exclusion disables suggestion actions until the dashboard reloads the saved settings, even if the save response is lost. If suggestion settings fail to load, select **Retry**. If saved settings change before you save a suggestion, the workspace refreshes the cards using the current exclusions and paid-target consent. If **Add to combo** is disabled, run `ocx combo update <id> --allow-metered-targets on`, replacing `<id>` with the saved combo ID. The next combo refresh makes the action available when there are eligible targets to add.
