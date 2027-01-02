# Codex installation identity

`src/server/ws-bridge.ts` preserves the turn abort callback when it installs the stream pump cancellation callback, so local WebSocket cancellation also ends upstream work and finalizes the turn.

Responses rotation carries request-local visited slot and member-plus-workspace identity sets into authentication.
Duplicate slots for the same member identity leave candidacy before ranking while distinct Team/Business members sharing a workspace remain eligible. Each selected credential
passes the existing generation, caller scope, account policy and dispatch checks.

For canonical Codex login, a concrete model with an explicit Blue selector requires a confirmed grant for that model, including on compact sends and account replacements. `src/server/responses/codex-daybreak-wire.ts` binds the check to the prepared credential and rechecks its current grant at dispatch. A caller-owned main candidate uses its own roster. Neither a thread preference nor another account's catalog grants access.

When a native loopback turn omits its program, `src/codex/thread-daybreak.ts` checks the indexed, unarchived thread in the effective Codex SQLite home. Only the thread's own ID, matching model and OpenAI provider can supply its current enabled preference. An explicit program takes precedence. Each eligible request uses a short read-only transaction, with no preference retained across turns. This selects a program before account selection and leaves credential ownership and grant checks intact.

`src/codex/installation-id.ts` derives a stable UUIDv4-layout identity from the canonical
ChatGPT account ID using HMAC-SHA256 with a private, persistent 32-byte
`codex-installation-secret` under the OpenCodex config home and the domain
`opencodex-codex-installation-id-v1`. The UUID version and variant bits follow RFC 9562 §5.4;
the remaining bits are deterministic HMAC output. Tokens, slot aliases and caller installation IDs
are not inputs. Atomic no-replace publication selects one complete secret across processes;
corrupt or unreadable secrets are refused rather than replaced. POSIX mode is 0600; Windows uses
the shared required secret ACL hardener on the parent and empty temporary file before writing any
key bytes. Each secret file's required hardening protects its DACL from inheritance before bytes
are written or read; optional parent or sibling ACL work does not refuse derivation. Real
secret-file or creation-directory hardening failures still fail closed.
`src/server/responses/passthrough-build-error.ts` preserves this refusal even after auth preparation.
Required operations return a sanitized retryable 503 on identity failure; optional helpers disable
themselves without aborting an independent routed request.

Gated model selection uses the account's observed model list. A local HTTP 400 can report
unconfirmed access when the list is inconclusive; a confirmed omission establishes denial only
for the checked account and at an adequate client version.

`src/codex/auth-context.ts` and `src/codex/auth-context-provider.ts` carry the selected Pool identity
in the runtime provider override. Main-pool success and refusal evidence require a live captured dispatch. Automatic selection checks current exact model refusals before
creating that credential context. Explicit selectors and manual pins retain their selection. Only `kind: pool` rewrites existing installation headers and
client-metadata fields; `main` and `main-pool` preserve caller values. Absent surfaces remain absent
and do not read identity storage. Provider overrides carry account credentials; derivation occurs
only when a wire installation surface exists. Empty credential/routing headers remain omitted,
while empty installation and turn-metadata headers retain their existence gates.
Ultra Fast Pool contexts retain that admission policy through credential refreshes and retries.
`src/codex/ultra-fast-dispatch.ts` rechecks the live account allowlist and current exhausted usage
windows at the physical-send guard before every HTTP, WebSocket and compact send, refusing with the
existing temporary-availability response without changing the selected account or requested tier. A
caller-owned main credential consults main quota only when the outgoing headers match the observed
quota identity.
`src/codex/forward-transport-headers.ts` also isolates a present installation field inside native
turn metadata and strips caller attestations from substituted credentials. Its selected-header merge
prevents removed identity fields from reappearing through provider defaults.
The forwarded metadata includes root turn, cyber program, memory generation, image turn and trace
headers. The account routing override is excluded from the shared allowlist; canonical Responses,
WebSocket, compact and image dispatches accept it only with the caller's own Bearer. Responses
authentication restores it after materialization under that same rule. Pool and substituted main
credentials do not carry it, and selected-header merges remove it. Routing hints omit the default tier.
Its `FORWARD_HEADERS` allowlist also carries Codex's stream-exclusion requests, `x-codex-exclude`
and `x-codex-exclude-stream-fields`, to the canonical destination only. These requests keep the
backend from echoing the tool catalog and per-item usage attribution, and from sending delta sequence
numbers or preliminary reasoning ciphertext. No canonical-path consumer reads those fields; sequence
numbers are validated only when present. Destinations OpenCodex does not operate never receive the
headers (tests/codex-integration/codex-metadata-integrity.test.ts).
For an object with a nonblank string `installation_id`, including one already matching the selected
identity, turn-metadata JSON is canonicalized and escapes every code unit outside
printable ASCII: `JSON.stringify` escapes U+0000–U+001F (with short forms such as `\n` and
`\t` where JSON defines them, `\uXXXX` otherwise), and U+007F and above become `\uXXXX`. The
header stays a valid HTTP field value and JSON-decodes to the same metadata; the client-metadata
copy uses the same form. Pool turn metadata is bounded to 32 KiB of canonical UTF-8, measured on
the unescaped rewritten JSON, and the escaped output is capped at 96 KiB (escaping grows
non-ASCII text at most threefold; DEL-heavy values past the cap are refused). Raw input above
96 KiB is refused before parsing. Invalid JSON, non-objects, and objects without a nonblank string
`installation_id` pass through unchanged up to 32 KiB raw and are not guaranteed header-safe.
Because the bound is on canonical JSON, an accepted escaped value re-enters unchanged, so the
Responses path can isolate it during auth materialization and again in the policy recheck.
Larger values refuse the send with the same
sanitized identity error instead of passing unprojected bytes through; main and main-pool
retain their original values. Routed compact handoffs preserve present empty installation and
turn-metadata headers, so the final selected account applies the same rule as a direct send.
Credential admission excludes blank canonical account IDs. Each shared Pool header, turn and
client-metadata projection also refuses a blank identity before any early return, including
metadata-free frames; main and main-pool remain outside this validation.

