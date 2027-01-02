# Transport Inventory

Round-robin API-key cache-affinity picks carry both request-local affinity and distributed
selection ownership. Failure recovery cools their live captured entry and selects a request-local
replacement without writing the saved active key or revision. An unrelated selection revision
does not revoke a live affinity pick; removed, disabled or replaced entries still cannot send
or authorize recovery; turning affinity off also revokes an in-flight affinity pick. Final logging reports `released` only when scoped provider/entry release
actually deletes a binding; a refusal on another entry preserves the binding and prior outcome.

`src/providers/cache-affinity-identity.ts` binds cache evidence to a process-local generation of
the resolved credential and effective destination. Reconciliation and consult retire changed
identities; finalization rechecks the captured generation before recording or releasing evidence.
Observed change-and-reversion also invalidates an in-flight generation. The keyed fingerprints
and generation tokens stay in memory and are excluded from serialized request logs.

Shared header helpers and bounded local JSON reads follow the
[local timeout contract](timeouts.md). Disabling
their clocks retains byte caps, cancellation, manual redirects and transport credential fences.

WorkBuddy AI uses bounded fixed-origin login requests and shared Chat inference transport; see the [WorkBuddy contract](../providers/workbuddy.md).
OpenCode Go's Gemini model uses the [Go Gemini transport contract](../providers/google.md#opencode-go-gemini-transport)
through the Google adapter and the default server fetch path.

Meta Muse's registry-owned compatibility User-Agent takes precedence over an incoming client User-Agent; explicit provider headers still win. See the [Muse provider contract](../providers-and-adapters.md).

