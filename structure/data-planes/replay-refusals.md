# Replay Refusals

## Turn replay gate

`src/lib/turn-replay-gate.ts` holds one replay seal per logical request, on the send ledger that
every Combo child and derived budget shares. Once the seal is set, this process sends none of the
turn's content again: no Combo hop, key or account rotation, transient or reset retry, operator
replacement, prepaid hop permit, WebSocket successor or cache-miss frame, or later web-search or
image-loop iteration. The seal records facts when they are observed, never from the error a later
step builds:

- an upstream answer with `x-should-retry: false`, read when the answer arrives in `providerFetch`;
- an upstream body record that the envelope walker reads as an explicit veto or a refusal code,
  read by a pass-through tap on the same Response before any parser or guard sees the bytes
  (`src/lib/turn-replay-receipt.ts`), or by the WebSocket exchange on each frame;
- any response that code in the turn settles as non-replayable after a dispatch.

Every replay site asks `turnReplayRefusal`: `isAutomaticReplayBlocked`, `reserveDispatch` (every
class but auxiliary and prewarm), the ambiguous-resend grant, key rotation, the required-tool
rewrite and both loops. The physical send boundary (`sendWithConnectionPolicy`, the WebSocket
send and captured WebSocket admission) asks again and refuses with the fixed no-retry refusal.
Local refusals answered before any dispatch, and helper requests that are not the turn (search,
image and vision sidecars, the advisor, JEV decision calls), never seal it. The image loop also
checks the seal after it reads each iteration and before it fulfills an image or video call: a sealed
turn cannot carry the result back to the model, so it ends there without paying for generation. The managed native
Messages relay keeps its exact upstream read pacing and records only the header verdict at receipt.
`tests/routing/combo-turn-replay-gate.test.ts` drives vetoed and allowed failovers through
`handleResponses`; `tests/lib/turn-replay-gate.test.ts` covers the state, tap and send boundary.

## Client projection

