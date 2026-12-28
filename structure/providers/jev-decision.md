# JEV Decision Routing

This document owns the JEV Combo decision contract: the canonical TypeSafe preset, self-hosted
System One rows, the decision backends, the request-path integration, the dashboard surfaces,
and the content-free statistics projection. Provider and adapter selection in general stays in
[Providers And Adapters](../providers-and-adapters.md).

`data/providers/registry.v1.json` owns the canonical `jev` key preset at
`https://api.typesafe.ai/v1/systemone` with adapter `jev-decision`. It is a credential owner, not an
inference route: the registry marks it `credentialOnly`, its adapter is deliberately absent from the
routable adapter registry, live discovery is disabled, no default/static model is published, and
key login returns unknown without probing a nonexistent model catalog. The normal `ocx login jev`
flow and provider-workspace API-key panel both persist the same credential-only row. Combo validation
rejects every `jev-decision` row as a target; `src/codex/catalog/gather-capture.ts` never gathers one.
`src/server/management/provider-routes.ts` tests those rows through `probeJevDecisionProvider`
(no user prompt, sanitized status); a retargeted `jev` row reports not-applicable and sends nothing.

The request path consumes a configured literal/reference key only when the row still matches the
canonical registry transport, with `TYPESAFE_API_KEY` and the standard provider-derived
`JEV_API_KEY` as explicit environment fallbacks. A same-named custom destination cannot receive
either credential through the JEV client; a retargeted `jev` row is ignored, never a custom
destination. Automated coverage mocks TypeSafe; live-key behavior is an operator smoke boundary. A Combo's `decisionProvider` selects the service: omitted or `"jev"` (stored as omission) is that
canonical path with `jev-latest`; any other id must be an enabled `jev-decision` row with a full
HTTPS decision `baseUrl` (any path) or a local HTTP `/systemone` URL and a `defaultModel`/`models[0]`, sending only its own `apiKey` (a TypeSafe
env reference or foreign keychain entry makes it unusable). The row's `authMode` attaches no other credential: only its own `apiKey` is sent, as a Bearer header. URLs with userinfo, query strings, or fragments (including an empty `?`, `#`, or `@`) are refused before a send; an HTTPS path is sent exactly as configured, while a `/systemone` path keeps its trailing-slash normalization.
Destinations targeting Vercel AI Gateway (`ai-gateway.vercel.sh`) normalize automatically to `/decisions`
via `jevDecisionEndpointUrl` in `src/combos/jev-decision-contract.ts` and `systemOneEndpoint` in
`src/server/management/decision-discovery.ts` (stripping trailing `/systemone` or slashes).
An explicitly configured `https://api.openai.com/v1/decisions` row uses the same Decisions wire
format without URL rewriting; use `gpt-6-luna` and the row’s own OpenAI API credential. Other custom
HTTPS endpoints retain the System One format.
Shared validation rejects public HTTP hosts; the local-literal check is tested against the transport allowlist. `allowLocalCleartextPost` in
`src/lib/provider-outbound.ts` admits `http:` only with the row's explicit `allowPrivateNetwork`, a
`localhost`/loopback/RFC 1918/ULA host whose answers stay in that set, and no proxy. Options go out as
strings (Ollama requires them); under 2 fail open locally (`no_choices`). For option ceilings, Ollama
System One endpoints allow 2..26 options (`SELF_HOSTED_MIN_OPTIONS = 2`, `SELF_HOSTED_MAX_OPTIONS = 26`),
while supported Decisions endpoints admit 2..255 options (`DECISIONS_MIN_OPTIONS = 2`, `DECISIONS_MAX_OPTIONS = 255`).
Option counts exceeding the endpoint's maximum fail open locally (`invalid`), unusable rows reuse `missing_key`,
and `decisionTimeoutMs` (1000..120000) replaces the 4 s default.