`src/adapters/openai-responses/transport.ts` and `src/adapters/openai-responses/passthrough.ts`
apply the same identity to HTTP headers and a cloned client-metadata map. The serialized body feeds
`src/server/responses/codex-ws-request.ts`; WebSocket preparation preserves these existence gates.
The inbound `buildResponsesWsData` contract in `src/server/ws-bridge.ts` keeps the observational usage client separate from the admitted replay principal. `src/server/index/serve-options.ts` passes both; client classification never grants replay authority.
For an unidentified loopback WebSocket, the upgrade also mints a separate opaque replay scope bound to its own thread. `src/server/index/websocket-handler.ts` retains it only for that socket and releases it before cancelling on close. It grants no credential, history or notes authority; keyed callers retain the durable principal path. The [Responses replay contract](../transports/responses.md) defines its memory-only retention and refusal boundaries.
An inbound `response.cancel` aborts the active turn locally and invalidates its frame ownership. Later turns retain the socket and acquire their own cancellation state. tests/responses/ws-capacity-reclamation.test.ts exercises cancellation during an upstream stream.
An idle socket ignores cancellation unless its latest provider Persistent step paused for a tool result, a local compaction or a [queued user update](../catalog-effort-clamp.md#proxy-managed-persistent-turns). An explicit cancel with an omitted, empty or matching `response_id` stops that step only. A new `response.create` or disconnect drops the socket's callback and leaves an authorized HTTP continuation possible. A later provider send invalidates the old callback.
Cancellation before the first accepted response frame also prevents a later write on that socket from settling the cancelled turn's [quota attribution](../dashboard-and-usage.md#upstream-key-account-attribution).
`src/server/responses/codex-ws-pool.ts` includes immutable outgoing headers and account in its reuse
identity. `src/server/ws-bridge.ts` isolates explicit Pool header overrides as well.
Its inbound handshake snapshot also retains caller-supplied `user-agent` and
`x-codex-app-version`, so reconstructed turns do not lose the original client identity.
Provider egress applies its own metadata policy without synthesizing absent caller metadata.
Bun's HTTP transport can still add its default User-Agent when none is supplied.
`src/server/responses/core-auth.ts` restores User-Agent and provider-selected metadata after
credential materialization for Responses turns and compact handoffs. The copier fills only
missing fields, so a selected Pool installation identity is never replaced with the caller's.
The same restoration runs on every later physical send of one turn: the 401 refresh replay in
`refreshPoolForwardAuth`/`refreshNativeMainForwardAuth` and the alternate-account rebuild in
`src/server/responses/core-codex-account.ts` reapply the permit after their credential
materialization, so a rebuilt header set cannot silently drop the caller fingerprint or derive
the wrong account's installation identity. tests/responses/pool-retry-client-metadata.test.ts
pins both physical sends for quota failover and 401 replay.
Native compact in `src/server/responses/compact.ts` projects the body per physical send, so a quota
failover uses the newly selected account ID. Alternate construction reports identity failures as
503 instead of treating them as absence of an eligible account, while recording the first
account's completed rejection and quota headers without attributing a send to the alternate.
The first native compact send and a credential replay each enter the
[usage attempt log](../usage-client-attribution.md#credential-recovery-attempts) at guarded dispatch.
`src/server/context-history.ts` and `src/server/memories.ts` apply the same clone
and header contract. `src/server/search.ts`, `src/server/images.ts` and `src/server/live.ts`
retain the selected context and project cloned client metadata immediately before each physical
JSON send, including live's converted multipart session. Live inspects JSON content independently
of Content-Type; non-JSON SDP retains its original bytes. Their selected headers authoritatively
replace or remove mixed-case provider identity defaults; main and main-pool preserve caller values.
For hosted search, the selected pool account's network route takes precedence over the provider
route. A caller's own bearer retains the process route. A local routing refusal releases the
probe lease without recording an upstream connection failure.
Hosted search passes a configured deadline over 200 seconds to the transport as an idle budget.
The search signal still enforces the total deadline and caller cancellation.
A [search 429](../data-planes/search.md) only puts the account on cooldown when the response
names an account, organization or project usage limit.
Vision, audio and sidecar credential selection share materialization.
Dictation in `src/server/audio-dictation.ts` has a 600,000 ms recording budget and
opts into a separate 60,000 ms finalization window after a validated `session.close`.
`src/server/index/live-sideband.ts` replaces the recording timer on that event;
expiry and cancellation retain the existing authenticated transport cleanup and lease ownership.
Recording and finalization budget expiry is neutral for account health; an upstream connection timeout remains a timeout.
The forwarded session TTL does not shorten the recording budget; other audio transports do not opt in.
Dictation validation also accepts ScribeTray's bounded identifiers, stop-request capability,
language, asset mode `none`, minimal server VAD, and nonterminal `audio.flush`.
Optional VAD values retain their numeric bounds; start/close ordering and PCM checks remain enforced.
`src/server/audio-live.ts` projects the authenticated call's cloned session before JSON or
multipart serialization and returns a sanitized 503 without sending on identity failure.
Its socket resolver and `src/server/audio-dictation.ts` carry the selected auth context through
`src/server/index/serve-options.ts` into the socket data. Native sideband upgrades retain the
same context. `src/server/index/websocket-handler.ts` and `src/server/index/live-sideband.ts`
apply Pool projection at every immediate or queued upstream frame send, including JSON carried
in binary frames. Unchanged frames retain their original bytes and encoding; derivation failure
closes the relay with a sanitized reason without forwarding the failed frame or the queue tail.
New inbound Responses inference turns retain the handshake's parent/thread headers and pass through
the same workflow admission as HTTP before dispatch or native control ownership. Their workflow
lease follows the active turn through terminal output and cancellation; an admission refusal is
framed as the same local 429, including its workflow-refusal header.
The optional availability probe in `src/server/claude-messages.ts` treats an installation-identity
failure as helper unavailability, allowing an independent native Messages route to continue.
Caller-forward Messages applies [Auto at Standard](../transports/responses.md#routed-service-tier-capability)
to a copy of the request body. The caller's authentication and identity headers remain unchanged.
`src/codex/affinity-debug.ts` reports only process-local keyed equality tags, never raw identities.
The regression contracts are in tests/codex-integration/codex-installation-id.test.ts,
tests/codex-integration/codex-installation-wire.test.ts,
tests/codex-integration/codex-installation-acl.test.ts and
tests/responses/codex-installation-failover.test.ts; auxiliary wire coverage is in
tests/codex-integration/codex-installation-sidecars.test.ts. Native Messages fallback is covered by
tests/claude-integration/claude-installation-helper.test.ts.
Authenticated live and frame contracts are covered by
tests/codex-integration/codex-installation-live-http.test.ts and
tests/codex-integration/codex-installation-live-ws.test.ts; compact empty-header and turn-size
contracts are covered by tests/responses/codex-installation-compact-empty.test.ts and
tests/responses/codex-installation-turn-limit.test.ts.

The Claude bridge carries its private pool identity through Codex selection; see [Claude affinity](../data-planes/inbound-compat.md#claude-affinity-at-final-go-dispatch).

## Claude system prompt placement for GPT-6.2 and GPT-6.3

The canonical Codex Responses adapter sends the translated Messages system prompt as the first
`developer` item for GPT-6.2 Sol/Astra and GPT-6.3 Astra, so it participates in prefix caching. The projection
uses the final outbound model and only changes the outbound copy. Cache keys and chronological
system messages retain their original translation. Native Responses requests and compaction
retain their existing prompt envelopes.