`src/lib/upstream-retry.ts` defines two codes that stop automatic resends by the proxy. The historical
`upstream_reset_replay_refused` also covers a dispatched POST whose response-header deadline
caused fetch to fail. When `fetchWithHeaderTimeout` sends through a physical-send receipt executor,
a deadline that fires before the receipt (a Codex WebSocket upgrade still pending, a dispatch
override still preparing) is an ordinary timeout and does not seal the turn, since nothing left.
For a WebSocket-eligible dispatch that reselects a provider, the direct HTTP send reports the same
one-shot physical receipt as the WebSocket frame and its fallback before the deadline is classified.
`src/client/link-relay.ts` uses `upstream_response_refused` when a limit or caller abort rejects
a resolved Home response. Both describe an exchange the upstream may already have processed. The [error-detail contract](error-detail.md#client-error-bodies-chat)
defines the surrounding client envelope.

When a refusal is delivered as an HTTP error, both codes default to 429 with `x-should-retry: false`. With `replayRefusalRetryable`
enabled, `upstream_reset_replay_refused` uses HTTP 502 and `x-should-retry: true` when the
response carries no explicit veto. The client can then retry a turn that may already have run.
`upstream_response_refused` and an explicit veto on either code always use 429/false.
An uncoded veto retains its error status. Refusal responses omit `Retry-After`.

`src/server/responses/fetch-helpers.ts`, the Google and Kiro attempt wrappers, image-model
physical sends and native Anthropic Messages passthrough give caller cancellation precedence.
When a dispatched POST hits the response header deadline in `fetchWithHeaderTimeout`, the proxy logs
the timeout in milliseconds and the upstream host before refusing to replay the request.
The refusal also carries the cause its transport observed, for the request-log row only: `header_timeout`
with the deadline in milliseconds, or `connection_reset` for a pre-header reset. The client body, status
and retry directive do not depend on it. `recordSyntheticReplayRefusal` in
`src/server/request-log-failure-detail.ts` writes it to `failureDetail` beside `failureCause: transport-ambiguous`
and `terminalSource: synthetic` on the HTTP, WebSocket, Compact, native Chat, managed native Messages and Combo rows.
A refusal with no observed cause (an answered replacement, a sealed turn, a code read from a wire body) and
rows from earlier versions have no such detail, which means unknown.
Kiro and Google classify POST header deadlines using the attempt’s physical-send receipt. The shared classifier accepts the owned deadline reason either as the executor rejection or as the direct cause of its Error. Caller cancellation takes precedence and propagates the caller reason. Before the receipt, Kiro returns HTTP 504 and Google retains its ordinary timeout handling.

Image dispatch distinguishes a deadline before a physical send from one after that POST left;
only the latter becomes a replay refusal. A Messages inference refusal uses the same status policy in an
Anthropic envelope. The `count_tokens` deadline returns 504. Safe GET/HEAD and unrelated
TimeoutErrors retain their existing status.

Native and translated HTTP delivery preserve the fixed error text, exact code and
resulting client retry directive across JSON rewraps, including combo and Messages conversion.
The envelope omits `Retry-After`. The translated Messages SSE writer and collector preserve
the fixed payload when a Responses SSE terminal pairs a recognized refusal code with
`response.retryable: false`. The collector also applies the HTTP retry veto.
The direct Messages writer also retains recognized refusal codes, independently of a conflicting
adapter status or overflow-like diagnostic, and honors an explicit retry veto. Only successful frame admission
publishes this verdict to its collector. A matching collected terminal returns the same code,
fixed message and client retry directive. An unmatched raw record cannot borrow that verdict. Streaming
delivery preserves the fixed error code and wording without changing committed HTTP headers.
`src/server/responses/native-terminal-replay.ts` supplies the shared error projection for native
Responses. A recognized code on an HTTP 200 JSON response takes precedence over tool validation
and continuation storage, including when the upstream reports completion. For direct and Combo
streams, a bare error carrying a replay veto ends the turn in one fixed failure frame.
`src/server/responses/non-replayable-error.ts` projects failed terminals, error-bearing completions,
and explicit vetoes in incomplete details on either the event or snapshot. It replaces both error
carriers, withholds diagnostic detail, and preserves canonical incomplete reasons. Buffered delivery applies the status and retry directive above and removes `Retry-After`. Combo preserves the projected body when
it consumes a failed member, and accounting reads the upstream evidence. When the final client uses Messages, a native
policy failure whose diagnostic would select context-limit guidance carries the fixed policy refusal through this projection.
The upstream-owned `upstream_no_response` and `upstream_closed_before_response` retain
their status and retry policy. After a link relay has committed response headers, a later stream
failure cannot replace the original HTTP status; the body can end abruptly instead. See
[Remote Link](../remote-link.md) for the pre-header and post-header distinction.

A proxy-owned refusal keeps its projected status and fixed message even when the
diagnostic resembles context overflow. A header-only directive blocks resends and leaves
definite overflow normalization and response ownership intact. Combo HTTP errors with the
directive use fixed text. The original local scope envelope requires the process-local
scope presentation marker. Native Chat projects the observed code alongside a nested
diagnostic and in an HTTP 200 buffered error.

Both Chat surfaces (native `src/server/chat-native.ts` and translated `src/server/chat-completions.ts`)
type a recognized refusal's client error body `upstream_error`, the type the fixed Responses
envelope already carries. The refusal is this proxy's no-replay verdict, not a provider
rate-limit window, so the `rate_limit_error` type `classifyError` derives from the 429 would
point client backoff at a window nobody observed. The status, code and retry directive above are
unchanged. For a refusal delivered as an HTTP error, both surfaces copy the refusal code onto the
request-log row as received: `LOG_ERROR_CODES` lists both codes, so neither collapses to
`rate_limit_exceeded`. Native Chat's HTTP 200 buffered error still logs `upstream_reset_replay_refused` for either code.
Both rows record `failureCause: transport-ambiguous`. The condition differs by surface: the
translated row carries the refusal code as structured upstream evidence, so it derives
`upstream_failed`; native Chat stores only the message, so its row falls back to the 429 status
and reads `rate_limited`. That native condition is a known follow-up. `terminalSource: synthetic` needs the
in-process marker that only the synthesizing transport sets (see
[resend and quota evidence](#resend-and-quota-evidence)): native Chat reads it with
`isReplayRefusalResponse` on the response it holds, and translated Chat leaves it to the deferred
logger. A refusal code read from a wire body, such as a failed Responses envelope relayed from
another proxy or a Home link, stays upstream evidence. Identical bytes can come from a process
that wrote the refusal itself, so the code alone cannot show that this process wrote the terminal.
`tests/server/replay-refusal-parity.test.ts` covers both surfaces, both codes and both provenances.

## Resend and quota evidence

The synthesizing transport owns the in-process replay-refusal marker. Formatters carry it
across rewraps. Only the fixed-envelope constructor attests to the client body bytes, so
other rewraps still need client projection. An upstream wire code selects the fixed client
message and allowlisted headers. A wire directive blocks automatic resends when headers
arrive. Both signals preserve genuine upstream quota evidence.

The [Auto speed observer](../transports/responses.md#routed-service-tier-capability) records
the model and tier of an admitted send separately from replay evidence. Neither a speed decision nor an input rewrite
authorizes a resend.

The shared envelope walker gates retries, credential recovery, same-request fallbacks and
terminal delivery. It checks the root and response records, their error and last_error records,
and their incomplete_details records. It follows cause records and details records or array entries
from those carriers, up to 12 edges from the root. HTTP and translated adapters also
check the legacy error.last_error carrier through the same walker.
Echoed request data has no authority over retry decisions. Kiro
and Google HTTP check the directive and a bounded peek for refusal codes before adapter
resends. Google keeps original evidence when raw errors are requested; display normalization
retains the veto and projects recognized codes to the fixed refusal. Native Chat, Responses,
Compact, Messages, continuation and sidecar paths also honor the veto.
The transient ladder checks 429s even at budget exhaustion. Native Chat, managed native
Messages and translated Responses also check 429s on their reset-only paths. Translated
Responses checks replacement errors before a same-key retry or key or account rotation,
including a consecutive 401 in the key pool.
The peek recognizes root, `error` and
`last_error` codes, preserves an observed code through a later failed read, and leaves the raw
response available for quota observation. A refusal stops both same-key and pool recovery.

Kiro endpoint fallback and throttle recovery, sidecar recovery, Google HTTP retry and repair,
the transient ladder's 429 handoff, and the reset-only 429 paths treat a size-limited, timed-out
or failed body probe as insufficient evidence for another send. They preserve the original body
and quota provenance while blocking recovery. Kiro's client formatter applies the retry veto.
The bounded HTTP probe also treats SSE data fields as inconclusive when a gateway omits or
mislabels the media type. CR, LF and CRLF delimit fields, including after comments and blank lines.
An independently replay-safe transient operation
keeps its explicit exception. In `src/web-search/header-deadline.ts`, local pacing and bounded
post-header body inspection pause the iteration's cumulative response-header clock; caller
cancellation remains active. Uncertain body classification never authorizes a resend.

For an inconclusive HTTP error probe on a replay-unsafe request, including 401, 402, 403, 429
and transient 5xx, the retry path records
a client veto in process and keeps the original status, body and headers available for quota
observation. Responses and Compact, native and translated Chat, and managed native and translated
Messages project the veto as `x-should-retry: false` and omit `Retry-After`. Responses withholds
the upstream diagnostic text in its non-replayable error projection. Compact keeps the original
account's quota evidence when this check blocks a 402 account move. Kiro also checks for a
recognized public refusal code during bounded client formatting when the header has already
vetoed a resend.

Native and translated Responses record a genuine no-retry 429 against the sending OAuth
account's cooldown without selecting another credential. Native Responses also records the sent
generation's model denial. A no-retry verdict does not suppress fenced
revoked/verify-account bookkeeping or effort-pending cleanup. Native Anthropic OAuth attributes
a genuine 429 to the credential that sent the request even when the directive prevents rotation.
The Anthropic error formatter preserves the exact directive and omits `Retry-After`.
Native Messages passthrough also preserves an explicit upstream veto on a body-stall 504 or a
body-cap 502.

## Replacement and preflight boundaries

A pre-header reset replacement with a no-retry directive keeps the original replacement
response through quota observation. A native post-header replacement retains its probed
wire code through a failed body reread, subject to caller cancellation. The protocol replacement
selector distinguishes a recognized refusal from an inconclusive probe: an unusable replacement
is cancelled, and an operator replacement that invites another send settles as the fixed refusal.
A genuine replacement 429 with an explicit upstream retry veto keeps its withheld-diagnostic
envelope after quota observation. A recognized refusal code still selects the fixed refusal.
The selector also keeps the fixed projection of a verified
[xAI Legacy 403](../providers/xai-grok.md#legacy-privacy-mode-403).

Combo preflight checks both `error` and `last_error` on the root and nested response. A recognized
refusal outranks a generic sibling error. Bare error frames and wrapped failed terminals with
`retryable: false` bypass caller-supplied recovery classifiers, including opaque-state recovery.
Usage ownership remains with the native tap or bridge when present.

A vetoed opaque-state refusal is never rebuilt or resent. For xAI's exact HTTP 400 reasoning
decrypt refusal, `rememberVetoedReasoningCiphertextRejection` in
`src/server/responses/core-opaque-recovery.ts` records digests of the reasoning ciphertext that
request sent, keyed to the thread and serving identity for five minutes, and the original failure
is returned unchanged. The observation fingerprints every reasoning `encrypted_content` in the rejected
outbound request because xAI does not identify the failing value. A later request from the client
omits matching items and their IDs, including a valid ciphertext that accompanied the refused one.
An observation that cannot be stored selectively leaves any prior entry and its expiry unchanged.
A fitting later veto extends the shared deadline for the combined selection.
Other statuses and wordings, including an opaque compaction-blob decode refusal, record nothing. Gateway native compact classifies the same veto from
its untouched buffered response against the send's own serialized attempt record and applies the
rejection memo per attempt before serialization; routed compact records the same veto in
`src/server/responses/adapter-dispatch.ts` before the vetoed loop exits. If applying a rejection
memo leaves no readable continuation, compact returns HTTP 400 `context_length_exceeded` with
advice to resume on the original provider or start from a readable summary. Both compact paths
evaluate the projected continuation with the resolved destination policy: reasoning `content`
counts only when `preserveResponsesReasoningContent` permits it and reasoning items are not
dropped, stripped ciphertext never counts, and a compaction checkpoint counts only when its proxy
envelope decodes to readable summary text or the destination decodes the native blob without a
serving-identity strip. An opaque checkpoint projected to `OPAQUE_COMPACTION_NOTE` is not readable
history. Native compact checks the sanitized gateway body before compaction-item scrub; routed
compact checks the bound request body before adapter serialization. Empty messages,
`compaction_trigger`, `additional_tools`, and `configuration_update` never count as readable
history; routed compaction's synthetic prompt is also excluded. See
[xAI ciphertext refusals](../providers/xai-grok.md#reasoning-ciphertext-refusal).

When an emergency compaction attempt carries a replay veto, compaction recovery publishes a
fixed HTTP or buffered failed-terminal envelope with the applicable client retry directive. Only exact public error
codes can survive projection.

## Terminal continuation delivery

`src/server/responses/adapter-continuation.ts` applies the same replay verdict to HTTP
errors and parsed error events. A recognized code in an error envelope selects the [client projection](#client-projection)
where the client uses an HTTP error status. An explicit header or body veto or an
inconclusive bounded probe selects fixed text with the original error status. A parsed
error without a status uses 502 for the uncoded veto. Choice-level Chat failures inherit
the enclosing retry verdict, and buffered Anthropic errors retain a valid error status.
For an uncoded 401 or 403 veto, Messages keeps its fixed authentication or access guidance
when the provider supplies matching error fields. Otherwise the continuation registers its
withheld diagnostic on the request so bridge classification preserves that presentation.
A continuation body read or parse failure retains an explicit header or already observed
verdict. Responses keeps its failed terminal
envelope, and buffered Responses adds the corresponding client retry directive. Both Chat encoders and the
translated Messages paths preserve the verdict in the terminal. Their buffered folds return the error
status and retry directive without `Retry-After`. Quota observation
uses the physical send's response, and parsed usage is observed before fixed error projection.

## Anthropic image recovery

`src/server/responses/image-context-recovery.ts` requires a conclusive 413 probe before a
summary send. A larger bounded delivery read can still project a trailing refusal code.
A refusal on the summary stops the image resend. Already observed summary usage still settles
its physical-send receipt before fixed error projection, and internal summary text never becomes
the requested answer. A parser failure cannot erase an already recognized refusal code.
`tests/responses/responses-anthropic-image-context-recovery.test.ts` covers the direct, search and
media paths, header and body verdicts, the bounded probe boundary and observed-usage settlement.

## Transient retry and bounded error inspection

`src/lib/upstream-retry.ts` accepts finite numeric Retry-After seconds, including fractions, or dates
accepted by `Date.parse`. Negative delays and past dates give zero.
`src/lib/upstream-retry.ts` owns the retry constructors. For a transient 5xx, `fetchWithTransientRetry`
does not resend a response whose bounded body prefix proves context overflow. It reads at most 16,384
bytes from a clone within 250ms or until cancellation, leaving the returned body intact.
A conclusive probe without a refusal or overflow verdict retains the normal retry. For replay-unsafe requests, see [inconclusive probes](replay-refusals.md#resend-and-quota-evidence).
An authoritative pre-output refusal may retry after a slow attempt, subject to the same send budget and replay verdict.
Hypothetical, negated, question-form and configuration-failure mentions are excluded per sentence
so they cannot hide a definite overflow in another sentence. A throttle worded only as
"too many tokens" is not a verdict. An explicit "prompt is too long" remains a verdict when no throughput signal is present.
Body inspection time does not count toward the upstream slow-attempt budget, and empty chunks cannot
starve the deadline or cancellation. `tests/lib/upstream-retry.test.ts` covers retry and cancellation.
Before a spend-guarded retry, paced responses release their body lease by retaining bounded raw bytes via an optional caller-supplied reader.
The retained body carries read failures for the receiver's usual error policy, and retry accounting keeps the upstream status. The shared detector handles negation asides in bounded time. `tests/lib/definite-overflow-verdict.test.ts` covers its classification and abort-timer responsiveness.

Buffered Responses delivery treats an error-bearing `response.completed` as a failed turn.
A recognized refusal code on the event, snapshot, or one of their error carriers establishes failure on completion.
Buffered coded completions and incomplete snapshots use the projected status and client retry directive and omit `Retry-After`.
Streamed `response.completed` and `response.incomplete` use the buffered completion's error
classifier on both carriers. A nonblank string or a record with a nonblank type, code, or message
is meaningful. A veto alone leaves a clean completion unchanged, including a veto in `error` or `last_error` on the event or snapshot.
An explicit retry veto on a generic failed completion preserves its failure status and code,
withholds the upstream diagnostic, and sends `x-should-retry: false` without `Retry-After`.
Combo preflight and WebSocket cache-miss recovery both honor
`incomplete_details.retryable: false` on the event or response snapshot before recovery.