Native result continuations and function-result injection follow [the mode-specific result and control contract](streaming-health.md#experimental-native-function-result-injection); this surface does not infer upstream support or alter its defaults.

Native steering follows [the shared WebSocket contract](streaming-health.md#experimental-native-mid-turn-steering); this surface's defaults remain unchanged.

The existing Responses transport is divided by responsibility in the
[core module ownership](responses.md#core-module-ownership). This surface retains its existing behavior.

The configuration-only [plaintext V2 contract](../subagents.md#plaintext-v2-agent-messages)
is scoped to canonical ChatGPT Responses forwarding; other source-area behavior described here is unchanged. Cursor's localized native-shell names follow the [routing-commentary guard contract](../providers/cursor.md#cursor-native-exec).

The Chat adapter's [chronological instruction ordering](../providers/chat-compat.md#chronological-in-conversation-instructions)
changes translated message placement and the developer wire role only; endpoint selection and transport
stay with their existing owners.

Shared parsing and streaming follow the [request-copy](byte-accounting.md#request-copy-accounting) and [stream-buffer accounting](byte-accounting.md#stream-buffer-accounting) contracts. Response-attached WebSocket telemetry follows the [stage record identity contract](responses-wire-shapes.md#passthrough-sse-stream-shapes-314).

[Anthropic seed image metadata](../runtime.md#capability-aware-image-admission) supplies missing capability evidence; transport selection and image wire handling remain unchanged.

Anthropic managed sends recheck [family admission](../providers/anthropic-account-pool.md#family-weekly-admission) at the physical boundary in `src/server/responses/request-transport.ts`; stale family exclusions permit one header-stage revalidation send at a time.

## Transport inventory

### Native output identity

`src/server/responses/native-response-json.ts` compares ID-less output records by canonical JSON.
Transient keys use `json:` plus that JSON when it fits 64 UTF-8 bytes; larger records retain
`body:` plus SHA-256. String IDs retain the distinct `id:` namespace. Body keys remain at most
69 bytes, without skipping duplicate, relative-order or same-ID content checks in
`native-response-output.ts`. Exported fingerprints retain their SHA-256 format. The unchanged
750,000-item replay cases and tests/responses/responses-native-output-identity.test.ts cover
key-order equivalence, both key families, sparse output, contradictions and byte bounds.

The sections above cover the transports with load-bearing invariants. The rest of the transport
surface is listed here so a maintainer can find the owner without grepping:

| Transport | Owner | Invariant worth knowing |
| --- | --- | --- |
| Azure OpenAI Responses | `src/adapters/azure.ts` | Deployment-shaped URLs on top of the Responses contract. |
| Tool identity digests | `src/adapters/tool-call-id.ts`, `src/adapters/google-wire-compiler.ts`, `src/adapters/kiro-wire.ts`, `src/responses/muse-tool-name-alias.ts` | Rewritten Anthropic call IDs and Google, Kiro and Muse tool names take eight lowercase hexadecimal characters from `Bun.SHA256.hash(..., "hex")` over the original or salted UTF-8 string. Prefix limits and collision policies are adapter-specific. Request-scoped allocators keep distinct identities separate even when UTF-8 encoding produces the same bytes; tool-name maps restore the original names. tests/adapters/tool-identity-hash.test.ts pins the wire bytes, numeric and salted collisions, and Google declaration/call/result/selector agreement. |
| AWS eventstream | `src/lib/eventstream-decoder.ts` | Kiro's prelude and message checksums use `Bun.hash.crc32` over the supplied byte view, with unsigned IEEE CRC-32 results and incremental seed support. Corrupt or truncated frames fail decoding. The streaming decoder rejects advertised sizes above 16 MiB per frame or 128 KiB per header block once the corresponding prelude bytes are available. tests/responses/eventstream-decoder.test.ts covers fixed wire bytes, offset views, seeded checksums, corruption, and fragmented input. |
| Responses custom-tool preview | `src/bridge/sse.ts`, `src/server/responses-custom-tool-repair.ts`, `src/responses/progressive-freeform-input.ts`, `src/responses/freeform-wrapper-scan.ts` | Direct adapter events and routed function restoration share one progressive wrapper decoder over one bounded JSON classification of the prefix, so property order and escaped key spellings preview as the wrapper completion unwraps them. Fence-shaped and decorated-opening `exec`/`apply_patch` prefixes stay held. Routed canonical `apply_patch` publishes only the stable prefix after its exact opening line, recognizes a rewritable terminal decoration from a bounded suffix, and fails before successful completion if the authoritative repaired input no longer extends emitted progress. Each caller retains its own patch-envelope and byte-budget policy. |
| Meta Muse Responses tool names | `src/responses/muse-tool-name-alias.ts`, `src/adapters/openai-responses/passthrough.ts` | `api.meta.ai` only: function names over 64 characters or containing characters outside `[a-zA-Z0-9_-]` become collision-safe wire aliases and are restored before the client sees them. |
| Google / Vertex / Antigravity | `src/adapters/google.ts`, `src/adapters/google-http.ts`, `src/adapters/google-wire-compiler.ts`, `src/adapters/google-tool-schema.ts`, `src/adapters/google-truncation.ts`, `src/adapters/google-errors.ts`, `src/adapters/google-antigravity-wire.ts`, `src/adapters/google-antigravity-replay.ts`, `src/adapters/google-wire-shape.ts` | Vertex and Antigravity install a Google-family `fetchResponse` and so own their retry policy, while AI Studio Gemini leaves it undefined and uses the default server fetch path. Its transient ladder uses the shared `TRANSIENT_RETRY_MAX_ATTEMPTS` constant, also used to fund each eligible generic OAuth account in the [request send budget](responses-spend.md#credential-hop-reservations). Hard quota exhaustion is checked first and stops the wrapper's retry ladder. For other 429s, a parseable `Retry-After` header (including zero) qualifies independently of the body and takes precedence over its delay. An invalid or absent header falls back to the body delay for scheduling and the final response. Body evidence comes from a display-safe read capped at 64 KiB and 5 s. A valid `RetryInfo.retryDelay` or `ErrorInfo.metadata.quotaResetDelay` qualifies, including an explicit `0s`. An allowlisted `ErrorInfo.reason` also qualifies. A detail with an absent `@type` can supply either kind of evidence. When present, `@type` must be a string whose final path segment exactly names the owning message, `google.rpc.RetryInfo` or `google.rpc.ErrorInfo`. The wording check uses only the selected JSON envelope's `message` and `status`, selecting the `error` object or the first entry of `error[]` when it is an object and falling back to the root object. For a plain-text body, the check searches that text for transient rate-limit or capacity wording such as `please try again later`. Without evidence, the wrapper returns the 429 after the first send. `Retry-After` on a retryable 429/503 is the earliest resend: the two-second local maximum bounds only the wrapper's own jittered backoff, and an instruction past the shared `RETRY_AFTER_CEILING_MS` (60 seconds) returns that upstream response with `Retry-After` intact. Vertex also applies the [configured 429 wait ceiling](../providers/google.md#google-error-classification) across same-target retry layers. Antigravity 403/404 normalization reads at most 4096 bytes for at most two seconds and emits a validation marker only for a complete structured `VALIDATION_REQUIRED` reason; an unsafe, incomplete or erroring body falls back to status-only text with the original HTTP status; caller cancellation propagates. Model-404 denial provenance requires an exact model ResourceInfo under the [account refusal contract](responses-failover.md#account-refusal-and-rotation-boundaries). The Google-family wrapper reuses shared abort/deadline helpers, upstream error normalization, and policy-aware wire-body repair: strict initial schema loss sends nothing, while strict repair withholding returns the original 400 without a changed send. The final compiler produces the [content-free tool-schema loss contract](../providers/google.md#google-tool-schema-loss-reporting). `google-wire-shape.ts` remains diagnostic-only. |
| Mimo Free | `src/adapters/mimo-free.ts` | Client identity and JWT handling are transport-local; the per-install client id lives in the opencodex state root. |
| Anthropic image ingress | `src/adapters/anthropic-image-guard.ts`, `src/adapters/anthropic-image-normalize.ts`, `src/adapters/anthropic-image-codec.ts` | Oversized or unsupported images are normalized or rejected before reaching upstream. An image's ladder position is pinned to its own fixed-size digest of content and canonical media type rather than recomputed from recency each request (#4532); appending a newer image therefore cannot demote and re-encode older images and bust Anthropic's prompt prefix cache. Position bytes count toward the shared retained-memory budget but are pinned — the shared evictor clears normalization cache slots first and never drops a position mid-request; positions shrink only through the store's own entry-count cap at request end. Unseen images still take the age-tier pyramid's first position, the total byte budget still binds, and a 413 `tierBias` retry still applies. Recorded positions only move down the ladder, so the store is monotonic. The provider opt-in `anthropicStableImageHistory` (#7307) rounds the guard's 100-image-cap drops up to blocks of `STABLE_IMAGE_EVICTION_BLOCK` and lowers the normalizer's aggregate demotion target to `STABLE_IMAGE_DEMOTION_RATIO` of the byte budget, so appending an image past a limit leaves earlier blocks unchanged until the next block or budget crossing. It also starts unseen images at position 0 instead of their age tier and sends PNG and JPEG images above `RECODE_MIN_BASE64_LENGTH` as WebP when the result is at most `RECODE_MAX_RATIO` of the original and within the position's hard cap, so the budget is reached later. Lower positions encode WebP at their own first quality, so a demotion or a 413 retry never returns to a larger original; an image WebP does not help takes the ordinary path. Emitted positions of the opt-in are keyed apart from those of providers without it. Until the budget first demotes an image, a proxy restart re-emits the same bytes; positions live in memory, so a restart after that, like a WebP encode that failed once, can rewrite the affected images one time; tests/adapters/anthropic/anthropic-image-prefix-pressure.test.ts records both modes. |
| Adapter execution support | `src/adapters/run-turn-queue.ts`, `src/adapters/tool-catalog-nudge.ts`, `src/adapters/identity.ts`, `src/adapters/image.ts`, `src/adapters/upstream-http-error.ts` | Shared machinery: turn ordering, tool-catalog nudging, client fingerprinting, image conversion, upstream error normalization. |
| Cursor (beyond the sections above) | `src/adapters/cursor/live-transport.ts`, `src/adapters/cursor/http1-bidi.ts`, `src/adapters/cursor/live-models.ts`, `src/adapters/cursor/transport-retry.ts`, `src/adapters/cursor/mcp-manager.ts`, `src/adapters/cursor/thread-continuity.ts`, `src/adapters/cursor/checkpoint-store.ts` | Thread continuity is the point: a retry must not start a new Cursor thread, and a validated checkpoint must not rebuild the full root history. HTTP/2 remains the default; an explicit `http1.1`/`h1` pin maps the bidi run onto Cursor's `RunSSE` receive stream plus sequenced `BidiAppend` sends, and applies to live discovery too. |
| Antigravity CLI over ACP | `src/adapters/agy-acp/`, `src/lib/request-peer-scope.ts`, `src/server/responses/agy-acp-preflight.ts` | A local `agy acp --sandbox` child in a private workspace outside the OpenCodex home with a scoped environment, started for a turn and kept live only for a follow-up in the same conversation; the CLI owns its sign-in; Gemini and Claude turns from every admitted client, or only local and interactive turns under the [operator opt-out](../providers/antigravity-acp.md#use-policy); permission requests refused. Workspace removal requires [confirmed tree exit](../adapters/registry.md). |
| Mistral Vibe over ACP | `src/adapters/vibe-acp/`, `src/server/responses/vibe-acp-preflight.ts` | A local `vibe-acp` child per attempt in a private workspace with an allowlisted environment that never carries a Mistral API key; Vibe owns its sign-in, admits delegated turns by default with a local-interactive opt-out, and declines permission requests. Refusals and failures never hop to the Mistral API. See [Mistral Vibe (ACP, local)](../providers/mistral-vibe-acp.md). |
| Claude Messages | `src/server/claude-messages.ts` | Routed translation, a native Anthropic passthrough branch, and `count_tokens`. |
| Chat Completions inbound | `src/server/chat-completions.ts`, `src/server/chat-native.ts`, `src/chat/`, `src/adapters/openai-chat.ts` | Inbound translation onto the same routing pipeline. The content mapper preserves image URLs and supported detail, including screenshot-bearing tool results; target adapters own image placement on their wire. Image-free tool results stay strings. The native handler owns pin/cap normalization; both adapter builders share explicit gateway-object and tool-bearing effort-omission policy, while the native builder preserves unknown or undeclared raw behavior and removes effort for explicit empty declarations or no-reasoning models. On the response side, the upstream `service_tier` echo relays on every delivery shape (`src/chat/outbound.ts` projections, `src/server/chat-native-sse.ts` chunks); an upstream without the field gets no injected key. A failed Responses stream whose code is a terminal refusal (`isTerminalRefusalCode`, including the `invalid_prompt` a later sidecar-iteration plan refusal ends with) is answered as a client refusal instead of a status inferred from its wording: the buffered collector returns HTTP 400 `invalid_request_error` with that code, while an already committed stream keeps its HTTP status and ends with an SSE error frame carrying `invalid_request_error` and the code (tests/providers/command-code-plan-denial.test.ts). |
| Hosted search relay | `src/server/search.ts`, `src/web-search/devin-executor.ts` | A resolved Devin route uses Cognition's bounded non-inference `GetWebSearchResults` RPC with the active account's credential and allowlisted tenant; other routes use the verbatim ChatGPT relay, or an explicitly configured web-search sidecar backend when no forward provider exists. Distinct from the web-search sidecar loop below. |
| Image/video generation loop | `src/images/loop.ts`, `src/images/plan.ts`, `src/images/fulfill.ts`, `src/images/xai-client.ts`, `src/images/xai-video-client.ts`, `src/images/openai-video-client.ts`, `src/images/video-wire.ts`, `src/images/artifacts.ts` | A provider-returned image URL is downloaded into a local artifact once, then served locally; warnings stay URL-free because provider CDN URLs may embed credentials. Artifact downloads go through the pinned-IP transport with a 10 s connect deadline (`DOWNLOAD_CONNECT_TIMEOUT_MS`) that bounds TCP/TLS setup on its own, in addition to the 60 s idle timer, and `pinnedHttpsGet` accepts a per-call `connectTimeoutMs`. |
| GitHub Copilot | `src/providers/xai-transport.ts` (`resolveProviderTransport`), `src/providers/github-copilot-transport.ts` | `resolveProviderTransport` selects the Copilot transport when the routed provider name is `github-copilot`; the Copilot module then resolves its headers and base URL, and the registry seeds the provider row and model fallback. Auto session and intent requests stay on the credential-captured origin; adapter construction follows the [Copilot Auto contract](../providers-and-adapters.md#github-copilot-auto-selection). |
| Mistral | `src/providers/mistral-transport.ts` | Canonical key-auth Chat is selected by destination, including custom provider names, and shares Retry-After holds by credential and exact model. A real 429 with validated minute pressure and no retry time activates a conservative minute recovery hold and one probe; healthy traffic has no predicted-charge pacing. Local admission uses `src/lib/provider-admission-wait.ts` to pause only the upstream header deadline while retaining client cancellation; the deadline restarts before the send. No fixed account quota, exact server-reset claim or automatic compaction; other providers/destinations retain their transports. Outbound Chat image parts above the per-model cap (operator declaration, registry row, else 8) are replaced oldest-first by `src/adapters/openai-chat/image-limit.ts`. See [provider recovery](../providers-and-adapters.md). |
| API-key pools | `src/providers/api-key-selection.ts`, `src/providers/key-failover.ts`, `src/providers/api-key-pause.ts`, `src/providers/cache-affinity.ts` | A configured `apiKeyPoolStrategy` plus a cooling committed key rotates before the first send (`selectProactiveApiKeyTransport`); with no strategy, a paused (or missing) committed key in a pool that has paused entries selects the first enabled key as `fill-first`. A 429 still rotates after the send and records a cooldown. `provider.apiKey` keeps mirroring the active entry so routing stays single-key. Paused (`disabled: true`) entries are excluded from proactive selection, reactive failover, and per-key quota probes; if every entry in the pool is paused, inference fails with 403 `permission_error`. Before strategy selection, `selectProactiveApiKeyTransport` consults request-local cache affinity without writing the committed `provider.apiKey`. The captured pool entry id and stored reference survive env/keychain resolution. Dispatch re-reads check entry liveness, key identity, and cooldown, not selection revision: another conversation's automatic rotation must not invalidate the pick. Manual key selection does not move an existing binding; `cacheAffinity: "off"` or disabling the entry overrides it. Per-key concurrency saturation or a next slot beyond the pacer's maximum queue age falls through to ordinary selection; shorter pacing waits and model caps remain enforced by the send queue. `auto` prefers the same provider/model while warm (5 minutes, or 1 hour after a long-retention write), with at least 1024 tokens read or written, or for a detected tool-result continuation regardless of token count. Missing write counters count the sent prompt as written; explicit zero is respected. `session` ignores warmth and token thresholds; `turn` prefers only warm continuations. All modes expire 24 hours after the last recorded success. `src/server/request-log-cache-affinity.ts`, called by final logging, records against the serving provider and entry rather than a combo display label, and releases only the matching serving provider/entry binding on this request's upstream auth/quota refusal or exact Anthropic billing evidence. Proxy-generated (`terminalSource: "synthetic"`) refusals and another request's cooldown preserve the binding. Hermes log-only ids are excluded from lanes, including combo children. The process-local store is bounded at 512 lanes, swept on expiry/configuration changes, and exposes only bounded `cacheAffinity`/`cacheAffinityReason` log outcomes. |
| OAuth account failover | `src/oauth/generic-account-failover.ts`, `src/oauth/anthropic-routing.ts`, `src/server/responses/antigravity-validation-refusal.ts`, `src/adapters/antigravity-refusal.ts` | Reactive pre-output 429 recovery is presence-driven with 2+ eligible accounts. Anthropic also handles exact revoked-token 401s under its [reauthentication contract](../providers/anthropic-account-pool.md#revoked-oauth-access-token-recovery) and recovers classified pre-output account-entitlement 403s under its [account-pool contract](../providers/anthropic-account-pool.md#account-entitlement-refusal-recovery), and records the refused account's cooldown even when the request has no retry sends left. Primary Antigravity inference through the Google adapter main dispatch may send once on a live sibling after a replayed 401, a terminal credential-refresh failure that marks the account for reauthentication, or a normalized structured `VALIDATION_REQUIRED` 403, within the existing budget. A bounded message-worded verification 403 persists a generation-fenced `verify_account` cause in `src/oauth/store.ts` and `src/oauth/health.ts`, including singleton and last-account refusals. It reads as `needs-reauth(verify)` in `ocx account list`. A 403 the Google adapter normalized with the `Antigravity account suspended (TOS_VIOLATION)` prefix (emitted only for an object-rooted body with code 403, `PERMISSION_DENIED` and a typed `google.rpc.ErrorInfo` `TOS_VIOLATION` entry, with a fixed message that never echoes Google's appeal text) takes the same fenced path and rotation for first-party Cloud Code Assist OAuth when no upstream rewriter can have changed the destination, and is stored as the same `verify_account` hold plus `needsReauthCause: "tos_violation"`, so a build that does not know the cause still keeps the account out of the pool; it reads as `needs-reauth(tos)` and health "Account suspended". Silent refresh preserves quarantine, while explicit re-login clears it and retires its failover cooldown. Quarantine does not require a retry slot; if persisting it fails, dispatch exits this adapter exchange’s recovery loop and preserves the original bounded 403 without another recovery send in that exchange; enclosing combo and policy fallback rules remain unchanged. A preserved original 403 after sibling build or pre-send admission failure also exits recovery through common bounded error formatting and the combo failure callback; newly constructed failure responses keep their own delivery. Successful sibling replay uses the captured pool activation and the existing send budget. The 401 and structured 403 sibling paths share one request guard; unrelated 403s and transient refresh failures do not rotate. The fetch web-search sidecar accepts only complete bounded structured `VALIDATION_REQUIRED` 403s through the Google normalizer, carries the sibling token/project without a durable reauthentication mark, and uses adapter-owned physical-send accounting; its contract is [Account refusal and rotation boundaries](responses-failover.md#account-refusal-and-rotation-boundaries). Continuations, native passthrough and image sidecars keep their existing behavior. Generic OAuth accounts can be operator-paused; paused accounts are excluded from selection, failover, and proactive Token Guardian refresh. If every account is paused, the request fails with 403 rather than as a login failure. Pool and `oauthAccountFailover` flags govern proactive routing, not the reactive retry: a disabled Anthropic pool recovers through quota ordering rather than its dormant strategy, a per-provider `enabled` beats the global default in either direction, and a non-positive fill-first threshold disables proactive usage-based rotation. Kiro's `kiroAutoSelection` projects the same candidate eligibility into routing and account-list status; unknown evidence stays eligible, while pause, reauth, suspension, cooldown, and confirmed exhaustion have closed reasons. An active singleton or a pool excluded only from automatic Kiro selection may still attempt its active account; an explicitly paused active account is never dispatched, and an all-paused pool fails with 403. A configured Kiro capacity cap can also time out. Kiro's optional process-local account lease is released at response completion or cancellation; other providers retain their admission path. |
| OAuth login callback (inbound) | `src/oauth/callback-server.ts` | Every response, including non-callback 404s, closes its connection so a pooled socket cannot deliver a later login to a retired flow on the same callback port. |
| Alibaba regions | `src/providers/alibaba-region-backup.ts`, `src/providers/alibaba-region-migration.ts`, `src/providers/alibaba-region-startup.ts` | Region migration backs up before rewriting and is idempotent across restarts. |
| Discovery and quota | `src/providers/model-discovery.ts`, `src/providers/quota.ts`, `src/providers/registry.ts` | Custom OpenAI Chat and Responses providers using API keys can return up to 8 MiB from the standard models endpoint. Other discovery responses keep the 4 MiB ceiling. Lower registry limits and the 2,000 raw row limit still apply before caching. Provider-scoped hints fill capabilities omitted by live rosters; OpenCode Go's `deepseek-v4.1-flash` keeps its 1,048,576-token context window. The fixed-key Opper preset uses the shared OpenAI Chat adapter at `https://api.opper.ai/v3/compat`, discovers models through its conventional authenticated `/models` path, preserves an older same-named custom destination, and falls back to bare pool ids while passing vendor-prefixed ids through unchanged. Codex quota DTOs suppress retired Spark evidence under the [OpenAI scope contract](../providers/openai-tiers.md#public-provider-contract), retaining ordinary custom windows. |

Affinity selections also carry an opaque process-local credential and destination generation. Dispatch, failure cooldown and retry require that generation to remain current; unrelated committed-key rotation does not invalidate it. Completion uses the captured generation when recording or releasing affinity evidence.

Native Chat, Messages, compact and Responses passthrough pacing and send-budget refusals, and adapter-dispatch send-budget refusals, are synthetic for affinity finalization. A cache read on the same provider, entry, credential generation and model preserves an unexpired long-write deadline even when a short suffix is written, but does not extend that deadline. The latest turn retains its own five-minute window; a new long write establishes a new one-hour deadline. A short-only write, expired prefix or different identity does not inherit the long deadline. HTTP 2xx structured `failed` results neither create nor refresh affinity; successful results record the serving entry.

Provider cache-affinity lanes in `src/server/request-log-conversation.ts` scope client conversation identifiers to the admitted process-local principal across Responses, compact, Chat, Messages and combo children. A loopback request with a recognized caller credential uses that principal; an identity-free local request keeps the ordinary local lane. Authenticated admissions without a principal do not bind. The principal-scoped lane is an opaque process-local HMAC; neither credentials nor raw conversation identifiers enter it.

The registry's first-party `deepseek-flash` row declares native `text` and `image` input, so image
requests bypass the vision sidecar by default; explicit `noVisionModels` or text-only declarations
remain authoritative. First-party `deepseek-chat`, `deepseek-reasoner`, and `deepseek-v4-flash`
remain sidecar-backed by default. The keyed Zen tier (`opencode-zen`) could not be measured in this update (HTTP 402) and keeps its existing classifications. Zen `mimo-v2.5-free` and `longcat-2.0-free` now carry positive `modelInputModalities` image evidence rather than relying on absence from the text-only list.
OpenCode Go's `deepseek-v4.1-flash` was reclassified as native vision on 2026-09-19 (probed on
that gateway); its sibling `deepseek-v4-flash` stays sidecar-backed.

> Decision record: [ADR-0072](../decisions/ADR-0072-transport-inventory.md)

Cursor external-model continuations attach data-URL screenshots from the contiguous active
tool-result batch through the existing image preparation and selected-context owners. The batch
shares the 12-image active cap. Bounded source labels are emitted in active user-action text so
root pruning cannot erase attachment provenance; the same text participates in token estimation.
Native Composer/MCP behavior and text-only historical replay remain unchanged.

The shared Responses path follows the [bounded multipart recovery contract](../subagents.md#multipart-encrypted-task-recovery); credential admission and retry policy remain unchanged.

## Media iteration retention

`src/images/loop.ts` admits at most 32 MiB of serialized non-heartbeat adapter events per
iteration, including array framing, and 2 MiB of UTF-8 arguments per current tool call. Both
`runTurn` emission and ordinary stream collection enforce the shared translator limits before
retaining another event. Overflow aborts the producer and surfaces `translation_buffer_limit`.
The iteration budget is separate from adapter leases and final response buffers; collected
`runTurn` events reach the scanner directly without a second charge. Heartbeats do not reset
argument accounting, and each new iteration receives a fresh retention budget. The charge follows
what `src/adapters/run-turn-queue.ts` keeps: `push` reports whether it merged a text or thinking
delta into its buffered tail, and a merged delta costs only its appended payload. Billing every
pre-merge envelope would abort a turn on roughly a thirtieth of the documented limit whenever a
producer streams token-granular deltas ahead of its consumer. These bounds do
not cap process RSS or the conversation messages accumulated across completed media iterations.
tests/images/loop.test.ts covers early producer cancellation, byte boundaries, iteration reset,
opaque metadata, normal tool passthrough, coalesced-tail accounting, and consumer cancellation on
both execution paths. Final client tool output also follows the [explicit empty client-catalog
boundary](responses-wire-shapes.md#declared-tool-membership-by-inbound-wire); internal media tool
execution rejects explicitly unfinished tool ends and never fulfills media or re-asks after an incomplete, failed or truncated terminal.

## Bounded response ingestion and OrcaRouter login

`src/lib/bounded-body.ts` owns `readBoundedResponseBytes`: it consumes the original response
body without cloning or teeing and retains at most the caller's `maxBytes`. An exact-cap body
requires EOF to succeed; observing an additional byte discards the retained prefix, returns an
empty byte view with `oversized: true`, and attempts to cancel the reader. The cap measures raw
bytes exposed by `response.body`, not characters, `Content-Length`, or total process memory.
The caller supplies the wall-clock deadline through `signal`; an inactivity deadline exists only
when explicitly requested.

An already-aborted signal attempts to cancel the original body before any reader is attached,
then rejects with the same reason by identity. An abort during consumption likewise preserves
the signal reason. Cancellation is best-effort: synchronous throws and rejected cancellation
promises are observed, and a cancellation that never settles cannot extend the read's deadline.
After an attached read, cleanup removes the abort listener, cancels any inactivity timer, and
attempts to release the reader lock. tests/server/bounded-body.test.ts covers these paths.

Both bounded readers give abort and deadline callbacks one current-read settlement slot. The slot
is cleared after every read; completed read results and transport chunks are not retained by
reactions on shared pending promises. An interruption is latched across the gap between reads,
and a pending read's late rejection remains observed after cancellation. The geometric payload
buffer remains bounded by the byte cap independently of this constant-size wait bookkeeping.
The focused tests check live-chunk collection with `WeakRef`/`Bun.gc` while a read is stalled,
and bound per-promise reaction attachment independently of garbage-collector timing.

> Decision record: [ADR-0101](../decisions/ADR-0101-bounded-response-ownership.md)

`readBoundedResponseBody` accepts `reportUtf8Validity`: the body decodes with replacement
characters instead of rejecting, and a result that reached EOF carries `utf8Valid`. Combined with
`fatalUtf8`, a returned body is valid by construction and reports `true`. Timeout and oversized
results omit the field. `consumeComboFailure` uses it for 5xx bodies: only a valid body supplies
quota evidence, usage, or classification, and a malformed body keeps the status-only fallback
unless its lenient decode identifies a cyber-policy refusal, which must still stop the combo
(tests/providers/cyber-policy-error-fidelity.test.ts).

`src/oauth/orcarouter.ts` applies this reader to a successful `POST /api/v1/auth/keys` response
with a 65,536-byte (64 KiB) ceiling. One 30-second signal, combined with caller cancellation,
covers both fetching the response headers and consuming the body; no separate body or inactivity
budget is started. Only a complete body within the cap is decoded with fatal UTF-8 and parsed
as JSON before key, user identity, and optional scope validation can return credentials.

Oversized bodies fail with a fixed size-limit error. Malformed UTF-8, malformed JSON, and ordinary
body-read failures share a fixed invalid-JSON error without upstream text or an error cause.
Body-phase aborts preserve the combined signal's reason by identity; fetch-phase timeout errors
retain the existing network-error wrapper. Non-success HTTP responses retain status-only errors
and do not enter this reader. These limits govern login key exchange, not inference payloads or
other providers' token grants. tests/providers/orcarouter-provider.test.ts covers the login
contract with synthetic responses and local callback fixtures, not live provider authentication.

Other raw-byte consumers of this reader supply their own byte and deadline budgets and inherit the
same best-effort cancellation behavior. `src/server/responses/header-timeout.ts` keeps its own
transport budgets, so the 64 KiB login ceiling never caps Responses inference payloads. Because a
rejected body returns no credentials, an oversized, malformed, or aborted key response ends the
login before credential persistence or dashboard convergence, leaving only the fixed size-limit or
invalid-JSON message described above.

`src/adapters/devin/cloud-direct/chat.ts` cancels a non-2xx `GetChatMessage` response body
before throwing its status-only `CloudChatError`. The same error object is the cancellation
reason. Cancellation is attempted once without draining, cloning, or waiting; a synchronous
throw, rejection, or never-settling cancellation cannot replace or delay the status error.
A bodyless error follows the same status path. tests/providers/devin-hardening.test.ts
covers these cases with a synthetic executor, without provider credentials or network traffic.

## Per-provider egress coverage

Kiro generation in `src/adapters/kiro-retry.ts` passes the routed provider executor to every physical send, including reset, throttle, canonical alternate-host, and completion-fallback attempts. A canonical HTTP 502/503/504 before output permits one alternate-host send from the same request budget; caller abort does not rotate.
A reset-triggered rebuild may retarget the request to another region's canonical host mid-flight; that admission is marked `rebasedTarget` and does not consume or require an unused transition/alternate-target allowance (the total-send and replay-safety checks still apply), and the alternate-host fallback resolves the legacy gateway from the current request URL so rebuilt credentials stay with their own region.

`src/lib/provider-egress.ts` resolves a provider route for one destination. The route is carried only
by transports that can preserve that request-local decision. An explicit HTTP(S) proxy is never sent
toward a destination that the process `NO_PROXY` or `no_proxy` exempts, because Bun's fetch and
WebSocket connect directly there: `providerEgressSendInit` refuses such a route against the destination
actually sent, before its dispatch receipt (and before `beforeDispatch` when no plugin rewrite or
dispatch override can still change the destination), `configuredOutboundFetch` refuses the send with
`ExplicitProxyExemptedError` as a backstop for every other caller (the Antigravity TLS profile
transport, reachable only through `providerFetch`, therefore never receives such a route), the Responses WebSocket upstream leaves such a turn to that HTTP path, and
the Microsoft 365 Copilot ChatHub dial refuses before creating its socket. `processNoProxyExempts`
matches at least as broadly as Bun: `bunNoProxyMatches` ports the `NO_PROXY` matcher of Bun 1.4.4
(comma and whitespace separators, subdomains, CIDR blocks, numeric ports, canonical addresses), unioned
with `noProxyMatches`, for either spelling. While a bypass list is set, an explicit-proxy request in `follow` mode is sent with `redirect: "manual"`
and a redirect answer is refused (`ExplicitProxyRedirectRefusedError`) instead of being followed, because
Bun would apply the bypass list to the next hop; callers that handle redirects pass `manual` themselves. tests/lib/explicit-proxy-no-proxy.test.ts checks the route on real loopback sockets.

| Request path | Per-provider route | Current contract |
| --- | --- | --- |
| Main routed inference through `providerFetch` in `src/server/responses/provider-fetch.ts` | Honoured | Applied at the physical send in `sendWithConnectionPolicy`, so a request rebuilt against a different destination or a reselected provider transport resolves its route against the destination actually used. The built-in executor passes direct, HTTP(S)-proxy, and SOCKS5(H)-proxy choices through `configuredOutboundFetch` in `src/lib/proxy-env.ts`; an inherited route leaves the global decision unchanged. Native Chat in `src/server/chat-native.ts` and the Responses transport in `src/server/responses/request-transport.ts` bind their own sends. |
| Codex pool inference and native compact for an account with `codexAccounts[].egress` | Honoured | `providerFetch`'s `account` option (`codexAccountEgressRoute` over the current Codex auth context in `src/server/responses/passthrough-dispatch.ts`, `src/server/responses/compact.ts`, and the alternate-account retry in `src/server/responses/core-codex-account.ts`) is read at each physical send, so a request moved to another pool account takes that account's route. tests/lib/provider-egress-account.test.ts covers two accounts and a moved request on real loopback proxies; tests/responses/codex-pool-account-egress-compact.test.ts covers a compact moved by a 429 with a fake transport. |
| Codex pool token refresh, usage probes (initial and 401 replay), model discovery, reset-credit inspect/consume, warmups (token guardian, quota auto-refresh, deferred validation), and the login usage read and warmup | Honoured | `codexAccountFetch` in `src/codex/account-egress-runtime.ts` resolves the account's route over the `openai` provider's at each send, against the config the server binds for its background lifecycle (`src/server/background-lifecycle.ts`, detached on final release) or, without a binding for the current home, the loaded file. It refuses when that config is missing or could not be read, or a stored credential has no row (removed, even if cleanup failed, or orphaned); only a new login, whose row does not exist yet, takes the provider's route, and a direct caller's own bearer keeps the process-wide route. Each background-lifecycle owner carries its config, so a release restores the surviving owner's routes. Sends go through `configuredOutboundFetch`, so the explicit-proxy guards apply. tests/lib/provider-egress-account-calls.test.ts and tests/codex-integration/codex-account-egress-background.test.ts assert the route each call receives with a fake transport, plus the refusals; no real proxy is exercised for these vendor endpoints. |
| Every caller of `providerOutboundGet` or `providerOutboundPost` in `src/lib/provider-outbound.ts` | Honoured | This includes provider discovery and model-catalog gathering in `src/codex/catalog/provider-models.ts`, management provider tests in `src/server/management/provider-routes.ts`, and the Ollama show probe in `src/providers/ollama-show.ts`. An optional caller authorization predicate is rechecked after DNS and immediately before each physical send, including injected executors and proxy fallback. |
| API-key quota probes in `src/providers/quota/vendor-probes-key.ts` | Honoured | Each probe receives its provider config and sends through `configuredOutboundFetch` with the resolved route, so a quota reading and the inference it describes leave by the same exit. |
| OAuth token exchange and refresh under `src/oauth/` | Not honoured | These reach fixed vendor endpoints from modules that hold no provider config, so no provider route is in scope at the call site. A provider pinned to its own proxy or to direct still refreshes credentials by the process-wide route. |
| OAuth-backed quota probes in `src/providers/quota/vendor-probes-oauth.ts`, `src/providers/quota/cursor.ts` and `src/providers/quota/devin.ts` | Not honoured | `fetchXaiQuota`, `fetchAnthropicQuota`, `fetchCursorQuota`, `fetchDevinQuota` and their neighbours receive a provider name and a token rather than a provider config. |
| API-key validation probes in `src/oauth/key-providers.ts` | Not honoured | `validateApiKey` receives a `KeyLoginProvider` derived preset, which carries no egress fields, and its caller builds the real provider record afterwards. |
| Responses WebSocket upstream in `src/server/responses/ws-upstream.ts` | Not directly | The WebSocket dial selects its proxy from the process environment. An explicit provider route therefore serves that provider's turns over HTTP/SSE instead and emits one warning per provider per process. |
| Caller-supplied `provider.fetch` executor | Not honoured | The caller owns that executor's transport. An explicit provider route is refused instead of being ignored. When the Antigravity TLS profile is enabled on the same provider, the profile owns the physical send and the caller-supplied executor is not used. |
| Opt-in Antigravity TLS profile in `src/lib/provider-tls-profile.ts` (`providers.google-antigravity.tlsProfile`) | Honoured or refused | Selected inside `providerFetch` only for the canonical Antigravity OAuth provider and destination, and marked egress-transparent. A decided HTTP(S) or SOCKS5(H) route is passed to the native `wreq-js` transport; an inherited route is resolved from the environment. The native transport reads proxy variables itself and has no per-request direct switch, so a direct route (`"direct"`, `noProxy`, or a global `NO_PROXY` match) is refused while any outbound proxy variable is set. |
| Cursor's default HTTP/2 transport in `src/adapters/cursor/live-transport.ts` | Not honoured | The native HTTP/2 dial does not consume the provider route. |
| Coding-agent subprocess providers in `src/adapters/coding-agent/turn.ts` | Not honoured | Their scoped child environment omits proxy variables, so a provider route is not projected into the subprocess. |
| Compatibility Lab pinned sender in `src/lib/lab-live-pinned-sender.ts` | Not honoured | The sender uses the approved pinned address and does not resolve a provider route. |

The following authenticated data-plane endpoints do not resolve a provider route because they do
not route a model through the router: `/v1/images/generations`, `/v1/images/edits`,
`/v1/audio/transcriptions` and `/v1/audio/transcriptions/stream`, `/v1/live`,
`/v1/realtime/calls`, the standalone realtime WebSocket routes, and the non-account-qualified
branch of `/v1/alpha/search`. Their dispatch remains with the endpoint owners in
`src/server/index/serve-options.ts`. One model is an exception: `gemini-transcribe-1` on
`/v1/audio/transcriptions` uses a Google provider's key, so `src/server/audio-gemini.ts` applies that
provider's route and refuses the request when the route is unusable.

## Provider diagnostic outbound safety

Google tool-schema loss diagnostics follow the same outbound boundary. The compiler retains only
an endpoint class, closed category counts, and bounded flags; provider debug controls emission,
and the diagnostic adds no field or byte to the upstream request.

Provider connection tests and live model discovery share the GET-only provider outbound wrapper.
Direct HTTP(S) resolves once and pins the validated address; HTTPS preserves the original Host/SNI
and always verifies certificates. HTTP(S)-proxy requests stay on Bun fetch; configured SOCKS5
requests use the explicit tunnel fetch. Both retain NO_PROXY semantics. The wrapper classifies successful local DNS answers, but
only a typed DNS-resolution failure degrades to proxy resolution; every literal, metadata, and
resolved-address policy error still rejects. Proxy mode logs once that the proxy-selected peer
cannot be pinned. Private destinations additionally require allowPrivateNetwork plus NO_PROXY.
`providerOutboundPost` refuses every non-HTTPS URL before any executor or DNS work. The one exception
is the caller opt-in `allowLocalCleartextPost`, used by the self-hosted JEV decision client in
`src/combos/jev-service-exchange.ts`, the provider completion probe and the video clients in
`src/images/xai-video-client.ts` and `src/images/openai-video-client.ts`: it admits `http:` solely when the row sets
`allowPrivateNetwork: true` itself (a registry default does not count) and the host is exactly
`localhost` or an address literal in the narrow `localCleartextAddressAllowed` set (127/8, ::1,
::ffff:127.0.0.0/104, 10/8, 172.16/12, 192.168/16, fc00::/7). Every resolved answer must stay in
that set, any applicable proxy (including the DNS-failure proxy degradation) is refused, and an
injected executor must receive an address literal. Every other destination keeps the HTTPS-only gate.
A GET obeys the same rules only when its caller passes `cleartextPolicy: "credentialed"`, which the
video clients do because their poll and content GETs carry the submit POST's bearer key; discovery GETs do not
pass it and still admit `http:`.

Every request through this wrapper is proxy-originated, so it fills a default
`User-Agent: opencodex` when the request headers name no User-Agent of their own; registry
static headers, provider `headers` values, and vendor-specific client fingerprints keep their
value and are never given a second User-Agent. The value survives, not its spelling: the pinned
and SOCKS transports rebuild the header set through `new Headers()`, which lowercases every name.
Inference traffic never uses this wrapper, so client fingerprints on proxied traffic are
unaffected (#5104).

Two fake-IP DNS accommodations exist, both for resolved answers only (a literal address in the URL
still rejects). The IANA benchmark range (198.18/15 and its IPv4-mapped IPv6 spellings) is admitted
whenever any outbound proxy applies to the host, because the range itself marks the answer synthetic.
Mihomo's default IPv6 fake-IP range (fdfe:dcba:9876::/48) is ULA and carries no such mark, so it is
admitted for fixed canonical destinations under the transparent TUN exception, or when the proxy variable that matches the URL scheme is set (HTTPS_PROXY for https:,
HTTP_PROXY for http:; a SOCKS5 ALL_PROXY takes precedence through the configured wrapper), the host is
not in NO_PROXY, and the request is then bound to that same proxy through the explicit `proxy` option
rather than environment inference. Both gates live in the outbound wrapper, not in classification:
`classifyIpv6` and config-time validation (`providerDestinationResolvedError`) never admit the
ULA, so provider save-time checks are unaffected (#3462).

Both paths reject redirects and expose only credential-stripped final-address guidance. The shared
SOCKS5 fetch also carries ordinary request bodies and response streams, while redirect decisions
remain with their request owners.
Caller-owned `provider.fetch` executors are also deferred: they receive literal/config checks and
redirect blocking, but cannot inherit DNS classification or peer pinning without a verified-peer
executor contract. Main-request migration must not treat that branch as fixed-transport equivalent.

Crusoe model discovery is one fixed canonical destination on this path. It sends a Bearer key only
to `https://api.inference.crusoecloud.com/v1/models`, rejects redirects, and applies the registry's
256 KiB response and 256-row ceilings before catalog admission. A same-named custom destination
does not inherit this policy.

Usage consumers preserve positive incomplete-history metadata as specified in [usage accounting](../dashboard-and-usage.md#usage-accounting); readable totals are not represented as a complete ledger. Upstream API-key usage follows the [physical-attempt account attribution contract](../dashboard-and-usage.md#upstream-key-account-attribution), independently of subscription quota observations.

Connected CLI usage follows the [client-scoped hub usage contract](../dashboard-and-usage.md#usage-accounting); local management and account data remain separate.

The shared atomic replacement publisher also identifies explicit Remote Workspace file writes as `remote-workspace`; its isolated owner and support limits are documented in [Remote Workspace](../remote-workspace.md).

Remote Workspace uses a separate, explicitly enabled server surface with structural WebSocket callbacks and awaited per-server cleanup; [its contract](../remote-workspace.md) owns that integration.

Listener startup diagnostics follow [the runtime lifecycle contract](../runtime.md#lifecycle); malformed optional listener blocks follow [config loading](../config.md#config-surface).
Chat helper admission in `src/server/responses/core.ts` follows the
[deferred stored-main contract](../providers/openai-tiers.md): only a needed Direct OpenAI helper
claims stored main, after terminal vision, routed vision and search exclusions.

Quota publication distinguishes display reports from explicitly supplied inference projections; a credential-bound cache read validates the current destination and key. See [scoped provider quota](../runtime.md#scoped-provider-quota-for-combo-selection).

The management quota DTO keeps Combo editing aligned with scoped inference evidence;
see [Combo editor routing quota](../dashboard-and-usage.md#combo-editor-routing-quota).

Codex pool settings and their consumers follow the [reset-first ordering contract](../providers/openai-accounts.md#reset-first-account-ordering), including independent-quota fallback and preserved affinity.

Canonical Spark Lite metadata follows the final serialized model and surviving nonempty Lite tool catalog; see [Responses transport](../transports/responses.md).

Optional Codex transport-hint suppression is scoped to canonical Responses client output;
its defaults and exclusions are owned by [Responses transport](../transports/responses.md).

CCA Gemini summary provenance and request opt-in are specified in [Google provider](../providers/google.md); raw Responses content retains its wire channel.

Claude replay carries [Go conversation affinity](../data-planes/inbound-compat.md#claude-affinity-at-final-go-dispatch)
privately to final dispatch; preliminary route selection does not inject Go-only headers.
Devin CLI credential path composition in `src/oauth/devin/cli-import.ts` follows the selected platform: Windows uses Win32 APPDATA paths, other platforms use POSIX XDG-data paths. The explicit absolute override remains verbatim; credential parsing and login behavior are unchanged.

Native Chat applies qualifying effort ceilings independently of model pins; pin selection precedes the cap and only pins or cap rewrites enter wire mapping. The [catalog effort contract](../catalog.md#ultra-reasoning-level) records the V1/compaction exemptions and caller-preservation boundary.
Pool quota producers and account commands follow the [bounded raw-observation contract](../providers/openai-accounts.md#bounded-pool-quota-observations), separate from the latest display snapshot and capacity estimates.

## Account quota failure diagnostics

For xAI OAuth, both billing endpoints can return the [Legacy privacy mode 403](../providers/xai-grok.md#legacy-privacy-mode-403).
The probe emits fixed service-log guidance and invalidates its last-good quota evidence when the
marker matches. Its diagnostic carries no credential-health or routing authority.

`src/providers/quota/antigravity.ts` requests the quota summary with the Antigravity CLI User-Agent, because Cloud Code Assist includes the Gemini 4 Argon group only for the CLI client family; under the IDE fingerprint the same account reports only the Gemini and Claude groups. It retries a quota-summary 403 once with `User-Agent: antigravity/1.0`, releasing the first response body and preserving the bearer, project and pinned accounting endpoint. A 401 is not retried; redirects remain blocked, and a repeated 403 remains unavailable with `access_denied`. Other retry failures retain the models fallback, whose User-Agent remains the IDE fingerprint, as does non-Argon inference.

Antigravity account quota probes expose only a closed `quotaFailure` category when the read is unavailable. Typed transport failures, rejected destinations, redirects, denied access, rate limits and unusable bodies are distinguished; successful fallback clears the earlier failure. The last attempted endpoint determines the diagnosis. When the credential side throws before the probe (missing account, failed refresh, no project) the category is `account_unavailable`, or `timeout` when that failure was a request deadline. A 401/403 category does not change account health, entitlement or routing eligibility.

`src/providers/quota.ts` binds diagnoses to the probed credential/project and rechecks before cache reads and API projection. Reauthentication invalidates an old diagnosis independently of last-good quota bars. Private digests, callbacks and upstream error values are not serialized. The CLI and current/all-account dashboard views consume the same closed code; unknown codes and local management-read failures retain generic unavailable text. Codes are transient, never persisted quota evidence. Authenticated TUN field acceptance remains separate from deterministic transport coverage.

Live sideband admission and its bounded upstream handshake follow the [runtime contract](../runtime.md#live-sideband-handshake); the ordinary Responses WebSocket exchange remains separate.

Translated Chat request construction uses the [inline-image budget](streaming-health.md#translated-chat-inline-image-budget); the shared normalizer counts retained bytes even when a wire-specific drop callback keeps the image attached, rejects inputs above the safe decoded-pixel ceiling, caps native decode work process-wide, and stops queued work when the request is cancelled.

The [explicit model-capability contract](../config.md#explicit-per-model-capability-declarations) preserves operator declarations through provider storage and catalog capture; it does not infer upstream capability or change this surface's routing behavior.

Provider-scoped approval reviewer settings are projected by the [catalog owner](../catalog.md#provider-scoped-approval-reviewer); this surface retains its existing routing, transport and account-selection behavior.

Renamed fixed-key providers receive [missing reasoning metadata](../catalog.md#renamed-destination-reasoning-metadata) during derivation; explicit per-model entries and provider defaults retain precedence.

Translated audio/file admission follows the [final-adapter input contract](../adapters/registry.md#untranslated-input-media); native raw passthrough remains separate.
Canonical Responses identity sanitation and narrowly scoped pre-output combo recovery follow [request-local target compatibility](../runtime.md#request-local-target-compatibility); other adapter contracts remain unchanged.

Shared response-log retention and native SSE inspection pacing follow the [bounded inspection contract](byte-accounting.md#response-log-inspection); other subsystem behavior remains unchanged.

Native steering retains fixed phase deadlines and reconciled replay output; see the [steering stability contract](../transports/streaming-health.md#steering-deadlines-and-replay-completeness).

Native steering generation overrides, explicit public-API eligibility and the consent-gated wire probe follow the [shared control contract](streaming-health.md#steering-settings-public-api-and-diagnostic-probe); this owner does not change routing or execute diagnostic tools.

Startup provider-id migration preserves the account binding between configuration and OAuth credentials; see the [runtime contract](../runtime.md).

Unicode pattern normalization uses [copy-on-write traversal](byte-accounting.md#unicode-pattern-normalization) while preserving the existing schema and wire semantics.

## Model-family-aware OAuth headroom

`src/oauth/account-quota-rank.ts` ranks Antigravity custom windows for the requested
Gemini or Claude family, including GPT-OSS in the Claude family. An unknown model
retains all-window ranking; absent matching evidence retains the existing unranked behavior.
Windows carrying `modelId` (exact model rows and the Argon summary pool) are excluded
from headroom and from reset-time selection, including family-less requests.
`src/server/responses/request-transport.ts` passes the routed model at initial selection.
The passthrough, adapter, continuation, sidecar and run-turn execution owners pass
the same routed model during account rotation, without bypassing their send-budget
admission or account-snapshot pairing. The forwarding contract is covered in
tests/oauth/oauth-account-quota-rank.test.ts; the core facade remains orchestration-only.

Generic OAuth pools accept `reset-first` under `pool.kernel` (`activeGenericStrategy` in
`src/oauth/generic-account-failover.ts`). `rankAccountsByResetFirst` orders non-exhausted
accounts by the soonest future reset of the requested family's weekly window, falling back to
the 5-hour window, then by headroom; exhausted accounts go last. A passive provider with
evidence for only part of the ring keeps headroom order. The first-attempt pick uses the same
eligible set as round-robin, including per-account model listings, and needs headroom evidence.
Kiro passes account-bound quota evidence through both selection paths, preserving headroom
ordering and explicit exhaustion when reset times are unknown. The Anthropic kind refuses
the strategy. Coverage: tests/oauth/oauth-account-quota-rank.test.ts
and tests/server/account-pool-management-api.test.ts.

## SOCKS5 dispatch boundary

`src/lib/socks5-handshake.ts` shares RFC1928/RFC1929 framing between the fetch tunnel and
native desktop raw TLS dial. Credential decoding is bounded and failures retain the fetch
transport's public `Socks5FetchError` contract. This extraction reuses lcxhh521's PR5947 work.

HTTPS tunnels in `src/lib/socks5-fetch.ts` give the TLS handshake its own absolute
30-second deadline after SOCKS CONNECT. Successful TLS clears that deadline before
the response timer takes over; timeout, caller cancellation, error and premature
close release the owned socket and listeners. Certificate verification stays enabled.
After the handshake, a positive fetch `timeout` sets the tunnel's response idle timer in
milliseconds. Otherwise the existing 200-second response idle limit applies.
tests/lib/socks5-tls-lifecycle.test.ts exercises stalled and interrupted handshakes.

`src/config/proxy-env.ts` activates configured SOCKS5 through `src/lib/proxy-env.ts`;
the compatibility config facade does not own a second activation path.
The library captures `startupOutboundProxyConfigured` at module evaluation, before config
mutates proxy environment keys. Anthropic token-host DNS failure proves an unsent request
only when both this immutable startup snapshot and the current environment are proxy-free.
`src/server/responses/provider-fetch.ts` routes the built-in HTTP executor through
configured outbound fetch, preserving physical-send admission and dispatch override.
Native WebSocket selection stays on HTTP SSE while SOCKS5 is configured.
Proxy-selected discovery peers remain unpinnable, and private destinations still
require explicit private-network permission plus NO_PROXY before direct transport.

The tunnel reader keeps incomplete framing separate from queued socket bytes,
waits for new input, and caps headers even when the terminating delimiter arrives
in the same chunk. Cancellation removes the exact queued waiter; socket errors
remain errors on later reads rather than turning into clean EOF. Buffered body
reads pause the socket at the local high-water mark, and an upload failure is observed
by the caller rather than lost behind the answer. tests/lib/socks5-fetch.test.ts covers
fragmented framing, header limits and explicit-route snapshot preservation.
Explicit `http2` / `h2` pins reject before network I/O: this HTTP/1.1 tunnel cannot
honor them and must not silently downgrade the provider contract.

Response payload is delivered as bytes arrive, in raw slices of at most 64 KiB, rather than
waiting to fill a slice or an entire declared HTTP chunk. The next pull validates a completed
chunk's trailing CRLF before reading another chunk; premature EOF and malformed framing still
error the body. Fixed-length completion releases the socket as soon as the declared bytes are
queued, without requiring an extra consumer pull. Terminal reader cleanup discards unread bytes;
only the successful SOCKS handshake preserves bytes for the next socket owner. Disposal marks
the reader terminal before rejecting waiters, so an already-queued framing continuation cannot
register a new waiter or abort listener after socket listeners are detached. Owned handshake
and response timeout callbacks are removed at their phase/terminal boundaries; disabling the
clock or destroying the socket does not release those callbacks. Unrelated timeout observers
are preserved. tests/lib/socks5-reader-lifecycle.test.ts and
tests/lib/socks5-timeout-cleanup.test.ts bind these cleanup contracts. Payload reads
use existing byte views instead of accumulating an exact-length copy. Coding limits,
certificate verification, proxy selection and upload ownership are unchanged.
tests/lib/socks5-tls-lifecycle.test.ts also covers partial payloads, compressed SSE, delayed
framing, truncation, cancellation and connection release.

The upload and the answer are read together. One reader consumes the socket for the whole
exchange, starting before the request body is finished, because a peer may answer a request it
has not finished receiving and a caller's body stream may stall. Each body read and drain wait
races the caller's abort and that pending answer, so an abort settles the fetch with its own
reason rather than leaving a read the transport does not own, an early final response ends the
upload without writing a terminating chunk into a finished conversation, and a socket failure
during a stalled read surfaces as the failure instead of a promise that never settles. The
request body is cancelled without being awaited, since a caller's cancel algorithm may itself
never settle. Chunked uploads skip zero-length stream chunks so only explicit stream completion
emits the terminating `0\r\n\r\n` chunk. tests/lib/socks5-upload-lifecycle.test.ts covers these
upload outcomes.

Content-coding is this transport's own obligation. `fetch` decodes a coded body below the
Response constructor; this tunnel assembles the body from a socket, so a response wrapped with
its upstream headers hands the coded bytes to whatever parses them. The request therefore asks
for `identity` unless the caller chose an `accept-encoding` itself, a `gzip` or `deflate`
response is decoded and stops advertising the coding and the coded length, and any other coding
is refused by name rather than surfaced as bytes no caller can read. Buffered decoded SOCKS5
bodies stop at 32 MiB; event streams may continue beyond that while decoded bytes stay within
the greater of 32 MiB or 128 times the coded bytes consumed, so highly compressed bombs stop.

## Internal response media types

`src/lib/http-response-semantics.ts` compares the exact Content-Type type/subtype
case-insensitively, ignoring surrounding whitespace and semicolon parameters. The internal JEV
decision invoker, routed compact collector, compaction recovery, shared combo preflight, and native
Responses delivery use this rule to select SSE decoding. `Text/Event-Stream; charset=UTF-8` selects the event-stream path; a different
subtype or a parameter that merely mentions `text/event-stream` does not. Response headers and
body bytes retain their original values. The JEV, reasoning-retention routing, and compaction
recovery suites cover the resulting decision, opaque compact output, and recovery dispatch. The combo
preflight leaves explicit non-SSE types unread; its caller-controlled missing-type fallback remains available.
Native delivery also matches JSON exactly before bounded decoding; unrelated types retain the raw relay.
Its canonical missing-type SSE fallback and plaintext V2 typed-event classification retain their own
admission rules. The buffered required-tool guard inspects only exact JSON media types. Native delivery,
missing-type fallback, plaintext classification and required-tool body ownership are covered by
tests/responses/passthrough-media-type.test.ts.

## Raw transport null-body statuses

`src/lib/http-response-semantics.ts` holds the null-body status set both raw outbound transports
have to honor. `fetch` applies it below the Response constructor; `src/lib/pinned-http.ts` and
`src/lib/socks5-fetch.ts` build a Response from a socket, so each one applied the rule on its own
and the two disagreed — the SOCKS helper excluded 204 and the pinned helper excluded nothing.
204, 205 and 304 resolve with a null body and release the connection instead of waiting for a
peer that is entitled to keep it alive, and their representation headers are preserved as they
arrived rather than decoded or refused, because there are no coded bytes to act on.
tests/lib/transport-null-body.test.ts covers both transports against a keep-alive peer.

## Raw transport content coding

Content coding is each raw transport's own obligation, and the pinned direct helper now carries
the same one the tunnel does. Provider outbound picks between these two routes, so decoding on
only one of them made the same gzip JSON readable or unreadable depending on operator egress
configuration. Both ask for `identity` unless the caller chose an `accept-encoding` itself,
decode `gzip` and `deflate`, drop the coding and the coded length once the bytes no longer match
them, and refuse any other coding by name instead of surfacing bytes no caller can parse. Only
the coding the response actually carries decides this; a preference list that mentions an
alternative this code cannot undo is not a refusal.

The pinned helper's `maxBytes` binds both sides of that decode: the bytes that arrive on the
socket keep their existing meaning, and the decoded bytes are bounded by the same ceiling, so a
small coded response cannot expand past the limit a caller set to bound what it holds. A decoder
failure surfaces as a named `PinnedHttpError`. Connection teardown belongs to the responses that
end early — a decode failure, an exceeded ceiling, a cancelled read; a response that completed
is left to the HTTP agent, which may pool or destroy it.
tests/lib/pinned-http-content-coding.test.ts covers both routes on the same payload.
Only the Antigravity per-account probe opts in to 4xx and 5xx bodies on the pinned route.
Its 8 KiB limit applies to both wire and decoded bytes. Redirects and other callers'
non-success responses keep their status and headers without a body.
Pinned identity and decoded response delivery follow the
[stream-buffer accounting contract](byte-accounting.md#stream-buffer-accounting), including
socket backpressure and inactivity timing while the local reader is paused.

Dashboard Fast-row persistence and client refresh follow the [Fast selector rows setting contract](../gui-and-management-api.md#fast-selector-rows-setting).

The [compaction routing override](responses-failover.md#compaction-routing-overrides) selects a target before the existing native compact or routed Responses transport is resolved.

First-party managed native Messages retain the [serving UUID and observed CLI identity contract](../data-planes/protocol-paths.md#managed-native-messages). Identity headers do not authorize credentials or extend their destination scope.

Qoder `runTurn` requests use the existing API-key pool only for pre-output failures explicitly
permitted by Qoder's private classifier and safe to replay. CodeBuddy does not gain this recovery;
self-authenticated Claude CLI does not authorize API-key recovery through `runTurn` either.
Sharing the runner, parser or token injection is not recovery permission. Eligibility, attempt
binding, streaming bounds and safe replay follow
[runTurn API-key recovery](responses-failover.md#runturn-api-key-recovery).

## Native desktop proxy egress

`src/lib/desktop-proxy-route.ts` binds desktop HTTP fetch and raw upgraded sockets to the
same explicit proxy decision. NO_PROXY may choose direct; otherwise HTTPS_PROXY or a
selected SOCKS5 ALL_PROXY is carried explicitly. With no HTTPS_PROXY, the desktop relay also
binds HTTP(S) ALL_PROXY explicitly to its supported CONNECT transport. An invalid HTTPS_PROXY
never falls through to ALL_PROXY. Present but unsupported proxy configuration
refuses. A failed selected route never retries directly. Identity verification uses this same
HTTP path, while provider inference retains its separate existing provider-egress policy.

`src/lib/desktop-upstream-tunnel.ts` dials fixed chatgpt.com TLS through HTTP/HTTPS CONNECT
or authenticated SOCKS5. Its selected-proxy branch delegates handshake framing to
`src/lib/opaque-proxy-tunnel.ts` with one explicit route;
its direct branch and final target TLS handshake remain locally owned. It bounds
the whole connection setup, rejects proxy EOF, abort and
oversized handshake heads, and verifies both proxy and upstream certificate identities.
Only the proxy handshake carries proxy credentials. The raw upgraded socket remains opaque;
the relay does not decode WebSocket payloads. After CONNECT the paused outer stream resumes
before TLS-over-TLS negotiation. Test fixture CA trust is confined to child processes or
injected test socket options, never the user's OS trust store.
tests/lib/optional-desktop-upstream.test.ts exercises the production dialer; tests/clients/desktop-compatibility-relay.test.ts
preserves the real relay’s fixed-target and opaque upgrade contracts. The managed PAC launch uses the
[verified Windows package identity](../clients/codex-desktop.md#optional-compatibility-runtime).

## Single-route opaque proxy transport

`src/lib/opaque-proxy-tunnel.ts` establishes one HTTP/HTTPS CONNECT or SOCKS5/SOCKS5h
route selected by `src/lib/desktop-upstream-tunnel.ts`. It returns a paused socket;
the caller owns target selection and TLS, cancellation after establishment,
backpressure, half-close and final destruction. The dialer has no proxy discovery,
alternate-route list, direct fallback, listener, route version or session manager.
The existing relay retains connection lifecycle ownership.

The handshake is bounded by a timeout and optional caller signal. Proxy credentials
are request-local and excluded from diagnostics. HTTPS proxy identity is verified
against its configured host. HTTP Basic usernames with colons and malformed CONNECT
response headers are rejected. Header size remains bounded even when a delimiter
and early target bytes arrive together; remaining bytes are handed to the caller.
HTTP/HTTPS CONNECT borrows the first response fragment. Additional fragments grow
owned header storage geometrically, capped at `maxHeaderBytes`, so accumulated
prefixes are copied only when storage grows. Delimiter scans examine initialized
bytes from the new suffix plus the split-delimiter overlap. Coalesced target bytes
inside and beyond the header buffer are restored in wire order before handoff.
A complete first-fragment header needs no accumulation copy.

`src/lib/socks5-handshake.ts` owns RFC 1928/1929 framing. Both SOCKS spellings use its
remote-DNS behavior and existing zero-to-255-byte credential-field limits, including
colon usernames. Bounded reads preserve coalesced opaque bytes after CONNECT.
There is no retry or replay before or after establishment. The caller retains the
fixed target, explicit DIRECT selection and whole-connection deadline described above.
tests/lib/opaque-proxy-tunnel.test.ts and
tests/lib/opaque-proxy-tunnel-protocol.test.ts cover framing, TLS, authentication,
timeout, cancellation and half-close; tests/lib/optional-desktop-upstream.test.ts
checks all four proxy schemes close cleanly when the production consumer sees EOF.

Generic OAuth conversation ownership and request-local selection receipts follow [generic OAuth affinity](../providers/generic-account-pool.md#conversation-affinity).

## Microsoft 365 Copilot

`src/adapters/m365-copilot/transport.ts` connects to the fixed Microsoft ChatHub WebSocket endpoint using account-bound conversation IDs and temporary-chat memory settings. It participates in the existing physical-send and translator-budget boundaries. `src/server/responses/provider-fetch.ts` binds native socket-route authority only to built-in request executors without custom fetch, TLS replacement or dispatch overrides; opaque incoming executors are refused before uploads or dialing under [the provider contract](../providers/m365-copilot.md). Browser capture is login-only; no standalone HTTP relay is involved.
