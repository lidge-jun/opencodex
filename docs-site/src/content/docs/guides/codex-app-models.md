---
title: Codex App model picker
description: How opencodex models appear in Codex App, Codex CLI, and Codex TUI through the shared Codex catalog.
---

opencodex does not patch Codex App. It writes the same Codex configuration and model catalog that
Codex CLI/TUI use. The app-server reads that shared state, but some Codex Desktop releases apply a
second remote model allowlist in the renderer and can still remove routed rows from the picker.

OpenAI entries use two credential routes: native Codex login and the namespaced
`openai-apikey/<model>` API-key transport. Changing `codexAccountMode` between Pool and Direct by
itself does not change picker ids. When account-qualified picker rows are enabled by
`codexAccountPickerEnabled` and `codexAccountNamespaces` has eligible selectors whose
mapped accounts still exist, however,
opencodex adds separate `<selector>/<native-openai-model>` rows for the mapped accounts and hides
the bare native rows from the Codex picker. Selector labels are user-chosen public names with no
built-in account-role meaning. Selecting a qualified row uses only its mapped account, does not
change the active Pool account, and fails closed instead of switching accounts when the target is
unavailable. If Codex's account-scoped catalog contains a visible, API-supported OpenAI-family id
that is not yet in opencodex's static set, the exact id is preserved as a selector-qualified row
for eligible main-account selectors; it is not copied to an unrelated account and is not added to
the bare or API-key model list. The row is matched on the field shape a real catalog row has,
which filters malformed entries — it does not prove the id came from an upstream response, since
the cache is a user-owned file. See [Exact Codex account selectors](/reference/configuration/routing/#exact-codex-account-selectors).

`gpt-daybreak-blue-latest` is account-gated. opencodex checks each authenticated ChatGPT account's
own Codex model roster before advertising or routing it. In Pool mode, the bare row exists only when
at least one eligible Pool account reports the slug. In Direct mode, the bare row follows the main
account used by the local catalog, and each request also checks the forwarded caller credential (or
the stored main credential when an OpenCodex admission bearer is substituted). A
`<selector>/gpt-daybreak-blue-latest` row exists only when that selector's mapped account reports it.
Pool routing excludes unentitled accounts. If no roster can be confirmed, the gated row fails closed
instead of spending a prompt on an upstream 400.

When the catalog is rebuilt after a Pool account's login or the stored Direct-mode login changes,
opencodex ignores a cached account-gated listing if it can confirm the stored login differs.
The picker may still show an old row until the catalog is refreshed; run `ocx sync` to rebuild it.
If the current login cannot be read, the cached listing may still be included until it expires.
Seeing a model in the picker is not proof that your current login can use it; request-time
access checks are unchanged.

If a request says OpenCodex could not confirm access, check the model list for the account
selected for that request. A missing or inconclusive list leaves access unknown. An omission
is evidence of denial only for an account whose confirmed list was obtained with a client
version that can discover the model. Pool messages describe the accounts OpenCodex checked.
A local HTTP 400 for these checks occurs before the generation request reaches OpenAI.

`gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna` and `gpt-6-astra` are deliberately **not** gated that
way: they are listed on every install, whatever the entitlement roster says. opencodex asks upstream
under a client version new enough to return them, but it cannot make an answer appear — an
unconfirmed account, a timed-out lookup or a shard that has not caught up would otherwise make the
model disappear from the picker with no explanation. Listing them means the request is sent and you
see the real upstream status instead. An account that does not have one of these models will get an
upstream refusal at request time rather than an absent row, and in a multi-account Pool the request
is no longer steered to the account that owns the model first. `disabledModels` is the lever for
hiding any of them.

A native model that the newer discovery roster finds, but the installed client's roster does not list, keeps the access programs from that discovery row on its bare picker row. Desktop can treat the row as a normal native model when `cyber` is a list of strings that includes `standard`. Values that are not string lists are dropped. An explicit value from the installed client's roster, including an explicit empty grant, wins. An account-qualified row does not inherit this discovery grant. It uses only the roster of the account that row selects.

A separate, explicit `customModels` entry can expose the same selection as
`openai/gpt-daybreak-blue-latest` through the canonical Codex-login forward provider:

```json
{
  "customModels": [
    {
      "id": "daybreak-codex-forward",
      "provider": "openai",
      "modelId": "gpt-daybreak-blue-latest"
    }
  ]
}
```

Only that exact provider, endpoint, and model id receive the pinned Sol capability snapshot:
a 272,000-token window with automatic compaction at 244,800 by default. Setting the model window to 872,000 moves compaction to 784,800. The row also inherits native reasoning and Codex tool
metadata. On Codex login, OpenCodex checks the selected account for `gpt-daybreak-blue-latest`
and then selects a concrete model that the same account lists for `daybreak_blue`. By default OpenCodex selects the newest eligible model. Pin a model in the OpenAI (Codex login) provider settings to require that exact model. In the request log, `wireModel` is the model sent.
`servedModel` is present when the upstream response identifies a serving model that OpenCodex
can record. The picker label alone establishes neither the serving model nor Daybreak access.

For the public Responses API, OpenAI documents `gpt-6-sol` with `access_programs.cyber` set to
`daybreak_blue`. This requires an approved API organization and a key from a non-default
project where an organization owner has enabled the approved level. [OpenAI's Daybreak API guide](https://developers.openai.com/api/docs/guides/daybreak)

The separately billed
`openai-apikey/daybreak-blue-latest` API row is a different route and its 1,050,000 / 922,000 limits
are never copied into the Codex-login row.

For custom Astra and Daybreak rows on that canonical `openai` Codex-forward destination,
explicit `reasoningEfforts` are bounded by the model's pinned Codex capabilities. A custom
`["none", "minimal", "low"]` becomes `["low"]` in the catalog; a nonempty list with no
supported values also falls back to the native default as a single choice. An explicit `[]`
stays empty and has no advertised default. A declared default is retained only if it belongs to
the resulting list; otherwise the native default is used when present, then the first surviving
choice. Stored custom configuration is unchanged, and repeated syncs do not add `max` back to a
narrow custom list.

The same catalog bound applies when the custom model id has pinned native capability metadata,
including an arbitrary gateway such as `YYLJ/gpt-6-astra`. Desktop validates the model id, so
`none` and `minimal` are stripped from that catalog row. Full native identity still requires the
exact provider, destination, and capability-backed model identity; a gateway does not inherit
Responses Lite, multi-agent, or native windows from its name.
Codex's native Astra `ultra` choice is retained: it is a client delegation mode converted to a
supported wire effort, distinct from the [API model's effort list](https://developers.openai.com/api/docs/models/gpt-6-astra).
Catalog normalization does not rewrite existing thread settings. Request-time native effort
clamps remain canonical-forward only.

When the `codexAccountNamespaces` map is empty, account-qualified picker rows are off. If
`codexAccountPickerEnabled` is omitted with a non-empty map, they are treated as enabled for
backward compatibility. Set it to `false` to hide generated qualified rows and restore bare native
rows in the picker without deleting mappings or disabling exact
`<selector>/<native-openai-model>` routing.

API GPT-5.6 and Daybreak entries use
1,050,000 context / 922,000 max input, and `*-pro` picker ids resolve to the base wire model with
`reasoning.mode: "pro"` while logs, usage, and picker state keep the virtual id.
The API catalog is fixed to exactly ten ids: `gpt-5.5`, `gpt-5.6`, Sol/Terra/Luna, their three Pro
virtual ids, `daybreak-red-latest`, and `daybreak-blue-latest`; there is no generic
`gpt-5.6-pro` alias.
Compact requests keep the selected tier but send the base model without a reasoning object.

Select the credential route represented by the picker id. Change Pool/Direct on the Providers page;
`<selector>` below is a user-chosen public label mapped through `codexAccountNamespaces`:

```text
gpt-5.6-sol                         # bare Codex-login route via Pool or Direct
<selector>/gpt-5.6-sol              # stored Codex account mapped by that selector
openai-apikey/gpt-5.6-sol           # API key
openai/gpt-daybreak-blue-latest     # explicit Codex-forward custom row (272,000 by default, up to 872,000)
<selector>/gpt-daybreak-blue-latest # account-qualified native id, only when that account reports it
openai-apikey/daybreak-blue-latest  # separate API-key route (1,050,000 / 922,000)
```

Fresh installs and configs with no saved mode default to Pool. Current configs use marker 2 and
retain the shipped v1 source at `~/.opencodex/config.json.pre-openai-tiers-v2.bak`; restore it with:

```sh
cp ~/.opencodex/config.json.pre-openai-tiers-v2.bak ~/.opencodex/config.json
```

Earlier v1 three-provider configurations migrate automatically into the single option-aware row.

## Desktop remote-allowlist limitation

If `codex debug models` and app-server `model/list` contain a routed model but Desktop does not show
it, check the upstream [Codex issue #19694](https://github.com/openai/codex/issues/19694). With the
remote `use_hidden_models` policy active, Desktop can keep only ids in its native
`available_models` list and can also display native rows whose catalog visibility is `hide`.
Catalog refreshes and proxy restarts alone cannot change that renderer policy.

For an equivalent routed model, opencodex provides an explicit, default-off native-alias combo mode.
It publishes an allowlisted bare slug with an honest custom display label and routes that exact slug
through the configured combo before canonical OpenAI routing. It also omits disabled bare native
rows from the effective catalog while compatibility aliases exist, so Desktop cannot resurrect
them by ignoring `visibility`. See [Codex Desktop native-allowlist compatibility](/guides/combos/#codex-desktop-native-allowlist-compatibility)
for the command, disable-key semantics, and safety constraints.

### What this means for a disabled native model

By default, without a native alias configured, disabling a bare native GPT slug does not remove it from the
catalog. The row stays with `visibility: "hide"`, which `/v1/models` and the dashboard both honour
— they stop listing the model — while Desktop, under the policy above, can keep showing it. So the
model can still be picked in Desktop after you disabled it, and the surfaces disagree about whether
it exists.

Picking it is not rejected for being disabled. `disabledModels` controls catalog visibility, not
admission, so the request is routed by the ordinary rules as though the model were enabled: the turn
runs on the model you disabled, or fails on whatever path that id resolves to. Either way the
outcome is not the one the toggle implies.

The row is retained deliberately. It holds the real upstream metadata, so re-enabling the model
restores that metadata instead of a synthesized guess. To omit disabled native rows without a
native alias, set `"omitDisabledNativeModels": true` in `config.json` and run `ocx sync`.
The option defaults off. Sync, the generated cache, and Codex-shaped HTTP discovery omit the
disabled rows while retaining a separately validated native inheritance template, so routed
rows keep their input and tool metadata even when the only template row was disabled.
Direct requests to a disabled native id still route normally. A `nativeAlias` combo also keeps
its existing omission behavior independently of this flag.

If Codex's `config.toml` pins a root `model` that this proxy does not expose — a disabled model
among them — every new session starts on a model opencodex does not serve. `ocx doctor` reports
that under **Codex default model exposure**, as a warning rather than a failure, and says when it
could not determine the exposed set at all.

## Integration path

`ocx init`, `ocx start`, and `ocx sync` wire the shared Codex config and catalog into the proxy; see
[Codex Integration](/guides/codex-integration/) for config injection, catalog sync, shims, WebSocket
fallback, and restore mechanics.

## Native quota fallback limitation

When the Codex app exhausts its native five-hour quota it can switch to a reserve
fallback model and grey out the other rows in its picker. Reported in
[#2813](https://github.com/lidge-jun/opencodex/issues/2813), that gating also hides routed
opencodex rows, even though those use unrelated provider credentials and consume none of the
ChatGPT quota.

This gate is applied by the client before a request reaches the proxy, so opencodex cannot lift
it. Routed rows are written with `visibility: "list"`, catalog filtering consults only
`disabledModels` and each provider's `selectedModels`, and no quota value takes part in routed
visibility.

Selecting a routed model explicitly does not go through the picker. Set the model in
`config.toml`:

```toml
model = "anthropic/claude-sonnet-5"
```

or send it directly:

```bash
ocx access test anthropic/claude-sonnet-5 --protocol responses
```

Both paths route correctly **once the request reaches the proxy** — that part is covered by
tests. The Codex desktop app, however, does not send the configured model while reserve mode is
active: it decides reserve from its own `wham/usage` poll (`luna_reserve` upsell plus an allowed
`gpt-reserve` additional limit) and forces the model setting to `gpt-reserve` before the request
leaves, so the `config.toml` route is overridden in the app. Use `ocx access test`, Claude Code
through the proxy (`ocx claude`), or any direct `/v1` client until the window resets. See
[Routed models during Codex reserve mode](/guides/codex-integration/#routed-models-during-codex-reserve-mode).

## Why routed models show up

Codex's model picker expects Codex-shaped catalog entries. opencodex builds routed entries by cloning
a native Codex model template, then replacing the routed model identity:

```text
slug = "anthropic/claude-sonnet-..."
display_name = "anthropic/claude-sonnet-..."
visibility = "list"
```

The clone keeps strict-parser fields such as reasoning levels, shell type, API support flags, and
base instructions. opencodex then removes native-only capabilities that the route cannot honor,
including OpenAI service-tier metadata.

## Current stable model coverage

The native fallback set includes `gpt-5.5` and GPT-5.6 Sol/Terra/Luna.
For the GPT-5.5 family, opencodex preserves
the installed Codex catalog's richer live entries and only synthesizes a missing entry. The bundled
upstream snapshot is used only for GPT-5.6, where it supplies the real per-model identity and
metadata instead of an older-template approximation.

| Route | Picker ids and catalog metadata |
| --- | --- |
| Codex login (account-qualified rows disabled) | Bare native ids such as `gpt-5.6-sol`, `gpt-5.6-terra`, and `gpt-5.6-luna`; Pool or Direct is selected through `codexAccountMode`. GPT-5.6 rows default to a 272,000-token window, extendable to 872,000. `gpt-6.1-terra`: 500,000 default / 872,000 long context. |
| Codex login (account-qualified rows enabled with eligible selectors) | One `<selector>/<native-openai-model>` row per eligible selector and supported native model; each row uses only its mapped account, and bare native rows are hidden from the picker. Native metadata and context windows are preserved. |
| Codex login (explicit Daybreak forward row) | `openai/gpt-daybreak-blue-latest` only when the exact `customModels` row is configured on the canonical `openai` provider. It checks Daybreak access, sends the selected Blue-compatible model, and uses the pinned Sol capability snapshot (272,000 context and 244,800 automatic compaction by default, or 872,000 and 784,800 with the extended window). |
| OpenAI (API key) | Namespaced models include `gpt-5.5`, `gpt-5.6`, Sol/Terra/Luna, the `*-pro` virtual ids and the Daybreak aliases (1,050,000 context; 922,000 max input). `openai-apikey/gpt-6.1-terra` adds 1,050,000 context and 128,000 max output. |
| OpenRouter | `openrouter/openai/gpt-5.6-sol`, `openrouter/openai/gpt-5.6-terra`, `openrouter/openai/gpt-5.6-luna` (922,000) |
| OpenRouter | `openrouter/openai/gpt-6.1-terra` (1,050,000) |
| Cursor | Static fallback includes `cursor/gpt-5.6-sol`, `cursor/gpt-5.6-terra`, and `cursor/gpt-5.6-luna` (1,000,000), plus regular/Fast rows for Grok 4.5, 4.6, and 4.7 (500,000); 4.6 and 4.7 add `xhigh`, and live account discovery decides which rows remain visible. |
| xAI | Live discovery is authoritative. The fallback catalog includes `xai/grok-4.6` and `xai/grok-4.7` and defaults to `xai/grok-4.5`; all three have 500,000-token windows. Grok 4.6 and 4.7 expose `low` / `medium` / `high` / `xhigh` (upstream default: `high`), while Grok 4.5 stops at `high`. |

The pinned GPT-5.6 entries preserve the exact upstream ladder. Sol and Terra expose `low` through
`ultra`; Luna stops at `max`. Sol defaults to `low`, while Terra and Luna default to `medium`.
The explicit Codex-forward Daybreak Blue row inherits Sol's reasoning levels and default unless overridden. Setting `reasoningEfforts: []` advertises no levels or default.
`ultra` is a client-facing choice for maximum reasoning plus proactive delegation and reaches the
backend as `max`. A picker entry only means the catalog is ready: the connected account or API key
must still be entitled to use that model.

## Native and routed model toggles

When discovery automatically hides new models or adds them to a custom selection, it keeps those choices while the models remain in the active list or removal history. Later updates can retire automatic entries once both lists forget a model. Existing unmarked choices and edited lists are preserved.

The dashboard Models page exposes `disabledModels` toggles for bare native ids and routed
`provider/model` ids. Account-qualified `<selector>/<native-openai-model>` ids are also supported by
`disabledModels`, but the dashboard does not list or toggle those exact selector rows; add them to
the configuration manually:

- Routed ids are namespaced (`provider/model`). Disabling one excludes it from the synced catalog
  and `/v1/models`.
- Account-qualified native ids use `<selector>/<native-openai-model>`. Adding one to
  `disabledModels` hides only that selector row.
- Native GPT ids are bare slugs. Disabling one keeps its catalog entry but changes `visibility` to
  `hide`, preserving the exact entry for a later re-enable; it hides the bare row and every
  selector-qualified clone for that model from discovery.
- With at least one native-alias combo configured, disabled bare native rows are omitted rather than
  retained hidden because affected Desktop releases ignore the hidden flag. A bare native slug
  shadowed by a native alias is also omitted from the Models page, so it has no native switch there;
  only unshadowed native rows remain switchable. Sync restores pristine native metadata when an
  unshadowed disabled row is re-enabled.
- Unshadowed native rows come from the supported static set, so a disabled unshadowed model stays
  visible in the dashboard and can be turned back on.

The visibility pass runs after snapshot upgrades, and the management API refreshes the catalog and
forces Codex's model cache stale after a toggle.

## Multi-agent surface mode

The Models-page v1/base/v2 control changes which Codex collaboration surface each picker entry uses;
see [Sub-agent Surface](/guides/sub-agent-surface/) for the canonical mode, delegation, inheritance,
fallback, and encrypted-task behavior.

## Reasoning top tiers

Reasoning-tier visibility is independent of the v1/base/v2 surface mode. Generated reasoning-capable
entries advertise `max` so direct sub-agent effort overrides validate; current generated routed
entries and older native GPT entries also advertise `ultra`. Exact upstream GPT-5.6 ladders are
preserved, so Luna has `max` but no `ultra`.

On the wire, routed adapters map or clamp unsupported tiers. For older native models whose real
ladder stops at `xhigh`, `nativeEffortClamp` maps a direct `max` or an `ultra` selection to `xhigh`
(for example, GPT-5.5). Sol, Terra, and Luna have a real `max` rung.
The ChatGPT backend itself accepts `none` through `max`, so a native ChatGPT request never forwards `ultra` as-is:
native models with a real `max` rung receive `max`, including Astra, GPT-6.1 Sol and GPT-6.1 Terra whose ladders
list `ultra`, while older models such as GPT-5.5 receive `xhigh` as above. This applies to
`/v1/responses` and `/v1/chat/completions` alike. The native clamp does not apply to routed model IDs: a routed
OpenAI Chat passthrough can copy a declared `reasoning_effort: "ultra"` to its provider unchanged,
while the ordinary translated adapter maps `ultra` to `max`.

Catalog advertisement of the two top tiers is unconditional: `ocx sync` no longer removes `max` or
`ultra` when the installed Codex binary is too old to offer them — Codex versions without those
rungs are out of support, and hiding them from current clients costs more than it buys. Other
rungs are still intersected with the observed runtime ladder, and a clamp diagnostic recorded by a
previous binary stops applying once the binary at that path reports a different version (the
in-place upgrade case), so `ocx status` and `ocx doctor` stop warning about a clamp the upgraded
runtime no longer needs.
Catalog visibility is not entitlement: advertising `max`/`ultra` does not guarantee the upstream
account or provider accepts the tier, and for older native models whose real ladder stops at
`xhigh` the wire clamp above still maps the selection down at request time.

A newly released GPT model can work before OpenCodex has built-in details for it. Once your account's live model list includes the model, OpenCodex uses the reasoning levels from that list. Until then it passes `max` through unchanged for GPT-5.6 and later, and lowers it to `xhigh` for older models. OpenAI can still refuse `max` if the new model does not support it. OpenCodex also reads the `models_cache.json` format written by current Codex versions.

## Auto speed

Open **Models → Model settings → Auto speed** to add **Auto** to rows that already offer
Fast or Ultrafast. Refresh the client's model list after changing the setting. **Use Auto by default**
sets the catalog default for clients that honor it. A saved client choice can take precedence.
Select **Auto** in the speed picker to request it explicitly. Omitting `service_tier` leaves
the existing Fast policy in effect. For example, forced Fast can still send `priority` on an
eligible route. Manual speed choices keep their usual behavior.

For each Auto request the proxy picks the route and account as usual. It then selects the fastest
permitted tier whose projected consumption stays within every observed quota window until reset.
The default reserve is 5%, so the forecast must stay at or below 95% used. A reserve is a planning
target. A change in demand or use by other clients can still exhaust a window.
The reserve accepts whole percentages from 0 to 99. For example, after enabling Auto,
`ocx config set autoSpeed.quotaReservePercent 10` sets a 90% usage target. Invalid settings
in `ocx config set` or `ocx config import` leave the saved configuration unchanged.
If a window is already full, Auto uses Standard even with a 0% reserve.

Models on the same Codex subscription share a quota. Auto keeps the account's full usage
and estimates speed from intervals when the proxy sent only the selected model. It uses
the model sent upstream, so a direct request and a Combo targeting that model can share
evidence. A Fast interval on one model cannot establish the Fast rate of another.

For GPT-6.3 Astra, Auto uses measured Fast consumption where available. For intervals
labelled as GPT-6.3 Astra at Standard, it estimates Fast would use twice as much quota.
The account reading already reflects model costs. Auto never divides it by a model multiplier.

Suppose Auto has labelled **every interval** in the forecast as GPT-6.3 Astra at Standard.
If the account has used 60% and would use another 16 percentage points at Standard, the
Fast forecast is 92% (60 + 2 × 16), within the default 95% target. Usage on other models
or an interval with no label, such as the first one after a restart, can change the estimate.

Auto projects usage from the time of the latest reading through reset. Speed history includes
manual requests and native compaction sent with that account on models that share its quota.
Local refusals and metered gateways do not contribute. Refreshing the same account's credentials
preserves its history. A drop in usage breaks the trend even when the reset time is missing.
If two readings at the same instant both include valid reset times but disagree on usage,
Auto restarts that window's trend. An increase without a reset time leaves the history unchanged.
If a window disappears before its known reset, Auto stays at Standard until it has enough
fresh evidence for that window or the period ends.
The local file keeps recent samples and hashed model identifiers within 8 MiB.

Each window needs at least three readings in the current period. At least two intervals
with the selected model must total 30 minutes for a five-hour window or six hours for a
weekly or monthly window. They need not be consecutive. Intervals with mixed or unknown
models, including older history without model identifiers, still count toward account usage
but cannot satisfy that minimum. When recent usage has risen, Auto needs to see some of
that increase in an interval with only the selected model. For example, after several days
using only GPT-6.3 Astra, switching back to GPT-6.2 Astra can start at Standard until Auto
sees fresh usage on that model.

An interval adds no consumption to the forecast if the quota reading stays flat and the
interval has no speed label. A send up to 15 minutes before the interval can still affect
its label. If that send used another model, Auto can still budget for the selected model's
usage during the interval.

Stale or incomplete evidence, API-key routes and providers without comparable subscription
windows use Standard under Auto.
This includes direct and Combo requests sent over native Chat or Messages. The proxy removes
the Auto setting before sending them and records Standard only when the send starts.
Ultrafast also needs an enabled tier and a current grant for the serving credential.
If the request's policy excludes that account from Ultrafast, Auto uses Fast when allowed
and sustainable, or Standard otherwise. It checks the policy again when retrying.
If an Ultrafast grant expires while the request waits in the queue, the proxy refuses that send.
The Combo target remains available for the next request.
For sent requests, the details show the selected speed, the tier sent and the reason. When a forecast is available,
they also show the current percentage and projected use at reset for each permitted speed. A projection
above 100% means demand would exhaust the window before reset. The upstream tier echo is separate.
Turning Auto speed off removes the added choices on the next catalog refresh.
The previous default returns only if the model still offers that speed.

## Fast tier rules

Codex stores fast mode as:

```toml
service_tier = "fast"

[features]
fast_mode = true
```

But the model catalog and runtime request tier id use `priority`. opencodex preserves that split.
Native OpenAI passthrough models keep fast support; routed providers are capability-gated —
`service_tier` is stripped only when the provider declares `supportsServiceTier: false` (the registry
classifies canonical OpenAI as `true`, DeepSeek and Volcengine Ark as `false`), while unclassified
custom gateways keep caller-supplied values untouched and never get an injection. A custom gateway
can opt in globally with `supportsServiceTier: true`, or narrowly with
`modelSupportsServiceTier: { "verified-model": true }`; an exact `false` narrows a provider
default of `true`, while provider-level `false` remains fail-closed. The same final adapter/model
decision controls both catalog metadata and runtime injection, so the fast option is never
advertised where it cannot be honored. An `openai-chat` destination can authorize every otherwise
eligible model with `chatServiceTier: true`, or authorize only exact models with
`modelSupportsServiceTier`; Responses routes do not need that extra Chat wire authorization.

### Selecting Flex in Codex

On the official OpenAI API (Responses with an API key), choose your usual model and
select **Flex** from its speed menu. No second provider or API key is needed. Keep
OpenCodex's global Fast mode on **Auto** (`fastMode` unset): `true` sends `priority`,
and `false` removes `service_tier`, even when the picker still offers Flex.
The menu advertises Flex only for exact models in [OpenAI’s Flex pricing
table](https://developers.openai.com/api/docs/pricing?latest-pricing=flex), such as
`gpt-6-sol`. GPT-6.2 Astra and Sol keep their existing options. Standard remains
the default. Batch is a separate asynchronous job API, not an interactive speed.

If OpenAI returns **429 Resource Unavailable**, retry later with Flex, or pick Standard
yourself if latency matters more than price. The direct route does not switch your speed
or rotate API keys for shared Flex capacity. A configured same-key retry keeps Flex.
Usage estimates use published Flex prices when the official response confirms that tier,
unless operator-defined model prices or provider-credit charges take precedence. When
published Flex prices apply, cache writes without a distinguishable billing duration are
left unpriced.

For other routed providers and models verified to accept `service_tier: "flex"`, explicitly
declare Flex support alongside the existing Fast wire. Merge these fields into the
**existing** `providers.nanogpt` entry (do not replace its URL or credentials):

```json
{
  "modelSupportsServiceTier": { "openai/gpt-6-luna": true },
  "fastWire": {
    "kind": "service-tier",
    "canonicalToWire": { "priority": "priority", "flex": "flex" },
    "foreignCallerTiers": "verbatim"
  }
}
```

With an eligible `openai-responses` route, the Luna row advertises Standard,
Fast and Flex in Codex's speed selector. For an `openai-chat` route, also set
`chatServiceTier: true` **only if** the upstream Chat Completions endpoint supports
caller-provided service tiers. The `fastWire` mapping is **provider-wide**:
other service-tier-eligible routed models in the same `providers.nanogpt`
entry can also advertise Flex when the catalog publishes them as ordinary routed
rows, even when they are not listed in `modelSupportsServiceTier`. That map is not
an allowlist excluding other eligible models. Combo-namespace and native-alias
rows are **not** published with Flex. Verify Flex support for **every** eligible
ordinary routed model;
if only Luna supports Flex, configure it in a separate provider entry with
no other Fast-eligible models. Do not infer Flex support from Fast alone.

Keep OpenCodex's global Fast mode on **Auto** (`fastMode` unset), as forcing
Fast or Default overrides the caller's Flex choice. After `ocx sync`, refresh the
Codex model list. Select **Flex** from the speed selector, or use
`/model <routed-id> --speed=flex` in Codex CLI. This is a **selectable tier**,
not a per-model forced default: switching models does not force Flex automatically.
The tier is forwarded as `service_tier: "flex"` and can still be declined by
the upstream; availability, cost and latency depend on the provider. Neither
the menu nor a request alone proves which tier was billed.

### Selecting Ultra Fast in Codex Desktop

For a provider that supports `service_tier: "ultrafast"`, declare that wire mapping once.
opencodex then publishes **Ultrafast** in the routed model's native Codex speed menu;
there is no need to edit `opencodex-catalog.json` after every sync.
For example, merge these fields into an API provider configured for GPT-6.1 Sol:

```json
{
  "models": ["gpt-6.1-sol"],
  "modelSupportsServiceTier": { "gpt-6.1-sol": true },
  "fastWire": {
    "kind": "service-tier",
    "canonicalToWire": { "priority": "priority", "ultrafast": "ultrafast" },
    "foreignCallerTiers": "verbatim"
  }
}
```

The mapping applies to every Fast-eligible model on that provider. Use a separate provider
entry if only some of its models support Ultra Fast. Keep opencodex's Fast mode on **Auto**
(omit `fastMode`) so the app's speed selection reaches the provider; forced Fast sends
`priority`, and forced Default drops the tier. Refresh the model catalog, restart Codex
Desktop if it still has the old list, select the routed model, then choose **Ultrafast**
in its speed menu. Standard remains the default.

Only an eligible `service-tier` wire with an explicit `ultrafast → ultrafast` mapping adds
this choice to routed rows; ordinary Fast support or a GPT-like name is insufficient.
Removing the mapping or disabling that model's service-tier support removes the generated routed choice
from both the catalog and cache on the next successful sync.
The active declaration also controls the Ultra Fast choice when Codex loads its model list over HTTP.
[Fast and Ultrafast for Combos](/guides/combos/#fast-and-ultrafast-in-codex)

For native Codex Pool requests, Ultra Fast uses the existing account selection strategy
among accounts whose live authenticated model roster offers Ultra Fast for the requested model.
The roster is requested at a trusted client version new enough to list every pinned GPT-6.x row.
Accounts with a known exhausted usage window are excluded, even when credits are enabled. Set `ultraFastAccountIds`
in the Home configuration to restrict this pool further (for example, `["work-account"]`).
Omit the list to allow any eligible account. An empty list disables Ultra Fast Pool dispatch.
OpenCodex rechecks the active allowlist and usage window before sending a request.
Use the dashboard allowlist editor or `ocx system settings --ultra-fast-accounts <all|none|id[,id...]>` to change it.
Malformed values with recoverable account IDs are salvaged; unrecoverable values and persisted `null`
keep Pool Ultra Fast off and are flagged in the dashboard.
If the stored main account cannot refresh its token, another eligible account can serve the turn.
When no eligible account is available, the request fails before generation. Normal and Fast use the ordinary pool.

For routed rows, `ultraFastTier` retains independently supplied Ultra Fast tiers from the
same exact persisted row; generated routed tiers are not treated as operator-supplied.
For bare native `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6.2-astra` and `gpt-6.2-sol` rows and their trusted account-bound clones,
enabling `ultraFastTier` offers Ultrafast in both the generated catalog and the live
`/v1/models?client_version=…` list without changing the native default tier.
For an account-bound row, a confirmed observed roster that lacks the model
withdraws the generated Ultrafast choice; an unobserved roster leaves the switch-driven choice in place.
Disabling it withdraws only native tier metadata tracked as generated;
independently supplied or edited native tier descriptors are preserved.

[OpenAI's speed guide](https://learn.chatgpt.com/docs/agent-configuration/speed#ultrafast-mode) documents
Ultrafast for GPT-6.2 Astra and Sol alongside GPT-6 Astra and GPT-6.1 Sol. API access and
[Codex plan/workspace access](https://learn.chatgpt.com/docs/agent-configuration/speed)
are separate. A menu choice does not grant provider access or guarantee measured speed;
Ultra Fast increases usage/cost, and Codex's own feature requirements still apply.

## Subagent selection

Codex sorts picker-visible catalog entries by ascending `priority` and advertises the first five as
`spawn_agent` model overrides. The dashboard Subagents page can select and save up to five bare
native ids or routed `provider/model` ids. Manually configured `subagentModels` also accepts
account-qualified `<selector>/<native-openai-model>` ids. The dashboard retains these exact saved
ids, including models missing from the current catalog, when saving the roster. opencodex assigns low
catalog priorities in the selected order; when account-qualified picker rows are enabled, bare native selections
expand into selector-qualified groups. Other models remain callable by exact id.

The featured-model list is separate from the Dashboard's **Sub-agent delegation** selection. It
controls which overrides Codex offers first; it does not select a model or trigger delegation by
itself.

## Desktop remote servers

Codex Desktop's remote-server mode filters the picker against the client's own
`available_models` allowlist (active when the remote `use_hidden_models` setting is on). Routed
catalog entries are still loaded and served - `model/list` returns them and the bundled CLI reads
them - but the Desktop renderer drops anything that is not on that native-only allowlist before
rendering. opencodex has no hook into that list; the upstream bug is tracked at
[openai/codex#19694](https://github.com/openai/codex/issues/19694).

Until Desktop exposes a control for the allowlist:

- Set the model directly in `~/.codex/config.toml` on the remote machine, for example
  `model = "input/grok-4.5"`. The picker may show `Custom`, but requests still use the configured
  routed model.
- Use Codex CLI or TUI instead of the Desktop picker; they do not apply the allowlist and list
  routed models normally.

## Refreshing model state

If the picker still shows stale entries, refresh the catalog and restart the target Codex surface:

```bash
ocx sync
```

opencodex rewrites `models_cache.json` with a deliberately stale cache wrapper whenever catalog
visibility, priority, or metadata changes, so the next Codex model refresh reads the new catalog.

After a catalog or model-cache write, OpenCodex invalidates its cached app-server observation so the next request checks process freshness again. A configuration sync also invalidates the observation when catalog contents are unchanged. This refresh does not restart Codex processes.

## Experimental Skydive routing on Windows, macOS and Linux

The Codex model picker and `ocx sync` do not change the Skydive engine.
**A client must support an external engine URL and a dedicated bearer.** Compatibility
with the retail Skydive app is unverified. If your build has no external engine setting,
starting this listener alone will not reroute the app.

### Select a vision model and try a saved image

Start a local OpenCodex proxy that accepts loopback model discovery and Responses
requests. From this version's checkout root, prepare the worker, list models and
replace the sample ID with an ID that advertises image input. The selected provider
receives the prompt and image and may charge for them.

On Windows, use PowerShell with Python 3.14.

```powershell
bun install --frozen-lockfile
py -3.14 -m venv native/skydive/.venv
.\native\skydive\.venv\Scripts\python.exe -m pip install --only-binary=:all: -r native/skydive/requirements.txt
```

On macOS and Linux, use the following commands.

```sh
bun install --frozen-lockfile
python3 -m venv native/skydive/.venv
native/skydive/.venv/bin/python -m pip install -r native/skydive/requirements.txt
```

Then run these commands on any of the three platforms.

```sh
bun src/cli/index.ts chatgpt skydive list
bun src/cli/index.ts chatgpt skydive set 'provider/vision-model'
bun src/cli/index.ts chatgpt skydive ask --image ./example.png 'Describe the toolbar'
```

The saved choice belongs to this OpenCodex home. To override it just once, pass
`--model <id>` before the question. On Windows and macOS, replacing `--image <file>`
with `--screen` sends one screenshot of your entire primary display to the selected
provider. Close sensitive windows first. macOS requires Screen Recording permission.
You can use `ask` without configuring an external engine.

`ask` prints up to 8192 characters and marks longer answers as shortened. Add `--json` before
the question for a script. The `status` is `answered`, `not_sent` (failure before dispatch)
or `unconfirmed` (for example, a lost reply or an invalid worker report). In the last case the
provider may already have the image. Check before sending it again to avoid a second charge.

### Let a Codex agent ask about an image

Register one tool named `skydive_ask` with Codex. Finish the steps above first, including
`set`. Give the absolute path of a folder that holds only images the agent may send.

```sh
codex mcp add skydive -- bun /absolute/path/to/checkout/src/cli/index.ts chatgpt skydive mcp --root /absolute/path/to/screenshots
```

Then add these lines to the new `[mcp_servers.skydive]` table in Codex's `config.toml`. On
Windows, write the path in single quotes.

```toml
cwd = "/absolute/path/to/checkout"
required = true
```

- **Always set `cwd` to a folder that you trust.** Otherwise the tool starts in the project
  that Codex has open, and Bun applies the `bunfig.toml` and `.env` files it finds there.
- Without `required`, Codex may send its first request before the tool is ready. With it,
  Codex starts no session while the tool cannot start, for example after you delete the
  `--root` folder. Run `codex mcp remove skydive` to recover.
- An installed `ocx` can replace `bun` and the source path. Add `--worker-dir` with the
  absolute path of the matching version's `native/skydive` folder. Keep `cwd`.
- With a custom `OPENCODEX_HOME`, put `--env OPENCODEX_HOME=/absolute/path` before `--`.
  Codex does not pass that variable on by itself.
- Repeat `--root` to allow more folders. Use dedicated local folders on Windows x64, macOS or
  Linux. A drive or filesystem root is refused. The tool resolves folder aliases at startup.
  Restart the tool if you replace a folder.

Codex starts and stops this process with the session. It opens no port and also works when
the sandbox denies network access to shell commands. The agent passes an absolute image path
and a question. It cannot choose the model, capture the screen, move the pointer or read
files outside those folders. The tool refuses symbolic links and junctions within the folder,
files with multiple hard links and files larger than 20 MiB. If it cannot verify the path,
it stops before sending. The worker places transparent images on a white background and
removes file metadata before sending the image and question to the provider.

Codex normally asks before each call, because the image leaves your machine. `codex exec`
cannot ask, so it cancels the call. To allow every call, add
`default_tools_approval_mode = "approve"` to the same table. **A session with full access and
approvals turned off never asks**, even if that mode is `prompt`. Without a prompt, the agent
can send any image from those folders, and the provider may charge for each one.

An answer describes one saved image. It is not a click target. If the agent also controls
an app, let it capture the window again before it acts. If the agent's own model accepts
images, Codex can open the file without this tool.

### Switch models on a connected peer

For this optional listener, provide a trusted localhost certificate, its private key
and a separate random engine token file. Never reuse account or provider credentials.

Replace the paths below with your own files outside the checkout.

```sh
bun src/cli/index.ts chatgpt skydive --follow-model --cert /path/to/localhost.pem --key /path/to/localhost.key --token-file /path/to/engine.token
```

The source command above corresponds to `ocx chatgpt skydive` in a build with this feature.
Use `--worker-dir` with the absolute path to a trusted checkout's `native/skydive` directory
if running a compiled build. The listener accepts HTTPS offers at
`https://localhost:10101/realtime/sd/v1/connect`. Choose a model ID that accepts images.
Each typed request sends a screen frame and the prompt to the selected provider and may incur
charges. To change the destination for the next prompt, run
`ocx chatgpt skydive set <id>` in another terminal using the same OpenCodex home.
An active request keeps its original model. Replace `--follow-model` with
`--model <id>` at startup to pin one model for the listener's lifetime. Ctrl-C
stops the listener. These choices leave regular Codex conversations unchanged.

The default response is a short label. With `--control`, the listener can send the peer one
move or left-click command per request without a terminal prompt. The listener never moves
your local pointer. Use a client that reviews commands before executing them.
Voice input and continuous automation are unavailable. Setup and offline tests are documented
in the checkout's `native/skydive/README.md`.