Decision backends. `src/combos/jev-dispatch.ts` derives the backend from the Combo and never stores
it: `decisionModel` set means `model`, a `decisionProvider` other than `jev` means `systemone`, and
neither means `typesafe`; setting both is a config error. `src/combos/jev.ts` builds and validates
the route question through `src/combos/jev-service-exchange.ts`, the shared question-agnostic HTTP
exchange. TypeSafe request bytes stay pinned by `tests/fixtures/jev-typesafe-request-golden.json`.
`src/combos/jev-model-backend.ts` asks an ordinary opencodex route for `{"choice":"<key>"}` over the
same bounded state and option map, under the same deadline, bounds, and fail-open gates;
`src/combos/jev-decision-contract.ts` holds the constants the GUI shares. The server glue
`src/server/responses/jev-model-invoke.ts` runs that choice as a fresh internal `/v1/responses` turn
with `tools: []`, its own send budget and turn lease, the parent's admission scope only, explicit null
caller credentials, no caller headers or history, a 1024-token `max_output_tokens` ceiling that
also sizes the spend reservation, and a 64 KiB bounded response. The invoker uses the child context's process-owned usage provenance when attributing usage. The call is flagged
`internalDecisionCall`, which `src/server/responses/request-prepare.ts` uses to keep caller-scoped
memory and shadow-call rewrites off the decision turn and to refuse JEV Combo reentry. Save-time
recursion and route checks live in
`src/server/management/decision-model-validation.ts` (a decision model may not resolve, after Fast
or effort selector normalization, to its own Combo, any JEV Combo, or a `jev-decision` row; a provider
PATCH cannot turn a referenced row into one). `src/server/management/decision-routes.ts` serves
`POST /api/combos/decision-test`, one synthetic two-option probe of a saved or unsaved method (the
body's `decisionProvider` / `decisionModel` select the method, none means TypeSafe; `comboId` only
scopes the recursion rules, and a disabled, model-less or non-System-One row is refused by name), and
`GET /api/combos/decision-discovery`, read-only System One and catalog hints built by
`src/server/management/decision-discovery.ts` (identifying candidate models including Apple Silicon `"laya"` models).
Persisted decisions carry an optional `backend`, and the usage aggregate reports per-backend counts and latency with older rows as `unknown`.
The bounded decision response selects SSE through the [internal media-type contract](../transports/inventory.md#internal-response-media-types), so valid header casing and parameters preserve the chosen route.
`tests/server/server-jev-model-decision-e2e.test.ts` also verifies that other media types whose names or parameters contain the SSE token stay on the JSON path.

`src/combos/jev.ts` extracts bounded user-task, previous-assistant, and latest-tool-output text plus
the tool name and boolean signals; raw image data, tool arguments, encrypted reasoning, headers, and
the JEV credential are excluded. For self-hosted System One endpoints only (`endpoint.descriptiveCriteria === true`
and not a `/decisions` endpoint), `buildJevState` also includes `signals.estimated_tokens` when `src/server/responses/core-combo.ts`
supplies a positive safe-integer input-token estimate via `resolveJevEstimatedInputTokens` in `src/combos/request-capability.ts`
(reusing the `comboCapabilityGate` estimate for `union` combos without re-parsing, falling back to `estimateComboInputTokens` only for non-`union` combos, and skipping non-`systemone` or `/decisions` endpoints); canonical TypeSafe (`jev`) always omits it so
`tests/fixtures/jev-typesafe-request-golden.json` stays byte-for-byte unchanged. All three text samples omit recognized Codex protected envelopes
and Claude Code `<system-reminder>` blocks before clipping, including nested and unclosed blocks. Clipping never keeps half of a surrogate pair.
Only an envelope-only `codex_internal_context` goal outside a reminder may supply a fallback task;
reminder-only text supplies no task.
Codex v2 `NEW_TASK` and `FOLLOWUP_TASK` items supersede earlier user context even when their
payload is empty or opaque. The task sample excludes the routing header. A later user request
takes precedence. For a model opted into `v2-plaintext`, the server can also supply one
readable plaintext slot after the header. Mixed and opaque slots are excluded using the
existing ciphertext classifiers. The proxy marks converted agent messages privately and stores
their indices in the snapshot, including the stub for a spilled entry. The spill payload stays
readable by older versions. An empty list identifies known history with no converted messages.
With no list, the proxy restores the history for inference but excludes it from all JEV samples.
The chain stays unmarked on save, so another restart cannot promote unknown history to trusted
user text. JEV can still sample fresh input. Restored slots with known origins require the same
model opt-in. A known user quotation of a routing header remains user text across replay.
The input dispatched to the target is unchanged.
When routing to a Decisions endpoint (`isDecisionsEndpoint`), `formatDecisionsInput` projects this state into
a formatted plain-text `input` string: `Task:` with user task text, `Signals:` (`has_image`, `tool_history`
when present), `Recent Assistant:` prior assistant text, and `Recent Tool Call:` / `Tool Output:` from step
history. Route choices are sent in `questions` as `{ value, description }` entries, joining target criterion
descriptions (including optional relative cost-tier clauses) with each target's operator `modelProfile`
note by default; when `decisionTrustModelProfiles` is enabled, the resolved profile (the built-in
profile when one exists, otherwise the operator note) is used instead.

Answer selection and probability validation (`parseJevDecision` in `src/combos/jev.ts`):
The parser accepts answers as an object (`payload.answers.route`) or an array (`payload.answers`),
selecting the unique route answer (`name === "route"`) while ignoring unrelated choices and throwing on
duplicate route answers. Selected route values read from `choice` or `value`. The probability
distribution accepts an object mapping option keys to numbers or an array of `{ choice | value, probability }`
entries. Array distributions strictly refuse duplicate choice keys (`invalid JEV route probabilities`).
Parsing validates that: (1) distribution keys match expected candidate choices exactly, (2) probabilities are
finite numbers between 0 and 1, (3) total probability sums to 1.00 ± 0.02, and (4) the selected option holds
the maximum probability (within 1e-6). Missing route answers, unknown choices, malformed distributions, duplicate
route answers or array keys, or inconsistent totals throw and fail open to the first eligible target.

The service exchange owns the canonical `jev-latest` destination, the self-hosted URL (shared
`jevDecisionEndpointUrl`: an HTTPS path as configured with Vercel `/decisions` rewrite, `/systemone` trailing slashes normalized),
credentials, 64 KiB serialized request and response caps, default four-second deadline, no-redirect policy,
and caller-cancellation ownership. It rejects an already aborted caller by reason identity before endpoint,
credential or preparation work. It checks again after endpoint resolution and preparation (including failures),
POST, redirect inspection, HTTP error-body cleanup and response reads, and when parsing returns or throws;
caller cancellation takes precedence over the local outcome at those checkpoints. HTTP error-body cancellation
is best effort and never awaited. The separate decision deadline remains a `timeout` gate. Its request builder
receives `model`, `descriptiveCriteria`, and optional canonical gateway `url` after authorization/credential resolution; its answer parser
runs inside the cancellation boundary. Without caller cancellation, question-specific local refusals and
invalid answers retain their existing gates. Each failed exchange also carries an internal kind: `configuration`
for an unusable or missing row, `authorization` for a destination denial, `preparation` for a local question
refusal or over-cap request, `answer` for an oversized, malformed or rejected remote answer, and `transport` for
redirects, HTTP failures, timeouts, and network errors. Public decision gates are unchanged.
`tests/routing/jev-service-exchange.test.ts` exercises this seam independently of route questions and pins the
classification; `tests/routing/jev-typesafe-golden.test.ts` keeps the unchanged route bytes authoritative.
Missing credentials or safe state, transport failures, and invalid answers fail open to the first eligible
target; no response can escape the configured choice map.
The direct TypeSafe and System One decision destinations are checked against the parent API key's resolved
provider/model scope before reading decision credentials or extracting state. A denied optional decision uses
the existing fail-open inference target without sending a decision request; management probes and unrestricted
admissions retain their existing behavior. Telemetry never retains extracted state or credentials.

Primary endpoint/model-contract evidence and verification:
Verification date: 2026-10-25. The [official Vercel OpenAI-compatible Decisions reference](https://vercel.com/docs/ai-gateway/sdks-and-apis/openai-decisions)
(checked 2026-10-25) specifies the `/v1/decisions` contract, string input, named array questions/answers, and the value/probability schema.
The upstream API supports a choice range of 1..255; OpenCodex enforces a 2-choice minimum as local routing policy since routing requires
at least two distinct targets. Continuous CI verification exercises hermetic local fixtures in `tests/routing/jev-decision.test.ts` and
`tests/routing/jev-service-exchange.test.ts` (covering `/decisions` endpoint rewriting, context projection, 2..255 option bounds,
array/object answers, and duplicate-probability refusal) without live vendor network calls.

## Loaded advisory quota

`jevQuotaSignalsWanted` in `src/combos/jev-quota-activation.ts` keeps the shared sink active while
global Auto speed is enabled or any live JEV combo has `decisionQuotaSignals`, `jevSubscriptionFallback` or `jevQuotaPacing` enabled. Removing the
last such combo leaves the rosters and windows intact while Auto remains enabled. A Combo
that opts in can immediately use a fresh reading collected for Auto. `jevPacingHistoryWanted`
loads pacing history for global Auto speed or a JEV combo with `jevQuotaPacing`; toggling pacing
demand starts or stops history separately without restarting the sink or withdrawing quota evidence.

`jevSubscriptionFallback` in `src/combos/jev-subscription-fallback.ts` keeps canonical paid API targets
(`openai-apikey` paired with the canonical `openai` Codex pool, and `anthropic-apikey` paired with the
`anthropic` OAuth pool and its separate `anthropic2` peer) out of JEV choices and sends until paid
consent is present and every usable matching subscription account is confirmed exhausted. Missing or
stale quota, transient failures, advisory scores and speed forecasts never unlock paid inference.
Exhausted subscription targets are skipped until their reset restores quota. Codex pool exhaustion
requires fresh process-local account usage limits for every usable account, while Codex account
namespace targets resolve through their bound account for both subscription eligibility and paid-fallback
peer exhaustion; the primary Anthropic
pool requires fresh accepted full-window evidence for every usable route candidate after fallback
expansion (strict routes stay scoped to their declared accounts), and `anthropic2` uses its confirmed
pool usage-limit state. Same-request confirmed refusal evidence is a bounded receipt tied to the
applicable usable roster and credential generations, expiring when the hold ends or fresh capacity
returns; it cannot override current capacity after a reset or roster change. The gate is rechecked for
JEV choice enumeration, target eligibility, and each physical send against live config and the settled
destination. Existing paid consent, fallback policy and destination constraints stay in force.

`jevQuotaPacing` applies the loaded quota forecast to every JEV child using the target's `speedTiers`,
account history and the 5% default reserve. `src/server/responses/jev-quota-pacing-apply.ts` settles the
plan after account selection and replans on account moves; metered/API routes and native Chat or
Messages children stay at Standard with a fixed native report. The JEV decision payload never receives
account identifiers, usage history or forecasts unless `decisionQuotaSignals` separately opts in.

Only Auto speed or a JEV combo with `jevQuotaPacing` collects pacing history. `src/combos/jev-quota-pacing-history.ts` keeps samples per
account lineage and window. Only a usable sample can evict another account. A send alone cannot.
Withdrawing a lineage schedules a save even on an idle proxy. On a config root change the
outgoing history flushes to its own directory. If directory hardening delays the write, reactivation
uses that root's newest pending snapshot with the same roster and lineage checks as a disk load.
The 8 MiB limit trims older samples on disk. Loading uses the bounded regular-file reader.
A same-period decrease or two reset-bearing samples with different percentages at the same
timestamp restart just that window before thinning. Without a reset time, only a decrease
clears the trend, and no new rate sample is added. The account keeps the last known reset
and observation or break time separately per window, even across restarts. An omitted window
blocks acceleration until that reset. Older samples cannot re-anchor a broken trend.
Rate samples expire after eight days. A period can outlive them, up to 32 days for a calendar month.
An expired period cannot evict another account. The new anchor has no measured tier.
Repeated identical readings do not change the series.
Each interval includes every physical subscription send — JEV children, ordinary requests and
native compaction — while history collection is active, up to and including 15 minutes before its
start. It uses the slowest observed tier. Unknown tiers or lost sends leave it unlabelled.
An interval can establish a model's rate only when every send names the same wire model.
The store keeps a 96-bit SHA-256 prefix of that exact identifier alongside the tier.
No raw model names or individual sends are persisted. A v1 sample without this key, including
older Fast traffic, retains its contribution to account usage but cannot attest a model.
Both age and capacity pruning advance the last lost send time, including for late windows.
Physical sends follow the captured account identity across a token refresh. A Pool send without a
matching writer leaves a timed unknown marker even if the generation changed while queued. A known
different Pool lineage or main login is excluded. Quota publication still requires a live credential.
`src/combos/jev-quota-pacing.ts` projects usage from the observation time through reset using
loaded evidence alone. An already full window precludes acceleration even at zero reserve.
Each current-period tail needs two or more matching intervals totalling at least 30 minutes
for a five-hour window or six hours for weekly and monthly windows. Count the time between
the readings that bound each matching interval. Exclude gaps between those intervals.
The forecast uses the higher of the full and recent rates. The recent slice covers a quarter
of the time from observation to reset, at least the minimum span, back to the nearest
reading at or before that boundary. If usage rose in this slice, some of the increase must
fall in a matching interval. The first reading anchors the slice and its label belongs to
the preceding interval. Missing evidence in any window keeps Auto at Standard.
The Standard forecast uses all observed consumption. For an accelerated forecast, matching
intervals at that tier or faster count at their measured rate. Slower intervals use the planning factors of 3 for
Fast and 8 for Ultrafast, except that GPT-6.3 Astra Standard to Fast uses 2. Other intervals
use the larger of their consumption scaled by the generic factor and the selected model's
estimated consumption over the same duration. An unlabelled interval with no increase
adds elapsed time and zero consumption. Neither the observed percentage nor the usage
delta gets a cross-model discount.

The serializer binds the model and service tier to the exact HTTP body. A rebuild replaces the binding.
Turn-state redemption and history slimming preserve it across their exact replacements.
A body with no matching evidence leaves the interval unlabelled. The HTTP observer runs after
local admission and before the executor, using the JSON before compression. WebSocket observations
follow accepted create frames, including native successors and cache-miss recovery. A frame that
fails locally before any response activity adds no observation. An HTTP fallback supplies its own
if dispatched. The Auto report records a sent tier only with evidence of that send.

`decisionQuotaSignals: true` is the per-Combo opt-in across TypeSafe, System One and model
backends. `src/combos/jev-quota-config.ts` merges partial `decisionQuotaTiers` over limited 70 /
nearlyExhausted 90; optional moderate is explicit, finite 0–100 values strictly ascend. The
switch is sparse; false/null clears it while omitted JEV updates and rename preserve policy.
Threshold null clears overrides; switching away drops both fields. API and CLI share validation.

Publication is activation-owned so the core path does no advisory work for installs that never opt in.
Credential stores and quota producers call the core slot `src/lib/decision-quota-sink.ts`, which
returns immediately while no sink is registered: nothing is projected, hashed, retained or published,
and binding producers skip raw-window projection. An observation parsed while inactive carries no raw
binding, so if it completes after activation it publishes nothing (unknown) instead of display-derived windows.
`src/combos/jev-quota-activation.ts` is the only runtime importer of the snapshot. It follows the
live config through `registerLiveConfigObserver` in `src/lib/state-store-registrations.ts`
(notified by live adoption, live reconciliation and published-but-unreconciled combo writes, never
by detached reads), is started last by `src/server/index/optional-listeners.ts` and stopped with
it. The first consumer registers the snapshot-backed sink and
replays the stores once through observe-only reads (`peekAuthStore`, `peekCodexAccountRecordStore`,
in-memory `peekMainDecisionRow`) with no hardening, backup, write, credential resolution or probe.
Losing the last consumer detaches the sink before withdrawing all rosters and windows. A config-root
change or an Auto toggle restarts the owner if demand remains. Activation replays rosters and
loads saved history only for Auto. Live windows need fresh publications. Evidence observed while inactive is not retained, so it starts
accumulating at activation. With no retained main credential the native-main row is known-unusable, as
before. A retained credential counts only for the root whose identity/credential observation claimed
it; for any other root the row is unknown, and its writers stale, until the next owned observation. `tests/routing/jev-quota-core-boundary.test.ts` keeps the snapshot and activation
module off the static graph of the stores, router, lifecycle, Responses core and config.

`src/providers/quota-decision-snapshot.ts` stores only bounded scalar windows and secret-free
owner-observed generations in memory, scoped to the config root. While active, credential
loaders/mutations, accepted collectors and response producers publish or invalidate evidence through the slot. Reading advisory quota
evidence never invokes credential resolution, auth-store loading, disk quota hydration, keychain
reads, account selectors or network work. Normal decision-backend credential resolution is unchanged.
The sole-key policy fingerprint stays private; multiple-key/current-account reports do not supply
pool evidence. Root/generation changes and account deletion retire rows. No timer or refresher is
activated by evidence reads. Credential changes become visible through existing owners.

Codex Pool and main probes timestamp WHAM windows before the optional Team balance lookup.
Within one credential generation, a later header wins for its window even if an older
probe finishes last. Other windows from the probe keep their original observation time.
Only the accepted rows feed Auto history. Anthropic retains its separate replacement rules.

`src/providers/quota-decision-publication.ts` projects measured quota windows. Anthropic raw
usage/header projections and Codex raw reset validity/producer clocks stay separate from unchanged display and hard-policy parsing; scoped family
windows require producer-validated structure. Captured generations and cooldown/family fences
reject late observations. Partial responses retain omitted windows with their own original clocks,
except for Anthropic’s monthly fallback, which each accepted observation replaces. A recognized Anthropic
plan row with no usable meter or an explicit extra-usage disable retires the monthly fallback while retaining
all other advisory windows and their clocks. A monthly-only observation replaces older plan evidence. Serving
headers, including those from a validated sidecar send, publish under the sending credential generation.
Monthly-only probes yield to plan evidence committed after physical dispatch, and older probes yield to a newer
accepted monthly dispatch, including when readers share a probe. Authoritative enumerations replace all windows.
Codex pool writers require dispatched live provenance;
native-main writer objects bind the observed bearer generation. Display-only and disk-carried
rows cannot republish advisory evidence. Producer/store bounds overflow to unknown, not a
truncated supposedly exhaustive pool.

`src/providers/quota-decision-antigravity.ts` owns Antigravity's separate loaded OAuth evidence.
`src/providers/quota/antigravity.ts` captures an opaque receipt from the actual authenticated probe;
display reports cannot mint one. Loaded auth-store notifications prove a sole active, usable account
and retire receipts on credential/project, login, selection or roster transitions. Root, config
generation and explicit invalidation also fence outstanding probes. The pure policy in
`src/providers/antigravity-quota-identity.ts` requires the canonical `google-antigravity` OAuth store
key, the Google cloud-code-assist mode and the canonical destination. Inference resolves its token from
`store[route.providerName]` through the OAuth definition registered under that name, so the quota probe
reads the same key and a renamed row neither probes nor borrows the canonical account; it reads unknown.
Only Gem/Cla five-hour and weekly buckets contribute. A same-owner display-only refresh may retain
previous family observations with their original clocks; without a matching observation it stays unknown.
Per-model rows, Argon and last-good display data never create or restamp family evidence.

`src/combos/jev-quota.ts` uses the worst valid relevant 5h/weekly/monthly/requested-family
window per account, then the best usable pool tier in stable order. Observations older than
30 minutes, future/invalid clocks or percentages and expired resets are ignored. Unknown ties
healthy; all usable accounts must be known nearly exhausted before the pool can be. Existing
Anthropic model routes restrict the loaded roster; Codex pause/reauth/terminal validation and
main usability observations exclude unusable rows. Reserve without its own bars is unknown.
Anthropic’s enabled extra-usage cap can supply an undated monthly signal when the usage payload
contains no recognized plan window. It contributes only to advisory ranking. API, USD, Spark,
other credit bars and unscoped display bars are excluded. Sole-key reports reuse each
producer's existing 0-100 normalized bars (the provider quota guard's inputs); Anthropic/Codex raw
observations outside 0-100 are ignored rather than clamped. Sole-key evidence is dropped when the
ordinary key resolver next observes a changed credential, including its observe-only quiet variant; advisory quota evidence reads never resolve keys.
An Anthropic reset grant that drops one account's cached quota row also drops that account's published advisory windows (the roster row stays), so a failed reread leaves it unknown rather than ranked from the pre-reset window.

`src/combos/jev-quota-route.ts` enriches only opted-in candidates. Authorization precedes
service evidence reads. TypeSafe criteria carry scalar quota fields, System One/model descriptions
carry advisory clauses, and all retain target/effort ordering and parser/deadline/abort contracts.
Quota family lookup uses the native provider/model identity already resolved for the candidate;
configured choice keys and effort allowlists remain unchanged. Native `gemini-*` and `claude-*`
prefixes select Gem and Cla respectively; conflicting words elsewhere and unclassified ids do not.
If additions exceed 64 KiB, serialization retries without quota before ordinary size refusal.
`src/combos/jev-model-request.ts` owns the exact detached Responses JSON envelope, including escaping. The model backend uses it for quota sizing; the invoker adds its existing reasoning effort and checks that same serialized budget before admission/dispatch, selecting the supplied quota-free prompt only on overflow. This never retries a sent request or malformed output.
Off payload bytes remain unchanged. Outbound quota omits ids/fingerprints; the optional v1
`quota` telemetry is only closed tier counts (total at most 64) and selected tier, normalized by
`src/usage/jev-stats.ts`. It contains no windows, percentages, resets or account identity.
Hard eligibility, veto, cooldown and serving-account selection remain separate and unchanged.
Only the primary `anthropic` pool is published; `anthropic2` publishes no roster or windows, so its targets stay unknown (`tests/routing/jev-quota-anthropic2.test.ts`).
Coverage: `tests/routing/jev-quota-signals.test.ts`, `jev-quota-config.test.ts` and
`jev-quota-publication.test.ts`, `tests/routing/jev-quota-codex-reset.test.ts` and `tests/server/server-jev-model-quota-budget.test.ts`.

The optional `targets[].modelProfile` note is validated at the Combo management input
boundary to a non-empty string of at most 512 characters; tab, line feed and carriage
return are allowed for multi-line notes, every other C0 control character and DEL is
refused, and the value is stored sparsely.
`src/combos/jev.ts` sends a configured target note as `state.operator_notes` on a
JEV decision, keyed by target; built-in `instructions.model_profiles` and the
target/effort allowlist stay authoritative. The note reaches TypeSafe with each
applicable decision, so operators must keep secrets and private paths out of it.
An absent note leaves the prior decision payload shape intact.
`decisionTrustModelProfiles: true` is the JEV-only opt-in that also uses a target's
trimmed note as its `instructions.model_profiles` entry on TypeSafe and System One when
no built-in profile applies; built-in profiles still win. Decisions choice descriptions use the resolved
profile instead of the raw note when enabled, and the model backend appends the
resolved profile to each option description only when enabled. If the expanded model
payload or its serialized invoker envelope (including optional reasoning overhead)
exceeds 64 KiB, the model backend retries from the original quota-bearing rows without
trusted profile expansion so bounded state notes and any fitting quota guidance can
still reach the model; if the rebuilt request still exceeds 64 KiB, it fails open with
the invalid gate without invoking the model. Other decision backends count operator cost tiers and trusted
profiles toward the same 64 KiB cap and fail open to the first eligible target if an
expanded decision still does not fit. Absent or false adds no trusted-profile expansion;
configured cost tiers still affect the payload.
The optional `targets[].costTier` (`"low"`, `"medium"` or `"high"`) is
validated at the same input boundary and stored sparsely; `null` clears management
input. When present it projects as `cost_tier` on structured criteria, adds a relative
cost clause to descriptive criteria and option descriptions, and adds cost guidance to
the question, Decisions and model-backend instructions. No cost tier, with profile trust
absent or false, leaves every payload byte unchanged. Neither field alters eligibility,
fallback order, or effort
allowlists; both count toward the 64 KiB decision request cap.

`src/server/responses/core-combo.ts` computes current eligibility and asks JEV once for the initial pick.
Candidate enumeration carries the initial pick's request-scoped cooldown reservation and cannot
reserve another pass. After the decision returns, reserved requests recheck current eligibility and
cooldown revisions before dispatch. A stale choice fails open to the first remaining eligible target
and its supported effort, recording that actual fallback. No remaining choice returns unavailable
without sending; the completed decision keeps its reported usage and zero model attempts. A previously
applicable choice is marked invalid; existing failure gates remain. The selected pick retains the reservation through ordinary failover and
conditional success settlement under the [Combo cooldown contract](../runtime.md#scoped-provider-quota-for-combo-selection).
`tests/server/server-combo-cooldown-fallback.test.ts` covers an all-cooled JEV choice, its fallback and concurrent reservation invalidation.
With `jevEffortMode: "decide"` (the default) the validated effort shapes the first Responses child or the separate opt-in native Chat body in
`src/server/responses/core-combo-native.ts`; both remove caller `service_tier` and conflicting effort controls.
Explicit null strips effort using a non-force path, even when the Combo has a forced default; the ordinary
force-default invariant is unchanged. With the opt-in `"client"` the decision still owns target selection, but neither lane applies its effort: the
ordinary Combo policy resolves effort (including a nested-only caller `reasoning.effort`) and applies any [per-target speed restrictions](../transports/responses-combo-boundaries.md#per-target-speed) to the caller's `service_tier`. The requested-effort label records no JEV transition.
Provider pins, caps and wire normalization still run afterward in both modes. `tests/responses/jev-initial-effort-wire.test.ts` pins both modes on both lanes
and `tests/routing/jev-quota-config.test.ts` pins that an update omitting `jevEffortMode` preserves it.
A `decide` JEV Combo advertises an empty reasoning effort ladder in the Codex catalog. In
`client` mode, it advertises the ordinary Combo intersection. `deriveComboCatalogModel` in
`src/codex/catalog/aggregation.ts` owns this projection, and
`tests/codex-integration/codex-catalog-jev-effort.test.ts` checks the emitted rows.
A tool-loop continuation sends no decision request ([Combo tool-loop continuation](../transports/native-reasoning-retention.md#combo-tool-loop-continuation)), so under `decide` it keeps the turn's effort: `src/server/responses/combo-session-recall.ts` stores the applied effort beside the lane's completed target, and `core-combo.ts` reapplies it on both lanes while `jevChoiceEfforts` still offers it for that target. A target that completed by failover stores none, and `client` never stores or reads one, so both keep ordinary Combo policy. On Messages inbound a continuation that carries an effort takes the bridge, like the decided first request.
> Decision record: [ADR-8041](../decisions/ADR-8041-jev-effort-mode.md)
A retryable failure rebuilds later targets from the untouched request under ordinary Combo policy, without
another JEV call. Request and attempt `requestedEffort` labels retain a differing applied JEV effort as
`caller->forced`, followed by child transitions on either lane; null or unchanged effort keeps the existing label.
`src/server/responses/combo-requested-effort.ts` owns this pure label calculation.
`tests/responses/jev-initial-effort-wire.test.ts` captures both lanes across all three decision backends.
Each target may carry an optional non-empty `reasoningEfforts` allowlist. Omission keeps the
backward-compatible all-advertised behavior; a present list is intersected with current capabilities,
and an empty intersection removes that target from the JEV choice map rather than broadening it.
Direct models and every other Combo strategy bypass this path. The shared Combo editor owns the GUI
checkboxes and `Create JEV Auto` template. Inside that editor, a JEV Combo's `Decision method`
section (`gui/src/components/combo-workspace-jev-decision.tsx`) chooses TypeSafe, a System One row,
or an opencodex model route, with the timeout and a Test probe; there is no separate decisions page.

## Session pin

Combo admission runs once per request against `snapshotComboAdmission` in
`src/server/responses/combo-admission-snapshot.ts`: a detached copy of the request-start combo
roster, provider and custom-model capability metadata, context caps and Vision Sidecar settings.
The copy takes own data descriptors at every level and skips accessors without invoking them, so a
lazily resolved credential is never read. The gate computes every member's route and capability
verdict before it awaits image planning. Credential resolution stays in the routing and sidecar paths.
Before forming JEV candidates and authorizing a decision backend, the combo keeps only members that
live metered consent admits and intersects the ingress scope with the configured key's current scope.
A denied decision destination yields an unbilled local fallback.
After a paid decision the combo does not rerun admission. It filters the request-start choices by
current availability over the request-start roster (cooldowns and the original reprobe
reservation), by live metered consent and by the current key scope. An edit to capabilities,
sidecars, protocol policy, mandatory-tool support or the roster made while the decision was in
flight applies to the next request.
The parent records completed decision usage before that recheck, so a refusal, a cancellation (499),
a recheck exception and the local `503 combo_unavailable` each keep it exactly once without
dispatching a child or repeating the decision. Responses, Chat and Messages finalize that row
through the terminal HTTP response. Every child dispatch, including a pin reused without a paid
decision, passes the [dispatch-time consent and scope check](../runtime.md#request-local-target-compatibility).
Dispatch uses the admitted combo policy, including the refusal or omission rule if a required
image description fails. Every image-description probe and the child it admits plan with the
snapshot's Vision Sidecar settings (`comboVisionSidecar`, read through `responsesVisionConfig` in
`src/server/responses/request-sidecar-auth.ts`); only the helper credential resolves live.
The turn captures JEV effort ownership at ingress so the
wire effort and its request log label follow the same mode.

`sessionPin: { ttlMs }` is an opt-in, JEV-only Combo field (#7525); `src/combos/jev-session-pin-config.ts`
owns its 60000..86400000 ms range, the CLI duration grammar and the closed `pinReason` vocabulary.
The shared JEV Decision method editor exposes a pin checkbox and an exact millisecond idle window.
GUI drafts preserve omission from older responses; enable saves `{ ttlMs }`, disable saves `null`,
and invalid or blank enabled windows block saving. Failed saves retain the draft for retry.
Fresh Combo rows supersede the optimistic saved baseline, including same-ID pin changes.
Validation, sparse storage, omitted-field preservation on JEV saves and removal on a strategy switch follow
the quota fields above. Absent, `src/server/responses/core-combo.ts` asks JEV on every request exactly as before.
`src/server/responses/jev-session-pin.ts` keys a process-local pin by the admitted caller (context principal,
key id, or `loopback`), the Combo id and the explicit session lane from `sessionLaneIdFromRequest`; a request
without a lane never pins and no body field is an identity. A pin is written only when the target of an applied
(`gate: "apply"`) decision completes through the Combo callback gate, and every completion on that target
(tool-loop continuations included) renews its idle window. Reuse runs after current eligibility: the pinned
key must be among this request's JEV choices with its effort still offered, and opted-in quota evidence must
not read `nearly_exhausted`; otherwise the pin is released and JEV decides. Any recorded target failure in the
request forgets the pin, cancellation does not, and a config generation change invalidates both stored pins and
in-flight writers. A reused turn without an effort decision persists `pinned: true` with `pinReason: "session"`.
A decision that replaced a released pin persists the release reason. `src/usage/jev-stats.ts` counts every
reused turn in `pinnedRequests`. Request success, model fallback and physical attempts count every JEV-routed
request. The CLI projection reads an absent `pinnedRequests` as 0.

`sessionPin.effort: "per-turn"` (absent means `pinned`, which normalization drops) asks the decision backend
for effort on reused turns when the pinned target offers multiple efforts and JEV owns the effort policy.
The pinned target is the only candidate. An applied answer sets the effort and updates the pin on completion.
A failed or unusable decision uses the effort read at the start of the turn and refreshes only the live pin's
idle window on completion. Both outcomes record the gate, latency and available decision usage.
The model backend retains bounded, reported token counts from failed and incomplete decision
terminals in both buffered JSON and SSE. Display estimates are excluded from decision usage.
After the effort decision, the Combo rechecks eligibility before dispatch. If the pinned target becomes
ineligible, the Combo uses the first currently eligible JEV target, records the decision telemetry, and leaves
the turn out of `pinnedRequests`.
When the turn uses the pinned target, these decisions persist `pinned: true` with `pinReason: "session_effort"`.
Cancellation during the decision returns the client-cancelled response. A single-effort target or
`jevEffortMode: "client"` skips the decision. The CLI sets the mode with `--session-pin-effort <pinned|per-turn>`.
Updating the idle window through `--session-pin` or either dashboard keeps the stored mode.
Besides a classified failure response, a non-cancellation dispatch, preflight or failure-read exception and a
committed stream that ends `failed` also forget the pin; `incomplete` is an answer and keeps it. Each forget stamps a
per-session failure fence, so a request already in flight on that session cannot write the pin back.
The store holds at most 512 pins with least-recently-written eviction. Coverage:
`tests/routing/jev-session-pin.test.ts`, `tests/server/server-jev-session-pin.test.ts` and
`tests/cli/cli-combo-session-pin.test.ts`.

JEV setup stays inside those existing shells. A configured `jev-decision` provider Overview exposes
**Create JEV Auto**, which navigates to the registered `models/combos/jev-auto` action hash.
`gui/src/pages/Combos.tsx` owns that one-shot add intent and normalizes the hash when the modal
closes; `ComboWorkspace` and `combo-workspace-add-modal.tsx` reuse the ordinary Combo form and target
editor with a pure template from `combo-workspace-data.ts`. The template includes only currently
available Astra/Sol/Luna rows, remains fully editable, marks the first eligible row as fail-open,
and displays known effort ladders. The JEV provider is hidden from the target picker because it owns
only the decision credential. Existing model rows, default selection, and direct picker behavior are
unchanged; an existing `jev-auto` id or alias disables or reports the quick action.
An existing JEV Combo adds a lazy **Stats** detail tab. It polls only while visible, uses the
management API's JEV projection, and keeps decision-service tokens separate from physical model
tokens. Config remains the ordinary editable Combo form, including per-target effort allowlists.

`src/usage/jev-stats.ts` owns the parallel content-free JEV projection. Its retained accumulator is
keyed by Combo and stable preset boundary, shares concurrent reads, verifies append identity and LF
digest, clones before folding a suffix, and starts a fresh accumulator after a rebuild-required
scan. It counts physical sends from `attempts[].sendCount`, ignores zero-send rows for fallback
detection, and folds identities beyond 255 concrete rows into one explicit overflow row while
preserving global totals. Up to four JEV projections participate in the same app-owned memory budget
and eviction path as ordinary usage aggregates. Read failure returns HTTP 500 rather than a partial
projection.

Union admission shares the hosted Advisor eligibility check with child preparation. The detached admission snapshot includes the destination’s `forwardAdvisorTool` policy; a change made after the request starts applies to the next request.

`src/server/responses/compact-fast-tier.ts` applies Fast intent and destination tier mapping for compact requests, leaving Combo child policy to the dispatcher.

## Combo write outcomes

When a combo write is published but its bookkeeping fails, PUT and DELETE recover the authoritative persisted
row and answer HTTP 200 with `published: true`, `warning: "config_bookkeeping_failed"`, a sanitized
`bookkeepingError` code and the `catalogRefresh` disposition that the catalog convergence returned,
which is `committed`, `failed` or `skipped`. If the requested combo cannot be confirmed from the persisted file, they answer HTTP 409 with `published: true` and `code: "config_save_state_unknown"`.
A refused write answers 409 with its reason and is undone, for DELETE too.

The dashboard adopts the returned combo immediately and reloads live state after published or ambiguous
outcomes, so a quota-signal switch cannot display off while the live JEV policy is on.
The Combos page stores a marker (`gui/src/combo-write-marker.ts`) before it sends a write and sends nothing
without one. A known outcome removes it. Otherwise it blocks further writes, also after a reload or in a new
tab, until a verified reload (`POST /api/combos/verify`). That reload supersedes the loads it overlapped, and it
reads again if a load that started later is already shown. A save is judged by the read that followed it.
`gui/src/combo-load-order.ts` keeps this order per window. A closed page publishes no rows, and a write that has settled
drops the cached ones, so the next page reads them again. A read that the page starts itself ends after 30 seconds. It adopts the persisted combos and drops
a combo that only the live config still has, because every write changes both in one synchronous turn.
The reload takes over the file as a whole. If a combo could then not be routed, or would go to another provider,
account or model than the file says, it changes nothing in the live config. It still answers, so earlier writes are settled and
the user can repair or delete the combo. `notAdopted` then lists the combos that differ between the file and the proxy or
that no request can use here, and the page does not confirm a write of them. A revision conflict takes over the rows
concerned if they, and the combos they decide for, go to the same provider, account and model here as in the file. A row of a
provider that is not loaded yet counts as such, because only then can it be edited, and its requests fail until then.
A decision model of such a provider does not, because its requests would go to the default provider.
Otherwise the conflict takes over the whole file under the condition above. If neither is possible, an edit of that
combo keeps conflicting until the next successful config save or a restart. A saved suggestion follows the same rule and
answers `config_save_state_unknown` if neither is possible. `src/server/management/combo-takeover.ts` holds the rule.
The dialog for a new combo covers the banner of the page, so it offers the same verified reload and keeps its draft.
A 409 counts as a refusal only when its body is readable. Any other one is an unclear outcome. A window holds a Web Lock
while it writes, where the browser offers one, because the marker of one tab can reach another tab late.

Several writes of one page share the marker, which stays open until the last of them has settled. The page gives
a write up after 45 seconds and treats it as unresolved unless a read confirms it. A verified reload leaves the
open marker of another page, or of an earlier load of the same page, until it is 60 seconds old.

The reload is a POST because it changes the live config and the fence, so a dashboard session needs its CSRF token for
it. `GET /api/combos` changes neither. The dashboard does not send the POST to an older server
([version mismatch](../dashboard-version-mismatch.md)). If the list of that server has no `writeFence`, the list
settles the write instead. Such a server cannot refuse a late request, so the order below does not hold there.
`src/server/management/combo-write-fence.ts` orders the writes against that reload. `GET /api/combos` reports a
`writeFence`, and the page sends it as `?fence=` with each combo, suggestion and exclusion write. The verified reload
of a blocked page adds `?fence=replace`, which replaces the fence before the file is read. A write with another
fence is refused at its commit with 409 and `code: "combo_write_expired"`, so a late DELETE or exclusion cannot undo a
newer choice. A write without a fence, such as one from the CLI, is not checked. A combo save or
DELETE with `ifRevision` is also refused if the combo changed. A DELETE names the revision that was shown when its
confirmation opened. When a request ends without a clear answer, the page confirms its outcome with the same
reload that replaces the fence, so the request cannot take effect afterwards.

A pool login goes on after a published config write whose bookkeeping failed, so that the account in the file has
its credential. Recovery of a login, combo or settings write measures later saves against the state that was written, not
against a later read of the file, so an account or list entry that another process added in between survives.
The commit of the config lock counts as bookkeeping too: `commitProviderPatch` reports a failure there as a published write.

Coverage: `tests/routing/{combo-authoritative-read,combo-write-fence,jev-quota-activation,combo-vision-enrollment}.test.ts`,
`tests/server/{management-published-write,combo-verify-admission}.test.ts` and
`gui/tests/combo-save-{reconcile,durability}.test.tsx`.
