# Responses Transport

WebSocket `generate:false` completes locally with an empty response ID and no upstream turn or request-log row. An empty continuation ID does not go upstream; unknown or differently owned IDs retain the ordinary replay-ownership refusal. A `response.cancel` frame aborts the current turn (which disposes its upstream exchange), releases admission and records a client cancellation; a later create may use the same socket. Optional upload reduction follows [its contract](upload-reduction.md). Canonical HTTP and WebSocket sends share the [account installation identity contract](../providers/codex-installation-identity.md). The adapter serializes the isolated metadata before WS preparation; Direct and native main retain caller values. Automatic Pool rotation after a proven pre-output refusal admits up to four eligible accounts within 30 seconds and within shared send and spend ceilings.
WorkBuddy AI carries account-bound identity through initial dispatch and renewal under the [WorkBuddy contract](../providers/workbuddy.md).
The shared WebSocket contracts define support and defaults for [native result continuations and function-result injection](streaming-health.md#experimental-native-function-result-injection) and [native mid-turn steering](streaming-health.md#experimental-native-mid-turn-steering).

Canonical ChatGPT forwarding, experimental official API-key forwarding, alias restoration and bounded content-type probing follow the [plaintext V2 contract](../subagents.md#plaintext-v2-agent-messages). The [structural turn replay membership contract](response-turn-membership.md) owns optional authenticated pre-parser ordering; ordinary input remains unchanged. Management provider-validation calls use the [initialization-independent relative send-path validation](../config.md#provider-relative-send-paths) before persistence. Cursor's localized native-shell names follow the [routing-commentary guard contract](../providers/cursor.md#cursor-native-exec).

When `v2-plaintext` mode or `plaintextV2AgentMessages` is enabled, local `previous_response_id` retention uses `src/responses/state/replay-owner.ts` to bind the admitted caller principal and the request's own `thread-id`; parent headers grant no ownership. Both direct and combo ingress use `src/server/responses/replay-owner.ts` to select the credential-first owner and live socket scope before spill reads or dispatch. In strict plaintext replay, an absent local ID or an unreadable snapshot returns `previous_response_not_found` before every provider path, including custom Responses gateways and combos with image input enabled; upstream credentials cannot substitute for missing local ownership. Legacy undefined-owner callers retain their existing upstream continuation behavior. Missing principals/own threads cannot record or replay durable local state (the bounded connection scope below is the single exception), and legacy unbound entries cannot authorize strict replay. Default v1 retains the legacy parent-thread scope for unbound entries; bound entries remain inaccessible after disabling plaintext. The binding survives snapshot and spill serialization, whose metadata must agree on materialization. A keyed completion may replace a colliding scoped resident, including an expired one. Scoped rows cannot displace keyed state, and one keyed owner cannot replace another keyed owner's entry. Admission principals are process-local, so a process restart requires full client replay of bound entries. `src/responses/state/replay-input.ts` owns the unchanged overlap/deduplication algorithm. tests/server/response-replay-ownership.test.ts and tests/responses/responses-replay-owner-storage.test.ts cover caller/thread separation, positive replay, collisions and storage reload. Combo history and provider-state lookup retain the exact opaque response ID checked by admission; tests/server/response-replay-combo-identity.test.ts covers distinct whitespace-bearing IDs sharing a provider account. Requests that prepared plaintext require a valid owner before response state is retained. The mode decision is shared across the logical request, including combo attempts and compaction retries.
For a `/v1/responses` WebSocket upgrade admitted on the loopback data plane with no resolvable context principal, `src/server/index/serve-options.ts` mints a connection replay scope (`src/responses/state/connection-scope.ts`) bound to that socket and its handshake `thread-id`; `src/server/index/websocket-handler.ts` releases it when the socket closes, and `src/server/ws-bridge.ts` carries it through `WsData` into each frame's response options. The handle is WeakMap-branded and runtime-issued: cast literals hold no issuance record; foreign sockets or threads and expired/released scopes cannot authorize this connection's replay. Request preparation consults it only when no credential-derived replay owner exists, so keyed callers keep the durable principal path and the scope is never promoted into a data-plane credential, native-history principal, or notes authority. Entries the scope owns are memory-only: excluded from snapshots, spill queues, tombstones and shutdown serialization, capped at 64 retained entries per socket and discarded at close or by the expiry sweep 24 hours after the handshake. Scoped replay admits nonempty response IDs up to 4,096 UTF-8 bytes. General response-store eviction also prefers scoped residents, and removing a scoped entry releases its slot in the scope index. The minted owner key stays in-process and never reaches the upstream or the client. HTTP ingress, another socket, a replay after close, and cross-scope response ids all keep the explicit `previous_response_not_found` refusal; a fresh task on a new connection is unaffected. tests/responses/responses-connection-replay-scope.test.ts, tests/server/response-replay-connection-scope.test.ts and tests/server/response-replay-connection-scope-ws.test.ts cover minting and forgery, same-socket replay including routed and combo turns, every refusal boundary, late writes, caps, no-spill paths, and keyed precedence.
WebSocket upgrades retain a content-free loopback replay principal only when filtering local credential headers would lose or change it. Each turn revalidates that principal against current environment/configured keys and unexpired pending rotations; a revoked retained principal cannot fall back to another handshake bearer. Bearer identity that survives filtering keeps its existing per-turn resolution. Raw local keys, the forwarding allowlist, data-plane admission and model scope are unchanged. tests/responses/ws-capacity-reclamation.test.ts covers real ingress ownership, revocation and key non-disclosure; tests/server/data-plane-admission-identity.test.ts covers current-key membership.
State entry shapes live in `src/responses/state/entry-types.ts`. `state.ts` re-exports those types. Cold scoped admission stages decoded durable rows in `src/responses/state/snapshot-codec.ts`. It applies the normal load's TTL cutoff before checking ID collisions and charging the entry and byte budgets. It plans the socket's oldest-slot eviction first, then any shared scoped evictions. The store rechecks scope liveness after measurement and planning, immediately before publishing cold rows or applying evictions. Admission requires the candidate to fit the per-socket cap, shared count and byte caps, and process memory budget. A refusal leaves the cold store unhydrated and preserves existing replay entries. Only a bounded, payload-free summary of the snapshot fingerprint, row count, bytes, earliest expiry and last conflicting ID survives a declined cold write; repeated budget refusals do not decode the snapshot again. A file change or durable-row expiry invalidates that summary, and an admission that may succeed decodes fresh rows. Transient filesystem read failures remain distinct from confirmed absence or the existing ignored corrupt/non-regular snapshot cases: they do not mark the store loaded or run orphan cleanup, and later access retries the load. Snapshot decoding skips malformed spill stubs, including any digest that is not a 64-character lowercase hexadecimal string. Valid rows later in the file still load, and subsequent durable writes can replace the snapshot. tests/responses/responses-state-snapshot-stubs.test.ts covers both read and write recovery. Spill-queue intake cannot install scoped candidates; only the state owner validates, admits and indexes them for socket-close cleanup. Recovered bodies marked by `markBodyNonPersistable` remain completely unstored, including under a live connection scope. Only durable mutations advance the snapshot revision and schedule persistence, including pruning durable rows. Scoped admission, eviction and release leave an in-flight durable snapshot pass stable.

## Responses HTTP/SSE
For translated web-search sidecar turns, `src/web-search/synthetic-tool.ts` accepts both hosted search spellings while retaining the original declaration. `src/server/responses/sidecar-execution.ts` buffers the sidecar's terminal SSE into JSON for non-streaming Responses callers; streaming Responses and Chat/Messages ingress retain their existing stream delivery. tests/web-search/web-search-responses-delivery.test.ts covers both spellings and delivery modes.
See [local timeout policy and OpenCode export](timeouts.md). HTTP ingress applies the [caller header contract](../data-planes/inbound-compat.md#http-caller-conversation-identity) before admission and dispatch. Optional Codex memory selection enters `src/server/responses/request-prepare.ts` for HTTP and WebSocket frames, as specified in [memory phase routing](responses-failover.md#memory-phase-routing); an unset phase keeps its existing route and starts no background work. Responses request preparation stabilizes incoming `<skills_instructions>` under `skills.catalog_refresh`: `per_session` (default) reuses the first received catalog for a conversation; `per_turn` leaves the supplied catalog unchanged. Other instruction sections and user/tool content remain untouched. Requests without a reliable conversation identity bypass snapshots; shared prompt-cache cohorts are not conversation identities. Only a body with exactly one catalog block across its instructions and developer/system content takes part; two or more pass through unchanged. A known snapshot is substituted before parsing, but a new catalog is stored only when preparation reaches its success return, so a request rejected by parsing or admission pins nothing. Without a named principal, snapshots are shared by conversation id only on a server that requires no data-plane auth. Snapshots are process-local, expire after four idle hours, and use bounded LRU retention; oversized blocks bypass caching. The dashboard's `src/codex/prompt-layers.ts` and `src/codex/prompt-text-probe.ts` continue observing current files for previews and do not own session snapshots. Cache continuation diagnostics carry the authenticated admission principal out of band through Chat/Messages bridges under the [private diagnostic contract](../dashboard-and-usage.md#opt-in-aggregate-request-metrics), never from rewritten headers.
`/v1/responses` is the main Codex-facing endpoint. The server parses Responses input, routes to a
provider, lets the selected adapter speak the upstream protocol, then bridges adapter events back to
Responses-compatible streaming output. Every Responses serializer projects unreferenced hosted-search history when the final body declares no hosted search tool; with search declared, the canonical Codex ordinary serializer retains structural hosted history by default, and only selected-provider `projectResponsesLiteHostedSearchHistory === true` plus exact canonical `/responses` and explicit Lite intent enables model-independent projection under the [hosted-search history boundary](../providers-and-adapters.md#hosted-search-continuation-binding), shared by HTTP/SSE and WS. The routed provider name follows every adapter build, including retries and continuations; only `github-copilot` injects a configured `modelContextTiers` value as upstream `contextTier`, while unconfigured passthrough retains the caller field. For an opted-in key-auth provider, a hosted-search continuation stays bound to the API-key selection that served the first leg; the contract is the [hosted-search continuation binding](../providers-and-adapters.md#hosted-search-continuation-binding). The native passthrough undeclared-tool guard fails closed on the Responses inbound wire in SSE and buffered JSON before continuation state is stored. Chat and Anthropic inbounds defer to the caller's own registry except an explicit empty catalog; the [declared-tool contract](responses-wire-shapes.md#declared-tool-membership-by-inbound-wire) also covers managed native, translated, directly encoded, and final media output while preserving internal hosted operations. GitHub Copilot Auto admission rechecks the negotiated provider/model against the key scope captured at request admission (a key edited or removed mid-request cannot widen it) before route mutation or dispatch, on initial and renewal negotiation; denial returns the standard `model_not_allowed_for_key` 403 naming the caller's inbound selector without disclosing the destination. The web-search and image sidecars answer a denial during their credential rotation with that 403 instead of the original 429, and a combo child's denial keeps the same envelope. Local model-scope refusals are non-replayable. A denial during Copilot dispatch renewal propagates as an admission exception to the request boundary, never as a provider fetch response; account recovery and combo/policy fallback cannot continue after that denial. A committed continuation, including OAuth account rotation after a 429, emits the same refusal type in-stream without dispatching another inference; ordinary negotiation failures still preserve the original provider refusal.

The `openai-responses` adapter preserves caller `User-Agent` unless provider headers own it, in either auth mode.
Final route capability normalization removes rejected reasoning effort and toggle fields from the native passthrough body when those fields were parsed into options, before custom gateway-object serialization.
`forwardClientHeaders` additionally opts into `originator`, `x-client-request-id`, `x-codex-app-version`, `user-agent`, `x-codex-window-id`, `x-codex-installation-id`, `session-id`, `session_id`, or `thread-id`. The Codex identifiers are copied only when present and explicitly selected, including native compact fallback; no identifiers are generated and arbitrary `x-codex-*` names remain refused. The inbound WebSocket handshake retains the original `user-agent` and `x-codex-app-version` in the per-connection header snapshot. Reconstructed Responses requests apply the same provider policy as HTTP ingress; retaining a header does not grant a provider permission to receive it. `src/server/responses/core-auth.ts` restores permitted metadata after credential materialization without replacing selected identity, restores internal session-affinity headers only for Command Code Provider API targets (see [Providers and adapters](../providers-and-adapters.md)), and reapplies permitted metadata on the 401 refresh replay and the alternate-account rebuild in `src/server/responses/core-codex-account.ts`, so every physical send of one turn carries the same permitted fingerprint. tests/responses/responses-forward-client-headers-live.test.ts covers full HTTP and WebSocket turns, including per-provider selection on one socket, static header precedence and credential isolation; tests/responses/ws-endpoint.test.ts covers the snapshot helper.
Provider headers win case-insensitively; arbitrary names are rejected on load/write and ignored at runtime.
Canonical forward auth retains its separate fixed credential/metadata allowlist; absent caller identity is not invented. Upstream WebSocket reasoning-inclusion headers follow the [native prelude and connection-signal contract](responses-wire-shapes.md#passthrough-sse-stream-shapes-314).

Retired Codex Spark has no model-specific tool or Responses Lite override; general Lite handling and
namespace scrubbing remain shared compatibility behavior. Codex quota/reset evidence follows the
[shared/Reserve policy](../providers/openai-tiers.md#public-provider-contract), including suppression of retired model-derived evidence before shared recovery. Plain-main HTTP/WS quota headers refresh `__main__` only on the canonical OpenAI forward provider when the materialized bearer and workspace match the owned main observation, using the hard-lock credential-match rule. `src/server/responses/passthrough-delivery.ts` captures the response-arrival dispatch before any await and keeps that proof for the arrival headers across body classification and deferred replacement, rechecking its credential generation after the awaited import; `src/server/responses/core-codex-account.ts` renews a live dispatch object for each WS observer without recapturing its credential or config fences, retains that copy across frames, and rechecks it for each frame. Rotated credentials and unmatched workspaces publish nothing; dispatch proofs also reject any OpenCodex-owned credential publication epoch change, including native main refresh or same-account reauth before quota re-observation; each plain-main WS observer invocation claims its captured dispatch before liveness checks, and this claim is the authoritative HTTP publication guard across Response replacement; WS upstream responses and separately marked pre-response prelude projections (4xx refusals and 502/504 gateway failures) skip plain-main HTTP quota writes; prelude headers remain available to Pool replay, real HTTP fallbacks still publish; each operator-granted HTTP replacement renews the dispatch object with its original credential and config fences unchanged, and Pool health/failover gates remain unchanged.

### Passthrough message phase inference

Opt-in `messagePhaseInference` gives native passthrough Responses streams the commentary/final_answer semantics the Chat bridge owns under [ADR-0069](../decisions/ADR-0069-chat-to-responses-message-phase-inference.md). The block rewrite in `src/server/responses-phase-inference.ts`, wired through the `src/server/responses/passthrough-delivery.ts` chain, retains each completed message whose phase is missing, null, or not commentary/final_answer until the next typed protocol event: a following tool call, reasoning, or message classifies it as commentary; a terminal snapshot's following tool work classifies it as commentary even if item events were omitted; otherwise a terminal event or `[DONE]` classifies it as final_answer. Text deltas keep streaming, but completion may wait for that next event. Explicitly phased messages forward immediately; keepalives and unparseable blocks pass through without consuming the pending decision. Valid explicit phases are retained like inferred ones. Each decision is keyed by item id and by `output_index`; completed and incomplete snapshots fill absent phases from the decision with the same id, or from the decision at the same output position when the event or the snapshot item has no id, so an item-done event and its snapshot entry never disagree. Unmatched snapshot messages infer commentary only when followed by tool-call work in that snapshot; otherwise they fall back to final_answer. A pending message with a different id never borrows that continuation; explicit snapshot phases take precedence even when they disagree with an earlier event. Failed terminal bodies remain unchanged. The pending block and per-id decisions are charged to the request's translator budget; overflow fails through the shared buffer-limit error. State is released on every terminal event, `[DONE]`, rewrite failure, and relay teardown (tests/responses/responses-phase-inference.test.ts). The same client rewrite chain also runs when upstream SSE is reconstructed into a buffered JSON response; ordinary upstream JSON is not phase-rewritten. The `omlx` registry preset (oMLX, a local Apple Silicon Responses server whose models never annotate phase) seeds `messagePhaseInference: true` through `src/providers/derive.ts` at load and `src/providers/routed-config.ts` at route time, so a saved `omlx` provider without the field gets it while an explicit `false` still wins. A same-destination `POST /api/providers` overwrite carries the stored value (`PROVIDER_COMPAT_CARRY_FIELDS`), and `PATCH` sets or clears it. tests/config/omlx-phase-policy.test.ts drives a phaseless upstream through `handleResponses` for both outcomes.
Opt-in `estimateMissingUsage` (#7427) adds estimated `usage` to a native passthrough response the provider sent without one. `src/server/responses/estimated-usage.ts` fills `input_tokens` from `estimateInputTokens` and `output_tokens` from the completed response's own output items (or, when a streamed terminal closes with an empty `output`, from a running count of the stream's `response.output_item.done` items, retaining no item); usage the provider sent, error bodies, non-terminal events, and response bodies whose `status` is not `completed`/`incomplete` or that carry an `error` are left alone, even under HTTP 200. `passthrough-delivery.ts` applies it as the last client block rewrite on SSE `response.completed`/`response.incomplete` (marked `x-opencodex-usage-estimated: when-missing`) and on bounded JSON responses (marked `true` when applied), never on the canonical JSON fold. The request log, spend and quota read the provider's original bytes (the tee inspection branch, the eager relay's pre-rewrite inspection, and `inspectResponseLogJson` before rewrites; an applied JSON estimate also records local estimate provenance in `clientResponseUsage` on the request-log context so the finalizer's second parse of the delivered body skips its usage). Preflight of a process-marked native stream uses `createSseInspector({ collectUsage: false })` when rereading client-facing bytes: terminal and error metadata still participate in selection. The retryable failure envelope leaves usage to the original inspector as well. A zero-output exhaustion terminal delivers `failure.usage` when present, otherwise the failed child's usage; settlement reads the adopted child log, and the log finalizer skips the synthesized body's usage. This is local response ownership, not trust in the estimate header; raw inspection remains enabled. A committed Combo forwards later raw child usage and its wire provenance before the parent finalizes spend. Behind a committed selection keepalive, `combo-selection-keepalive.ts` identifies the accepted native response before forwarding bytes and marks only the outer client-body tap to skip usage; its dynamic inspector still reads terminal and error metadata, and the native raw inspector remains active. Scope is HTTP Responses ingress only (`estimatesMissingUsage` in `estimated-usage.ts`): the Chat Completions and Claude Messages bridges and the WebSocket transport rebuild usage from the response and would forward an estimate without the marker, and an internal decision call (`internalDecisionCall`) settles spend from its response body, so none of them is estimated. The JEV invoker (`jev-model-invoke.ts`) reads process-owned usage provenance. Native response ingress strips the reserved header from upstream responses. Translated adapter routes are not covered. An OpenCodex instance that consumes an estimating proxy as a provider does not read the marker and records the estimate as reported usage; operators leave the flag off on such a proxy. Coverage: tests/responses/responses-estimated-usage.test.ts, tests/responses/responses-combo-estimated-usage-spend.test.ts, tests/server/server-jev-model-quota-budget.test.ts.

### Credential-bearing HTTP redirects

Credential/body-bearing HTTP sends use `redirect: "manual"` at the final executor boundary,
including dispatch overrides and adapter/sidecar retries. `fetchWithHeaderTimeout` retains its
legacy final argument for callers but no longer permits default-follow sends. Both same-origin
and cross-origin redirects remain observable responses: retry helpers must not synthesize a 502
before the owning route can apply its existing response and health policy. Native Responses and
compact retain their 3xx/Location relay contract; image and search sidecar owners consume 3xx
through their existing upstream-error path without relaying Location. This server policy does not govern client-side
redirect following; providers requiring a redirect must be configured with their final API URL.

### Fetch-helper import boundary
Explicitly opted-in first-party DeepSeek image replay uses `src/server/responses/deepseek-image-files.ts` during credential-bound construction; see the [image byte contract](byte-accounting.md#deepseek-image-replay). Token usage, client compaction and inference dispatch fences are preserved. `OCX_TLS_CLASSICAL_GROUPS_HOSTS` opts named hosts and their subdomains into classical TLS groups on the final Responses and native Chat HTTPS send, matching the rewritten destination and ignoring a trailing DNS root dot. Bun fetch preserves other request TLS options; SOCKS5 forwards only `ecdhCurve` for opted-in hosts and keeps its own certificate-verification and server-name policy. A matching send refuses opaque provider transports and a FetchSession without explicit request TLS settings; `src/lib/tls-context-proof.ts` carries TLS transparency through built-in executor wrappers. Unset means the runtime default.
`src/server/responses/provider-fetch.ts` selects the provider transport. `src/server/responses/http-send.ts` applies physical send policy and `src/server/responses/header-timeout.ts` owns the header deadline for Responses, compact, and native
Chat. Its transport dependencies include the [test-only pre-send slot](../ocx-wasm-bridge.md#test-only-http-observations), Codex WebSocket transport, provider request pacing,
the upstream HTTP-version helper, and core-owned admission-deadline metadata. Provider-local recovery queues share `src/lib/provider-admission-wait.ts`: local waiting retains client cancellation while pausing the upstream header timer, which restarts before dispatch. Server, provider, and WebSocket data types remain type-only edges. Opt-in `codexWsReuseAcrossTurns` (default off) in `src/server/responses/codex-ws-pool.ts` keeps a socket for a provider route, caller, account and thread across turns, waits at most 750ms for a busy socket before dialing another, and leaves `x-codex-turn-state` / `x-codex-turn-metadata` on each frame. The default-off `upstreamWebsocketCooldown` transport preference is evaluated in `ws-upstream.ts` after ordinary eligibility and before socket acquisition, with exchange settlement owned by `codex-ws-exchange.ts`; see the [transport cooldown contract](upload-reduction.md#codex-websocket-transport-cooldown).
The selected Codex WebSocket executor captures incremental cache-miss admission from the calling retry helper. Recovery uses a helper-local slot and a shared physical-send permit. Account refusal observers are injected by the calling transport owner and captured before the physical send; their wrapper forwards replacement pacing admission to the physical dispatch owner. It must not import routing, combos, OAuth, adapters, sidecars, response parsing, logging, or relay
modules merely because those imports existed in the pre-split `responses.ts` monolith. A support executor may borrow an existing concurrency lease, while the inference executor and attempt boundary retain responsibility for its release. See the [Zed preparation contract](responses-spend.md).

The built-in HTTP executor shares a Bun FetchSession across turns with a 30-second idle limit. Active responses, caller-supplied sessions and custom transports keep their own policies.
`OCX_FRESH_CONNECTION_HOSTS` accepts comma-separated hostnames whose outbound HTTP sends bypass
keep-alive reuse with `Connection: close` and `keepalive: false`; exact hosts and their subdomains
match case-insensitively. `sendWithConnectionPolicy` applies the policy around the fetch that
performs the physical send, after a dispatch override has selected or rebuilt the destination, so
matching follows the URL sent on the wire rather than the URL supplied before credential
revalidation. The final HTTP executor checks the effective abort signal before publishing a send receipt. Prepaid initial-send receipts follow the [spend contract](responses-spend.md#prepaid-initial-sends). At this final HTTP boundary, native ChatGPT Responses and compact JSON strings of at least 1 MiB (UTF-8) become byte buffers to avoid Bun's large-string upload resets. The built-in outbound executor in `src/lib/proxy-env.ts` also encodes every noncanonical destination's string body as UTF-8 bytes immediately before calling native Bun fetch, after provider transport wrappers have inspected it, covering custom providers such as `openai-chat` at any body size; injected or custom executors keep their own init. Content, headers, abort signals and retry policy are preserved; WebSocket selection still receives the original string. Existing byte/stream bodies retain their representation. The canonical exception is `upstreamRequestCompression` (`"gzip"` / `"zstd"`, #7247) and automatic off-event-loop compression of >16 MiB canonical bodies (#10183), owned by `src/server/responses/request-compression.ts`. When set, the same canonical destinations' string bodies from 1 KiB to 16 MiB are compressed synchronously at this boundary instead: the send's private header copy gains `Content-Encoding` and loses any stale `Content-Length`, and the body becomes the coded bytes. Gzip uses native `Bun.gzipSync` on the original string at level 1 and returns an ArrayBuffer-backed Buffer view of its output; zstd keeps its level-3 UTF-8-buffer path. Each send owns independent coded bytes, with allocation details in the [request-copy contract](byte-accounting.md#request-copy-accounting). A body that already declares a coding, a non-string body (so a nested pass never codes twice), destinations other than canonical Codex and NanoGPT, a plugin rewrite to an ineligible destination, and a codec failure all fall through to the representation above. Canonical ChatGPT Responses/compact bodies above 16 MiB through 128 MiB (`MAX_BACKGROUND_COMPRESSIBLE_BODY_BYTES`) compress off the event loop in `providerFetch` before `beforeDispatch` using the configured codec or default `zstd` when unset (explicit `"off"` disables it), keeping the compressed output only when it shrinks the payload; larger bodies, replaced bodies, live config mismatches, direct `sendWithConnectionPolicy` sends, and codec failures or timeouts fall back to identity without blocking the event loop (tests/responses/responses-large-compact-replay.test.ts). NanoGPT Chat and Responses endpoints on either NanoGPT host automatically use gzip for UTF-8 string bodies from 4 MiB through 16 MiB, independently of the canonical opt-in. Larger NanoGPT bodies remain unchanged. `providerFetch` runs background compression off the event loop before `beforeDispatch` and every other admission and credential check of the attempt, so no await for it separates those checks from the physical send. At most two run at a time across both paths and the others wait in order; a cancelled request leaves at once, and a codec that fails or takes longer than ten seconds leaves the body uncompressed. An overdue codec cannot be stopped, so it keeps its place until it really ends; while every place is overdue, requests go out uncompressed without waiting. The bytes belong to one attempt, are taken once and only for an identical body. A NanoGPT body replaced after that point, or a send that does not go through `providerFetch`, is compressed synchronously at the final send. The canonical opt-in compresses synchronously up to 16 MiB for the same reason; the 16 MiB ceiling bounds its event-loop block. The setting is read per send from the live server config object, which `setLiveStateStoreConfig` installs at startup; detached configs never bind it. Direct-fetch sends that bypass this boundary (`agent-task-recovery.ts`, `codex/warmup.ts`) stay uncompressed.

Opt-in per-key pacing and round-robin use HTTP/SSE so their final dispatch override cannot be bypassed by a WebSocket upgrade. An unpaced WebSocket send still runs the dispatch override, so a key-auth frame is committed to its attempt row and rebinds the send budget; the override hands the marked WS executor its send directly instead of the HTTP connection policy, and the HTTP fallback inside that exchange does not run the override a second time. Transport-owned response markers and stage metadata survive owned pacing body rewraps. Replacement-key pacing admission retains client cancellation but pauses the header deadline; the full header interval restarts after admission. The wrapped executor alone is not that boundary. An override that revalidates credentials re-reads
`route.provider.fetch` at send time, because reselection can install a different provider transport
after the wrapper was built, and then calls that implementation instead of the executor. Both
production overrides do this -- `oauthDispatch` in `request-transport.ts`, native Chat in
`chat-native.ts`, native Messages and keyed compact -- so they wrap the selected implementation rather
than choosing between policy and provider transport. Reporting the executor as the boundary while
the code let a provider-scoped transport past it is what #4992 recorded, and it is why a
regression for this policy has to enter through `handleResponses` rather than through a
hand-written override that cooperates by calling the executor it was handed.

`src/server/responses/sidecar-execution.ts` owns search probe settlement: local validation releases immediately, bodyless responses release before returning, and upstream bodies retain the lease through completion, error or cancellation regardless of HTTP status. The core dispatcher does not infer body completion from a non-success status. A provider input overflow behind the web-search or image sidecar ends the turn the way the main path does (#7316). `isSidecarContextOverflow` in `src/server/responses/context-overflow.ts` classifies an HTTP 413 by status, a 400/422 only on definite overflow wording that is not rate-window wording, and an adapter's own `context_length_exceeded` code, while a non-replayable failure and an upstream `rate_limit_exceeded` code keep their own failure. The loops tag a first-iteration failure that qualifies, and `sidecar-execution.ts` maps a tagged failure to `streamingContextOverflowResponse`/`jsonContextOverflowResponse` with the proxy-owned message, except for combo attempts, whose raw failure feeds `comboFailureDecision` and the combo layer's own 413 mapping. Both loops end a later iteration's overflow with `sidecarContextOverflowEvent`: a 413 without overflow wording gets the proxy message, while a worded verdict keeps its status and wording because combo stream preflight reads them to decide whether a larger-context target may still serve the turn (tests/responses/responses-sidecar-context-overflow.test.ts, tests/web-search/web-search-loop-error-usage.test.ts, tests/images/loop.test.ts). An adapter-raised `translation_buffer_limit` terminal keeps the usage it carried on `response.failed` and reports it once through `onUsage` (tests/adapters/translator-budget.test.ts).

### Semantic progress ownership

The Responses proxy does not treat transcript growth as repository progress. It can observe request
boundaries, response items, tool names and payloads, adapter events, retained bytes, and elapsed
silence. It cannot observe the client's workspace or prove whether a successful tool result changed
repository state. Consequently, the active-turn and session-lane gates are concurrency admission
limits, the translator budget follows [live retained-byte ownership](byte-accounting.md#stream-buffer-accounting), the response-state caps are cache
retention limits, and the stall watchdog is a silence limit. None is a cumulative continuation or
semantic no-progress budget. The turn lease in `src/server/lifecycle.ts` subscribes to HTTP ingress cancellation, internal decision cancellation and every registered controller. Cancellation snapshots only that turn's controllers, releases its admission, session-lane reference, attached workflow leases and native-main ownership, then aborts the snapshot with the cancellation reason. It does not await upstream work or owner finalization, even when the owner remains suspended; other turns retain their controllers and admission. Late controllers abort immediately without registering or transferring ownership, and cancelled selections cannot claim a native-main account. Live/Realtime acquisition binds ingress cancellation until WebSocket upgrade transfers ownership. Normal controller completion detaches only that controller and its listener; the last owner or an explicit parent release settles the lease. A completed combo relay cannot retire its parent WebSocket turn or cancel the next attempt, and a completed child's late abort cannot cancel former siblings. Late finalizers remain idempotent. tests/codex-integration/active-registry-admission.test.ts covers these shared-owner boundaries. tests/codex-integration/active-turn-disconnect.test.ts covers these cancellation and ownership boundaries.

> Decision record: [ADR-0031](../decisions/ADR-0031-responses-http-sse.md)
> Decision record: [ADR-0032](../decisions/ADR-0032-responses-http-sse.md)
> Decision record: [ADR-0033](../decisions/ADR-0033-responses-http-sse.md)
> Decision record: [ADR-0034](../decisions/ADR-0034-responses-http-sse.md)
> Decision record: [ADR-0035](../decisions/ADR-0035-responses-http-sse.md)
> Decision record: [ADR-0036](../decisions/ADR-0036-responses-http-sse.md)
> Decision record: [ADR-0037](../decisions/ADR-0037-responses-http-sse.md)

Two coordinates that lower to the same wire name are treated as one tool when they denote one:
`buildTools` flattens the reserved `functions` group without a namespace, so a bare declaration and
a `functions` child of the same name are the duplicate the parser already tolerates — and the one
`promoteClientLoadedTools` produces. The declaration is emitted once instead of failing the request.

Replayed calls keep their recorded identity when the current catalog omits their group. Routed
compaction lowers that identity before applying the summary tool policy to retain request-local
aliases. Only `tool_choice` resolves a bare name through the catalog, and only when unambiguous.
A qualified function or custom selector, including an `allowed_tools` entry, requires the declared
kind, namespace and name. The parser lowers it to the canonical wire name. The reserved `functions`
group selects the root. An undeclared root `advisor` function selector defers to
[Advisor sidecar admission](../advisor.md#execution-paths).

A namespaced tool is registered under every coordinate a provider might echo — `ns__name`, the
dotted `ns.name`, and the bare `name` — but six spellings never reach a DECLARED-NAME set under
the bare one: `exec`, `exec_command`, `shell_command`, `write_stdin`, `apply_patch`,
`view_image` (`NAMESPACED_BARE_ALIAS_EXCLUDED_NAMES`). A declared-name set is what decides
nested-helper normalization, so bare `exec` from a namespace turns it on for a catalog that never
declared the shell, and `normalizeDeclaredToolName` then rewrites an undeclared `apply_patch`
onto it. The fence is a property of the SPELLING, not of the declaring namespace and not of why
the alias was being added — both copies drifted once, one to `collaboration` only and one to
`exec` only, and each drift was a live authorization widening. Every site that builds a
declared-name set reads the one list: `buildToolBridgeMaps` for the echo and `tool_choice`
selector paths, and `collectDeclaredWireToolNames` for the passthrough catalog.

Only declarations use this exclusion. Response restoration treats a missing or null namespace as
unset for request-authorized aliases and preserves conflicting namespaces. Passthrough restores
an echoed bare name to its namespaced identity before authorization
(`authorizedBareNamespaceToolAliases`, built from `toolNsMap`), and the guard then authorizes
`ns__name`, so a `tool_choice` that nominates one helper tool by its bare name keeps the
`toolNsMap` entry and loses only the declaration. The echo path withholds both, because a bare
echo is a guess rather than a nomination. The bridges check the declared set before consulting
`toolNsMap`, so there a bare helper echo is refused either way. A genuine namespace-free
declaration stays intact. Meta Responses also applies [tool-selection compatibility](../providers-and-adapters.md#meta-responses-tool-selection).

Function-call wrappers around freeform bodies are restored by
`src/responses/apply-patch-envelope.ts`. The declared `input` field is authoritative. For bare
`exec` and `apply_patch`, one tool-specific alternate field or one complete outer Markdown fence
is recoverable because the wrapper is otherwise unusable; two alternate fields are ambiguous and
therefore remain untouched. Foreign freeform grammars never receive that compatibility rewrite.
An unwrapped executable body may carry one extra `{"input":string}` object, removed once, never recursively.

#### Schema-bound flat shell repair

Completed Responses function calls have one separate schema-bound flat-shell repair. When the
exact bare `exec_command` declaration requires a string `cmd`, a provider result containing only
the string member `{ "input": "..." }` is rewritten to `{ "cmd": "..." }`; the call name is not
changed. Namespaced tools, additional or conflicting members, non-string values, malformed JSON,
partial streaming previews, and schemas that do not prove this exact contract remain byte-exact.

> Decision record: [ADR-0098](../decisions/ADR-0098-schema-bound-exec-command-input-repair.md)

Progressive preview for those wrappers is decoded by
`src/responses/progressive-freeform-input.ts` in both the adapter-event bridge and routed
function-call restoration, over the classification in `src/responses/freeform-wrapper-scan.ts`.
A prefix that can still become a complete outer fence stays held so completion never removes
bytes already published in a delta; a body that is not shaped like a wrapper object remains
progressive, and JSON escapes emit only complete decoded units.

Which wrapper applies is decided by scanning the prefix as JSON rather than matching it against a
literal opening. `JSON.parse` decides the completed input, and it cares about neither property
order nor how a name is spelled, so a canonical key arriving after other properties or written
with an escape is the same wrapper and has to preview as one (#5151). The buffering policy that
follows is: an own string `input` streams progressively (completion prefers it to any other
member) unless its executable body could still be a nested wrapper (a nested non-string `input` holds only while a later string duplicate can follow). A non-string `input`, a text
that is not an object, and an object `JSON.parse` can no longer accept all publish their own
bytes, because that is what completion returns for them; every other object HOLDS until it closes,
because a key that has not arrived yet can still change the answer. Fallback fields decide at that
close rather than from a parse: they only unwrap as the single string field, so the scan keeps a
last-wins table of the members it already walked and consults it once — one string fallback field
releases its value as `input`, anything else streams the raw text byte-exact through whatever
trailing whitespace follows. Classification is bounded to `MAX_FREEFORM_WRAPPER_SCAN_CHARS`, which
keeps the work per delta from growing with the arguments. Past the bound nothing is previewed at
all: the authoritative parse still unwraps the wrapper at completion, so the bound costs preview
and never agreement. Because the close resolves from the member table instead of `JSON.parse`,
fragmented trailing whitespace and deltas that happen to end on a brace can never reparse a
growing provider-controlled buffer.

What that policy costs is worth stating plainly, because it is a real narrowing. A body that IS
a parseable JSON object but not a wrapper — `{"code":1}` or `{"code":"a","script":"b"}` — now
reaches the direct bridge in one delta when the object closes, where it previously streamed as
it arrived. That is not a tuning choice: `input` can still arrive after any property, so any
prefix published before the object closes is a prefix that completion may unwrap away. Routed
restoration has held exactly these bodies since #5047 and this is the two paths agreeing, not a
new restriction invented for one of them. Bodies that are not objects, which is what an `exec`
program or an `apply_patch` envelope actually looks like, are unaffected and still stream.

Routed restoration keeps its hold for an unrecognized JSON object and its separate code-mode patch-envelope hold. Duplicate `input` keys and wrappers that become invalid only after a valid prefix was emitted remain bounded exceptions for ordinary freeform tools. Routed `apply_patch` narrows that boundary: after an exact canonical `*** Begin Patch` line resolves, `src/responses/apply-patch-envelope.ts` exposes only bytes that delimiter normalization cannot rewrite, identifying a rewritable terminal decoration from a bounded suffix rather than rescanning the accumulated patch. Both raw arguments and decoded JSON wrappers supply at most 64 trailing characters to that suffix check.
A possible decorated terminal marker and the line break behind it remain held until authoritative. If a late-invalid or duplicate-key wrapper makes the completed repaired input disagree with an emitted canonical patch prefix, the routed rewrite fails closed before input-done, item-done, or completed output rather than publishing a rewound executable call.

Codex-private tool fields are removed at the same boundary from one table
(`CANONICAL_ONLY_TOOL_FIELDS`) rather than one bespoke pass each: `external_web_access` on either
web-search variant, and `defer_loading` on any declaration, which `activateDeferredTool` clears only
for tools a `tool_search_output` already loaded. A new private bit is a row there.

OpenAI-private TOP-LEVEL request keys have their own table, `CANONICAL_ONLY_TOP_LEVEL_FIELDS`, with
the same discipline and a different scope. It currently holds `access_programs`, which Codex 0.155
mints from ChatGPT auth alone and never from the destination URL, so loopback injection — which
keeps Codex pointed at its built-in `openai` provider on purpose — leaves it attached wherever the
turn is routed. A gateway that validates its top-level schema rejects the request before inference:
Console Go answers with an unknown-parameter error naming the field, and every turn of that thread
fails (#4853). The key is scoped by DESTINATION rather than by the canonical surface, because
`src/server/responses/compact.ts` spreads the caller's raw body into the native
`/responses/compact` request without passing through this adapter and applies the same destination strip: official destinations keep it, including native v1; opted-in custom gateways do not. Stripping on the canonical predicate would make
`openai-apikey` behave differently on its two endpoints. Native compact also applies the [Google replay projection](../providers/google.md#google-tool-call-thought-signature-replay) before its direct send. ChatGPT-only top-level keys (`request_country`, `client_metadata`) live in `CANONICAL_CHATGPT_ONLY_TOP_LEVEL_FIELDS` (`stripCanonicalOnlyChatgptTopLevelFields` in `src/adapters/openai-responses/request-strips.ts`, applied to every `!isCanonicalOpenAiForwardProvider` send in `passthrough.ts` and `compact.ts`); inbound WebSocket frames use `buildWsTurnForwardHeaders` (`src/server/ws-bridge.ts`) so Turn-1 handshake headers never poison later turns or model switches, and a frame value that cannot be a header is refused with a 400 naming only its key (tests/responses/responses-chatgpt-model-switch.test.ts, tests/responses/ws-endpoint.test.ts).

This table is not an unknown-parameter sanitizer, and the distinction is the point. It lists keys a
client is observed to send, so an unrecognized top-level key reaches the wire untouched rather than
being deleted on the theory that the destination would have rejected it. `codex_output_schema` is
deliberately absent for that reason: in codex-rs it is the `name` of the JSON-schema `text.format`
object, not a top-level key, so listing it would remove a field this client never sends. Private input item TYPES are a third table, `CANONICAL_ONLY_INPUT_ITEM_TYPES` (`stripCanonicalOnlyInputItems`, same destination boundary in the passthrough and native compact gateway replay). It holds Codex 0.164 `configuration_update` (`{type, reasoning: {effort}}`), a positional effort control: OpenAI-operated destinations receive it in order, other gateways get the conversation without it, the translated parser drops it without clearing pending reasoning, and the agent-task tail walkers skip it like `compaction_trigger`. On OpenAI-operated Responses sends, replayed Persistent updates use the destination model's supported wire effort, with copy-on-write when a model switch requires a change. Codex sends it only for rows with `supports_reasoning_effort_updates`, which `normalizeRoutedCatalogEntry` removes from routed rows; its effort is never mapped onto a routed request (#6895). For OpenAI-operated Responses sends, `src/server/responses/configuration-update-effort.ts` preserves top-level `reasoning.effort` in `requestedEffort` while exposing the latest declared `configuration_update` reasoning effort in forwarded `input` (ignoring format-only or malformed items, and inheriting from bounded per-scope `previous_response_id` state on unexpanded or native steering continuations without mutating outbound wire bodies or routing) as `effectiveEffort` with `reasoningWireField: "configuration_update"` on both request and attempt logs (#9578). Coverage: tests/responses/codex-0164-request-compat.test.ts, tests/responses/responses-configuration-update-effort-log.test.ts.

After that namespace boundary has produced public function tools, the Grok CLI Responses transport
applies the same root-schema policy as its Chat transport. A root `oneOf`/`anyOf` is flattened only
when the shared xAI normalizer can preserve its meaning; an unsafe function is omitted instead of
letting one incompatible declaration reject the entire request before inference. This is scoped to
`cli-chat-proxy.grok.com`: public `api.x.ai` keeps native root unions, as do unrelated Responses
gateways. Both top-level `tools` and Responses Lite `additional_tools` pass through this policy.
Codex Desktop packages client tools inside an `additional_tools` input item; strict gateways rejecting non-ResponseItem input types—including official xAI endpoints (`api.x.ai`, `cli-chat-proxy.grok.com`), OpenCode Go, and custom providers opting in with `promoteAdditionalTools: true`—promote declarations to top-level `tools` and strip the wrapper from `input`. `src/responses/item-provenance.ts` tags historical and live input objects with JSON-invisible symbols before replay repair; historical/live tags survive replacements, synthesized outputs and bridge restoration; transformed-input consumers read each tag, never a recalculated prefix. The numeric replay prefix tags only input that carries no tag yet, so a rewrite that already tagged and then shortened the input (Zed lifting a replayed wrapper) keeps a current-turn `tool_search_output` current.
Historical wrappers retain call-rewriting context with separate rewrite plans and declaration sets. Only current-turn `tool_search_output` discoveries join a live wrapper, top-level tools or the top-level fallback; source provenance is checked before merging declarations. Historical discoveries remain replay context and grant no current hosted-tool authority. tests/providers/xai/xai-loaded-tool-provenance.test.ts covers these paths and stored two-turn continuations.

Only the ROOT rejects a union, so exclusivity is preserved by moving it down rather than widening it:
a root `oneOf` whose branches differ in one property becomes that property's `oneOf`, or its `anyOf`
when the branches are provably disjoint and the two keywords describe the same set. That property is also
promoted into `required`, because absent it matched every branch — which the root `oneOf` rejects.
Branches that are wholly identical validate nothing and have no faithful flattening, so they omit the tool.
The walk carries depth, node, and variant budgets, since nested unions are combinatorial and a `$ref`
diamond amplifies the same way without ever cycling; exceeding a budget omits that one function.

Omitting a function makes `tool_choice` the loose end: a selector naming a dropped tool would reach
Grok as a dangling reference, and relaxing to `auto` runs without the tool the caller required.
An `allowed_tools` list drops omitted entries while any remain, and an empty selection fails with 400.

The same noncanonical boundary strips ChatGPT's private `external_web_access` bit from routed
`web_search` declarations while keeping the public tool and other options intact (canonical OpenAI
forwarding preserves the bit; xAI rejects the private argument with HTTP 400).

The option-aware `openai` provider uses `openai-responses` with `authMode: "forward"`. Pool mode
resolves main plus added accounts through affinity/quota/cooldown ownership; Direct forwards only
the allowed Codex/OpenAI auth/session headers from the current request and short-circuits pool
state. Stored Pool credentials follow the [credit policy](../codex-account-controls.md#stored-account-authentication-policy) through refresh copies and physical HTTP/WebSocket dispatch; a policy refusal before transport contact announces no replay send. `openai-apikey` uses its configured key and canonical API base URL. Missing credentials fail
within their route; neither route falls through to the other. See
[`openai-tiers.md`](../providers/openai-tiers.md).

### Pre-dispatch API-key pool pick

Key-auth routes with a configured `apiKeyPoolStrategy` and two or more pool entries use
`selectProactiveApiKeyTransport` in `src/providers/key-failover.ts`. Strategy selection
only replaces a cooling or missing committed key; healthy keys need no config write.
`forgetApiKeyRotationCursor` resets the strategy cursor after operator pool edits.
Before strategies, [request-local cache affinity](./inventory.md) may retain the lane's serving entry without changing the committed selection.

On the shared Responses path the assignment lands in `src/server/responses/core.ts`
immediately before `resolveProviderTransport`. `route.provider` is copied into
`adapterProvider` on the next lines, and later `providerFetch` consumers (the HTTP send,
the image bridge, web search) read that pinned object with no stale-selection re-read. A
pick after the pin would leave the first attempt on the cooled key.

Native Chat Completions is a separate entry path: `src/server/chat-completions.ts` routes
eligible `openai-chat` requests to `src/server/chat-native.ts` and never through Responses
core, so that file repeats the same call before it binds the adapter; the managed native
Messages lane (`src/server/messages-native.ts`) does the same. Native compact
(`src/server/responses/compact.ts`) and the keyed Images relay (`src/server/images.ts`)
do the same for the same reason. Request paths assign the Transport variant, not the bare
`selectProactiveApiKey` snapshot: the snapshot is the persisted row, so it carries none of the
backfills `routedProviderConfig` merges in at request time and none of the route's explicit
runtime transport state. The load-bearing one is the credential -- a stored `\${VAR}` or
keychain reference is resolved in `routedProviderConfig` and nowhere in the adapter, so a
wholesale assignment sends the literal reference as the bearer token. `adapter` and `baseUrl`
are not at risk on a stored row, because the config schema requires both.

Reactive 429 rotation (`rotateProviderTransportOn429`) remains the recovery path after a
send has already earned a throttle. Before rotating a key, the Responses dispatch path peeks at
most 4 KiB of a 429 body under the client abort signal and a short deadline. Only the canonical
OpenRouter quota error shape (`rate_limit_error` or numeric 429 plus a Weekly/Monthly Limit
Exhausted message) may supply a dated cooldown; other providers continue to use `Retry-After` or
the ordinary undated cooldown. Bytes pulled in the boundary chunk are replayed ahead of the unread
stream, and every timeout, read failure, or cancellation cancels the reader and releases its lock. Client
cancellation terminates dispatch before rotation can persist another key.

### Routed service-tier capability
When enabled, global Auto consumes an explicit `service_tier: auto` in `core-normalize.ts`. After account selection and on replay, `jev-quota-pacing-apply.ts` checks the effective Ultrafast allowlist and full quota windows. Its `createPacedDispatchGuard` preserves the existing account and Daybreak checks, then requires a live cached grant for Auto Ultrafast after queuing and with the final headers. Manual requests keep their original guards. Native compaction consumes Auto at Standard. For direct and Combo native Chat and Messages, `src/server/native-auto-speed.ts` removes Auto before serialization and records Standard at physical dispatch.
Auto looks up the concrete model after account-bound alias resolution. Ordinary and compact sends contribute to [Auto speed history](../providers/jev-decision.md#loaded-advisory-quota) only on canonical OpenAI forward routes with a shared-quota model and attributable account evidence. Each retry records the account, model and tier of that physical send after replay and spend checks. A metered gateway can report a sent tier without writing account history.
OpenAI-compatible service-tier support is resolved only after the final provider/model wire is known. `supportsServiceTier` remains the provider fallback, while the exact `modelSupportsServiceTier` map can override it per upstream model, including an explicit `false`.
Catalog publication and request normalization share that resolved capability. Publishing Flex in `service_tiers` requires positive eligibility. An unclassified `openai-responses` gateway with `forwardCallerTier` can still pass through an explicit `service_tier: "flex"` without advertising Flex.
Both `openai-responses` and `openai-chat` use that capability for catalog publication, routing evidence and fingerprints. Canonical Fast injection additionally
requires a compatible FastWire mapping on the final adapter and an eligible policy. Setting
`fastMode: false` drops it. Combos also apply their [per-target speed policy](responses-combo-boundaries.md#per-target-speed). On classified Chat routes, `chatServiceTier` separately authorizes
foreign caller values; an exact-model `true` does not grant that forwarding permission. On
unclassified Chat routes it gates every caller tier because no canonical Fast capability has been
validated. An object-form registry wire default may also set `forwardCallerServiceTier: false` to
close a known subscription gateway while leaving generic unclassified Responses passthrough
unchanged. Exact `false` narrows provider defaults, and provider-level `supportsServiceTier: false` cannot be reopened.
Capability is namespaced by the selected provider and model; model-name similarity and adapter type
alone never opt a gateway in. Response-tier evidence is governed by `src/providers/openai-tiers-destination.ts`: canonical ChatGPT Codex forwarding is non-authoritative (#2558); other destinations honor the optional provider boolean `responseTierAuthoritative`, with omission retaining legacy response authority. No gateway name or address infers a declaration. The final route captures this in `TierObservationContext` through `src/server/responses/core-normalize.ts`, without changing capability, `TierDecision`, or outgoing parameters.

### Response-tier observation authority

`src/providers/fastwire.ts` copies a defined authority flag into `AttemptTierOutcome`. With false, an eligible serialized priority request remains `fastOutcome: applied` and `confirmation: assumed`: the parameter was sent, while actual scheduling is unconfirmed; a caller-supplied native `ultrafast` tier that was actually serialized remains `fastOutcome: unknown` and `confirmation: unknown`. Neither a `default` nor a `priority` echo can confirm or deny Fast; a closed-member `responseServiceTier` ([service tier and model identity](../data-planes/error-detail.md#service-tier-and-model-identity)) remains for inspection, while local capability and wire failures still downgrade. Logs and persisted attempts retain the flag, and `src/usage/cost.ts` uses requested-tier estimation without promoting an untrusted echo or a confirmed label to response-confirmed pricing. Official API and undeclared destinations retain legacy response judgments.

Renamed key providers at the official Anthropic endpoint inherit the existing Fast wire, model eligibility and billing opt-in from the destination registry. This lookup does not supply auth or endpoint defaults. Anthropic Fast eligibility and downgrade recovery use the [Responses failover contract](responses-failover.md#anthropic-fast-downgrade-recovery). The [instance runtime contract](../providers/anthropic-account-pool.md#instance-scoped-runtime) governs Anthropic pool selection, physical-send ownership and continuation recovery.

`POST /v1/responses/compact` handles remote compaction v1 before the generic `/v1/responses` branch
and before the `/v1/*` guard. Unknown `/v1/*` paths return JSON 404 errors instead of falling through
to GUI static serving. Translated compaction uses the [historical image projection](responses-wire-shapes.md#compaction-image-input).

Both entry points apply the Reserve opt-in refusal in
[providers/openai-tiers.md](../providers/openai-tiers.md#public-provider-contract) before auth, host-circuit
admission or any upstream byte. `src/server/responses/request-prepare.ts` applies it beside the
existing Reserve helper refusal, restricted to the native `responses` inbound wire and to
non-terminal-helper turns: enabling the opt-in would not make a terminal vision or search helper
work, and a `gpt-reserve` selector arriving over the Chat or Anthropic wire is an operator-authored
route. `src/server/responses/compact.ts` repeats it against the resolved route model, because its
native branch dispatches without replaying through `handleResponses`.

Combo compaction recall uses accepted completed-response callbacks to record the final client-visible
model and originating combo target. The existing child callback gate defers publication until an
attempt is accepted and drops discarded/failed attempts. Both compaction entry points preserve
explicit configured selectors before consulting bounded lane state. The existing state-store
reconciliation owns removal of obsolete targets and generation fencing; core imports no registration
composition root or Lab code. Recall retains routing identity only, never account credentials.

Retention is bounded on four axes: 256 lanes, 30 minutes, 1 KiB per remembered model id, and 64 KiB
in aggregate. The model id is the only field of unbounded length — lane keys are already SHA-256
digests — so the lane cap alone does not bound the bytes those lanes hold. The size test runs on code
units before encoding, since a UTF-8 encoding is never smaller than its code-unit count and the bound
must not pay the allocation it exists to prevent. Aggregate eviction drops the least recently written
lane, which is the front of the map because every write re-inserts its own lane at the back.

An unretainable model id declines the write rather than clearing the lane, matching how every other
rejection in `rememberComboForLane` returns. Clearing would let a late completion erase a newer
selection, and the publication path carries a config generation, not a request order, so it has no
basis on which to decide that its own result is the newer one. The store is also swept periodically
now: the TTL was previously evaluated only on read or on a generation change, so a lane never read
again held its entry for the life of the process.

> Decision record: [ADR-0038](../decisions/ADR-0038-responses-http-sse.md)
Custom `openai-responses` gateways declare native v2 triggers with `supportsNativeCompactionTrigger` and native v1 endpoints with `supportsNativeCompactEndpoint`; neither flag implies blob replay or OpenAI identity. `src/adapters/openai-responses/transport.ts` shares normal URL/auth/header construction with custom native v1 key/local/forward routes; generic OAuth retains routed compaction so the existing credential selection, refresh and dispatch fence own authentication. Native v2 remains an independent declaration. Custom native v1 honors `preserveResponsesReasoningContent: true` in both sanitizer passes only for custom destinations; absent/false and OpenAI-operated compact destinations blank raw reasoning content. Proxy-owned `ocxr1:` envelopes are always stripped, and plaintext preservation grants neither native generation nor ciphertext replay. Both custom v1 sanitizer passes omit non-array reasoning content channels and reuse `requiresPlaintextReasoningReplay` from `src/adapters/openai-responses/passthrough.ts`: custom providers with plaintext preservation and strict tool-result adjacency strip opaque reasoning ciphertext and backfill missing `reasoning_text` from `summary_text` or the existing minimal placeholder, while preserving available plaintext. Each physical send applies `dropResponsesReasoningItems: true` and strips private input message metadata unless `preserveResponsesMessageMetadata: true`, using the ordinary adapter policy; OpenAI-operated compact metadata, reasoning items and null channels retain their established policy. Custom native v1 binds ordinary turns' request-thread-first replay scope before each send attempt: a request's own valid, distinct `thread-id` names its replay record and keeps a child's compact send out of the parent's serving provenance, while a request that carries only `x-codex-parent-thread-id` still resolves to the parent's record and, when the custom compact response succeeds, commits provenance there. Canonical native v1 keeps its established account-state handling unchanged. Each custom gateway attempt rebuilds from the initial sanitized body and applies the existing rejection memo after final route binding; custom v1 scrubs compaction ciphertext, reasoning ciphertext and foreign reasoning ids after each serving bind while keeping reasoning-retention and native-compaction flags distinct, and selective removal deletes only matching reasoning ciphertext and its item ID. A terminal vetoed xAI reasoning decrypt 400 is classified against the untouched buffered response through the send's own request-local attempt record (actual serialized outbound body and bound scope), remembers the sent reasoning digests, preserves the first status, headers and error mapping, and releases the serialized body after classification. A fresh compact submission whose rejection memo leaves no readable continuation returns HTTP 400 `context_length_exceeded` with advice to resume on the original provider or start from a readable summary, including routed compact and native 404 fallback (tests/responses/responses-xai-compact-ciphertext-veto.test.ts). Both paths apply the resolved destination projection policy: reasoning `content` counts only when the resolved destination preserves it and does not drop reasoning items, and a compaction checkpoint counts only when it decodes to readable summary text or the destination decodes the native blob without a serving-identity strip; an opaque checkpoint projected to `OPAQUE_COMPACTION_NOTE` is not readable history. Native compact checks the sanitized gateway body before compaction-item scrub; routed compact checks the bound request body before adapter serialization. Empty messages and the stripped `compaction_trigger`, `additional_tools`, and `configuration_update` controls do not count as readable history. The default-v1 `previous_response_id` retention scope is a separate identity and is unchanged here; provenance commits require a successful HTTP response and a validated replacement history with replayable compact ciphertext or nonblank message text, absent/completed status and absent/null error (`nativeCompactResponseSchema` in `src/responses/schema.ts`). Invalid or empty bodies preserve the prior identity; validation never rewrites the relayed body or request-log metadata. Daybreak endpoint restrictions remain canonical-only. A native 404 handoff preserves User-Agent and allowlisted provider-opted-in metadata through `src/server/responses/core-auth.ts` without widening credential forwarding. Every custom native v1 send carries only the gateway transport's headers, and Codex pool recovery (401 refresh replay, quota and transient alternates) and pool outcome recording skip gateway sends, so recovery cannot put a stored ChatGPT credential on a gateway wire (tests/responses/native-compaction-gateway-credentials.test.ts). Readable reasoning retention also bypasses native v2-capable gateways; the capability predicate controls local retention as well as dispatch. V1 fallback remains portable even for v2-capable gateways; cross-provider overrides still force portable summaries. tests/responses/native-compaction-gateway.test.ts, tests/responses/native-compaction-gateway-policy.test.ts tests/responses/native-compaction-provenance.test.ts and tests/responses/native-compaction-oauth.test.ts pin these boundaries. Key-auth compact revalidates the serving key after pacing, rebuilding custom gateway paths, transport headers (preserving the admitted caller principal for Command Code `CommandCode-Session-Id` derivation), replay sanitization and [citation projection](responses-citations.md) against that physical selection; tests/responses/compact-key-selection.test.ts covers initial gateway dispatch and queued reselection.
Canonical native v1's 404 fallback also bypasses local readable retention: its native v2 turn receives the original reasoning and creates no archive (tests/responses/reasoning-retention-routing.test.ts).
A replayed compaction item carries an `encrypted_content` blob only its minting backend can decode, and the client replays it on every later turn. The proxy's own `ocx1:`/`ocx2:` envelopes are transparent base64, so they always lower to plain user messages, including on canonical and official native v1 `/responses/compact` sends, where native blobs stay byte-identical (tests/responses/responses-native-compact-ocx-envelope.test.ts). A
native blob is relayed only when there is no known serving-identity mismatch and the destination is known to decode native blobs — the canonical ChatGPT forward surface, the official OpenAI API, or a provider with the explicit
`decodesNativeCompactionBlobs` capability. The destination gate alone is insufficient because more than one backend, including OpenAI and xAI, mints native blobs: a destination can decode its own blob without being able to decode the previous backend's.
The same serving-identity mismatch signal therefore strips reasoning `encrypted_content` unless the narrowly scoped [native reasoning retention](native-reasoning-retention.md#runtime-boundary) policy permits it; native compaction blobs still degrade through the existing opaque-note path independently of that policy. Claude-native reasoning batches rejected blob tags into one scrub pass: only the
matching durable endpoint and generation-bearing credential retain raw and parsed carriers. Without recorded thread identity, the destination gate remains. Cold opaque preflight and identified rejection recovery follow the [cold-history contract](native-reasoning-retention.md#cold-opaque-state-rejection-recovery). Noncanonical forward providers receive no caller credentials and may point at any backend. On any
other routed destination the blob also degrades to the same opaque note the bridged parser uses, because forwarding it there fails the turn and the item outlives the failure in the client transcript, repeating on every later turn including the compaction
turn the proxy itself drives. With `store: false`, request sanitization strips ids from every input item, including compact-wire items, matching codex-rs (`core/src/client.rs:918-925`), unless the provider sets `preserveResponsesInputItemIds: true`, which keeps them. Some items keep an id either way. A hosted `web_search_call` keeps its id because the id is the search's identity: a gateway that bridges a provider's server-side search rebuilds the call from that id, with whatever results the replayed cell still carries. CLIProxyAPI rebuilds Claude's `server_tool_use` and `web_search_tool_result` from it and drops a cell without one (#9300, tests/responses/responses-chatgpt-web-replay-metadata.test.ts). A hosted `video_metadata_call` or `video_read_call` keeps its id because the replay schema for those calls requires it and stateless inline replay is how an unstored video turn continues (#9564, tests/responses/responses-video-understanding.test.ts). On an xAI Responses destination, with or without `store: false`, a `custom_tool_call` keeps an id that starts with `ctc_`, and one with another id or none gets a `ctc_` id hashed from its `call_id`, `name` and `input` when those are strings. The shape check that runs first (`stripInvalidItemIds`) still removes any item id with the wrong prefix for its type, a `web_search_call` id without `ws_` included. A cell replayed without `results` keeps its id and still lacks its results, unless the provider's `webSearchBridge` recorded that search under the same caller, conversation and serving identity and the input does not already hold the recorded `call_id`: `restoreBridgedWebSearchCalls` then replaces the cell with the destination's own `function_call` and the `function_call_output` the bridge produced for it, before the ids are sanitized. Compact-wire items remain exempt from response-side field backfill. An envelope from a newer build is opaque here, like a native blob. That covers `ocxr2:` and later reasoning prefixes, `ocx3:` and later compaction prefixes, and a well-formed `ocx2:` payload that declares an integer `version` above 2. The `ocxr<N>:` prefix is reserved for the proxy at every version, because a Messages thinking signature carries no other sign of who wrote it. The proxy never decodes one, never wraps it in a v1 envelope as a provider signature, and never refuses the request because of it. Messages output returns an `ocxr2:` or later value to the client as the thinking signature, byte for byte. Outbound sends follow the relay, strip, note and rejection-recovery rules of native ciphertext: a send may leave the value out when its destination cannot carry it or has refused it, and the stored history keeps it. Malformed `ocxr1:` and `ocx2:` values keep their existing errors. tests/responses/future-envelope-versions.test.ts checks both sides.

For replayed `encrypted_content` slots whose minting provenance is unavailable after a restart or
full-history resend, the plaintext-compatibility boundary requires canonical key-independent Fernet
structure (version byte, timestamp, IV, block-aligned ciphertext and HMAC layout). A long
base64-like agent message does not gain ciphertext authority from its spelling. Structure is not
authentication: it is only the minimum legacy fallback needed to avoid corrupting genuine opaque
history. If the canonical backend still rejects an encrypted function or agent output, the exact
decrypt/decode identity enters one request-budgeted sanitize-and-rebuild attempt for HTTP and
pre-commit SSE/WebSocket terminal envelopes; the single-shot guard remains armed on the rebuilt
send.

> Decision record: [ADR-5236](../decisions/ADR-5236-responses-http-sse.md)

Codex pool account changes are a separate portability question from destination serving identity.
`src/codex/routing.ts` remembers, in process memory and keyed like thread affinity, which pool
account minted a conversation's carried state (`previous_response_id`, encrypted reasoning, and
provider conversation or file ids). `src/server/responses/account-change-state.ts` applies that
record on `/v1/responses` and `/v1/responses/compact`, including same-request alternate-account
retries and the compact routed fallback: when the serving account differs, the proxy drops the
continuation id and provider conversation reference. Parsed Responses requests also remove foreign reasoning item ids and apply the encrypted-reasoning policy before dispatch, keeping
readable user text, and records `conversationStateScrub: "account-change"` on the request log
without account identifiers. Once the new account issues its own state, later turns carry it
normally. `canPortConversationState` is local until `src/routing/identity-domains.ts` lands.

### Uploaded files do not move between accounts

An uploaded `file_id` has always been classified as account-bound, and the scrub has always
removed only `previous_response_id` and `conversation`. A body whose only account-bound state was
a file reference therefore reported nothing scrubbed and went to the new account unchanged.

Deleting the reference is not the contract. A file reference is content the caller attached, not
continuation state the turn can do without, and dropping it silently answers a different question
than the one that was asked. `accountChangeFileReferenceRefusal` reads the carriers directly
rather than through the portability verdict, because that verdict reports the first reason it
finds: a body carrying both a previous response id and a file reference reports only the former,
and the file would slip through the scrub.

The initial `/v1/responses` selection and the native compact dispatch answer HTTP 400, not a
retryable status, and the message names both the cause and the remedy. That message carries more
than the immediate failure on purpose: the reference stays in conversation history, so every later
turn is refused the same way until the files are re-uploaded under the serving account or the
conversation is restarted, and a caller told only that the reference is invalid would resend
unchanged and see a dead conversation.

The alternate-account paths refuse the move instead of raising a status, because an earlier
response already exists to return. `conversationCarriesUploadedFiles` answers from the body alone,
so both the Responses retry helper and the compact retry ask before resolving an alternate: no
send is reserved, the first response is never cancelled, and the caller returns the original
upstream rejection. A same-account replay such as the gated-model 400 ladder is unaffected, and a
single-account install never reaches any of this because serving and issuing accounts cannot
differ. Pinning a file-carrying conversation to its issuing account is routing-affinity work and is
specified in [uploaded-file account retention](../providers/openai-accounts.md#uploaded-file-account-retention);
it reduces how often this refusal fires and does not replace it, because the issuing account can
always become unable to serve.

> Decision record: [ADR-0039](../decisions/ADR-0039-responses-http-sse.md)

## Decoded checkpoint continuation

[Proxy-managed Persistent](../catalog-effort-clamp.md#proxy-managed-persistent-turns) refuses unreadable compaction or reasoning before ordinary parsing can substitute a note or drop an opaque item. For these turns, `src/responses/compaction-history-framing.ts` preserves the signed framing of previous checkpoints through a new local or remote v2 summary with tools disabled. The system note for a prior checkpoint must be present before the verification receipts are checked. `src/responses/parser.ts` adds `CHECKPOINT_CONTINUATION_NOTE` from `src/responses/compaction.ts` for decoded `ocx1:`/`ocx2:` checkpoints; `src/adapters/openai-responses/request-strips.ts` does the same while lowering them. For plaintext `SUMMARY_PREFIX` and readable portable checkpoints, `src/responses/compaction-history-framing.ts` frames text-only user requests and standalone external task inputs before the latest readable checkpoint as historical context. Each framed item gets a short start and end label; when no full frame is present, the last eligible item carries the full `HISTORICAL_REQUEST_START`/`HISTORICAL_REQUEST_END` guidance. A complete short frame on that item is promoted when needed; if older history contains multiple full frames, the last is kept and the others use short boundaries. Complete boundaries are required. The routed projection preserves the selected full frame through orphan repair. For a recognized `function_call_output` without a pairing `call_id`, it wraps the output string or adds marker blocks around the original content blocks. Plaintext checkpoints append the same note there; portable decoders retain their existing note placement. The parser projects only adapter context; `src/adapters/openai-responses/passthrough.ts` projects only non-OpenAI-operated outbound bodies. Original request text/blocks, canonical raw history, item identities, replay-prefix lengths, checkpoints and later input remain unchanged. Context wrappers, images/files, assistant items and paired tool results are preserved; outside the managed path, client-side summarizer turns ending in `COMPACT_PROMPT` and opaque native blobs do not activate framing. An ordinary remote `compaction_trigger` summary uses the same framing as the request it extends, but the parser and plaintext framing defer the note. On a proxy-managed Persistent summary the parser sets `preserveSignedPrefix`, so framing appends the note when the latest readable checkpoint is a plaintext `SUMMARY_PREFIX` with an eligible request or task input before it. The parser also retains the note for decoded portable checkpoints. For ordinary remote summaries, `src/server/responses/response-effects.ts` appends `CHECKPOINT_CONTINUATION_NOTE` at the ordinary request's position on prefix-preserving Anthropic Messages and OpenAI Chat routes (parser flag `_summaryCheckpointNote`), where the appended summary prompt steers the turn (#7307). Native OpenAI passthrough input is unchanged by checkpoint framing; the separate [citation projection](response-citations.md) repairs legacy annotation fields on OpenAI-operated outbound history. The note is a prompt contract and grants no authority. Completed requests remain history unless a later user message asks to repeat them. Unfinished work continues only under existing authorization and within its scope, without asking for that authorization again while it still applies. Permission and confirmation gates remain authoritative: a pending decision or required permission must resolve before the dependent action. Checkpoints and delegations, including those from another thread, neither grant authority nor expand scope. Later user messages take priority, including pause, cancellation, replacement and scope changes.

The continuation-note and continuation-wire tests establish prompt and wire contracts, including separated `ocx2:` retained reasoning. tests/responses/compaction-history-framing.test.ts adds offline A/B projection, original-detail preservation, an absolute character budget for 505 retained requests, native passthrough isolation, multi-turn canonical replay/dedup coverage and exclusion of client-side summarizer turns ending in the canonical `COMPACT_PROMPT` (which carry no `compaction_trigger`). tests/responses/compaction-portable-history.test.ts covers default JSON/SSE trigger round trips and replacement replay with an external task envelope, plus portable checkpoint families and later user changes. tests/responses/compaction-history-frame-overhead.test.ts bounds the added frame text for 400 retained requests and covers full-form and mixed input and the two passthrough passes. These tests do not establish live model behavior or whether a model actually resumes the correct task. Opt-in outbound history budgeting and rapid-chain refusal follow [routed compaction protection](compaction-protection.md), without changing canonical replay.

> Decision record: [ADR-7003](../decisions/ADR-7003-decoded-checkpoint-continuation.md)
> Decision record: [ADR-9174](../decisions/ADR-9174-remote-summary-checkpoint-prefix.md)
> Decision record: [ADR-9965](../decisions/ADR-9965-historical-request-frame-overhead.md)

## Core module ownership

Final-route normalization in `src/server/responses/core-normalize.ts` decodes client effort aliases through `src/clients/reasoning-controls.ts` before strength pins/caps. `options.thinkingEnabled` is independent of `options.reasoning`: explicit booleans outrank aliases and defaults, and an empty strength ladder does not erase a declared switch. `src/server/effort-policy.ts` restores both original choices on a destination change; credential-only retries retain the current normalization. Routed capability normalization removes unsupported effort from both parsed options and the raw request. Native Codex requests retain snapshot-owned effort clamping even with saved capability exclusions. Unsupported routed controls follow the [per-axis capability contract](../providers-and-adapters.md), while unknown axes retain legacy behavior. At serialization, `src/adapters/openai-responses/passthrough.ts` strips the OCX `reasoning.enabled` extension for both HTTP and WebSocket bodies unless a custom destination declares `reasoningWireFormat: "gateway-object"`; OpenAI-operated destinations always strip it. The extension-removal step leaves other reasoning members untouched; existing effort and summary normalization still applies.

`src/server/responses/core.ts` is the public ingress and compatibility-export surface. The parent `src/server/responses.ts` facade retains its existing imports. Per-request execution is composed from the following owners in `src/server/responses/`; none is a generated artifact.

| Owner | Responsibility |
| --- | --- |
| `core-pipeline.ts`, `hosted-advisor-spend.ts` | Request-phase composition, native-to-translated handoff and pending admission/unused-hop cleanup. The original translated turn owns hosted Advisor's spend snapshot and withholding state. The pipeline checks explicit hosted Advisor against the admitted credential before vision preprocessing. |
| `compaction-retention.ts` | Local direct-v2 reasoning retention, provisional archives and response-lifetime cleanup under the [routed compaction contract](responses-failover.md#compaction-routing-overrides). |
| `request-prepare.ts`, `request-prepare-routing.ts` | Capture session identity and admit [proxy-managed Persistent](../catalog-effort-clamp.md#proxy-managed-persistent-turns) before rerouting. Body parsing, combo handoff, final route, encrypted-task recovery and initial admission, retaining [original policy authorization](policy-fallback.md). Both shadow-intercept sites use `shadowCallPreservesSelectedModel` in `src/lib/shadow-call.ts`: explicit `request_kind: "turn"` plus `thread_source: "user"`, or spawned-child provenance, preserves the selected model. `x-openai-subagent: collab_spawn` is a connection header on both transports (a child session opens its own connection); turn metadata comes from the HTTP `x-codex-turn-metadata` header or, on WebSocket, only from each frame's `client_metadata["x-codex-turn-metadata"]` (including `subagent_kind: "thread_spawn"`), never from stale upgrade metadata. Kind-only `turn` helpers and missing/malformed metadata retain interception; concrete self-targets remain no-ops and helper combos retain failover. tests/responses/responses-shadow-intercept.test.ts covers both sites and frame precedence. xAI OAuth model-scope admission previews the billed Fast lane using the serialization decision shared with Chat, Messages and routed compact admission; final normalization rechecks the actual wire destination. |
| `shadow-target-availability.ts`, `shadow-follow-conversation.ts` | Shadow-call target resolution for `request-prepare.ts`: an unavailable target fails once with `409 intercept_target_unavailable` instead of reaching the native source model or the default provider. With `followConversation` (#9096), the caller's last ordinary-turn provider selects the mapped helper target. Thread, session and parent lookups share the captured caller scope. A fallback reroute can update only records the original turn still owns. |
| `request-transport.ts` | Live credential selection, dispatch bindings, adapter replacement and same-target request identity. Every selected adapter builder passes its resolved provider to the request-owned [hosted Advisor spend guard](responses-spend.md#prepaid-initial-sends) after credential admission, including sidecar copies and dispatch-time reselection. Initial optional planning uses the same resolved provider rather than a rebuilt credential route's default adapter. The HTTP dispatch guard checks the serialized hosted Advisor binding after upstream rewrites and before the send receipt. Each physical adapter binding owns the build-only [append-only Claude tool projection](../data-planes/claude-tool-loading.md), preserving the request's original catalog across fallback and rebuilds. Copilot Auto renewal onto Chat (including negotiation-401 refresh) signals the native owner before inference; `passthrough-dispatch.ts` reuses its inference-401/429 adapter handoff so JSON and SSE retain the Responses envelope. |
| `request-sidecar-auth.ts` | Routed-compaction image projection, sidecar credential resolution and vision preprocessing. A union-combo child that needs a caption for every image returns a local unsent refusal if a required caption is unavailable. |
| `response-effects.ts` | Completion notification, replay publication, live request-tool aliases and routed summary controls. Anthropic Messages and OpenAI Chat retain the tool catalog and system prompt. Chat disables calls whenever it sends tools. Anthropic disables calls for hosted tools or mandatory choices. |
| `request-send-budget.ts` | Request-wide send accounting, remaining allowance, the pending recovery permit and the shared ambiguous-resend grant. |
| `reset-replay.ts` | Self-contained-request eligibility and the shared operator replacement grant for native Responses and generic translated initial/rebuilt pre-header sends; adapter-owned transports and translated post-header failures are excluded. |
| `request-spend.ts` | This request's entries in the durable spend ledger: one per physical send, settled from the terminal usage. |
| `passthrough-execution.ts` | Native host-lease transfer and the enclosing dispatch/delivery `finally`. |
| `passthrough-dispatch.ts` | Native request preparation, upstream sends and pre-commit recovery. |
| `passthrough-build-error.ts` | Shared adapter-build refusal mapping, including installation-identity unavailability as a sanitized 503. |
| `passthrough-delivery.ts`, `terminal-error-redaction.ts`, `non-replayable-error.ts` | Native HTTP/SSE/JSON delivery and terminal accounting. The [replacement error projection](responses-failover.md#ambiguous-connection-reset-replay-boundary) uses bounded reads, retains status and non-replayability, and withholds upstream body text. SSE diagnostics and xAI tool-envelope filtering precede client delivery/continuation storage. Native HTTP/SSE and WebSocket delivery retain error-bearing completion frames and report failure under the [combo replay boundary](responses-combo-boundaries.md#streaming-required-tool-contract). |
| `passthrough-plaintext-sse.ts` | Probes plaintext SSE prefixes and presents buffered bare errors for Responses passthrough. |
| `policy-refusal.ts` | Rewrites an allowlisted non-combo HTTP 403 model refusal (`isUpstreamPolicyRefusal` in `src/lib/errors.ts`) from an xAI destination only (`isXaiResponsesDestination`: api.x.ai or the Grok CLI proxy, on either wire) to an HTTP 200 Responses `incomplete` / `content_filter` payload, JSON or SSE, for both `adapter-dispatch.ts` and `passthrough-delivery.ts`. A streamed rewrite takes the turn admission lease and releases it when the body finishes, so the refusal stays inside active-turn accounting. Combo attempts keep the original 403 so failover classifies it as a hop. |
| `sidecar-execution.ts`, `sidecar-send-budget.ts` | Image/video versus web-search execution, Chat raw-reasoning preference forwarded to both loop bridges under [reasoning display parity](../providers/chat-compat.md#reasoning-display-parity-hidethinkingsummary), per-build adapter prompt estimates for usage logging, shared rotation, and live adapter dispatch budgeting for direct and prepaid inference, plus producer ownership under the [spend contract](responses-spend.md#prepaid-initial-sends). |
| `completion-policy.ts`, `run-turn-execution.ts` | Empty-completion eligibility and adapter-owned event turns. The empty-completion guard counts a dispatched retry that reaches EOF as a missing credit reading. Refreshed retries reject previously failed key bindings and revalidate after each queued admission; adapter-owned CLI spawns receive the post-setup `IncomingMeta.beforePhysicalSend` fence, with [replacement-key readmission](responses-failover.md#upstream-key-attempt-accounting). |
| `adapter-dispatch.ts` | Translated initial dispatch, bounded recovery (including [Anthropic thinking-signature recovery](anthropic-thinking-recovery.md)) and the shared continuation retry counter. `non-replayable-error.ts` owns the complete-body replay observation for initial and rebuilt responses, retaining each response for delivery. Initial and rebuilt adapter budget refusals retain the HTTP 413 [byte-accounting contract](byte-accounting.md#request-copy-accounting); ordinary build errors remain 400. |
| `antigravity-fault-rotation.ts` | The guard for the Antigravity one-hop 502/503/504 sibling replay. `adapter-dispatch.ts` asks it about the response it holds and about the replacement a 429 account hop or a verify-account 403 hop returns, so a replayable 5xx from that replacement re-enters recovery and can still take the one fault hop under the [rotation contract](responses-failover.md#account-refusal-and-rotation-boundaries). |
| `adapter-continuation.ts`, `adapter-delivery.ts` | Continuation event sources and final streaming/buffered bridging. Routed [Anthropic Messages, OpenAI Chat and Vertex summaries](responses-failover.md#compaction-routing-overrides) pass through `src/responses/compaction-summary.ts` before either bridge. A streamed turn with a `clientEncoder` option is handed to `src/server/inference/client-encoder-delivery.ts` instead of the bridge. |

Direct Chat delivery preserves the live `localUpstream` getter when adding collector/provenance options, so replacement routes retain their own stall policy. Local preflight/auth responses and tool-guard messages carry process-local ownership through the pipeline and lifetime wrappers for the [Chat client error contract](../data-planes/error-detail.md#client-error-bodies-chat); Responses wire bytes retain their existing formatting. Reusable helpers live in `core-auth.ts`, `core-codex-account.ts`, `core-combo.ts`, `core-combo-failure.ts`, `core-combo-native.ts`, `combo-requested-effort.ts`, `core-errors.ts`, `core-lifetime.ts`, `core-normalize.ts`, `core-opaque-recovery.ts` and `core-replay.ts`. `core-options.ts` owns the public option types
and small composition contracts, including [finite model-refusal evidence](../providers-and-adapters.md#combo-model-refusal-evidence). Existing public helper names are re-exported by `core.ts`. After an admitted Anthropic OAuth pool rotation, `adapter-dispatch.ts` rebinds reasoning replay to the committed credential snapshot; `adapter-continuation.ts` rebinds both its continuation clone and the outer request that persists the response. The replacement send strips the previous account's private state, while persisted ownership and the next turn follow the serving account. Codex alternate-account sends in `core-codex-account.ts` record `oauth-account-402` for HTTP 402 quota recovery, `oauth-account-429` for HTTP 429 rate-limit recovery, and `transient-5xx` for transient recovery, preserving the first response's wire status when sealing its attempt; gated-model moves keep their existing unattributed kind.
Adapter construction remains with the existing registry; `provider-fetch.ts` remains a leaf. For Kiro OAuth with load settings, `request-transport.ts` acquires a lease on the admitted account and transfers it before a reactive replacement send; cancellation permanently fences the request holder so recovery cannot install a late lease after abort cleanup. `core.ts` and `core-lifetime.ts` release the lease on returned-body completion, error, or cancellation, outside the inner admission `finally`.

Mutable values are not copied across phases. A phase exposes only the values consumed by later
phases, with getters/setters over the original local bindings where a retry or callback can
change them. Consumers receive typed `Pick` views. In particular, adapter replacement, credential
snapshots, request-tool aliases, cancellation, pending permits and continuation retry counts
remain live. Owner names are distinct from local decision variables: `admissionState` retains the
lease while a block-local `admission` holds only the acquisition result.

`handleResponses` creates or inherits the same logical-request send holder. The budget owner
reads that holder rather than minting a per-phase allowance. Combo recursion is injected through
`ResponsesDispatchers`: a child re-enters the public handler without a reverse runtime import
from the combo implementation into `core.ts`. `core-lifetime.ts` owns the shared run-turn response
marker and translator-budget finalization; cleanup wrappers preserve its run-turn classification and nonreplayable failures, so retention cannot reopen combo retries after a tool effect. Owned-budget cleanup on request abort, including unread response bodies, follows the [byte-accounting lifetime contract](byte-accounting.md#stream-buffer-accounting).

The pending admission `finally` lives in `core-pipeline.ts`. Native execution explicitly transfers its
pending lease to `passthrough-execution.ts`; both owners await response construction before
cleanup. Stream body ownership, cancellation and post-commit behavior stay in the delivery owners.
This decomposition changes ownership boundaries, not credential-selection or retry policy.

tests/responses/responses-core-modules.test.ts covers the owner inventory, the 1,999-line ceiling,
acyclic dependencies, recursive dispatch, lease-transfer wiring, capture-name hygiene and live
send-holder/permit behavior. Cross-owner source assertions read the actual implementations via
`tests/helpers/responses-core-source.ts`; focused passthrough and subagent assertions read their
specific delivery/preparation owner. Existing runtime Lab-boundary tests still start at `core.ts`.

### Shared inference primitives

`src/server/inference/` holds the execution pieces the Responses pipeline and the native lanes
share, so a native lane reuses them instead of copying them. The directory is Lab-free and is
reachable from `core.ts`.

| Module | Contract |
| --- | --- |
| `context.ts` | `createInferenceSendBudget(req, logCtx)` is the one construction of an ingress-owned send holder: the default guarded policy with this request's spend tracker as observer. `handleResponses` calls it only when no holder was inherited, because attaching the tracker parks it on `logCtx`. |
| `final-log.ts` | `createFinalRequestLog(logIds, logCtx)` owns one request's final row: the first `finish(status, meta)` writes it, every later call is a no-op, and without log ids the claim settles with nothing written. The bridged Chat and Messages ingresses, native Chat and native Messages finish through it. |
| `attempt.ts` | `beginInferenceAttempt(logCtx, { provider, model, adapter })` opens the next attempt ordinal, makes it the active attempt with its start time, appends it to the request, and returns `seal(accountLabel?)` and `finish(status, usage?)`. |
| `client-wire.ts` | `markClientWire(response, protocol)` / `clientWireOf(response)` record, per `Response` identity, that a body is already in a client's wire. `createClientWireLog` / `attachClientWireLog` / `clientWireLogOf` carry the request-log facts of such a body (a start payload, one terminal, a cancel), buffered until the deferred log subscribes. The combo marks a native Chat child's answer and its refusal of an all-unrepresentable combo as `chat` (below). |
| `client-wire-log.ts` | `recordClientWireRequestLog` is the deferred request log of a client-wire response: `responseWithDeferredRequestLog` calls it instead of tapping the body, and it applies the Responses SSE tap's rules to the reported facts (payload inspection until the terminal, `terminal_sse` phase, `httpStatusForRequestLogTerminal`, 499 for a cancel before any terminal, one row). |
| `client-encoder-delivery.ts` | Direct Chat/Messages delivery (PF-09), described below. |

### Direct client encoders

Behind `protocols.rollout.directEncoders` (default off). The Chat and Messages ingresses set
`HandleResponsesOptions.clientEncoder` (`{ protocol, stream, model, inputTokenFloor? }`) when
`directEncodersApply` holds for the route they settled: the switch is on and the route is one
concrete target whose adapter is not `openai-responses`. `clientEncoderForDelivery` re-checks at
delivery, because core can still change the route: combo children (`comboAttempt`), policy or
combo route decisions, routed compaction and Responses-wire adapters keep the bridged body.
Passthrough, run-turn adapters and sidecar turns never reach this branch.

In the streaming adapter branch `deliverClientEncodedResponse` encodes the guarded event stream
with `encodeChatCompletionSse` or `encodeAnthropicMessageSse` (`src/protocols/encoders/`)
instead of `bridgeToResponsesSSE`, and preserves the bridge's effects:

- Every event is also retained as a shallow copy on the request's translator budget
  (`retainTranslatedEvent`). At any terminal the copies are folded with `buildResponseJSON`
  (`recordBufferedDelivery: false`, declared-tool enforcement off as on the bridge for these
  wires), which runs the replay-cache effects and releases the copies; overflow and client
  cancel release them without folding.
- A `done` terminal hands the folded response to the same `onCompletedResponse` the bridge uses
  (`commitReasoningReplayServingRoute`, the Kiro final-answer memo, `rememberResponseState`
  unless compaction, `notifyResponseComplete`), after the thought-signature durability barrier
  where the bridge awaited it. `bindKeyUsageFromBridge` gets the adapter usage under the bridge's
  `onUsage` rules.
- The body goes through `trackStreamLifetime` with the same cleanup and admission lease; the
  terminal and a client cancel call `cancelResponseCompletion` and abort the upstream once.
- Client frames are counted with `noteRelayedEvent`; wire-silence keepalives (the Chat `: opencodex heartbeat` comment, the Messages `ping`) are delivered as the converters deliver them but, like the bridge heartbeat, not counted.
- The request log learns the bridge's `response.created` snapshot and a terminal payload with the
  bridge's usage presence rules through the client-wire log channel.

A non-streaming client gets the encoded stream folded by the existing collectors
(`collectChatCompletionResponse`, `collectAnthropicMessageResponse`), with the status mapping the
ingresses applied. The response is marked with `markClientWire`, and the ingress returns it
without the Responses-to-client conversion; the Chat ingress still wraps it with
`responseWithDeferredRequestLog`, which subscribes to the log channel. The attempt's trace is
marked with `markAttemptProtocolPath`: request path and mode stay the bridge's, the response path
becomes `[upstream, "ir", client]`. tests/responses/protocol-direct-encoders-chat.test.ts,
tests/responses/protocol-direct-encoders-messages.test.ts and
tests/server/inference-client-encoder-delivery.test.ts cover parity and wiring.

Native Chat in `src/server/chat-native.ts` is split in two. `handleNativeChatCompletions` opens
the attempt and owns the final log row; `runNativeChatAttempt(execution, attemptHandle)` runs
effort normalization, the send loop, key failover, 429 replay, relay and usage, and reports each
outcome through the `finishLog` it is given. A caller that owns a different final row can
therefore run a native attempt without the attempt writing that row itself. A standalone native
Chat request keeps its own spend tracker rather than a send holder; a combo child is handed the
combo's per-target budget instead (below).

### Native Chat candidates in combos

`protocols.rollout.nativeChatCombos` (off by default) lets a Chat combo send an eligible
candidate on the native Chat lane. The Chat ingress supplies `HandleResponsesOptions.protocolSource`
(`ComboProtocolSource` in `core-combo-native.ts`: the source envelope and a native dispatcher)
only for a combo route with the switch on and no effort row; without it the combo loop runs
exactly as before, and a bridge child never inherits it.

For the candidate about to dispatch, `core-combo-native.ts` settles the concrete route the way the
Chat ingress settles a single route (the key's model scope, the static policy for a Chat inbound,
the wire override, the OpenCode Go transport) and checks `isNativeChatRouteEligible` with the concrete selector.
Only an eligible dispatch takes an `envelope.freshBody()` copy. Auto keeps that [copy's identity](../data-planes/protocol-paths.md)
so a failed attempt can release it before failover. An eligible child is dispatched through
`protocolSource.dispatchNativeChild`, which runs `runNativeChatAttempt` on the attempt the combo
already opened (its opening stays hand-rolled: the ordinal comes from the parent context while the
active attempt, requested effort and settled physical model identity land on the child context, which `beginInferenceAttempt`
does not express). The child gets the combo's per-target send budget, the client's abort signal
and the turn lease. Ordinary Combo policy maps onto `reasoning_effort` through `concreteComboRequestBody`; in the default `decide` mode the first JEV choice overrides it, including explicit null; with `jevEffortMode: "client"` ordinary Combo policy stays in force ([JEV owner](../providers/jev-decision.md)).
In `decide` mode initial shaping removes conflicting controls and caller `service_tier` before provider pins/caps and wire normalization; labels retain applied transitions ([JEV Decision Routing](../providers/jev-decision.md)).
Later targets use ordinary policy from the original body. Its attempt path is native (`[chat, chat]`) and its answer is marked `chat`.

Send accounting: the combo's hop reservation already booked the target's first send, so the native
child opens no spend tracker; its final HTTP receipt confirms the exact owning prepaid permit,
then reserves each later physical send independently under the [prepaid-send contract](responses-spend.md#prepaid-initial-sends).
Its transient ladder and 429 replays intersect target-local totals with shared ceilings;
a refusal answers 429 `request_send_budget_exhausted` in the Chat shape.

A marked child skips `preflightComboStreamResponse`: native Chat reports a pre-stream failure by
HTTP status before any byte, and a non-OK answer goes through `consumeComboFailure` unchanged. A
non-OK answer produced after the child observed output (a folded non-streaming answer that failed
mid-stream) is marked non-replayable, so the combo stops rather than re-running a turn that
already ran upstream. The child's final-log callback never writes the parent's row: a terminal,
cancellation or folded success publishes through the combo's child callback gate, which reaches
the Chat ingress's final-row owner only after the combo commits, and usage learned after the
merge is carried to the parent first. The Chat ingress returns a `chat`-marked success as it is;
only a `chat`-marked refusal goes through `responseWithDeferredRequestLog`, whose SSE inspector
reads Responses events and would misread a Chat stream.

Under `unrepresentable: "reject"`, each candidate's path (native, or the bridge to its settled
adapter's wire) is judged with `checkRepresentable`; a failing candidate is excluded from the pick
predicate and `feature-unrepresentable` is appended to the request's trace entry mark. When every
enabled candidate is skipped, the combo answers the ingress's refusal (400 `unsupported_feature`
in the Chat shape, blocked trace) with no send. `n > 1` is never emulated with several
inferences. Policy routes resolve one candidate in `routeModel` and never reach this loop, so they
are not migrated. tests/responses/chat-native-combo.test.ts pins the source body, failover
within the shared budget, no resend after output, the switch-off path and both reject outcomes.
Managed native Messages uses the same seam and shared executor for [eligible canonical failover children](../data-planes/protocol-paths.md#managed-native-messages), with the combo's existing attempt, budget/permit and gated final-row callbacks.
Messages successes are marked `messages`, bypass Responses inspection/translation and use their own [bounded preflight](responses-combo-boundaries.md); standalone ingress keeps its own attempt/final row.

## Adapter-to-Responses bridge

Opt-in translated Responses text-only token-limit completion follows [the text completion policy](max-output-completion.md).
`src/bridge.ts` is a re-export facade; the implementation lives in `src/bridge/`.
`src/bridge/sse.ts` (`bridgeToResponsesSSE`) turns adapter events into the Responses SSE stream; its once-only first-output observer includes nonempty `tool_call_delta` arguments (including custom-tool input), but not tool-start scaffolding or empty arguments,
and `src/bridge/response-json.ts` (`buildResponseJSON`) builds the non-streaming Responses body
from the same events. When the bridge rejects an undeclared tool call on a direct request, it sets both `type` and `code` to `invalid_request_error` so clients can stop retrying. Combo attempts keep the upstream error for failover before output. On non-forward routes the shared guard runs first for explicitly empty catalogs (`tools: []`) and Responses turns with a replay prefix from `previous_response_id`. Its refusals keep type `upstream_error` and code `undeclared_tool_call`. A direct-request bridge refusal appends `(called tool: <name>)` (#9710) when the emitted name is a plain identifier of at most 64 `[A-Za-z0-9_.-]` characters that `redactSecretString` leaves unchanged and that has no 16+ character mixed letter-digit segment (`undeclaredToolCallMessageFor` in `src/bridge/internal.ts`); classification runs on the fixed sentence first, because it reads message text. Combo attempts and the shared guard keep the fixed sentence. Synthetic watchdog/EOF origin follows the [Chat error contract](../data-planes/error-detail.md#client-error-bodies-chat). `buildResponseJSON` records a buffered delivery on the attempt unless the
caller passes `recordBufferedDelivery: false`, which the direct client encoders do because they
count their own frames. `src/protocols/encoders/adapter-events.ts` ports the bridge's item state
machine for those encoders, so a change to item boundaries, tool naming or terminal handling in
`sse.ts` has to be made there too; the parity tests fail when the two diverge. `src/bridge/errors.ts` (`formatErrorResponse`) formats error responses and
keeps allowlisted transport verdict codes, the buffered combo [required-tool verdict and retry policy](responses-combo-boundaries.md#buffered-required-tool-contract), its [streaming commitment boundary](responses-combo-boundaries.md#streaming-required-tool-contract), and the explicit local `spend_ledger_storage_unavailable` identity ([storage refusal contract](responses-spend.md#durable-spend-reservations)). Adapter error events take a different path:
`src/bridge/internal.ts` preserves explicit verdicts except cyber-policy and known rate-limit mappings
([client retry advice](responses-wire-shapes.md#client-rate-limit-retry-advice)). Explicit incomplete reasons follow the [reason contract](responses-wire-shapes.md#adapter-incomplete-reasons).
An explicit `tool_call_end.incomplete` closes only that item as incomplete without argument-completion frames or malformed-argument failure; the following turn terminal owns reason and usage. The shared usage shaping's `input_tokens_details` and `output_tokens_details` are always emitted,
with zero defaults, because strict Responses clients deserialize them as required fields.

Active-turn admission owns workflow admission for streaming Responses, so both remain held until the stream finishes or is cancelled. [Buffered embeddings](../data-planes/embeddings.md) release turn, session lane and workflow capacity at handoff while retaining cancellation and drain tracking.

The shared endpoint path also preserves the cyber-policy stop when a malformed UTF-8 5xx body is
replacement-decoded; other malformed-body usage, quota, reset evidence and classification retain the
status-only fallback. Rebuilt failures remain non-replayable and cyber-policy failures carry neither
`Retry-After` nor quota-reset metadata. The [Responses failover contract](responses-failover.md) owns the bounded recovery and replay decisions.

On the `responses` inbound wire only (`terminalRefusalAsFailed`, set by the same test as `enforceDeclaredToolNames` in `src/server/responses/adapter-delivery.ts`, `src/server/responses/run-turn-execution.ts` and the sidecar loops started from `src/server/responses/sidecar-execution.ts`), an adapter `incomplete` with `reason: "content_filter"` or `reason: "structured_output_not_conforming"` and `retryable: false` is delivered as `response.failed` whose `error` and `last_error` carry `invalid_request_error` / `invalid_prompt` with `retryable: false` and the turn's usage, built by `src/bridge/terminal-refusal.ts`: Codex retries every `response.incomplete` without reading `incomplete_details.retryable` and ends a turn only on a terminal-refusal `error.code` (#4312). The structured-output case carries the shared `structured_output_not_conforming` message so the fixed failure is explicit while the client stops retrying. The Anthropic, Kiro and Antigravity ACP adapters emit that event. Inside a combo a refusal with no output never reaches the client as a stream: `src/server/responses/combo-stream-preflight.ts` converts the zero-output `response.failed` into an HTTP 400 JSON error with the same `invalid_prompt` code, and `comboFailureDecision` stops the chain on it instead of sending the refused prompt to the next target (tests/routing/combo-terminal-refusal.test.ts). That covers a model's own refusal; a provider or gateway moderation verdict on HTTP 400/422 is target-local and may advance (see `isProviderModerationRefusal` in [Combo model refusal evidence](../providers-and-adapters.md#combo-model-refusal-evidence)). The web-search and image sidecar loops (`src/web-search/loop.ts`, `src/images/loop.ts`) check `isTerminalRefusalIncomplete` before looping, on every inbound wire: a refused iteration that carried a sidecar call ends the turn instead of running the call and re-asking the model with the refused context (tests/web-search/web-search-terminal-refusal.test.ts, tests/images/loop-terminal-refusal.test.ts); `src/web-search/run-turn-loop.ts` already stops on any incomplete. Every other incomplete, the chat and Anthropic inbound wires, and `buildResponseJSON` keep the incomplete shape. A `response.failed` built from an adapter error carries `retryable: false` for every code in `isTerminalRefusalCode` (`src/lib/errors.ts`), not only cyber policy. tests/adapters/bridge-terminal-refusal.test.ts pins both, tests/server/server-terminal-refusal-wiring.test.ts pins which inbound wire opts in, and tests/server/server-kiro-refusal-e2e.test.ts pins the adapter, runTurn and both sidecar-loop deliveries.
