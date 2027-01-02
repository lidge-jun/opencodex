# Optional Codex Upload Reduction

## Incremental WebSocket continuation

`src/server/responses/codex-ws-incremental.ts` owns bounded, socket-local completed-prefix
state behind the default-off `codexWsIncrementalUpload` switch. The process flag lives in
`src/config/codex-ws-incremental-setting.ts`, so config loading never reaches the Responses
transport from a Child or Hub client; the transport subscribes to clear its state on disable.
Enabling incremental upload also enables cross-turn reuse for attempts that resolve a
trusted WebSocket caller key. `src/server/responses/codex-ws-caller.ts` resolves an
admitted data-plane principal (`principal:*`) first; on a verified local loopback request
(`admission.kind === "loopback"` and `currentRequestIsLocal()`) without an unrecognized
API-key header or revoked WebSocket principal, it derives a process-local HMAC key from
either the captured ChatGPT OAuth JWT credential (`loopback-auth:*`, hashing the full
bearer string and account id so distinct tokens with the same account claim stay isolated)
or a live loopback WebSocket `ConnectionReplayScope` (`loopback-ws:*`). While enabled,
the planner counts each ordinary canonical WebSocket attempt without a resolved caller as
`unidentifiedCaller` before sending; such attempts (including non-loopback, forwarded,
revoked WebSocket principal, unrecognized API-key header and unauthenticated HTTP loopback
requests) use one-shot sockets and neither send a delta nor retain a prefix.
`src/server/responses/core-codex-account.ts` forwards both `codexWsCooldown` and
`codexWsCaller` to `providerFetch` on alternate-account retries. Caller identity comes
from admission or verified loopback session state, never the request body.
Ordinary canonical ChatGPT creates can send only newly
appended input and the acknowledged response ID when the envelope and full prefix match.
Codex sets a fresh 13-digit millisecond timestamp in `client_metadata.x-codex-ws-stream-request-start-ms`
for each stream. Only the envelope comparison drops this timestamp. The outbound frame
keeps the current value. Malformed timestamps and unknown metadata still participate in comparison.
Previously sent input items must match every field of the adapter-prepared input. Only
positions from acknowledged output use output-to-input normalization for provider-issued
item IDs, status, selected turn metadata and empty content fields. Ciphertext, call IDs,
nonempty content and tool arguments remain exact.
For inline image, audio and video parts in messages and tool results, including
computer screenshots, the comparison key replaces only base64 payloads larger than
4 KiB. The shared data URL parser checks the encoding and media type. Bare audio
requires a supported explicit format and the exact base64 spelling accepted by the
audio parser. Other strings, the original URL header, format, detail and part order
stay literal. The replacement starts with `#` outside JSON string quotes, so a
caller-supplied string cannot impersonate it. It contains the encoded byte length
and a full HMAC-SHA-256 under a random process-local key. Media equality relies on
the MAC. A payload change, a different header or a different caller prevents reuse.
The input size check discounts only the net bytes saved by these replacements.
Completion charges the actual comparison keys, including acknowledged output,
against both retention limits. The full frame, dispatch counters and retry data
keep the original bytes. Disabling incremental uploads clears the key and prefixes.
Existing stateful lanes, native controls and warmup frames retain their own ownership.
Unknown, failed or incomplete completions cannot seed a future delta.
Before any response activity, an unambiguous refusal of a proxy-synthesized delta permits
one full-create resend from that request's retained frame. The exchange accepts
`previous_response_not_found` or an HTTP 400 `invalid_request_error` with code
`unsupported_persisted_item_context` and parameter `previous_response_id`.
Pacing, auth and cancellation are checked again. During credential replay, an admitted full create
adds one send to the active credential attempt. At physical dispatch, recovery claims a slot
from the owning retry helper and a fresh shared send permit, which also claims the workflow send
ceiling (`#8149`). The permit makes a fresh spend reservation against the selected route's pool
and account. When the request tracker lacks an input estimate, the recovery permit prices the
resend from the prepared full create frame. A Combo with only an account ceiling must also
account for its dispatched delta before admitting the resend. This requires the selected account
and the delta's prepaid booking. The full-frame estimate also prices any unestimated delta input.
The replay guard records the full frame that left (`#8453`).
An unavailable input estimate or a refusal from the request, workflow or spend budget returns the original
upstream continuation refusal for the synthesized ID. The planner already forgot the socket's
prefix, so the client's next ordinary full-history request goes out as a full create. An oversized full frame disposes
the socket and uses the existing guarded HTTP path. Caller-supplied IDs, foreign response
identities, malformed status wrappers, replay-unsafe frames, committed output and unknown
delivery never grant this recovery. Only a completed recovered response can seed the next prefix.

