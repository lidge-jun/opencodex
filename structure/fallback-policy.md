# Fallback Policy

`src/combos/failover.ts` stops a structured `daybreak_red_strong_session_required` 403 instead of hopping to another target.

OCX-11. One resolver decides whether a request may be served from a different **model** or a
different **provider** than the one chosen or requested, and every site that would make such a hop
asks it first. Absent configuration allows every hop, which is the behavior before this policy existed.

## What is and is not a fallback

A hop's kind is decided by what changes between the target that failed (or is known unavailable) and
the next one: provider differs → `provider`; same provider, different model → `model`; same target
→ not a hop. `fallbackHopKind` in `src/routing/fallback-policy.ts` is the only classifier.

Rotation among the accounts or API keys of one provider pool for the same model is intra-pool
resilience and is not governed here: Codex pool account switches (`src/codex/routing/selection.ts`),
Anthropic OAuth rotation (`src/oauth/anthropic-routing.ts`), generic OAuth rotation
(`src/oauth/generic-account-failover.ts`) and API-key pool rotation (`src/providers/key-failover.ts`).
The rule recorded in `src/types/config.ts` that reactive 429 rotation cannot be switched off stands.
Same-target retries (`src/lib/upstream-retry.ts`), the Antigravity direct lane's per-request bridge
fallback and transport fallbacks keep their target and are not hops. Claude Code
`classifierFallbacks` (`src/claude/inbound-model-options.ts`) is a static mapping with no
availability check, so it never hops.

An explicit upstream replay refusal stops both retries and combo hops, including in quota-only mode with a matching backup model. A converted context-limit response retains the client retry veto. A zero-output
`response.failed` with `response.retryable: false` stays on the original target. Routed
compaction applies the same veto to a buffered failed Responses JSON result before reserving
a fallback send. Native Chat, pooled native Compact and the web-search sidecar check a bounded
copy of the upstream error body before recovery so a recognized refusal code can stop a resend
even without `x-should-retry: false`. Native Messages and native Responses apply the same check
before same-key 429 recovery, including when Messages uses the reset-only helper. These paths
retain the original response for quota observation.

A JEV decision from any supported decision service, including OpenAI Decisions, chooses among
request-eligible candidates; it does not grant permission to bypass this fallback policy.

