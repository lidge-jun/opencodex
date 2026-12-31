# Responses Failover And Replay

Pool retries use the selected account’s [installation identity](../providers/codex-installation-identity.md) for existing header and client-metadata surfaces. Same-account token refresh retains it; an account move replaces it, including native compact’s per-send body copy. Buffered native required-tool failures follow the [combo contract boundary](responses-combo-boundaries.md#buffered-required-tool-contract): their `required_tool_contract_unsatisfied` code survives `src/bridge/errors.ts` formatting, and the existing failure path owns hopping, usage and non-replayable hosted-effect refusals. Combo `metered` eligibility follows the [runtime consent contract](../runtime.md#request-local-target-compatibility), including recovery selections. In `src/server/responses/run-turn-execution.ts`, streaming and buffered pre-output failures retain structured adapter status/type/code via `adapterFailureFromEvent`, and `formatErrorResponse`'s `classified` option keeps that verdict in the child body instead of re-deriving it from the status, wherever its type and message add nothing to what the status alone says; a verdict read from the message (quota, credentials, cyber policy, context overflow, catalog size) still outranks a generic adapter code, and spend-ledger, cyber-policy and replay-refusal overrides still win, and `consumeComboFailure` re-applies the client allowlist. Spend-ledger storage refusal remains 503. This preserves an exhausted subscription chain’s 429 response, a child's `insufficient_quota`, and the cool-free hop on `unsupported_input_modality` in `src/combos/failover.ts`. Coverage: tests/adapters/anthropic/anthropic-subscription-chain.test.ts and tests/responses/responses-combo-run-turn-classified-failure.test.ts.  `src/server/responses/request-transport.ts` resolves the final Anthropic model ID once for each enabled-pool request and holds its model route through admission. The three account-refusal retry sites in `adapter-dispatch.ts`, `adapter-continuation.ts` and `sidecar-execution.ts` use the same route, keep the original refusal if no replacement exists inside it, and preserve existing send and output replay limits. A local cooldown returns 429 with the earliest known Retry-After among accounts the route can use when they recover, and answers a usage limit when every held account is on spent quota ([quota exhaustion answer](../providers/anthropic-account-pool.md#quota-exhaustion-answer-and-fresh-read-recovery)); explicit fallback includes usable ordinary-pool accounts even when the saved route IDs have been removed, while a strict route stays route-scoped. Selection, refusal and 429-rotation logs use the rule’s 1-based `route:#<n>` position, never its name.
Classified 429 admission follows the [Anthropic account-pool contract](../providers/anthropic-account-pool.md#classified-429-admission). Classified account-entitlement 403 recovery and combo 402 credit-refusal cooldowns follow the [Anthropic account-pool contract](../providers/anthropic-account-pool.md#account-entitlement-refusal-recovery); combo error normalization preserves the original physical-send proof, and a stale credential cannot cool its replacement.
`src/server/responses/compaction-recovery-policy.ts` is a pure eligibility policy, not a dispatcher.
It requires explicit configuration and normalized attempt evidence, preserves ordinary requests,
and refuses cancellation, committed semantic output, tool effects, protected failures, exhausted
send budgets and repeated recovery. Its Devin `invalid_argument` exception is separately opted in;
an opaque HTTP 400 alone never grants replay. The caller owns canonical target resolution, output
validation and shared-budget reservation. `compaction-recovery.ts` connects this policy to
self-contained routed v1/v2 compaction in `core.ts` and `compact.ts`; normal and successful
requests keep their original route. One configured emergency target shares the original send
and translation budgets. Physical-send receipts and explicit retry-helper reports reconcile legacy
fetch sends without double charging external reservations; one prepaid emergency permit is shared
with adapter dispatch, and only additional retries draw from the remainder. The emergency target's configured initial allowance is intersected with that shared remainder plus its prepaid send; source-provider sends are not deducted from the emergency target's allowance a second time. Adapter observers retain partial-output and structured denial evidence
before response projection. Native encrypted compaction, uploaded files, stored continuations,
and policy/combo routes are excluded; native capability is checked independently for v1 endpoints and v2 triggers, including explicitly opted-in custom gateways. Emergency output must contain one readable portable
compaction item; recent original user messages are retained verbatim. A recognized refusal in a buffered source failure uses the shared HTTP status and retry directive, including a veto from the adapter, response headers or body. An ordinary recovery failure keeps
the original failure, while a terminal replay refusal from the emergency attempt keeps that attempt's projected status, client retry directive and attribution so the source failure cannot invite another send. A source Kiro account lease is returned before the emergency child is
admitted: the child shares its holder and may select the same account, so replacing that holder
without returning the source lease would block cap-one fallback and leak capacity at higher caps.
tests/responses/responses-compaction-recovery-policy.test.ts,
tests/responses/responses-compaction-recovery.test.ts and
tests/providers/kiro/kiro-leased-responses.test.ts pin these boundaries; routed compact and recovery decoding follow the [internal media-type contract](inventory.md#internal-response-media-types). `src/server/responses/compaction-preturn-fallback.ts` wraps outer `/v1/responses` dispatch through `compaction-recovery.ts` for Codex Responses V2 pre-turn model-switch compactions (`compaction_trigger` plus agreeing `x-codex-turn-metadata` carrying `request_kind: "compaction"`, `trigger: "auto"`, `implementation: "responses_compaction_v2"`, `phase: "pre_turn"`, and `reason: "model_downshift" | "comp_hash_changed"`; per-frame `client_metadata` only on WebSocket): when the previous model fails before emitting output with a retryable HTTP 429 carrying `Retry-After` — with no active `compactionRouting` override, no routing-profile (`policy/<id>`) handoff, no partial output, no replay-unsafe heartbeat, no non-replayable, proxy quota-exhaustion, or terminal/spend-limit verdict (checked on both adapter events and response body), and both `model` and `provider` fallback allowed by [fallback policy](../fallback-policy.md) across live and captured caller policies using the outer route selectors, the failed child's route selector, and the resolved provider of the returned 429 (which may be an earlier combo child) — it omits `Retry-After` while preserving HTTP 429, proxy/cooldown provenance, and the error body so Codex exits its server-directed wait loop and falls back immediately to the newly selected model. `src/server/responses/core-opaque-recovery.ts` also treats OpenAI's code-less `"The encrypted content … could not be verified. Reason: Encrypted content could not be decrypted or parsed."` and `"The encrypted content … could not be verified. Reason: Encrypted content item_id did not match the target item id."` rejections (nested or flat SSE) as self-identified opaque-blob rejections, including when a relay appends one bounded trailing bracketed annotation (up to 32 printable ASCII non-bracket characters, e.g. ` [hub-]`), while keeping unknown reasons, malformed or oversized suffixes, and non-coded LiteLLM wrappers closed. Coverage: tests/responses/responses-compaction-preturn-429-fallback.test.ts and tests/responses/responses-relay-suffixed-opaque-recovery.test.ts. `compactionOverflowShrink` (explicit `true`, default off) adds a same-route rung to the same wrapper. `decideCompactionOverflowShrink` in `compaction-recovery-policy.ts` applies every emergency refusal except the different-model rule and accepts only a classified context overflow (`CONTEXT_CODES` on a request-failure status). `src/responses/compaction-overflow-shrink.ts` is pure: it trims tool outputs under one shared cap, then drops the oldest model rounds whole (one response's reasoning, assistant text and tool calls plus the outputs answering them, so signed reasoning stays with its tool use), never user, developer or system messages, Codex external task input seeds (`externalTaskInputOutput`), compaction items, the trigger or unknown item types, and derives its budget from the provider's "actual > limit" token wording or a fixed ratio. Reasoning items, assistant messages without text and Anthropic progress mirrors (`isAnthropicProgressMirror`, skipped by the parser) never count toward the budget and leave only with their round, because whether a route sends them depends on local retention, the parser and the adapter's replay policy. A changed input therefore always removes or shortens content the provider receives, and a history dominated by reasoning the provider does receive can still overflow on the retry. Tool catalogs (`additional_tools`), configuration updates, the trigger and system messages (lifted into the system prompt) do not split a round, matching the parser's turn boundaries. When an image in a user message or tool output precedes the latest non-empty final answer, the round holding that answer stays, so the retry keeps the image omission from `omitEarlierCompactionImages`. `compactionShrinkSizing` in `compaction-recovery.ts` adds two facts about the retry. With `reasoningRetention.enabled` on a routed v2 compaction whose history has readable reasoning, reasoning items and retained-reasoning frames are local-only (`isLocallyRetainedReasoningItem`) and stay in place, so they still reach the retained compaction. Without readable reasoning `prepareCompactionRetention` leaves the body unchanged, and routed v1 removes them before the snapshot. An earlier `ocx2:` envelope stays unchanged in the retry and counts as its summary plus the reasoning frames that are not withheld (`sentChars`). A changed input is dispatched once to the source route with the first attempt's selector, compaction-routing decision and request headers, so it takes no further redirect hop and keeps the credentials that destination already received, under the emergency path's budget reservation, log restoration and output validation. An unchanged input falls through to the emergency rung when one is configured and otherwise keeps the original failure, while a failed or second-overflowing shrink retry returns the original failure without trying the emergency target. A terminal replay refusal from the shrink retry keeps that refusal and its retry directive, as on the emergency path. If the same selector resolves to another provider on the retry (for example a main-account hard lock that opened between the attempts), the recovery provider guard refuses the child and the original failure is returned. Shrink eligibility uses the emergency rung's request-failure statuses (400, 413, 422, 5xx or a failed HTTP-200 terminal) for context codes. The shrink rung runs before the emergency target, so one request never uses both. A source route reached through a cross-provider redirect (`credentialDomainRewrite`) is not shrunk and keeps the emergency rung. The recovered summary carries a note naming what was cut. Coverage: tests/responses/compaction-overflow-shrink.test.ts and the shrink cases in tests/responses/responses-compaction-recovery-policy.test.ts and tests/responses/responses-compaction-recovery.test.ts.

`GET /api/providers` emits `nativeOnlyCompaction: true` only when both protocol predicates hold for a provider.
The dashboard excludes those providers, combo selectors from `GET /api/combos`, and cross-provider redirects marked by `GET /api/models` from the routed recovery target picker.
Recovery skips combo aliases and cross-provider model redirects, including saved targets. A physical `combo` provider remains eligible if no combos are configured. The recovery child checks the parent's admitted provider before dispatch.

Retry, replay, and combo failover on the Responses data plane: upstream reset retry, the
ambiguous-resend gate and replay boundary, combo quota fallback and commit boundaries, compaction
routing overrides, and output headroom. The endpoint and dispatch rules they build on are in
[Responses transport](responses.md). `src/lib/errors.ts` classifies an HTTP 400 input-token-count overflow as `context_length_exceeded`, including the counted-token variant; the wording is Google's, but the shared classifier matches it for any provider. Output-token limits and protected failures retain their existing categories. Classification does not itself shorten input or authorize replay.

Policy-selected turns also retain their [original candidate authorization](policy-fallback.md) through fallback and subagent recovery. HTTP replay-refusal provenance and the independent header-only no-retry hold follow the [replay refusal contract](../data-planes/replay-refusals.md); uncertain body classification never authorizes a resend.

## Chat-to-Responses message phase inference

Chat Completions streams do not carry the Responses `message.phase` field. The bridge keeps an
unphased live message provisional while its deltas arrive, then assigns `commentary` when a later
tool, search, reasoning, or assistant boundary proves that more work follows, and assigns
`final_answer` when a terminal `done` closes the current message unless the shared stop-reason
classifier marks that reason as truncated. Normal provider reasons such as `end_turn`,
`stop_sequence`, and `tool_use` therefore remain final answers, as does an absent reason. Explicit
adapter phases always win. Streaming `output_item.added` remains unphased until that future boundary
is known; `output_item.done` and the terminal response snapshot carry the authoritative inferred phase
with the same item id. The batch/non-streaming bridge follows the same rule.

> Decision record: [ADR-0069](../decisions/ADR-0069-chat-to-responses-message-phase-inference.md)

## Upstream reset retry

`src/lib/upstream-retry.ts` constructs send-budget destination labels through the [client error contract](../data-planes/error-detail.md#client-error-bodies-chat), retaining only a parsed origin or validated fixed provider id. It guards upstream fetches against stale pooled keep-alive sockets
(Cloudflare closes idle connections; Bun's fetch reuses the dead socket and rejects with
`ECONNRESET` before any response bytes). `fetchWithResetRetry` never retries on its own
account. A caller passing `replaySafe: true` permits up to 3 total attempts with jittered
backoff, warn-logged. A request-cap refusal at the guarded executor retains its 429 classification
even if the previous connection attempt reset. A separate `retryOnReset` operator grant can authorize an ambiguous
replacement within the existing send budget. Without either permission, the rejection becomes the terminal refusal described in
[ambiguous connection-reset replay boundary](#ambiguous-connection-reset-replay-boundary). Transient and nested reset retries intersect local attempts with the reporter's live shared allowance, including deferred reports and exact prepaid ownership. Incremental recovery uses one helper-local slot and one shared permit. A later retry must fit within both remaining allowances.
A replayable body alone cannot make a model POST idempotent. The reset ladder excludes timeouts, aborts, `ECONNREFUSED`, HTTP errors and mid-stream SSE failures. The opt-in [offline wait](timeouts.md#offline-wait-and-resend) covers eligible pre-connect failures.

The `replaySafe` callers are the sidecars, whose work is a tool call rather than a turn: the
vision describers, the web-search executors and loop, and the image loop. The model-POST
paths — native Responses passthrough, the generic adapter dispatch and its continuation loop,
compact, and native Chat — do not set `replaySafe`; eligible operator-granted replacements are separate. Adapters with their own
`fetchResponse` (kiro, cursor, google) keep their own retry policies; kiro imports the shared
abort/sleep helpers from this module. Response-body cancellation before retry clears its fallback timer when cancellation settles, including without a parent signal; a never-settling cancellation remains bounded by the existing timeout, and cancellation errors remain best effort.

## Ambiguous-resend gate

A model POST that fails with the caller having observed nothing is one question asked at three
points. Two are HTTP: before any response head, and after a head whose SSE body carried only
control events. The third is a Codex WebSocket that closes or errors under its create frame before
any Responses event (#4191). `src/lib/request-resend-gate.ts` is the single answer. It derives
stage, cause, permission and send class from `src/lib/request-failure-model.ts` and adds exactly
one thing the table names but does not implement — the narrowly scoped operator override for `refused-ambiguous`.

The override is bounded on three axes at once. The provider opts in with
`providers.<name>.retryOnReset`; the request must be one
`src/server/responses/reset-replay.ts` can judge self-contained, meaning nothing stored, no
server-side continuation state, complete input (including client-owned shell, computer and patch call/output pairs for same-origin reset replay; cross-provider compaction recovery still refuses those pairs) and only client-executed tools (including the nameless client declarations `local_shell`, `computer_use`, and `computer_use_preview`; hosted `{type:"shell"}` stays refused, and compaction recovery still refuses those nameless declarations because a translated route drops them); and the whole
logical request holds one replacement grant, whichever stage asks for it. The grant lives on the
request's execution budget, so a combo child that derives its own scope draws on the same
counter rather than holding a second. A replacement never widens a send budget: it still has to
fit inside the allowance the leg already had, and it is charged to the same counter every other
send goes through; initial Combo bookings follow the [prepaid-send contract](responses-spend.md#prepaid-initial-sends).
Native passthrough judges the inbound body minus a `previous_response_id` this proxy already expanded from its own replay state, because the native adapter strips that id from every send; an unexpanded id still refuses. Every ambiguous refusal on that lane is logged with its stage and reason (`ambiguous-no-policy`, `ambiguous-request-not-replayable`, `ambiguous-allowance-spent`) and nothing from the body. Coverage: tests/responses/responses-reset-replay-chained.test.ts (#8453). Codex's `agent_message` and `configuration_update` history records count as client input like `message`, since neither runs anything on the origin; compaction recovery still refuses them, because the provider it sends to may not read `agent_message` ciphertext (#9185). Codex's remote compaction v2 `compaction_trigger` item also counts as client input when `store: false` and all tools are client-executed, since replaying it before output only re-runs the summarization inference; `store !== false`, hosted tools, and committed output stay refused (tests/responses/responses-large-compact-replay.test.ts, #10183). It ALSO judges the physical attempt: `createPhysicalReplayGuard` fences a replacement whose outbound body or provider-executed substitution metadata is no longer self-contained, rechecked at physical dispatch after credential rebuilding; a replacement that fails that recheck is refused before the send, preserving the original stream or refusal. For native Responses SSE, a clean prelude-only EOF after uncommitted lifecycle events uses the same grant and send budget, and behind an already committed head it must agree with that head on the normalized identity subset -- status, status text, content-type media type, `openai-model` and `x-codex-turn-state` -- while a read error keeps the reset lane's existing replacement behaviour; the [combo stream boundary](responses-combo-boundaries.md) owns the rule and its reasons.

A native post-header replacement's terminal HTTP refusal ends the turn. The [combo stream boundary](responses-combo-boundaries.md) defines its HTTP and SSE delivery.

Generic translated dispatch in `src/server/responses/adapter-dispatch.ts` asks the same pre-header gate for initial and rebuilt sends, sharing the replacement grant and charging each physical send once to the existing request/workflow budgets. Adapter-owned transports and translated post-header failures are excluded. Coverage: tests/responses/responses-translated-reset.test.ts. The number of replacements is the request's as well. A leg reads it from `route.provider`, which
credential rotation, OAuth refresh, transport resolution and each combo target reassign inside one
request, so the grant is held to the smallest ceiling any leg has presented rather than to
whatever the asking leg presents. Otherwise a request that had already spent the one replacement a
strict row granted bought a second duplicate inference as soon as a more permissive row asked, and
how many times one turn could be re-sent depended on the order the rows happened to ask in. A
derived scope draws on the same grant even when its parent is a hand-built view rather than a
factory budget: the claim is public on the parent, so unlike a pending external booking there is
nothing private that forces a second counter.

A committed or futile failure refuses without touching the grant, so a turn that already emitted
output cannot drain the replacement a later ambiguous reset would have been entitled to. The
cause is derived from the `AttemptRecoveryKind` the send will be recorded as, which is what
keeps the reason in the log and the reason the gate weighed from being two different values.

The WebSocket row is asked once, at the end of the passthrough recovery loop, after every leg has
let the settled 502 through. The exchange marks only a socket that closed or errored
(`markCodexWsSocketDeath`) and records the stage it reached: `pre-header` when nothing came back,
`protocol-prelude` when frames arrived but none was a Responses event. Silence keeps its 504, and a native steering or
injection exchange is never marked, because its channel may already have sent continuation frames
on that socket. The send budget is asked before the gate, so a replacement the request cannot fund
leaves the grant unspent. The replacement is one HTTP send, never a second socket, and its answer
is sorted exactly like the pre-header row's (see
[ambiguous connection-reset replay boundary](#ambiguous-connection-reset-replay-boundary)) before
it goes round the recovery loop again.

The boundary is the first non-control Responses event, not the first visible text delta:
`response.created`, output/tool events and response usage all close the WebSocket replacement
window. Quota metadata and ping/pong liveness alone do not. Cancellation and connect/silence
deadlines never acquire the socket-death marker, even if a late close follows them.
tests/responses/ws-ambiguous-resend.test.ts covers these boundaries through the exchange and
the existing HTTP-only dispatch, including request-field preservation and terminal fallback
answers. The replacement uses the shared credential-selection guard and physical-send ledger;
there is no transport-local retry budget or credential snapshot with independent authority.

> Decision record: [ADR-4191](../decisions/ADR-4191-established-websocket-fallback.md)

## Console upload rejection recovery

`src/providers/opencode-zen-rate-limit.ts` recognizes the complete Console upload-rejection envelope only at the effective HTTPS opencode.ai Zen/Go generation endpoint. A provider row name cannot authorize another destination. The two recovery loops in `src/server/responses/core.ts` wait 800 ms and replay the captured serialized request once; cancellation, nonreplayable responses, other errors and a second upload rejection keep their failure semantics. The recovery kind is persisted as `console-go-upload-retry` and has a localized Logs label.

## Same-provider combo quota fallback

Native account-gated model selection maps no grant to 400, temporary capable-account exhaustion to 429, and actual credential failures to 401; Images, Live, and Search reuse this distinction. For a failover combo with multiple models on the same Codex-login OpenAI provider, a pre-stream
429/402 carrying only `x-codex-*-reset-at` may advance to the later model on the same account. The
failed physical combo target still enters its normal target cooldown. An explicit `Retry-After`
remains an account-wide instruction and blocks the later target; a quota response with neither an
explicit retry delay nor a usable reset timestamp keeps the conservative default account cooldown.
This exception is request-scoped and is not applied to direct requests, round-robin combos, or a
combo whose remaining eligible targets use other providers.

> Decision record: [ADR-0070](../decisions/ADR-0070-same-provider-combo-quota-fallback.md)

The [xAI Legacy privacy refusal](../providers/xai-grok.md#legacy-privacy-mode-403) uses normal
403 failover eligibility with no cooldown. On exhaustion, the existing context-window and quota
verdicts take precedence. When the ladder returns the fixed privacy 403, it adopts that child's
failure attribution.

A proxy-enforced [web-search deadline](../data-planes/error-detail.md) delivered as HTTP 504
can advance the combo ladder without upstream classification, target failure accounting or cooldown.

## Single-target cooldown retry ownership

`src/combos/failover.ts` reports whether the current failure actually records a cooldown. Failure classification lives in `src/combos/failure-verdict.ts` and remains re-exported from the cooldown module. An ordinary local `CodexAccountCooldownError` mapped by `mapCodexAuthContextErrorToResponse` (`src/server/responses/codex-auth-error.ts`) carries process-local Response identity in `src/codex/account-cooldown-response.ts`. `core-lifetime.ts` carries it through the translator-budget and account-lease wrappers (retained compaction delivers through the latter), and `core-combo-failure.ts` carries it through error reconstruction; `core-combo.ts` omits its restated retry/reset metadata only when recording combo target cooldowns. The target retains the existing capped local backoff, while the client's Retry-After, account quota/health, probe leases and admission policy remain authoritative. Main hard-lock, credit, Reserve and transient-policy subclasses do not receive this provenance. Copied bodies or headers cannot grant it; genuine upstream Retry-After retains the 24-hour ceiling. Coverage: tests/server/server-combo-cooldown-recording.test.ts.
`src/combos/resolve.ts` forwards that result for each target; `src/server/responses/core-combo.ts`
permits its bounded same-target retry only when this failure records the failed target and its
cooldown is live. A stale-generation refusal cannot borrow a sibling request's shared entry.

## Combo per-target reasoning controls

`src/server/responses/core.ts` passes the combo's `reasoningEffortMode` and the final target's
`supportedLadderFor` result to `src/combos/request.ts` before adapter parsing. Explicit empty
capability ladders remove effort and legacy alternative thinking controls in every combo mode; adaptive mode also
removes those controls for unknown ladders. Independent `reasoning.enabled` and `reasoning.summary` survive. Known non-empty
ladders retain the existing per-target effort resolution. This request normalization does not
change target order or attempt accounting; provider-400 decisions follow the [request-local target compatibility](../runtime.md#request-local-target-compatibility) contract.

The shared Responses path follows the [bounded multipart recovery contract](../subagents.md#multipart-encrypted-task-recovery); credential admission and retry policy remain unchanged.

## Upstream key attempt accounting

Key identity is sealed at guarded physical dispatch after queued selections are rebuilt. Distributed selections retain their request-local entry and revision. Permanent refusal auto-pause can disable that exact entry independently of the active key; recovery selects a healthy sibling under the same pacing and physical-send bounds. A rebuild after selection drift releases the old per-key lease and reacquires admission for the refreshed key; the send guard checks again after waiting. Turn-scoped adapters follow the same rule before invocation. Native Chat, Messages and keyed compact all rebuild stale queued selections before dispatch, including a manual active-key switch under per-key limits; they release the old lease, readmit the new key and honor cancellation while its capacity is occupied. During [Mistral scope recovery](../providers/mistral-chat.md), native Chat and translated Responses retain attempted-key exclusions through pacing waits and stop on a manual selection change. Direct compact and Images record genuine distributed 401/429 cooldowns without replaying paid POSTs; synthetic replay refusals never cool a key. Native Messages revisits mixed distributed 401/429 outcomes with its existing counters. Native Chat and Messages require the physical outgoing credential to match the selected distributed key before pooling a rejection; Messages honors the configured `x-api-key` or Bearer transport while rejecting a conflicting credential header; configured credential overrides cannot cool unused entries. Replacement admission pauses the response-header deadline and retains client cancellation; the header deadline restarts once admission completes. Native Responses captures distributed-key ownership after connection-policy rewrites in `src/providers/api-key-response-ownership.ts`; terminal 401/429 responses settle cooldown only after same-key retry policy, and a failed replay admission or synthetic replay refusal retains the last genuine refusal. A non-distributed (active-key) pool rotates a pre-output native Responses 429 to the next healthy key through `src/server/responses/passthrough-key-rotation.ts`, within the request send budget. Failure ownership accepts an already cooling, still-configured credential so concurrent late 401s extend earlier short cooldowns; physical-send eligibility still refuses cooling credentials. Reused responses, credential/destination overrides, stale revisions and synthetic refusals cannot confer ownership. Local pacing errors retain 429 and Retry-After at the passthrough catch boundary. Unpaced dispatch without a readmission owner fails closed. Replay notification errors release acquired slots before propagating, including pre-acquired-slot dispatch. Translated Anthropic billing recovery uses the [immutable physical-send ownership contract](../providers/anthropic-key-billing.md). Its initial send, credential hop and later mixed-class refusals share the request budget. A denied hop retains the upstream refusal, and a leased pacing body rewrap carries the existing marker rather than attributing the response to rebuilt headers.
Before a turn-scoped retry readmits a refreshed selection, it rejects a binding already recorded as failed for this request and returns the last key failure. Eligible replacement keys still release the old lease and reacquire their own pacing capacity before invocation, rechecking after every admission. CLI-backed turns carry a synchronous selection fence through asynchronous tool setup to the physical spawn boundary. Raw adapter terminal usage is recorded before continuation, search, or image loops merge it;
repeated parsing of one physical response does not count it twice. Key changes preserve the
previous attempt while retaining the active attempt object shared by streaming/combo callbacks.
Search and media settle accumulated hidden-round usage on the current row when staging a credential replacement, including a replacement with the same account label. The replacement opens its own attempt at physical dispatch. If search sibling preparation fails, the loop’s accumulated usage is bound before the sending attempt is sealed.
Bounded failure-body observation retains reported usage and releases cloned readers on abort.
Identity and consumer aggregation follow the [account attribution contract](../dashboard-and-usage.md#upstream-key-account-attribution).

## Combo reasoning replay target eligibility

When a serving-route change leaves a tool-bearing history whose reasoning has neither plaintext nor
usable opaque content, a target that requires plaintext reasoning replay is ineligible. Failover
continues to the next target; exhausting the eligible targets returns `400 target_incompatible`, unless an earlier confirmed HTTP 400 context refusal is retained, which returns `context_length_exceeded` with that child's diagnostics. Coverage: tests/server/server-combo-reasoning-replay-eligibility.test.ts.
Foreign opaque reasoning is never forwarded or rewritten into plaintext; a turn with no reasoning item
gets only the fixed placeholder in [tool-loop continuation](native-reasoning-retention.md#combo-tool-loop-continuation).

## Combo streaming commit boundary

See [Combo streaming boundaries](responses-combo-boundaries.md#combo-streaming-commit-boundary) for preflight, turn-lease and hop-warning ownership. Native mandatory-tool streams follow the [streaming required-tool contract](responses-combo-boundaries.md#streaming-required-tool-contract): a held missing-call completion can fail over, while committed output ends in a typed failure without replay.

The [quota-only Combo mode](../fallback-policy.md#quota-only-combo-execution) narrows the
conditions for a hop before the same request replay boundary.

Usage consumers preserve positive incomplete-history metadata and connected CLI usage follows the client-scoped hub contract, both specified in [usage accounting](../dashboard-and-usage.md#usage-accounting): readable totals are not a complete ledger, and local management and account data stay separate. Codex pool settings and their consumers follow the [reset-first ordering contract](../providers/openai-accounts.md#reset-first-account-ordering), including independent-quota fallback and preserved affinity. The shared atomic replacement publisher also identifies explicit Remote Workspace file writes as `remote-workspace`. Remote Workspace uses a separate, explicitly enabled server surface with structural WebSocket callbacks and awaited per-server cleanup; [its contract](../remote-workspace.md) owns that integration and records its isolated owner and support limits.

Console upload-rejection recovery excludes query-bearing and fragment-bearing destinations even when their host and generation path match the canonical endpoint.

Listener startup diagnostics follow [the runtime lifecycle contract](../runtime.md#lifecycle); malformed optional listener blocks follow [config loading](../config.md#config-surface).

Chat helper admission in `src/server/responses/core.ts` follows the [deferred stored-main contract](../providers/openai-tiers.md): only a needed Direct OpenAI helper claims stored main, after terminal vision, routed vision and search exclusions.

The management quota DTO keeps Combo editing aligned with scoped inference evidence; see [Combo editor routing quota](../dashboard-and-usage.md#combo-editor-routing-quota).

Lite and routing metadata use the same suffix-normalized model object as serialization, including configured bracket-suffix removal.

## Grok Devin pre-output rate limits

For direct Grok Responses requests served by the Devin runTurn adapter,
`src/server/responses/run-turn-execution.ts` uses `preflightAdapterEvents` before creating the
streaming Response. A first-event 429 without a replay-unsafe heartbeat becomes an HTTP 429 JSON
error through the shared error formatter and client Retry-After resolver. The buffered first event
is replayed for every other outcome. The preflight is bounded by the configured stall timeout,
including any earlier OAuth failover preflight on this path. On expiry, its pending iterator read is
handed to SSE replay exactly once; timeout therefore starts a 200 SSE response. An opted-in Devin
cooldown heartbeat also starts SSE before its wait ends. Once SSE begins, the stream forwards safe
heartbeats and checks the first meaningful event: a pre-output 429 may rotate to an eligible OAuth
account and replay the unchanged request. Without an eligible account it remains an in-stream
failure, since HTTP status is already committed. Text, reasoning, and tool output commit the stream
and prevent later rotation. Buffered Responses turns ignore the cooldown-ready heartbeat during
preflight and apply the same HTTP 429 formatter to a final refusal after OAuth failover. Other
buffered results retain the original event list, including output preceding a late error. Combo
children ignore cooldown readiness during their own preflight, so a final 429 without output can
still move to the next combo target. Devin combo children bypass opted-in stated-reset waiting and
surface the pre-output 429 immediately, because the outer response cannot forward their wait
heartbeats while it is choosing a target. An earlier replay-unsafe heartbeat or meaningful output keeps
the failure on the current target.

## runTurn pre-output 401 replay

`src/server/responses/run-turn-execution.ts` handles a structured pre-output 401 for `isOAuth401ReplayProvider` runTurn routes with one generation-fenced forced refresh and an `auth-recovery` hop. A terminal refresh may admit a surviving account; otherwise the client gets the login instruction. Devin quota `permission_denied` (429) and plain permission denial (403) do not trigger this path.
An `oauth`-source Devin key rejected with 401 needs reauthentication because Cognition has no refresh endpoint. A `local-cli` slot with a stored account ID or email can adopt a changed CLI key after host and bounded identity validation; [OAuth/Devin ownership](../providers-and-adapters.md) defines the locked store check across aliases. An identity-less CLI import instead needs an explicit `ocx login devin` after rotation. Unreadable files and transient probes leave the account unflagged. A pause during refresh returns 403 without retry, reauth, or replacing the stored key. Kiro's terminal alternate requires `OAuthLoginRequiredError`; transient refresh failures do not enter it.
Forced-refresh capacity exhaustion on adapter, passthrough and runTurn paths is a local retryable refusal: before response commitment it returns 503 with Retry-After: 1, and cancellation from either the request signal or the option signal wins with 499. The runTurn controller links and cleans up both signals. It does not rotate an account or require login. A stale refresh, which lost its turn to another owner, gets the same 503, also when the first credential resolution of a request meets it. Anthropic instances keep their 401, because their stale errors also cover unknown outcomes that only a new login resolves. It concerns one account only, so runTurn first tries a surviving account when the failed one is already marked for reauthentication. A runTurn readiness heartbeat that already committed SSE leaves HTTP 200 in place but emits a retryable server-error capacity event without the rejected credential's authentication code. Tests: tests/responses/responses-devin-401-replay.test.ts, tests/responses/responses-oauth-refresh-capacity.test.ts and tests/server/server-kiro-refusal-e2e.test.ts.

## Optional client transport hints

`dropCodexSafetyBuffering` defaults to false. Canonical OpenAI forward Responses can remove only
the two safety-buffering response headers, matching response.metadata events and top-level
safety_buffering fields. Pull/eager client output boundaries compose this with policy failure
normalization; refusal/error semantics, retryability, cancellation and captured EOF errors remain
intact. Internal inspection observes original upstream frames. Native codex.response.metadata.headers
WebSocket metadata and compact are excluded. This does not disable upstream safety enforcement.

Claude replay carries [Go conversation affinity](../data-planes/inbound-compat.md#claude-affinity-at-final-go-dispatch) privately to final dispatch; preliminary route selection does not inject Go-only headers.
Native Chat applies qualifying effort ceilings independently of model pins; pin selection precedes the cap and only pins or cap rewrites enter wire mapping. The [catalog effort contract](../catalog.md#ultra-reasoning-level) records the V1/compaction exemptions and caller-preservation boundary.

Pool quota producers and account commands follow the [bounded raw-observation contract](../providers/openai-accounts.md#bounded-pool-quota-observations), separate from the latest display snapshot and capacity estimates; account quota surfaces use [safe probe diagnostics](inventory.md#account-quota-failure-diagnostics) separately from quota validity, credential health and routing authority. Raw-byte readers on this path supply their own byte and deadline budgets under the [bounded ingestion contract](inventory.md#bounded-response-ingestion-and-orcarouter-login).

Translated Chat requests preserve caller reasoning intent until a combo or policy selects a
concrete target. Empty-ladder stripping and effort mapping apply to each attempt copy, never the
shared ingress body, so a later capable fallback still receives the caller's requested effort.
`src/server/responses/core-normalize.ts` strips an empty ladder from both parsed adapter options
and raw reasoning on each translated Chat attempt, preserving summary controls. Policy fallback
captures the original body before this normalization, including for its first candidate.

> Decision record: [ADR-0110](../decisions/ADR-0110-chat-reasoning-failover-intent.md)

Live sideband admission and its bounded upstream handshake follow the [runtime contract](../runtime.md#live-sideband-handshake); the ordinary Responses WebSocket exchange remains separate.

Translated Chat request construction uses the [inline-image budget](streaming-health.md#translated-chat-inline-image-budget); the shared normalizer counts retained bytes even when a wire-specific drop callback keeps the image attached, rejects inputs above the safe decoded-pixel ceiling, caps native decode work process-wide, and stops queued work when the request is cancelled.

The [explicit model-capability contract](../config.md#explicit-per-model-capability-declarations) preserves operator declarations through provider storage and catalog capture; it does not infer upstream capability or change this surface's routing behavior.

Provider-scoped approval reviewer settings are projected by the [catalog owner](../catalog.md#provider-scoped-approval-reviewer); this surface retains its existing routing, transport and account-selection behavior. Translated audio/file admission follows the [final-adapter input contract](../adapters/registry.md#untranslated-input-media); native raw passthrough remains separate. Unicode pattern normalization uses [copy-on-write traversal](byte-accounting.md#unicode-pattern-normalization) while preserving the existing schema and wire semantics.

## Memory phase routing

`src/server/responses/memory-models.ts` classifies Codex memory turns from validated
`x-codex-turn-metadata` in HTTP headers or per-frame WebSocket `client_metadata`.
`request_kind: "memory"` selects extract; `thread_source: "memory_consolidation"`
selects consolidation. Supplied copies must agree. Explicit non-memory metadata blocks the
HTTP `x-openai-subagent: memory_consolidation` fallback, which applies only when turn metadata
is absent. WebSocket frames never use that handshake fallback. A configured phase in
`memoryModels` wins over shadow-call interception; an unset phase keeps its existing route.
Unavailable targets return 409 without contacting a different provider, while scoped API-key
admission keeps its own refusal. Combo children retain the phase and its optional effort.
The selected route decision records `memory-extract` or `memory-consolidation` as its reason,
including when the destination is a combo, so request history names the phase that chose it.

## Compaction routing overrides

Compact HTTP captures caller policy before capacity/body waits; native retries and routed Responses/JEV handoffs retain it under the [Advisor admission contract](../advisor.md#cross-provider-consultation). For routed summaries, `src/server/responses/response-effects.ts` keeps client tools, system text, `toolChoice` and `parallelToolCalls` when the resolved adapter is Anthropic Messages or OpenAI Chat. Other adapters still drop tools.
OpenAI Chat filters the catalog using the original choice, then sends `tool_choice: "none"` whenever it sends tools. The summary can finish without a call even if the ordinary request required one.
Both routes disable search and media sidecar execution. [Compaction image input](responses-wire-shapes.md#compaction-image-input) describes which images stay in the prefix.
Anthropic retains server-tool declarations and replay and sends `tool_choice: none` when server tools exist.
[Anthropic prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#what-invalidates-the-cache)
orders the prefix as tools, system, messages: changing tool definitions invalidates all three;
changing tool choice invalidates message cache only. Anthropic summaries with client tools alone keep an optional choice unchanged; a mandatory choice (required, named, or required allowed tools) keeps the caller's choice for catalog derivation and sets `_summaryProhibitsToolCalls`; `src/adapters/anthropic.ts` builds tools and system from that choice, provider name transforms included, then sends `tool_choice: none`, so tools and system stay byte-identical. A summary plans the search sidecar exactly as the ordinary turn would (`src/server/responses/sidecar-execution.ts`, helper resolved by `request-sidecar-auth.ts`): with a plan it declares the same synthetic `web_search` tool and restores replayed search pairs instead of stripping them, then releases the helper probe lease without searching. A proxy advisor's tool is not declared for summaries, so an advisor turn still changes its tool prefix.
`src/responses/compaction-summary.ts` suppresses tool/search events and rejects tool attempts,
empty summaries and abnormal completions before delivery;
only successful prose reaches the single synthetic compaction item. Truncated completions retain the existing incomplete outcome.
Signed progress is not summary prose.
tests/responses/responses-anthropic-compaction-prefix.test.ts covers the prefix and both delivery modes. Anthropic image handling follows the [image-context recovery contract](../providers/anthropic-cache-lifecycle.md). Routed Vertex summaries use the same guard before streaming and buffered delivery: non-whitespace assistant text is required, tool calls and thought events are discarded (including alongside valid prose), and a completed turn without prose fails with `compaction_invalid_summary` without publishing replacement history or sending another generation (tests/responses/responses-vertex-compaction.test.ts covers both delivery modes and V1 HTTP handoff).
Buffered recovery preserves the guard's fixed error and replay veto on both the source and emergency model. The guard identifies its own result in memory. An upstream error carrying the same code follows the ordinary upstream error projection.

`src/server/responses/compaction-routing.ts` applies `compactionRouting` before model routing in
both `request-prepare.ts` and `compact.ts`. It requires explicit `request_kind: "compaction"` in
`x-codex-turn-metadata`, supplied as a header or embedded in Responses `client_metadata`, and on
`/v1/responses` a `compaction_trigger` input item. With `codexClientCompaction` enabled, the canonical local checkpoint prompt also matches when each metadata copy specifies `compaction.implementation: "responses"`; it keeps the normal text summary contract. Every supplied metadata copy must agree, both that the request is a compaction and
on which trigger it carries; copies that name different triggers are rejected rather than reconciled.
Malformed, absent, and ordinary-turn metadata leave the request unchanged. WebSocket requests use
only per-frame metadata; handshake headers can describe an earlier request.

`compactionRouting.sourceModels` optionally restricts the override to exact incoming model or `provider/*` selectors, matched against
the routed base id so a synthetic `--fast` or effort suffix cannot escape the list; omission keeps all-model routing and malformed or empty lists disable the override.

`compactionRouting.triggers` names the `compaction.trigger` values the override covers, drawn
from Codex's own `manual` and `auto`. Omission means `["manual"]`, so a block that does not
mention triggers routes manual `/compact` only and leaves automatic compaction exactly where it
routes today. `["auto"]` or `["manual", "auto"]` is the opt-in for #5012: an automatic
pre-sampling compaction on a routed thread otherwise stays bound to the canonical `openai`
reservation in `routeCompactionModel`, because that reservation releases only when no enabled
canonical `openai` provider exists (#2901), not when its quota is exhausted. A hand-edited
`triggers` the schema would reject disables the whole block instead of widening it, so a
malformed edit can never route more than it names.

The override changes only the model and optional reasoning effort. Final-route normalization
checks that effort against the selected canonical native model's published ladder before each
Responses send, including a combo fallback (`gpt-6.1-sol` `none` → `low`). Native forwarding, routed summaries, capability handling, and retry budgets stay authoritative, and native compact still removes reasoning before sending. Handoffs carry the override record (with the source
model) as a recursion guard so combo children and fallbacks keep their targets. Overrides bypass shadow interception and conversation
combo recall, and do not publish replacement combo/handoff recall. They never change the conversation's model or compactions outside the
configured triggers.

Only proxy-generated manual or automatic summaries append non-blank `compactionAdditionalInstructions`; blank or missing text keeps the original wire prompt. See [dashboard and usage](../dashboard-and-usage.md) for prompt previews and the Anthropic cache-prefix contract.
`compactionRoutingKeepsProviderIdentity` compares the source model's concrete route with the
selected route (provider name, Codex account mode and namespace; combos on either side never
match, and a bare source model the lane remembers as a combo target counts as a combo source,
recorded as `sourceCombo` when the override is applied, and a configured combo target is recorded as
`targetCombo` so its concretely routed children stay portable too). A matching identity keeps the caller's credential and may use the native compact
endpoint. A mismatch marks the credential domain as rewritten, exactly like a shadow
intercept, and forces the portable summarizer even for a native-capable target: `compact.ts`
skips `/responses/compact`, and `request-prepare.ts` sets `parsed._portableCompaction`, which
`request-sidecar-auth.ts` (`routedCompaction`) and the passthrough adapter's compaction body
build both honor for canonical ChatGPT and explicitly native-capable custom destinations. Native ciphertext is replayable only by the backend that minted it; the conversation model would otherwise resume with an omission marker in place of its history. Native v1 compact for key auth and opted-in canonical ChatGPT counts physical inference sends across the original route and any remembered handoff or routed fallback. Each leg intersects its allowance with the shared request remainder and the smallest configured total encountered. Absent or disabled policies keep the historical ladder when no ceiling was inherited. tests/responses/native-compaction-gateway.test.ts pins the native counts and tests/responses/responses-compact-handoff-admission.test.ts exercises the handoff.

The portable Responses summarizer in `src/adapters/openai-responses/passthrough.ts` uses `src/adapters/openai-responses/compaction-search-history.ts` to render remaining top-level `web_search_call` items, after bridge restoration, as assistant reference notes labeled untrusted historical metadata (not instructions or fetched page content). The allowlist keeps string status and action fields (type, query/queries, URL, pattern, source URL/title/type); opaque state, IDs, unknown fields and malformed values are omitted. Strings are cut at 2048 code units, lists at 20 entries, and one request carries at most 64 KiB of notes; later hosted cells collapse into a single omission note reserved inside that budget. Tool declarations stay absent, bridge-restored call/result pairs and existing messages/citations stay intact, and this portable path changes only compact summary input, never stored history or native compaction. Ordinary Codex continuation policy is separate: see [hosted-search-continuation](../providers-and-adapters.md#hosted-search-continuation-binding). A failed summary publishes no replacement history. Lite requests retain `parallel_tool_calls=false`, which the upstream requires even without tool declarations.

tests/responses/responses-compaction-override.test.ts covers source filtering, trigger selection, config
validation, native and routed handlers, credential retention, portable summaries and replay, and combo failover. Only explicit `reasoningRetention.enabled: true` (default off, including legacy limit-only blocks) makes routed v1 `/responses/compact` and direct routed v2 `compaction_trigger` use `src/responses/reasoning-retention.ts` to withhold readable reasoning from its summarizer; exact text including its historical-context frame within the smaller configured percentage/token cap is restored as framed historical context after successful compaction, including routed v1 Combo failover to an opaque native result. Repeated compact removes that frame locally again; ordinary requests replay it as a user context message, not a fresh reasoning item. Overflow is provisionally archived once per routed turn and kept only when successful replacement history names its path, in the readable summary or a separate historical notice alongside an opaque native v1 result; failed, cancelled, or invalid outcomes remove that attempt's file without deleting earlier successful archives. The percentage/token cap bounds retained context only; each overflow file is request-admission bounded under the resolved OpenCodex home’s `reasoning-archive/`, and also shares a compiled-in aggregate ceiling under that directory: at most 512 MiB and 256 files, counted across every committed, remnant, or foreign file. The ceiling is a conservative policy bound, not a retention-duration or free-space guarantee. `src/responses/reasoning-retention.ts` enforces it inside a dedicated sibling SQLite write transaction (`reasoning-archive.lock`, `BEGIN IMMEDIATE`, `busy_timeout = 0`) that serializes each non-recursive scan, exclusive create, write, and close across cooperating writers; older builds and external OS actors stay outside that guarantee. An archive directory or lock path that is not a plain regular object, a non-regular or uninspectable directory entry, and an at- or over-capacity directory all refuse the new archive closed without deleting or mutating anything already there, surfacing distinct typed capacity, busy, and I/O errors that keep the original input intact for a client retry with no upstream send. Successful archives require manual deletion; switching off or resetting does not delete them. Crash or filesystem cleanup failure can leave provisional files, which then count toward the ceiling. Failure yields no replacement history. Opaque compaction preserves its unchanged item and ciphertext. Routed v1 failover appends any locally withheld retained messages or an archive notice; direct native compact keeps existing behavior. Direct routed v2 remains a single compaction output item: `src/responses/retained-compaction.ts` encodes summary and framed reasoning separately as versioned `ocx2:` JSON/Base64 (encoding, not encryption). Replay expands them into separate historical messages; repeated v1/v2 compaction withholds the reasoning again. Existing `ocx1:` summaries remain readable. `src/codex/ocx-compaction-history.ts` also lowers `ocx2:` into separate summary and reasoning messages for explicit native-history recovery, so later proxy compaction still withholds reasoning. Recovery uses extended-length Windows ACL paths for backups and atomic-repair files, preserving required owner-only ACLs on long paths (tests/codex-integration/history-ocx-compaction-recovery.test.ts). `src/server/responses/compaction-retention.ts` owns provisional archives and request-budget retention; failure or body cancellation releases the attempt. Emergency recovery preserves the structured envelope for JSON and SSE instead of flattening reasoning into the summary. tests/responses/reasoning-retention-v2.test.ts and tests/responses/responses-compaction-recovery.test.ts cover v2 replay and recovery; tests/responses/reasoning-retention-routing.test.ts covers these public contracts; tests/responses/reasoning-retention.test.ts covers envelopes, limits and archive failures; tests/responses/reasoning-retention-quota.test.ts covers the aggregate ceiling and the archive lock. Archive accounting uses a streaming one-entry directory buffer, stops actual reads when refusal is certain, and closes on every outcome; vanished entries consume the inspection allowance and excessive churn refuses closed. At the final v1/v2 HTTP boundary in `src/server/index/serve-options.ts`, after internal recovery unwinds, `src/server/responses/reasoning-archive-error.ts` maps only typed archive failures to local-storage HTTP 503: `reasoning_archive_quota_exceeded` requests manual review/removal of older archives, `reasoning_archive_busy` requests retry after the other writer finishes, and `reasoning_archive_unavailable` requests permission/storage checks. Responses expose no raw filesystem message, path, cause or guessed Retry-After. tests/responses/reasoning-archive-http.test.ts exercises the production router's quota, lock, unsafe-directory and partial-write refusals with zero sends, including enabled recovery and streaming. The WebSocket transport's pre-response catch in `src/server/index/websocket-handler.ts` applies the same mapping as a 503 error frame with the same stable code; tests/responses/reasoning-archive-ws.test.ts covers its quota, lock and unsafe-directory refusals with zero sends.
## Ambiguous connection-reset replay boundary

Three failures look alike from the outside — the turn may have executed and we cannot
prove otherwise — and they are answered differently, because the status is an instruction
to the client and the client obeys it. Codex builds its retry policy from
`ApiRetryConfig { retry_429: false, retry_5xx: true, max_attempts: request_max_retries() }`
with `DEFAULT_REQUEST_MAX_RETRIES = 4`. A 5xx is therefore an invitation to send the whole
turn up to four more times, and a 429 is where the client stops.

**A pre-header fetch rejection this proxy refuses to replay is a refusal this proxy made.**
`src/lib/upstream-retry.ts` returns a marked refusal (HTTP 429 by default) carrying its own code,
`upstream_reset_replay_refused` (the historical name also covers a POST's own header deadline). No response headers is not evidence that the model POST
was never processed, so the decision not to replay is ours, made before any response
existed — the same shape as `request_send_budget_exhausted`, and it takes the same status
for the same reason. An explicitly replay-safe operation retries instead, and a provider that
opted into `retryOnReset` may spend the request's single replacement grant; once that grant is
gone, or the leg has no send left, or a later attempt fails any other way, the leg settles as
this same refusal. The default client policy suppresses another attempt. The exact own-deadline cause is terminal even under replay-safe reset policy; caller cancellation wins and GET/HEAD still throw. Coverage: tests/server/fetch-header-timeout.test.ts and the credential-free TCP proof tests/server/native-remote-local-fallback.test.ts. See [ambiguous-resend gate](#ambiguous-resend-gate).

That includes what the replacement send itself answers. Once the grant is spent, the first send
may already have run the turn, so `settleOperatorReplacement` sorts the replacement's answer, for
the pre-header row in `fetchWithResetRetry` and the WebSocket row alike:

| Replacement answer | Result |
| --- | --- |
| 2xx | Passed to delivery. A native failed JSON terminal with a recognized replay-refusal code uses the fixed client refusal. |
| Any non-2xx with a wire no-retry directive or a recognized body refusal code | Original response retained for passive usage, quota and credential evidence. A recognized code wins at client delivery; a directive-only status in the resend set below projects to the fixed 429 refusal after a replacement was spent. |
| 307, 308, 401, 402, 408, 409, 413, 429, or any 5xx without that verdict | Body released; settles as the refusal. |
| Responses HTTP 403 with the exact [xAI OAuth Legacy privacy marker](../providers/xai-grok.md#legacy-privacy-mode-403) | Fixed privacy guidance and policy-refusal attribution with the non-replayable marker retained. A recognized replay-refusal code takes precedence. |
| Any other status | Real status and non-replayability kept; bounded client projection retains allowlisted error type and code and `x-should-retry: false` when present, withholds upstream body text and all other upstream headers, and emits a fixed generic message. |

The refusal set is everything that would send again: the client retry table (408, 409, 429,
every 5xx, which the Codex client retries whatever the headers say), a client following a
307/308 with the same body, a 413 answered as a context overflow the client compacts and resends,
and this proxy's credential and quota recovery (401 refresh or rotation, 402/429 account
rotation). The gateway statuses in `isTransientUpstreamStatus` are only
a subset; 429 and 529 escaped them before. An upstream gateway status carrying the exact
`x-should-retry: false` verdict stops the transient retry ladder before its body is released and
returns the original response unchanged; downstream bounded readers may still record its refusal code and passive evidence before client projection. A failed, timed-out, partial or SSE diagnostic probe cannot authorize a transient resend of a replay-unsafe operation. Only an explicit `replaySafe` policy may retry an inconclusive body; a recognized veto always wins. The translated continuation probes each 429 response before another same-key retry or credential rotation.
A kept status stays the upstream's evidence for the
caller, and the marker stops every recovery loop that checks it, such as the opaque-blob rebuild
of a 400 or the Codex pool's gated-model retry. A combo rebuilds a failed attempt as a new
response, so `consumeComboFailure` records `nonReplayable` and the combo stops rather than hopping
on, say, a context overflow. A retained real refusal can still update generation-fenced credential state, model-denial evidence, effort learning and quota cooldowns without dispatching a replacement. A locally synthesized refusal never supplies provider quota or credential evidence. Once client stream headers have been committed, external client retry behavior has the [documented limit](responses-combo-boundaries.md#combo-streaming-commit-boundary).

A 2xx replacement carries no marker, and its stream can still fail before any output. A marker
cannot carry that case, because the combo preflight rebuilds the failure as a fresh Response, so
the request execution budget's `ambiguousResendSpent` is what stops the combo, for all three
replacement rows (pre-header, SSE and WebSocket): a status the client would resend becomes the
refusal, and anything else keeps its status and the non-replayable marker. The direct path skips
the streamed opaque-blob rebuild and settles the preflight's projected failure by the same rule.
Policy fallback does not hop on a marked answer. A late native SSE selection carries its veto to the held response before downstream completion inspection returns; the OpenGateway guard rechecks that response after reading an empty completion, so it cannot spend another send on a verdict that arrived during the read.
A scope derived from a budget this factory did not build (the shape-tested bridge in
`src/lib/request-execution-budget.ts`) remembers a grant it claimed through the bridge, keyed by
the bridged parent, so every sibling scope reports it spent even when that parent predates the
`ambiguousResendSpent` flag.

**An upstream reset observed mid-stream or after a terminal keeps its existing behaviour.**
The passthrough read path still settles a genuine upstream reset as a synthetic 502, and the
Codex WebSocket transport still settles `upstream_closed_before_response` (socket closed
after the create frame) and `upstream_no_response` (origin never produced an event) as 502
and 504. Those describe something the upstream did after our send, and they are the contract
the public server reference already documents. The 504 and a drop after the response started
are never replaced. Only the 502 of a socket that closed or errored before any Responses event
may be replaced over HTTP, when the provider opted into `retryOnReset` (#4191). That replacement
claims from the request's one allowance; if it resets before its head, that is the pre-header row
again and may use a configured second replacement, otherwise it settles as the refusal. For plain-main quota, each physical HTTP replacement renews the dispatch object identity while copying every original credential and config fence unchanged. The failed WS observer retains its claimed object, so only the live replacement attempt may publish fresh HTTP headers. Each rebuilt WS observer also renews its own live dispatch copy; an upgrade failure with no quota frames leaves that attempt unclaimed for HTTP fallback publication. HTTP delivery retains the arrival dispatch for the arrival headers across deferred body recovery, even when that recovery renews the auth context's dispatch.

This reclassification is the recorded behaviour change: before it, the pre-header refusal
borrowed `upstream_closed_before_response` and its 502, which multiplied the duplicate send
the refusal exists to prevent. The distinct code is what keeps the two separable afterwards —
both are non-replayable, but only one is ours to restate.

Because a refusal can carry 429, that status alone cannot establish a provider
rate limit. Every same-target replay, key rotation, account rotation and pool-quota recorder
that keys on 429 first asks `isNonReplayableResponse`:
`src/server/responses/adapter-dispatch.ts`, `src/server/responses/adapter-continuation.ts`,
`src/server/responses/passthrough-dispatch.ts`, `src/server/responses/compact.ts` and
`src/server/chat-native.ts`. Compact additionally records the transport outcome rather than
the client-facing status, so pool health sees exactly what it saw before the correction.
Rotating on a synthetic 429 would both re-send an inference that may already have run and
write a cooldown against a credential that refused nothing — a false signal that outlives the
request, which is the same hazard `rotateRunTurnAdapterOnPreflight429` already guards for the
send budget.

In `adapter-dispatch.ts` the guard at the top of the recovery loop is necessary and was not
sufficient. The refusal can also be produced by a refetch made INSIDE an arm, and that arm
then still holds it: the same-target loop re-enters while `rateLimitRetries` is below the
configured attempts, and the key, Anthropic-pool and generic-OAuth rotations re-enter while a
credential is left to try. The key-401 arm is in the same class from the other direction — its
refetch answers 429 and it falls through into the arms below. So every arm that reassigns
`upstreamResponse` from `rebuildAndRefetch` re-enters the loop guard rather than continuing,
which is what makes the top-of-loop check the single exit for this verdict.

**A refusal this proxy made never acquires a `Retry-After` and never becomes quota evidence.**
Guarding the ten call sites that READ 429 as a rate limit left the sites that WRITE evidence,
synthesize a wait, or re-classify the status on the way out. `isNonReplayableResponse` is the
wrong question for those, because it also covers the WebSocket post-send verdicts, which are
genuine upstream observations; the question is whether any upstream produced this status at
all. `isReplayRefusalResponse` in `src/lib/upstream-retry.ts` answers exactly that, applied
where the refusal is synthesized and reapplied by `src/bridge/errors.ts` when the formatter
re-wraps it after combo failure consumption. Three writers consult it or the code:
`src/server/responses/passthrough-delivery.ts` skips `recordCodexUpstreamOutcome`, which would
otherwise classify the synthetic 429 as quota exhaustion and cool the account;
`src/server/responses/passthrough-error.ts` suppresses the retryable-429 default and drops any
inherited header, taking provenance from the caller that still holds the response and falling
back to the code in the body — provenance is not optional there, because the bounded read
answers with an empty string for anything not display-safe and an empty body is exactly what
the default fires on; and `src/server/chat-native.ts` restores the code its own classifier overwrote —
429 maps to `rate_limit_error`, which already carries a code, so the branch that copies an
upstream code could never reach it — and suppresses the same synthetic wait.

**The verdict is a property of the response, and every surface states it the same way.** The
translated Chat wrapper in `src/server/chat-completions.ts` was the fourth writer and the one
that had none of this: it preserved the cyber-policy code and `model_not_found`, took the
upstream code only when `classifyError` had produced none, and then attached the retryable-429
default. A refusal therefore left the Chat bridge as an ordinary rate limit carrying an
instruction to send the turn again. It now reads the same two things the native surface reads —
`isReplayRefusalResponse` on the response it still holds, and `isReplayRefusalCode` on a body
that came through an intermediate formatter — and never the status, which a refusal and a real
rate limit share. The failed-envelope path in the same function restates it too, so a refusal
arriving as `status: "failed"` keeps its configured retry policy.
The synthesizing transport assigns the in-process marker. Response wrappers use
`carryReplayRefusal` in `src/lib/upstream-retry.ts` to preserve it. A received HTTP
directive stops automatic resends at the header boundary. The response still carries its
ordinary provider and quota evidence.

Codex stops at the default 429. The Stainless-generated OpenAI and Anthropic SDKs for Python and
Node retry a bare 429 using their own backoff, even when `Retry-After` is absent. The default refusal
therefore carries `x-should-retry: false`, which those SDKs read before the status table.
WebSocket post-send verdicts retain their 502/504 contract and the operator's ambiguous-replacement policy.
tests/server/replay-refusal-parity.test.ts exercises all four surfaces over a socket with the published
SDK retry rule. Each refusal produces one physical upstream send, and the same client retries a genuine rate limit.

The top-level `replayRefusalRetryable` opt-in (default off) is the one operator exception: `replayRefusedStatus()` and `replayRefusalClientHeaders()` answer an ambiguous `upstream_reset_replay_refused` without an explicit veto with 502 and `x-should-retry: true`, accepting that the client resends a turn that may already have run. `setLiveStateStoreConfig` copies the flag at startup, and the settings management route publishes explicit changes to the live retry policy; unrelated saves do not activate direct file edits, and settings responses report the active policy. A published explicit write failure retains the persisted decision rather than restoring the previous flag. The proxy's own recovery still reads the in-process marker rather than the status, and `upstream_response_refused` and explicit vetoes remain terminal. The deterministic required-tool contract failure also keeps `x-should-retry: false` through `applyTerminalRefusalClientHeaders`. Coverage: tests/server/replay-refusal-retryable-config.test.ts.

The existing provider HTTP-status policy and the shared physical-send budget remain
independent: zero refuses dispatch, invalid counts fail, and a stopped send is counted once.
A denied first combo target returns a local typed 429 `request_send_budget_exhausted` without dispatch; a denied later hop, like a ladder with no target left, retains the first confirmed HTTP 400 context refusal and its child diagnostics as `context_length_exceeded`, otherwise the last real upstream failure, without contacting that target. Every attempt keeps its usage; later fatal errors stop immediately. See [context-window refusals](responses-combo-boundaries.md#context-window-refusals).
When no context refusal is retained and the last failure is a zero-output `max_output_tokens` limit (`zero_output_token_limit`), `exhaustedFailure` synthesizes an HTTP 200 `incomplete` terminal using the selected child's recorded usage when available. The request log retains usage from the child's original response and skips usage fields on the synthesized terminal. That mapping belongs to inspected children only: an SSE child or a run-turn child. Non-streaming native JSON is never inspected, so its own `incomplete` body is returned unchanged and this exhaustion branch never sees it. A `response.incomplete` that carries `end_turn: false` or `incomplete_details.retryable: false`, and an Anthropic `pause_turn` normalized to the same reason, stay on their target and never become this failure. Without a retained context refusal, the exception at both exits (`exhaustedFailure` in `core-combo.ts`): when that last failure is a 400/401/403 (a fallback refusing its own credential or plan), the first 429/402 eligible for quota attribution is returned, and the logical log adopts that child's diagnostics while retaining every physical attempt and its spend history. The proxy replay-refusal marker excludes a 429 from quota attribution. The non-replayable marker alone preserves quota attribution eligibility. When no target answered with quota evidence, a 503 `combo_unavailable` is considered only from target/expiry pairs snapshotted before dispatch for unexpired 429/402 cooldowns passing the picker's provider availability and cached quota checks, without evaluating request eligibility. Only this exhaustion branch evaluates snapshot targets' request eligibility, treating throws as ineligible, and its `Retry-After` uses the earliest still-active eligible snapshot expiry; non-quota cooldowns, disabled/ineligible targets and cooldowns created during this request cannot replace the fallback refusal or shorten the delay. Coverage: tests/responses/responses-combo-exhausted-error.test.ts.
`src/bridge/errors.ts` retains only the allowlisted non-replayable transport codes,
attaches no `Retry-After`, and projects each code with its fixed message and
[client retry policy](../data-planes/replay-refusals.md#client-projection). Process-local provenance comes from the source Response when one
exists. Other upstream codes keep the existing classification;
cyber-policy hard blocks retain precedence. The helper, formatter and public Responses count
regressions live in tests/lib/upstream-retry.test.ts,
tests/responses/responses-send-budget-counts.test.ts and
tests/codex-integration/reserve-dispatch.test.ts. The three write-side paths are pinned
separately: a second armed same-target attempt in
tests/responses/responses-send-budget-counts.test.ts, the absent cooldown and absent
`Retry-After` on a Codex pool account in tests/responses/responses-account-label.test.ts,
the formatter in tests/server/retry-after-429.test.ts, and the native Chat classification in
tests/providers/upstream-transient-retry.test.ts.

## Combo output headroom

`resolveInputCeiling` in `src/server/responses/input-admission.ts` determines how much input the target can accept. `modelMaxInputTokens` can tighten that ceiling below the context window, which input and output share. When both limits resolve, `checkComboTargetInputAdmission` requires `margin-adjusted estimate <= ceiling` and `margin-adjusted estimate + output reserve <= window`. For declared `max_output_tokens`, the reserve is the declared allowance capped by the target's output ceiling. The reserve is counted once against the shared window. Direct and combo input estimates use the Chat serializer's `openAIChatSerializesThinking` decision. It applies `chatReasoningReplayPolicy` with explicit preserve lists or DeepSeek Flash/Pro and Reflection/Stealth family detection when the list is unset. It also accounts for Mistral's default thinking projection.

The refusal is local: HTTP 413 `input_admission_refused` before any upstream bytes are sent, which existing combo policy already treats as a safe hop. That ordering is the whole point. A target whose total window cannot hold the turn plus the caller's allowance answers 200, emits a few hundred tokens and stops on `finish_reason: length`, which the Anthropic surface renders as an output-token error naming a limit the model never approached — and by then output has committed and no later target may be tried. When every failed target of an exhausted combo was refused this way with a send count of 0, `src/server/responses/core-combo.ts` keeps the `context_length_exceeded` overflow envelope that clients compact on, but replaces the provider wording from `context-overflow.ts` with a proxy-owned message saying the turn was refused locally, carrying each tried target's estimate and window (a target skipped for cooldown is not claimed to be too small). Those attempts, and the final row, keep the code `input_admission_refused` instead of `http_413`. One target that reached a provider keeps the provider wording for the whole combo.

Scope is deliberately narrow. Direct and single-target requests keep the loose 2.5x pathological-input gate, because they have nowhere to hop. Compaction turns stay exempt. The strict combo gate applies a 1.1x estimate margin. An undeclared output allowance reserves 10% of the window, clamped to 1,024–32,768 and capped by the target's output ceiling when known. Unknown windows fall back to `checkInputAdmission`. When the routed provider config declares no window at all, the devin adapter falls back to its own static table (`DEVIN_MODEL_CONTEXT_WINDOWS` in `src/adapters/devin/live-models.ts`, effort suffixes collapsed), because live catalog windows reach the model list but never `provider.modelContextWindows` — without it every devin combo target resolved `window: null` and the strict gate admitted turns that could only end in a committed-output `max_output_tokens` stop. Devin per-model overrides in `modelContextWindows` and `modelMaxInputTokens` match the exact id, its effort-collapsed base and both hyphenated spellings, then dotted record keys folded to hyphens, before the provider-wide `contextWindow`. Canonical native slugs that the narrower pinned table does not carry resolve their window from the generated in-tree bundle, which is what made the gate inert on the route where this was first observed; explicit provider and operator caps may only narrow it.

Regression coverage: tests/server/input-admission.test.ts, `tests/helpers/combo-context-headroom-cases.ts` and tests/responses/responses-context-overflow.test.ts.

Native steering retains fixed phase deadlines and reconciled replay output; see the [steering stability contract](../transports/streaming-health.md#steering-deadlines-and-replay-completeness).

Native steering generation overrides, explicit public-API eligibility and the consent-gated wire probe follow the [shared control contract](streaming-health.md#steering-settings-public-api-and-diagnostic-probe); this owner does not change routing or execute diagnostic tools.

Dashboard Fast-row persistence and client refresh follow the [Fast selector rows setting contract](../gui-and-management-api.md#fast-selector-rows-setting).

## Account refusal and rotation boundaries

Copilot Auto replacement, OAuth-refresh and native-429 negotiation follow the [Copilot Auto failure contract](../providers-and-adapters.md#github-copilot-auto-selection): safe refusal mapping, abort/lease cleanup, hop refund and sidecar refusal preservation.
Refreshed or rotated Copilot native Responses may hand off only to the known Chat adapter, retaining the request-owned inference-401 guard and existing admission, translator and send budget without recursive setup; Chat 401 refresh renegotiates before rebuilding.
Transferred 429 permits are rebooked against the actual Chat target and settled by physical-send reporting; unused or untransferred permits refund even on negotiation failure or early sidecar/build exit.
Native Responses retains pre-stream OAuth HTTP-429 quorum, cooldown and the generic stable snapshot ceiling below. The complete credential/transport/replay identity refreshes; usage belongs to the serving account.

The strict provider retry schema accepts `transientRetryOn5xx.overloadBackoff` as an optional literal `"extended"`; omission keeps standard timing. For standalone canonical ChatGPT Responses and native compact, an enabled `transientRetryOn5xx` with an explicit send total and `overloadBackoff: "extended"` changes the interval between already-admitted retries. Consecutive structured pre-output capacity refusals use 2, 5, 10, 20 and then 40 seconds with ±20% jitter. A different transient failure resets the sequence. HTTP refusals and eligible WebSocket refusal projections share the ladder in `src/lib/upstream-retry.ts`. `Retry-After` is a lower bound. A wait beyond the caller’s ceiling returns the refusal. Cancellation during the wait prevents a replacement send. The existing budget and output-commitment checks still apply.
Canonical ChatGPT main-account WebSocket sends opt into the pre-output refusal hold and same-model, same-credential capacity retries with an explicit `transientRetryOn5xx.attempts` and an enabled policy. Otherwise, a capacity refusal is delivered in the original stream after one send. The configured total counts the first send, all same-account sends and Pool credential recovery, including the #2097 gated-model ladder. The historical Pool allowance, including the gated-model exception to the ordinary request total, remains available when the policy is absent or disabled. With an explicit total, gated-model rungs use ordinary transient permits from the request or Combo budget and reserve fresh spend before each dispatch. See [durable spend reservations](responses-spend.md#durable-spend-reservations). Eligible standalone Responses and native compact requests can fund the configured total before dispatch, subject to inherited request, workflow and spend limits. Translated Anthropic exact revoked-token 401s follow [the account-pool contract](../providers/anthropic-account-pool.md#revoked-oauth-access-token-recovery), with existing output and send-budget gates. A pre-output upstream refusal on the native Codex Pool (#6969) uses the transient ladder and the account move that an HTTP 5xx always had. The WebSocket exchange projects the refusal ([WS prelude contract](responses-wire-shapes.md)); `fetchWithTransientRetry` retries the same account within the request's shared send budget, then `retryCodexPoolOnAlternateAccount` makes its one bounded move under the existing fixed-account, stored-401, uploaded-file, account-failover-permit and recovery-window guards. Whatever survives reaches the client as the original stream, so an exhausted pool answers exactly as before. Each projection's account outcome is written once: by the move helper (marked on the projection, so a late denial does not write it again and delivery's terminal recorder skips the restored stream), by delivery when no move was attempted, or by the dispatch catch when the caller aborts or the budget refuses during the backoff; a later send's transport failure stays that path's single writer. Combo children, 401-refresh and rebuild legs skip the WebSocket refusal hold and still reserve spend for opted-in retries. Native compact moves a 5xx that survives its own ladder to one alternate account as well: the alternate's identity governs its admission, the first answer stays intact when that send is refused before it physically leaves (budget, dispatch guard, pacing), a 5xx whose body confirms quota keeps the quota path, and the first account is recorded with its real status once the alternate was sent. Covered by tests/responses/ws-pre-output-refusal.test.ts, tests/responses/responses-pool-overload-failover.test.ts and tests/responses/compact-transient-alternate.test.ts.

A pre-stream Pool 401 still runs credential refresh when the explicit inference allowance is spent. Token refresh uses the credential endpoint outside the inference count. With no inference send left, Responses and native compact deliver the original 401 and keep a successfully refreshed or temporarily unavailable credential selectable. A confirmed dead grant or a refresh that returns the rejected bearer retires only the matching stored generation. With attempts unset, the historical refresh and same-account inference replay remain available under the request budget. tests/responses/responses-pool-401-refresh.test.ts covers both endpoints. For native Codex Responses, an ambiguous pre-stream HTTP 403 is delivered as a request failure without recording a credential failure. A bounded, unambiguous terminal auth code still retires the matching stored credential generation. Workspace and entitlement codes retain their routing classification. Exact account selectors continue to disallow a move to another account.

Kiro adapter additionally classifies bounded HTTP 400/403/429 refusals before output.
Confirmed monthly exhaustion is persisted for the sent login, suspension is quarantined
in process, and an eligible alternate is admitted under the shared rotation and physical
send budget. The original response remains readable if alternate admission fails. A
terminal OAuth refresh rejection can use an eligible alternate only after the original
generation is marked for reauthentication. Final Kiro 5xx errors have fixed public text.
The Kiro replacement reserves a no-wait account lease before committing OAuth selection;
a full replacement leaves the original refusal in place. A successful rotation transfers
the request's lease before the replacement send, and the final response body releases it.
Organization or project exhaustion
allows an initial alternate attempt because the response does not identify the refusing scope. After
resolving an alternate, organization-level retry is withheld only when both credentials have the same
known workspace account id. Stored Pool/main-pool alternates supply that id directly; a request-owned
`main` alternate uses the caller credential's `chatgpt-account-id`. Project exhaustion remains
retryable because no project identity is available. Distinct or unknown workspaces retain failover;
same-workspace suppression applies only to the in-request move. A suppressed move still records
normalized 429/402 evidence and cooldown on the refused account. Credential-refresh failures are
fenced by account and global routing-state generations, so late failures from obsolete state are ignored.
`src/codex/quota-rejection.ts` owns the scoped-exhaustion evidence used only after an alternate
credential has been resolved.

Send-budget refusal is attributed as a withheld rotation only when a model-family-aware eligibility
check confirms from the live roster that at least two accounts exist and an alternate is not currently
cooled. That check applies no cooldown and advances no rotation.

Generic OAuth and Anthropic OAuth snapshot their eligible rosters before dispatch. Their request rotation ceiling is
`max(3, min(eligibleCount, GENERIC_OAUTH_MAX_ACCOUNTS_PER_REQUEST) - 1)` (the cap is six); the live picker still filters cooldowns, so the snapshot supplies the
stable ceiling without making a cooled account eligible. Same-provider auth recovery keeps the last
physical target, rather than a diagnostic key, and a real send is charged once even when recovery
rebuilds the request.

Antigravity main Google adapter dispatch: after same-account refresh, a second pre-output 401 or terminal refresh failure may switch once to a live sibling within existing budgets. A pre-output 403 switches once only when the bounded Google adapter normalization found a complete structured `VALIDATION_REQUIRED` reason and `src/server/responses/antigravity-validation-refusal.ts` recognizes its exact marker. A pre-output 403 whose normalized message carries Google's own structured status (`Antigravity access denied (PERMISSION_DENIED)`, or `Antigravity authentication failed (PERMISSION_DENIED)` for a PERMISSION_DENIED body worded as invalid or expired credentials; without verify-account wording, which keeps its own durable quarantine path) also switches, as decided by `hasAntigravityAccessDeniedMarker` in `src/server/responses/antigravity-validation-refusal.ts`. `classifyGoogle` keeps the `(PERMISSION_DENIED)` suffix on either prefix only when it parsed that structured enum. The bare `Antigravity access denied` prefix it writes for every 403 (empty body, a proxy or WAF page, an envelope without the enum), and the bare `Antigravity authentication failed` prefix it writes for any 403 whose text says "expired", "unauthenticated" or "invalid authentication", do not qualify, so such a 403 keeps its error, walks no pool and cools no account. A qualifying 403 switches: the refused credential generation is cooled for 60 seconds for the quota family (`cooldownSource: auth`, no needs-reauth mark, so an unrecognized body costs bounded sends rather than a stored verdict) and the replay repeats on the next live sibling until the failover limit, so one revoked account in a pool no longer pins every request to a 403. A pre-output 502/503/504 that survived the same-account transient ladder replays once on a live sibling (recovery kind `transient-5xx`); the failed account is cooled for 15 seconds in the process-local health map with no stored verdict, and the single-hop guard keeps a pool-wide outage to two ladders per request. Both rotations pick the sibling through `nextAntigravitySibling` (roster order after the failed account, honouring cooldowns, model support and family exhaustion) and dispatch through the same `rotateAntigravityAuth` hop in `src/server/responses/adapter-dispatch.ts`; both write their cooldown through `coolAntigravityAccount`, which is fenced on the sent credential generation and never shortens a cooldown already running for the account and family, so a 15-second fault window cannot cut short a 60-second refusal. The usage row stays one attempt: account rotations are recorded as recovery kinds inside the attempt, never as a second attempt. One per-request sibling-attempt guard (`antigravityAuthRotationAttempted`) admits the 401 sibling hop and the `VALIDATION_REQUIRED` 403 hop; an access-denied hop sets it but is not gated by it, so access denial repeats across live siblings up to the failover limit, while the 5xx hop has its own single-hop guard (`antigravityFaultRotationAttempted`). Every hop carries the sibling's full token/project snapshot; an ineligible sibling, cancellation or budget refusal preserves the 403. The fetch web-search sidecar captures pool activation before dispatch and applies the same Google-adapter, replayability, cancellation, failover-limit and pre-output gates to a complete 4 KiB-bounded raw envelope normalized through the existing Google error normalizer. One sibling rotation with recovery kind `oauth-account-403` is authorized by the structured `error.details[].reason === "VALIDATION_REQUIRED"` or by a structured PERMISSION_DENIED access denial; a bare 403 without that status and a sentence-only verify-account message is still left to the quarantine path. It carries the sibling's full token/project snapshot without persisting a needs-reauth mark. Its 403 and 429 replays hand the reserved permit to the adapter physical-send owner, charging each physical send once. The loop retains the bounded 403 until the sibling returns headers; construction or dispatch failure uses the original refusal's safe formatter, while cancellation and header deadlines retain lifecycle ownership. Unused permits are refunded before dispatch: iteration cleanup owns unclaimed permits, and the adapter physical-send owner releases claimed permits after failed admission. Other sidecar paths, continuations and passthrough do not use this rotation (contract: `docs-site/src/content/docs/reference/configuration/providers.md`, `rotateAntigravityAccountOnAuthRefusal` in `src/oauth/generic-account-failover.ts`). Antigravity main Google adapter model-404 recovery in `src/server/responses/antigravity-model-denial-recovery.ts` accepts only an original, complete 4 KiB-bounded CCA 404 with structured NOT_FOUND evidence with a model ResourceInfo whose resourceName is exactly `models/<sent-model>`; message text alone is insufficient. `src/adapters/google-http.ts` classifies before display normalization and `src/adapters/antigravity-refusal.ts` carries process-local provenance through pacing wrappers; generic sentences, non-model resource errors, oversized, incomplete and erroring bodies do not deny or rotate. Non-abort body read failures preserve the original status with status-only text; cancellation propagates. The denial is scoped to captured config root, the sent credential generation and request observation order; a newer positive roster observation wins even within the same millisecond, and older same-generation roster publications are ignored before mutation. Its 24-hour TTL is independent of the six-hour discovery roster. Recovery tries unattempted eligible accounts within existing send/failover budgets, carrying token/project together through shared admission. Exhaustion names the model and distinguishes no eligible account from resolution, admission or send-budget failure. This model-specific denial does not mark the account for reauthentication or change Argon display quota.

Precommit Codex model refusals use bounded account recovery for HTTP `detail` and WebSocket-projected
`error.message` bodies. Only an exact HTTP 400 refusal naming the requested or wire model establishes
denial evidence; ordinary malformed requests and committed stream errors do not authorize another
send. Account selectors, uploaded files and send budgets retain their existing restrictions.
When the only alternate is a main login refused by its hard lock or credits-off hold, the client
receives that policy refusal with its reset instead of the first account's model 400.

OpenCode Go inference POSTs obey the same operator gate; the destination itself does not authorize
replay. A granted pre-header replacement that returns transient 5xx has its body cancelled and returns
the non-replayable refusal. Policy fallback and account rotation preserve that marker instead of
interpreting its 429 as fresh quota evidence. `src/server/responses/policy-fallback.ts` retains one
deep snapshot of the first parsed wire body for a policy selector, including supported synthetic Fast
and effort forms; retries serialize that snapshot so prior recovery mutation cannot alter a later
provider's input. Object-identity metadata is recomputed per attempt.

Compaction route identity excludes policy selectors and combos on either side; synthetic fast/effort
suffixes are removed before identity checks. A stale selector resolved only through the default
provider cannot establish the original serving identity and remains portable. Queued distributed API-key bindings are revalidated after every pacing admission. A replacement releases the old permit before waiting for provider, model and key capacity; enabled round-robin performs this step even without a per-key cap. Once a turn has physically sent, a cooled binding is refused rather than rotated inside that turn.

## Anthropic Fast downgrade recovery

The `anthropic` OAuth and `anthropic-apikey` registry entries use native `anthropic-speed` FastWire only for `claude-opus-5-5`, `claude-opus-5` and `claude-opus-4-8`; there is no provider-wide Fast fallback. In the main adapter dispatch loop, a fast refusal naming fast mode or the `speed` parameter (400 or 429), or a 429 with a fast-pool remaining header of zero, may use one shared-budget repair permit for a standard-speed resend.
The resend charges the root workflow send counter once without a second request-budget charge. The request retains the drop decision through later rebuilds and records `anthropic-fast-downgrade`, cause `parameter-rejected`, and a `downgraded` / `response-declined` tier outcome. A spent budget leaves the original refusal intact; generic 429 and 529 responses keep their ordinary handling. This repair precedes same-target 429 waiting and credential rotation. Continuation and sidecar owners do not use this repair. Coverage: tests/routing/fastwire-policy.test.ts and tests/responses/responses-anthropic-fast-downgrade.test.ts.

## runTurn API-key recovery

- **Eligibility:** `src/server/responses/run-turn-execution.ts` arms API-key-pool preflight only for the Qoder adapter with a multi-key pool. A pre-output 401/429 is eligible only with internal `apiKeyRecovery: true` from the [Qoder failure classifier](../providers-and-adapters.md); status or quota text alone grants no permission. CodeBuddy and self-authenticated Claude CLI do not authorize API-key recovery through `runTurn`.
- **Replay boundary:** Recovery reuses the preflight output/replay-unsafe boundary and credential-hop/physical-send budgets. Local refusals, cancellation, prior output, replay-unsafe heartbeats, missing permission and single-key configurations do not authorize key rotation or key cooldowns through this path.
- **Streaming bound:** Qoder key-pool preflight waits at most the resolved stall timeout, using the default finite bound when the watchdog is disabled. Reaching this bound returns the SSE Response rather than blocking it indefinitely; it does not by itself make replay unsafe. Recovery remains possible in-stream until content or a replay-unsafe event arrives. Existing OAuth preflight behavior is unchanged.
- **Attempt ownership:** Each attempt captures its adapter binding at the physical-send observation. Recovery passes that binding's key and `_apiKeyAttempt` to the existing API-key 401/429 helpers, so a late failure cannot cool or overwrite a newer manual selection. A replacement rebuilds the adapter and replay scope before dispatch. Failed credentials are not resent in the request; the initial pool size and shared budget bound attempts.
- **Cooldown:** Only an eligible 429 API-key recovery enters this cooldown path. When no reset time is known, the failed key receives the existing default cooldown. Nonrecoverable quota classifications do not create a key cooldown through this path; no daily reset is inferred.
- **Regression coverage:** tests/providers/qoder-adapter.test.ts covers classification; tests/server/server-key-failover-e2e.test.ts covers mocked/local key recovery and replay boundaries; tests/oauth/generic-oauth-failover.test.ts guards recovery-site accounting.

## Kiro account-profile hop

`comboFailureDecision` takes an optional `failedAdapter` (the adapter the failed leg actually resolved;
`executeComboResponses` passes the child log's `providerAdapter`, so a `kiro` provider whose model is routed
through another wire by `modelAdapters` does not qualify, and an unresolved leg passes nothing). Only `failedAdapter === "kiro"`
may hop on an HTTP 400 that `isKiroAccountProfileRefusal` recognises (`ValidationException` plus
"Improperly formed request" in the parsed Kiro body, reached after the account layer has no sibling login
left to rotate to). Any other provider, or a caller that does not pass the adapter, keeps the generic
terminal `invalid_request_error` stop, so an invalid payload is never resent to another declared target.
Coverage: tests/codex-integration/combos-kiro-profile-hop.test.ts (unit, with non-Kiro and unrelated-field negatives) and
tests/server/server-kiro-refusal-e2e.test.ts (account rotation, combo exhaustion hop, non-Kiro 400 stop,
malformed-payload stop, `modelAdapters`-rerouted Kiro provider stop).