Egress change: with the opt-in, a provider whose explicit egress is an HTTP proxy sends the
canonical Codex create over a WebSocket tunnelled through that proxy (CONNECT) instead of
downgrading to HTTP/SSE; without it, explicit egress keeps the HTTP downgrade and its one-time
warning. SOCKS and direct overrides, other egress and custom executors retain HTTP fallback. A per-request ID
travels in message metadata instead of fragmenting socket identity. The configured provider
route is part of both pool scope and reuse key, even when routes dial the same destination
with identical credentials. Caller, account, thread, proxy and rewritten destination also
partition reuse.
Idle retention is at most ten minutes, total age fifty minutes and 32 exchanges per socket
(the same bound as ordinary reuse);
comparison state is capped at 64 MiB per context and 128 MiB across contexts. Those caps
cover retained comparison keys only. An incremental delta needs its full create for recovery until
the upstream response commits. Only the delta has to fit a frame, so the recovery text can reach the inbound
body limit. Ordinary exchanges release the serialized `frameText`, `prepared.frameText`,
`incrementalPlan.frameText` and `incrementalPlan.fullFrameText` immediately after send for
non-delta and post-recovery creates, and at commitment alongside HTTP fallback and dispatch
callbacks for delta creates, while recording the sent byte length for failure diagnostics
and keeping compact comparison keys for completion. Native control releases `prepared.frameText`
on settle and keeps its separate continuation state. `src/server/responses/codex-ws-request.ts`
reuses the parsed request object across eligibility, reuse identity and incremental planning
and clears it before exchange start.
Disabling the feature clears comparison state.
Even a cold create waits for the selected socket's handshake before the size decision.
The [connection's message limit](responses-wire-shapes.md) applies to the frame about to
leave. A fitting delta can omit a much larger full create. A continuation refusal checks that full
create separately before dispatch. Ordinary creates that exceed the limit use HTTP/SSE
without first uploading the oversized frame. Native steering checks a continuation
after restoring pinned settings and omitting the client-only `stream` field. The
exchange validates that wire text before the channel reserves replay space and sends
the same text after pacing. A size refusal leaves the continuation slot available.

Integration points: `src/server/responses/ws-upstream.ts` builds delta frames
and estimates the prepared full create when recovery invokes its
admission callback; `src/server/responses/codex-ws-request.ts` carries the request ID;
`src/server/responses/codex-ws-exchange.ts` checks frame sizes, handles HTTP fallback, records dispatch and seeds completed prefixes;
`src/server/responses/codex-ws-session.ts` and `src/server/responses/codex-ws-pool.ts` hold
socket lifetime and retention limits;
`src/server/responses/provider-fetch.ts` keeps the explicit-proxy WS path and history slimming;
`src/server/responses/codex-ws-send-accounting.ts` keeps observe-only combo bookings at the physical
receipt. The selected WebSocket executor captures recovery admission for a proxy delta.
Auto observes the model and tier on each accepted create, including continuations and recovery.
On HTTP fallback the [sent model and tier](../providers/jev-decision.md#loaded-advisory-quota) stay bound
through turn-state redemption and input slimming only when each replacement matches the outgoing body.

`src/server/management/system-routes.ts` exposes content-free send/reference byte counters.
They compare WS JSON frames with full JSON, not compressed HTTP or interface billing.
tests/responses/codex-ws-incremental.test.ts covers prefix changes, one-shot sockets for
unidentified callers, named route separation, unknown completion, ciphertext changes,
references and image-policy composition.
tests/responses/codex-ws-cache-miss.test.ts covers bounded continuation recovery and its
caller, admission, cancellation, output-commit and full-frame-size exclusions.
tests/responses/codex-ws-recovery-budget.test.ts covers admission to the selected Combo
account's spend ceiling for a full resend.
tests/responses/codex-ws-pool-contention.test.ts checks continuation across the old
idle/age deadlines and expiry at the bounded replacement deadlines. These are retention
limits, not upstream availability guarantees; peer closure still drops all socket state.

## Cache-miss spend admission

The [Responses spend tracker](responses-spend.md#credential-hop-reservations) supplies the
admission captured by `src/lib/request-execution-budget.ts`. If the retry helper's reporter
owns the initial send, it settles the delta's deferred report before reserving a transient
permit and subtracts that early report from its ordinary send count. Observe-only Combo
sends settle the initial booking through the physical receipt. The helper's live allowance
includes deferred reports and credits only its own unsettled prepaid booking.

Before requesting a recovery slot or physical permit, the exchange checks the original
continuation refusal and prelude for a no-retry header and checks the frame, including flat incomplete_details, with the same
[bounded replay envelope walker](../data-planes/replay-refusals.md) as stream preflight. The
exchange projects the fixed refusal and its client retry directive directly, retaining a recognized
code even when it appeared in a nested cause or details entry.

Recovery reserves a fresh seed for the selected pool and account when spend is enforced.
The seed keeps its own estimate and stays independent of other pending reservations.
The prepared full create supplies input pricing when the tracker lacks a positive estimate.
If Combo prepayment began before an identity-only ceiling could apply, recovery uses the
captured identity ceiling and the exact dispatched receipt. It books any missing delta
liability against that account before admitting the resend, retaining the prepaid output
allowance and original pool booking. It prices any previously unestimated delta input at
the full-frame estimate. A missing estimate or unavailable booking returns the original
continuation refusal. A successful reservation still needs both the retry helper's slot and
the physical permit at dispatch. The separate prepayment path for paced compact retries
continues to fund those retries before dispatch.

## Historical image and tool context

`src/server/responses/history-slim.ts` applies optional `upstreamHistorySlim: "codex"`
only to canonical native Codex outbound HTTP string bodies, before compression, and to
ordinary upstream WS creates when incremental upload is enabled. It leaves local replay
state unchanged. The native `/responses/compact` endpoint receives the full context.
Before the latest user message, oversized inline images become text
placeholders and oversized tool text keeps bounded head/tail excerpts. Current-turn
items, remote URLs and file references remain intact. This is a lossy context policy,
not an exactly-once image cache; its default is off. tests/responses/upstream-history-slim.test.ts
exercises current-turn retention, UTF-8 excerpts and destination/encoding gating.
Socket continuation follows the [incremental contract](#incremental-websocket-continuation).

## Configuration

`src/config/schema/config-schema.ts` declares the optional `upstreamHistorySlim` enum, which defaults to `off`; `codex` selects the explicitly
lossy outbound history policy described in [Responses transport](responses.md#responses-httpsse).
Invalid disk values disable the option; `src/config/diagnostics.ts` rejects them on candidate writes. The live state-store
registration in `src/lib/state-store-registrations.ts` binds the policy without editing retained conversation data.
`codexWsIncrementalUpload` and `codexWsReuseAcrossTurns` are default-off booleans bound only from that
same live registration (install and reconcile). A persisted change from `ocx config set` takes
effect after the server adopts the updated configuration or restarts. The client integration
route `/api/sync` uses a detached `loadConfig()` snapshot. Incremental upload implies socket reuse.
The [incremental transport contract](#incremental-websocket-continuation)
owns completed-state, retention limits, counters and fallback behavior.

## Codex WebSocket transport cooldown

`src/server/responses/codex-ws-cooldown.ts` owns the default-off
`providers.openai.upstreamWebsocketCooldown` policy for the canonical pooled Codex
(`openai` forward provider in pool mode) WebSocket lane. It applies after ordinary
WebSocket eligibility passes and before a socket is acquired. Explicit HTTP
(`upstreamWebsocket: false`, `httpOnly`, egress/pacing downgrades and other ordinary
fallbacks) wins. Only a complete string JSON body, judged once by
`prepareCodexWsRequest` (`replayableOverHttp`), with root `stream: true` and no
`previous_response_id`, `stream_id`, `generate` or `background: true` may be redirected;
WS-only continuations and active native steering or injection are never redirected.
Ordinary turns served during an HTTP preference cannot use WebSocket-only native
mid-turn steering or injection. Persisting the flag as `false` disables future cooldowns;
restarting only clears the current process's history. The state is memory-only, timer-free
and not persisted.

Two distinct qualifying WS turns within a rolling 300 seconds (a failure exactly 300
seconds old has aged out) open a 120-second HTTP/SSE preference for a client conversation
window when the bounded `x-codex-window-id` is present, otherwise for the account partition;
both include the admitted caller, the canonical destination and the effective egress partition
(rewritten dial URL plus resolved proxy). The caller is the same key that scopes pooled sockets
(`codexWsCallerKey`) and stays with the submission across account retries. Local requests without
an API key have no caller and share one partition. A missing or malformed window id therefore never invents a narrower
partition. A qualifying failure is a transport close or error after
the frame was sent and before any upstream application event (responses events; metadata
or quota control frames do not count). Dial failures, caller aborts, local deadlines,
protocol refusals (including refusal close codes 1002, 1003, 1007-1010 and wrapped 4xx),
quota failures and disconnects after an application event are neutral. The first correlated, non-refusal
application response (a responses event or `error`, including an error event; metadata or
quota control frames do not count) settles success and clears state without waiting for
terminal completion, except that a success from a turn started before the preference cannot
release an active probe lease. A rate limit that arrives as a plain error event inside the stream
is such an answer: it says nothing about disconnects, and only the wrapped 4xx form is neutral. HTTP success or failure supplies no WS evidence. The process-local map
is keyed by an HMAC over those identity components, never a display label or raw window id;
it is capped at
512 entries, evicts idle expired records first and then idle LRU records, and bypasses new
keys when saturated by active leases. Each logical submission freezes its decision per
route so internal retries keep their transport behavior. A neutral pre-send fallback releases
active ownership without consuming that logical submission's failure budget, so a later
qualifying retry counts once while duplicate failures from the same submission stay suppressed.

On preference expiry one generation-tagged probe is claimed synchronously while
concurrent turns use HTTP. Retries recheck probe ownership before dialing. The first accepted
application response clears failure history while preserving concurrent turns.
A qualifying failure before that reopens the
120-second preference, and a neutral completion releases the lease for the next eligible
turn. Live exchange activity before the first application response (pongs, the physical
send and inbound frames) renews the probe lease to `CODEX_WS_RESPONSE_PRELUDE_TIMEOUT_MS`
from the latest activity. There is no timer: an expired lease is reclaimed lazily on the
next decision or capacity eviction, a matching-generation outcome still settles after its
deadline unless a replacement generation has been claimed, and stale completions from an
older generation are ignored. Settlement is recorded once per exchange: the first accepted
application response settles success, a qualifying post-send disconnect before it settles
failure, and fallback, cancellation, local deadlines, protocol refusals and other neutral
outcomes settle neutrally; setup exceptions before ownership release the lease neutrally.
A turn sent over HTTP this way records the attempt fallback `recent-disconnects`. An upstream plugin
that rewrites only the WebSocket transport does not see it, as with every other HTTP fallback.
Emitted diagnostics contain only bounded `transport`, `reason`, `stage` and numeric
`closeCode` fields.
tests/responses/ws-upstream-cooldown.test.ts covers the deterministic state machine,
exact boundaries, concurrent probes, stale callbacks, pressure, incremental turns,
retryOnReset settings and pooled account/egress separation.