[Auto speed](providers/jev-decision.md#loaded-advisory-quota) changes only the tier for the selected account.
Missing evidence for the selected wire model in a still-running window keeps Auto at Standard on that account.
An unavailable speed cannot enable a paid fallback. If a queued Auto upgrade loses its grant,
the local refusal stops that send without cooling the Combo target or authorizing a hop.

## Configuration and precedence

`fallback` in config.json (`src/types/fallback.ts`, read schema `src/config/schema/fallback-policy.ts`):
global `model`/`provider` booleans, `providers.<name>`, `routes.<selector>` and `devices.<id>` maps of
the same switches, and `devices.<id>.localFallback`. A malformed leaf reads as absent; diagnostics and
the load warning name the section. A whole-config write does not degrade: `validateConfigCandidate`
(`src/config/diagnostics.ts`) rejects a malformed `fallback` section through `fallbackPolicyError`, so a
save cannot silently drop a refusal. Map keys are validated by the resolver, so one bad key never drops its
siblings.

### Quota-only Combo execution

For an ordered Combo with `quotaOnlyFallback`, `pickComboTarget` skips only exhausted targets.
Evidence is a fresh routing quota reading bound to the current credential or a live cooldown
explicitly marked by a confirmed upstream refusal. Existing cooldown rows without this marker
retain their normal expiry and are temporary blocks in this mode. The picker stops at the first
unattempted target blocked for another reason. It follows configured order and bypasses cooldown
wait, reprobe and last-resort reordering. The quota reading belongs to the destination the target
resolves to after model redirects. For the canonical Codex pool it is the pool's confirmed usage
limits. Selection in the Combo loop, a Combo the router collapses to one pick and a pinned tool
continuation all read this destination quota.

Ordinary Combo target selection also treats an account pool at its configured usage cap as
`quota exhausted`. `providerUsageCapReached` in `src/routing/provider-usage-cap.ts` consults
`codexPoolAtAutoSwitchCap` in `src/codex/routing/selection.ts` for shared-scope Codex Pool targets,
`isAnthropicPoolAtAutoSwitchThreshold` in `src/oauth/anthropic-routing.ts` for enabled Anthropic
pools, and `genericProviderAtUsageCap` in `src/oauth/generic-account-usage-cap.ts` for generic OAuth
pools including Google Antigravity. Every usable account must be measured at or over its own
effective threshold (per-account override, else provider/global default; threshold 0 or unknown usage
counts as headroom) for the requested model or quota family; paused, reauth and model-omitting
accounts are not counted, and an empty pool is not capped. `providerExclusionReason` in
`src/combos/resolve.ts` and `comboDestinationQuotaExhausted` in `src/router.ts` both apply that check.
The skipped target records no cooldown and becomes eligible again when its reading drops below cap;
the proactive hop trigger, fallback policy, consent and quota-only ordering still apply. Coverage:
`tests/routing/combo-usage-cap.test.ts`.

The cooldown evidence is bound to the single key and route used for the send, including its model
redirects, aliases, adapters, send paths and Vertex project and location. A one-entry key pool
counts as a single key. The binding is private to the process. Replaced credentials,
edited routes and reloaded advisory cooldowns are checked again.
OAuth and key pools keep their native quota evaluation.

After dispatch the Combo consumes bounded upstream failure evidence and trusted local pool
exhaustion. A generic 429, temporary throttle, request-wide budget refusal and quota-policy
hard lock carry no exhaustion evidence. A structured account or billing exhaustion code counts on
HTTP 400, 402, 422, 429 and 5xx responses. A pool answers for its own accounts. The native Codex
pool needs proof for each usable account. The native Anthropic pool supplies its own exhausted
verdict, and a credit refusal advances once no Anthropic account remains eligible and none is
held by a rate pause alone. A generic
OAuth pool advances once no account other than the refused one is eligible for the model and the
last refusal of every unavailable sibling proved a spent quota. An Antigravity sibling whose model
roster omits the model does not count. A key pool advances once every
enabled key refused with a spent quota or credit. The exception is a matching OpenRouter 402
budget refusal (weight_exceeds_budget, or its maximum-cost wording on a 402). It proves only
that this request exceeds the remaining balance, so a quota-only combo advances request-locally
with no target or provider cooldown and no spent-key proof. A bare 402 keeps the ordinary rule.
Both verdicts come from the refusal body on the
adapter send path and last as long as the cooldown of that refusal. A rotation on another send path
records none, which keeps the Combo on the pool. A committed output ceiling does not cool a quota-only target. Scoped fallback policy, consent, account selection and replay
safeguards remain in force. Destinations outside recognized subscription channels and configured
loopback local routes require consent, including custom API providers and redirected destinations.
Without consent the Combo returns `combo_metered_consent_required`. The current dashboard
reads provider billing classes from `GET /api/combos` and resolves draft targets through
`GET /api/combos?fallbackTarget=…`.
A tool continuation uses its remembered resolved target, including its send paths, per-model adapter
and the Codex account and account mode it resolves to. It stops with `combo_tool_target_unavailable` when that target cannot be established or used,
and with `combo_metered_consent_required` when the target still serves but lost paid-call consent. A pinned
tool continuation waits on its serving target. It records confirmed exhaustion only for a target
served by a single key of its own provider, a one-entry key pool included, so a redirected target,
an OAuth account pool or a pool of several keys keeps no target cooldown from it.
The lane keeps the last Combo turn only, without the IDs of the calls that turn issued, and a turn
served outside a Combo does not replace it. A continuation of a call from another turn on the same
lane therefore follows that last Combo turn.
A request continues a tool loop when it ends with a tool output, after any trailing developer items. A
request that ends with a user message starts a new turn. Turning `quotaOnlyFallback` off releases
outstanding continuations to ordinary Combo behavior.
`preserveFallbackModel` compares resolved model IDs even when the provider differs and returns
a conflict on mismatch, including for a Combo the router collapses to one pick. A continuation
compares against the model its lane recorded when that turn completed, even when the target can no longer be
selected or its selector now resolves elsewhere.
The lock also covers the model a Combo child settled on.
A Combo the router collapses to one pick, such as a subagent fallback alias, re-reads the key's
model scope and paid consent from the live config before its send, and a quota-only one that stops at a paid target without
consent returns `combo_metered_consent_required`. A quota-only one records its serving lane when it
completes, so its tool continuation stays on the target that lane remembers or stops like a
continuation in the Combo loop. A subagent continuation on that lane stops with
`combo_tool_target_unavailable` once its Combo is deleted or no longer in the request's fallback chain.
Reconciling the live config keeps such a lane until it expires, so a retry is refused as well.
A Combo child and a collapsed pick check the key's live model scope against the settled admission
destination, which includes a wire override only when that override is part of admission, and check
paid consent once more at the physical HTTP send and before each WebSocket frame or HTTP fallback,
after preparation and provider pacing. Consent follows the live target, Combo rule and destination
row as well as the admitted ones, and covers the destination a Combo child settled on. A Combo
deleted during the wait keeps the strictest rule. A
configured key removed since admission refuses every send, a native child's included. A
scope narrowed during those waits returns the model-scope refusal, withdrawn consent returns
`combo_metered_consent_required`, and a pinned target returns `combo_tool_target_unavailable` when it
left its Combo, its selector now resolves to another route or its Combo child settled on another provider, model or Codex
account. Nothing is sent in each case. A quota-only turn whose child settled on another destination
records that destination for its lane. A quota refusal there is judged against that destination's own
accounts and fallback policy, and leaves the planned target without a cooldown. A nested
request, such as a decision call, adds its own checks to its own sends only.

`resolveFallbackPolicy`: a device entry set to `false` for the kind refuses; a device `true` never
reopens a hop. Otherwise the first route selector with a boolean decides, then the provider the hop
starts from, then the global switch, then the default (allowed). Route selectors are the public
selector the client asked for plus the site's aliases (`combo/<id>` and the requested model,
`policy/<id>` and the requested model).

Device identity comes from admission only: a `configured` admission's key id, plus the Remote Link
id whose `apiKeyId` matches it in the link store. The store is read only when `devices` is non-empty
and is cached for five seconds. Loopback and unkeyed requests have no device scope.

Advisor children retain the host admission and additionally enforce frozen caller policy and
device ids at every `guardFallbackHop` boundary. Both must permit the hop; caller refusal uses
the caller's captured device identity. The [Advisor policy contract](advisor.md#cross-provider-consultation)
owns capture, capability authentication and child propagation.

## Sites

| Site | Hop point | Reactive status | Proactive |
|---|---|---|---|
| Combos, `src/server/responses/core-combo.ts` | top of the dispatch loop, when a later dispatch follows a failure on a different target; and before the first send of a `failover` combo that starts on a later target than its first, for any reason (including a `capabilityPolicy: "union"` member that cannot accept this request's media or hold its input) | the failure's status and `Retry-After` | `cooldown` or `quota_exhausted`, 429; otherwise `unavailable`, 503 (`comboTargetSkipTrigger`, `src/combos/resolve.ts`) |
| Routing profiles, `src/server/responses/policy-fallback.ts` | before the next ranked candidate runs | the failure's status and `Retry-After` | — |
| Subagent model fallback, `src/codex/subagent-model-fallback.ts` | `applySubagentModelFallback`, before the spawn's model is rewritten; the caller in `src/server/responses/request-prepare.ts` returns the refusal | — | `unavailable`, 503 |
| Main-account hard-lock fallback, `src/server/responses/main-hard-lock-routing.ts` | before the body is rewritten; `FallbackRefusedError` carries the refusal to `request-prepare.ts` | — | `hard_lock`, 429 |
| Hard-lock side reroute of a routed session, `src/server/responses/hard-lock-side-reroute.ts` | through the hard-lock fallback guard with the proven session target; the refusal returns from `request-prepare.ts` or `compact.ts` | — | `hard_lock`, 429 |

In a quota-only combo, a temporary cooldown on the first target ends selection with `503`
(`combo_unavailable`) before the proactive hop guard or any upstream send. The guard handles
`quota_exhausted` when selection advances to a later target after confirmed exhaustion.

A refused hop never contacts its refused destination. Hard-lock pre-admission refuses before
rewriting the body; its first combo dispatch or profile selection can refuse after that rewrite.

The combo and routing-profile sites classify a hop by resolved destinations: both ends pass through
`routeConcreteModel`, so provider aliases and `blockedModelRedirects` are applied, and the end a hop
leaves is the failed child's resolved provider and model. Two selectors under one provider that redirect
to different providers make a provider hop; a routing profile's `current` advances to the redirected
candidate.

The hard-lock site keeps concrete/account-qualified targets' proactive admission at body rewrite.
For combos and profiles it only checks policy feasibility over declared destinations, resolved through
`routeConcreteModel` with the actual first guard's route, alias, source-provider and device precedence.
It refuses before rewriting only when every declared candidate resolves and is policy-denied. One
denied candidate is the refusal witness; it is not a selected destination. Empty, mixed or unresolved
declarations defer to actual dispatch. No candidate is filtered, no random sample is consumed, and no
picker state or profile-history index is opened. Cooldown, weighted/RR/sticky order and evidence-based
profile ranking remain the selector's responsibility. This preflight creates no taken event or send
reservation: an all-denied declaration records one refusal, otherwise it records nothing.

A hard-lock rewrite checks the actual first combo destination in `core-combo.ts` against the locked
OpenAI source, with `trigger: hard_lock`. Feasibility is no grant: a forbidden selected destination
still refuses even when another declaration is allowed or unknown. Actual unknown resolution remains
fail-closed. The combo records an allowed first hop only after its send-budget reservation.

For a hard-lock profile rewrite, `src/server/responses/request-prepare.ts` checks the actual first
ranked destination against the original OpenAI model with `trigger: hard_lock`. An allowed declared
provider hop does not admit a selected model hop when model fallback is off. The guard records an allowed
selection when it is accepted; later authentication or preparation can still refuse it.
`tests/codex-integration/main-account-hard-lock-profile-dispatch.test.ts` covers refusal and allowed
dispatch with a synthetic caller-owned credential and a fetch stub.

## Refusal contract

`fallbackRefusedResponse`: `error.type` and `error.code` `fallback_refused`, `error.fallback` with
`kind`, `scope`, `scopeKey`, `from`, `to` and `trigger`, a message naming the `ocx fallback on` command
that allows the hop, and the header `x-opencodex-fallback: refused`. `from`/`to` are `provider/model`
selectors.

## Hub down

A Remote Link Child and a Hub client run the relay-only client runtime (`src/client/runtime.ts`), which
has no provider dispatch; `tests/clients/client-home-unreachable.test.ts` proves there is no load-time
path from it to Responses dispatch, the router or adapter resolution. When the Home cannot be reached,
the Child's data relay (`src/client/link-relay.ts`) answers a retryable 503 and the Hub client's
management relay (`src/client/hub-relay.ts`) a 502; both bodies keep their legacy `error` string and add
`code: "home_unreachable"` and the message from `src/client/home-unreachable.ts`. That code means the
connection is unavailable. A connection-bound authentication failure before data dispatch answers
`code: "link_relay_auth_failed"`. A transport failure after dispatch, including an unexpected
protocol upgrade in the data exchange, uses the [shared client projection](data-planes/replay-refusals.md#client-projection)
with `code: "upstream_reset_replay_refused"` for a transport failure after dispatch, or
`"upstream_response_refused"` when delivery is refused after the upstream call resolved (a caller abort or a relay response limit).
Only a failure that provably sent nothing (the tunnel gate, the credential-free challenge or a
refused connection) keeps `home_unreachable`; inside the hold window the relay may also send a
refused request again itself, but only while its streamed body was never read.
`devices.<id>.localFallback` is a permission GOAT reads (goat-si/goat ADR-0021 §1.6, "local fallback
opt-in per device"); OpenCodex leaves that choice to GOAT and reports the dispatch outcome described above.

## State and surfaces

Every guarded hop, taken or refused, is recorded in a 20-entry in-memory ring (`recentFallbackEvents`).
A refusal is recorded when it is decided; an allowed hop only when its site calls `commit()` at its
admission boundary (body rewrite, combo send-budget reservation, or accepted profile selection).
`taken` records that guard admission, not an upstream contact or a billed send; later preparation,
authentication or dispatch may still refuse. Each event carries
time, site, route, kind, from, to, trigger, outcome, deciding scope and the device id. No body, key,
account id, label or email. `src/routing/fallback-state.ts` builds the `ocx.fallback/1` view and applies
the one scoped write.

- `GET|PUT /api/fallback` (`src/server/management/fallback-routes.ts`, loaded on demand). The view lists
  every link from the store and every configured device. A passive read (a Remote Link Child through
  `LINK_MANAGEMENT_READ_PATHS`) omits link aliases and event device ids. PUT validates a device key
  against the link store (an alias maps to its link id) and `apiKeys`, persists through
  `mutatePersistedConfig` and mirrors the result into the live config.
- `GET /readyz` advertises `fallback-policy/1` (`src/remote/features.ts`); GOAT reads its absence as unknown.
- `ocx fallback` (`src/cli/fallback.ts`) and `ocx status --json` `fallback` (`src/cli/status-fallback.ts`:
  the live view, the Home's over the link on a Child, or the local policy marked `source: "local"`).
- Dashboard: `gui/src/components/FallbackPanel.tsx` on the Dashboard overview (switches, overrides, last hop) and on
  Remote Link (per-device local fallback and chains, read-only on a Child).

Coverage: `tests/routing/fallback-policy.test.ts` (precedence matrix, degrade, device identity, contract,
privacy), `tests/responses/responses-combo-fallback-off.test.ts`, `tests/routing/routing-policy-fallback-off.test.ts`,
`tests/routing/subagent-model-fallback-off.test.ts`, `tests/codex-integration/main-account-hard-lock-fallback-off.test.ts`,
`tests/server/fallback-routes.test.ts`, `tests/clients/client-home-unreachable.test.ts`, `tests/cli/cli-fallback.test.ts`
and `gui/tests/fallback-panel.test.tsx`.

Combo target cooldowns persist across restarts: `src/combos/cooldown-store.ts` backs the map in `src/combos/failover.ts` with `<config dir>/combo-cooldowns.json`, storing absolute expiry epochs (expired or corrupt rows dropped on load, loaded rows get fresh revisions). Writes are debounced, re-read the file under the config mutation lock and overlay only keys this process set, keeping the later expiry; expiry checks, sweeps and the probe lift are memory-only drops, and only `clearComboTargetCooldowns` writes deletes (clearing all is a global reset). A combo-wide clear records its exact null-delimited prefix, removing matching rows from the fresh locked read even when a peer added them after this process loaded. Explicit key and prefix clears exclude old disk rows before dirty values are overlaid, so clearing then re-cooling the same target keeps the new cooldown rather than resurrecting the old hold. Pending clears survive failed writes and are forgotten only after a successful flush. A busy lock retries with bounded backoff and shutdown flushes with bounded attempts. Coverage: `tests/routing/combo-cooldown-persistence.test.ts`.

The opt-in [all-cooled Combo recovery](runtime.md#scoped-provider-quota-for-combo-selection) can reserve saved combo cooldowns in `src/combos/resolve.ts`; only that request bypasses its reserved writes until a successful dispatch conditionally clears its unchanged target, with throwing predicates treated as ineligible during recovery preparation and available siblings preferred without probing cooled targets. Route-level picks and in-flight retry-after-cooldown selections disable reprobes. Recovery does not authorize a fallback hop or bypass the configured fallback policy.

Local combo refusals name target indices and validated provider labels with closed exclusion reasons.
Configured model strings and combo aliases do not enter the client message; the current contract is
[Chat client error bodies](data-planes/error-detail.md#client-error-bodies-chat).

A Responses combo advances past a local hosted web-search deadline using a request-scoped
pick in `src/combos/resolve.ts`. This preserves the primary’s round-robin sticky state
and leaves target cooldown unchanged. For a committed hosted web-search stream, the combo
counts a sticky success and clears any matching reprobe cooldown only on successful completion.

## Concurrent request limit 403/429 classification

`src/routing/concurrent-limit.ts` (`isConcurrentRequestLimit`) distinguishes transient in-flight concurrency caps returned as HTTP 403 or 429 (such as Kimi Code's 403 `access_terminated_error` "concurrent request limit") from authorization refusals and quota/billing exhaustion. URLs are stripped before matching, and billing/credit words, explicit reset dates, and longer plan windows (daily/weekly/monthly/billing-cycle) stay non-transient whenever present within the bounded inspected refusal text (the 4 KiB prefix on key-pool rotation). `fallbackTriggerForStatus` in `src/routing/fallback-policy.ts` classifies matching 403 bodies as `rate_limited` (wired through `src/server/responses/policy-fallback.ts` and `src/server/responses/core-combo.ts`), and `src/providers/key-failover.ts` uses the short transient `CONCURRENT_LIMIT_COOLDOWN_MS` (5 s) without marking keys quota-spent across `adapter-dispatch.ts`, `passthrough-key-rotation.ts`, `chat-native.ts`, and `messages-native.ts`. Coverage: `tests/routing/concurrent-limit-classification.test.ts`, `tests/server/concurrent-limit-dispatch.test.ts`.

## Codex pool health aggregation

`codexPoolHealthEvidence` in `src/routing/health.ts` projects live Codex pool account state for an
`openai` routing-policy candidate when `getEffectiveActiveCodexAccountId` returns no effective
active account (including any runtime active cursor; when an effective active account is present,
its cooldown or soft-avoid state is returned directly). When aggregating across live accounts, the
pool is hard-cooled only when every live account is in cooldown, and degrades to `softAvoidUntilMs`
only when every distinct live account is unavailable (in cooldown or soft-avoided) with at least one
soft-avoided account; an account holding both a live cooldown and a live soft-avoid counts once so
healthy peers keep the pool unpenalized. Coverage: `tests/server/health-scoring.test.ts`.
