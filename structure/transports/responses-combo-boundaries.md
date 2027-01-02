# Combo Streaming Boundaries

## Client model identity

Combo dispatch in `src/server/responses/core-combo.ts` keeps its routing selector separate
from the original branded client label. Generated overflow envelopes use that label for
response models and fixed local wording; failed rewritten-turn request rows use only client
or catalog model identities. Synthetic children carry the label through their existing
options. Service diagnostics follow the [producer bounds](../ops/service-logging.md#combo-diagnostics).

## Per-target speed

With target `speedTiers` configured, every Combo attempt applies the selected target's own allowed
speeds from `src/combos/`. An omitted or empty list within such a Combo means standard speed.
The Responses normalizer and native Chat path remove an accelerated caller tier before
serialization when the target forbids it or its final wire lacks confirmed support. A globally
forced Fast tier replaces caller intent before the permission and capability checks. Native Messages also drops a
disallowed accelerated caller tier. The xAI wire preview uses the same decision as
normalization, and router-collapsed Combo selections keep the selected target's policy. A
cross-provider redirect uses standard speed when the Combo has explicit permissions. A later
attempt starts from the original caller selection and evaluates its own permissions. In
`src/server/responses/compact.ts`, Combo `--fast` selectors carry canonical `priority` through
the replay so each attempt serializes its own tier. Speed
restrictions leave target selection and the metered-target consent checks in place. See the
[catalog policy](../catalog.md#shared-catalog), tests/codex-integration/native-ultrafast-picker.test.ts,
and tests/responses/responses-compaction-override.test.ts.

## Context-window refusals

`isDefiniteContextOverflow` in `src/lib/context-overflow-verdict.ts` (re-exported by
`src/combos/failover.ts`) reads bounded innermost provider messages. Negation-aside matching starts at words or commas; a separate pass consumes surrounding whitespace once within each 120-character lookbehind, preserving newline and clause-boundary behavior.
OpenAI context-length wording keeps its substring match; Anthropic `prompt is too long: N tokens > M maximum`,
Bedrock `input is too long for requested model`, provider messages confirming the conversation/input has reached or passed its model context limit, a prompt that is too long for the model's context window, a window/length/limit that is full, exhausted, at its limit or has been exceeded, and `Please reduce the length of the messages or completion`
count only in the innermost provider message (the anchored verdicts need the provider message to start with them, while the explicit too-long/context-window wording may appear inside it), so a validation error or SDK wrapper that echoes them is not
evidence. A negator that governs the overflow wording denies it, and capacity prose about the service keeps its
cooldown instead of authorizing a hop. Structured error messages and bounded string-valued JSON `error` fields can carry the leaf message. Parameter validation (`invalid_value`/`invalid_type`, a `param` outside the conversation and token
budget fields, `Invalid '<x>'`, Pydantic `input_value=`) never counts. This shared detector grants a
target-local hop before the generic HTTP 400 stop, without recording a cooldown. Code-only evidence
beside unrelated prose, malformed envelopes and arbitrary shorten-parameter requests stay terminal.
Cancellation, hard policy refusals, non-replayable attempts and the streaming commit boundary still win.
`src/server/responses/core-combo.ts` retains the first confirmed HTTP 400 context refusal and its child
diagnostics for exhaustion (including remaining replay-incompatible or unconsented metered targets)
or a refused later send budget. Later fatal errors and explicit fallback-policy refusals return immediately.
Every physical attempt retains its own send count and usage. Coverage: `tests/helpers/combo-context-overflow-cases.ts`
(registered by tests/server/server-combo-failover-e2e.test.ts), tests/server/server-combo-reasoning-replay-eligibility.test.ts
and tests/responses/responses-combo-exhausted-error.test.ts.

## Unoffered tool-call refusals

`isUnofferedToolCallRefusal` in `src/combos/failover.ts` recognizes the provider verdicts for
target-local model failures: that a model called a function the request never offered (`The model
called a function that was not offered in tools.`) alongside the parser control-marker refusal
(`The model returned an unexpected parser control marker; no output was published.`). The match is
anchored to each sentence inside a bounded envelope walk — closed code/type/param sets (applied again inside an object-valued `param`), competing
diagnostic carriers and a contradicting root message all fail closed — so quoted or reflected
occurrences cannot impersonate the verdict. `consumeComboFailure` classifies the intact bounded body
and passes the verdict through `unofferedToolCallRefusal`, because the 500-character display prefix
would leave a long envelope unparseable. Like the other pre-output 400 hops it advances the combo
without cooling the target: the model hallucinated the call or control marker on this target, the
request itself fit, and the refusal arrives before any output commits. Coverage: tests/routing/combo-unoffered-tool-refusal.test.ts.

## Reasoning-effort diagnostics

`src/providers/reasoning-effort-diagnostic.ts` checks the complete diagnostic before it parses
fields or scans prose. `src/providers/reasoning-metadata.ts` calls it when planning a rung downgrade. Both automatic effort repair and its default conflict check accept at most 1,024
UTF-16 code units. Effort repair rejects longer diagnostics in full, without truncating them
or using a prefix to downgrade the request or learn a rejected effort.

Exact-refusal Combo and policy fallback allow up to 16,384 UTF-16 code units for the complete
envelope, which can include unrelated metadata. Each diagnostic prose scan still has a
1,024-unit limit. A conflicting diagnostic field anywhere in the accepted envelope vetoes fallback.

Field-separator patterns avoid overlapping whitespace runs. Optional field labels match whole words.
An unquoted verb phrase such as "cannot use parameter" stays prose. Quoted or separately named
fields still participate in the conflict check. The input limit bounds the remaining heuristics.

## Buffered required-tool contract

Before selection, `src/server/responses/core-combo.ts` excludes resolved Meta Responses destinations
for well-formed mandatory `tool_choice` selectors, including direct hosted/MCP choices and required allowed-tools lists. MCP's optional name may be null; an invalid name or server label still abstains. Normal and
recovery picks share the check, resolving the inbound wire's static model policy and actual Responses
transport URL; malformed and unknown selectors retain their ordinary error path. The next target
receives the original selector, and an all-Meta exhaustion names the constraint before any send.
The child parser accepts `tool_search`, `computer_use` and `image_gen` as recognized hosted choices.
Its raw body preserves the selector; existing destination compatibility, including routed private
tool-search lowering, still applies after parsing. Chat translation maps a direct `tool_search`
choice to its existing synthetic function name. MCP null names also parse inside required allowed-tools lists; function/custom null names remain invalid. For ordinary turns, selection skips a Chat destination that would change a mandatory choice to auto or none, including a model with an auto-only policy. Exhaustion reports the tool-choice constraint. [Routed Chat compaction](responses-failover.md#compaction-routing-overrides) disables calls for the summary, so a mandatory choice from the ordinary turn does not exclude that destination. Eligibility resolves synthetic Fast/effort selectors before model policy, matching child request preparation while preserving exact configured IDs.
For `required` with nonempty declarations at the top level or in `additional_tools`/`tool_search_output`, final preparation and Copilot renegotiation check the full parsed tool union; an empty union refuses Chat unless top-level hosted search belongs to later sidecar injection. Static candidate checks defer this decision until parsed tools are available.
Registered OpenAI API virtual models resolve to their wire model before adapter and auto-only policy checks, using the same registry resolver as child normalization. Other providers and unregistered IDs remain literal. Coverage: tests/server/server-combo-required-tool-contract.test.ts.

Required allowed-tools lists containing MCP entries also exclude Chat: a function name cannot retain
the MCP server's ownership, even when a client function has the same name. The shared predicate in
`src/server/responses/combo-required-tool-contract.ts` also guards direct Chat destinations after final
normalization in `src/server/responses/request-prepare.ts`. An incompatible direct route returns 400
before dispatch; an authorized policy candidate uses the [local policy refusal](policy-fallback.md)
so another originally eligible destination can serve the unchanged choice.
Copilot targets that negotiate Auto defer the static eligibility verdict to the child's final wire
and model check. A locally minted policy-candidate refusal survives failure rebuilding and permits a
hop without inferring authority from its serialized code or text. Non-replayable responses and spent
replacement grants still stop before this local-skip branch. A local candidate refusal does not cool
the target, so later compatible requests can select the healthy target again. tests/providers/github-copilot/github-copilot-auto-runtime.test.ts
and tests/adapters/translator-budget-lifetime.test.ts cover negotiation and refusal provenance.
On target-ladder exhaustion, a private tool-specific refusal identity yields the existing 503 combo-unavailable diagnostic only while every observed failure has that identity. Any generic local or upstream failure keeps the ordinary exhaustion result; copied error bytes cannot acquire the identity. A denied later send reservation keeps the retained failure instead of projecting this diagnostic. The diagnostic describes attempted targets, without claiming that eligibility-skipped targets were tried.

Before combo success bookkeeping, native delivery in `src/server/responses/passthrough-delivery.ts`
uses `src/server/responses/combo-required-tool-contract.ts` to check successful native
`openai-responses` JSON children with explicit required or named function/custom choices.
Only a parsed `completed` output array can prove a violation. A missing required call becomes
502 `required_tool_contract_unsatisfied`; normal failure handling owns target eligibility,
send budgets, fallback consent and spent-replacement refusal. Usage remains on the failed attempt.
Hosted calls satisfy an any-tool requirement only for a declared mapped capability. A mismatched
hosted call returns HTTP 400 with the same code, marked non-replayable and carrying
`x-should-retry: false`, because it may already have executed. Error formatting retains that client policy.
Provider-executed custom calls use response ownership and `isAuthorizedProviderExecutedCall` in
`src/server/responses-undeclared-tool-guard.ts`; a hosted call cannot masquerade as a client custom call.
Unknown tool declarations abstain; incomplete, failed and opaque payloads retain delivery.
Judgment precedes local hosted-image display projection, which replaces image calls with messages;
canonical SSE buffered for JSON callers is judged after restoration and before that projection too.
Accepted bodies retain response tool ownership and preinspection identity, with stale representation
headers removed after decoding. Existing non-replayable responses bypass inspection.
The guard uses the [exact internal media-type match](inventory.md#internal-response-media-types)
for JSON too: mixed-case JSON is inspected, while unrelated types and JSON names inside parameters
remain unread. Native delivery applies the same rule before choosing its SSE or JSON decoder.
Translated Chat, runTurn and native Chat terminal owners stay outside this buffered guard.
The streaming sibling below uses the existing inspector and rewrite readers; it never replays output.
`src/lib/errors.ts` declares the code and `src/bridge/errors.ts` preserves it through combo error
formatting without overriding cyber-policy precedence. Regression coverage lives in
tests/server/server-combo-required-tool-contract.test.ts, including the 151-tool call/result cycle.

## Streaming required-tool contract

For native `openai-responses` combo children requested with `stream: true`,
`src/server/responses/combo-required-tool-stream.ts` applies the same explicit required/named
contract derived from the caller body, independently of outbound capability filtering. Acceptable
calls retain caller-declared identities through the shared restorers. The adapter records authorized
hosted substitutions in `AdapterRequest.hostedToolSubstitutions` during the build step that applies
them; delivery reads that metadata and body from the request that produced the stream, including
in-place queued revalidation in `src/server/responses/request-transport.ts`. Every build supplies an
array, including empty, so removing a preference cannot retain an earlier build's authority.
`src/server/responses/combo-required-tool-fulfillments.ts` accepts `image_generation_call` for the
replaced image function only when that send still declares the hosted capability. A filtered tool or
lowered `none` selector never erases caller intent: missing calls retain the usual pre-commit fallback
or post-commit typed failure. Caller hosted non-function selectors retain their terminal owner.
The outbound request parser shared with passthrough recovery lives in `src/server/responses/outbound-request-body.ts`,
so required-tool checks do not import the stream recovery owner.
Completed item events and terminal snapshots can satisfy it; a call start alone cannot.
A missing call in a clean `response.completed` becomes `response.failed` with
`required_tool_contract_unsatisfied`, retaining response identity, output and usage. An error or
refusal content on either terminal carrier preserves the upstream verdict and commits the stream.
When either carrier has meaningful `error` or `last_error` evidence, HTTP/SSE and WebSocket delivery
retain the provider's completion frame while terminal accounting reports failure. Empty placeholders
preserve a clean completion. A failed completion cannot publish local continuation state, update
success affinity, or clear a combo reprobe cooldown. The buffered JSON path returns the mapped
provider error and settles the send using the reported terminal usage. Its in-process
non-replayable marker prevents a second combo dispatch even when the mapped status is retryable.
The client rewrite judges restored calls before continuation observers and hosted-image display.
The raw inspector and client guard resolve selectors and observed calls through the same authorized
Muse/namespace alias maps, authorized self-named scrub and catalog-aware default-namespace normalization.
They compare name and namespace (the reserved `functions` group is bare) before reporting terminals
or persisting completion. Eager and tee retain their readers and cancellation owners.
Provider-owned custom calls retain their call-ID-prefix ownership. Hosted effects, unknown items,
and the local web-search bridge make the verdict non-replayable, including sparse terminal snapshots.

The mandatory native contract holds known reasoning frames during preflight. It keeps the
existing aggregate byte/chunk caps and a fixed `COMBO_STREAM_PRELUDE_HOLD_MS` deadline of
1,000 ms from the first buffered client-visible event in `src/server/responses/combo-stream-preflight.ts`.
Trickling frames do not reset it. Deadline expiry, text, tools, opaque/unknown events or either cap
commit this child; expiry releases held bytes and transfers the pending read to the existing relay,
preserving its eventual chunk or error exactly once without authorizing replay. A missing-call
terminal held before commitment becomes the existing 502 combo failure; another
target remains subject to eligibility, consent and budgets. A replay veto on either terminal
carrier still applies after the native missing-call rewrite. After commitment the typed failed
terminal remains with that child. Output in a lifecycle or terminal snapshot commits conservatively.
The checked missing-call terminal and the [degenerate-completion rule](#committed-terminal-cooldown-and-degenerate-completion-failover)
can discard held prelude under their respective guards. Cancellation wakes a pending read; every exit
clears the hold timer and checks cancellation before parent success.
Auto/none, unknown contracts, direct native routes, Chat and runTurn keep their terminal owners.
Coverage: tests/server/server-combo-stream-required-tool.test.ts,
tests/server/server-combo-stream-hosted-tool-contract.test.ts (hosted substitutions, eager/tee),
tests/server/server-combo-stream-send-contract.test.ts (queued rebuilds and filtered required tools), and
tests/routing/combo-required-tool-stream-preflight.test.ts.

## Combo streaming commit boundary

An HTTP 200 does not by itself commit a streaming combo child. The combo parent runs the child's
downstream Responses SSE through `src/server/responses/combo-stream-preflight.ts`, which owns one
reader and buffers only until one of these boundaries:

SSE selection uses the [exact internal media-type match](inventory.md#internal-response-media-types).
Explicit non-SSE types pass through unread, including parameters or longer subtypes containing the
event-stream token. A caller can still opt into inspecting a response without a content type. Non-streaming
JSON from a native (non-runTurn) child is therefore never inspected here: an empty `max_output_tokens`
limit in such a body is returned to the client unchanged, and only SSE and runTurn children fail over on it.
A process-marked native stream has a raw-body observer, so this downstream inspector keeps terminal, output and error classification but does not collect usage again. Client display estimates stay outside the [spend contract](responses-spend.md#durable-spend-reservations); unmarked upstream/reset preflight retains normal usage inspection.

Native post-header reset recovery shares that boundary, because it is asking the same question
about the same bytes. With `replayReadErrors`, the preflight reports the stage it observed —
`headers-only` before any parsed event, `protocol-prelude` after `response.created`,
`semantic-output` once anything else arrives, including a payload it could not parse — and the
resend gate decides. Control frames (`response.in_progress`, `response.queued`,
`response.heartbeat`, the Codex metadata frames below, a held mandatory-tool reasoning prelude) do
not advance the stage. Once output commits the stream or a terminal ends inspection, a later read
error belongs to the relay and never reaches the resend gate. A lifecycle event with output, an error, incomplete details, a contradictory
status, a replay-unsafe mark, unknown event or snapshot fields, or unsafe nested metadata commits the original stream.
Snapshot selector types are validated without coercion. A replay-classification exception also
commits the original stream, preserving its bytes and preventing a replacement attempt.
An SSE event name that conflicts with its JSON type, an opaque frame,
or an unfinished output/error/terminal frame on a rejected read also keeps the original bytes and
read error; the last SSE event field is authoritative. A clean EOF before output or a terminal is offered only to the native reset recovery
owner as a distinct pre-output EOF; ordinary combo preflight keeps its existing EOF behavior.
Native passthrough starts this preflight at dispatch, before it returns a head
(`selectProtocolSafeResetResponse` in `src/server/responses/combo-stream-preflight.ts`), and only
for a request the resend gate could replace: a request that is not self-contained is relayed without
preflight, so nothing holds its head or prelude. Dispatch
waits for whichever comes first: the selection, an abort, or a deadline of one 15-second heartbeat
interval capped by the stall timeout. Returning the response is the last point at which dispatch can
choose a head, so a direct stream also commits the original head once the original's own inspection
has run for `DIRECT_RESET_INSPECTION_WINDOW_MS` (200 ms, `src/server/responses/passthrough-completion.ts`):
a quiet source may be a healthy slow turn. A failure observed inside that window ends the window, and
only the replacement's head is then awaited, still bounded by the deadline, as after a pre-header reset.
Canonical buffered JSON and combo children keep the deadline alone, because their consumer publishes
no client head before its own inspection ends. A selection that finishes first publishes the selected
response, including a replacement with its own status and headers. If the deadline or the window wins, the
original head is returned and the same preflight continues behind it. From then on acceptance
depends on how the stream ended, because a deferred body can never change the head the client
already holds. A read error keeps the reset lane's long-standing behaviour: the replacement body is
published behind the original head, with no metadata comparison at all, since a real origin varies
`date`, request ids and quota headers on every attempt and requiring equality made that
recovery unreachable. A clean pre-output EOF is a different attempt answering the same turn, so it
must agree with the committed head under `sameDeferredResponseIdentity`: status, status text,
content-type media type, `openai-model` and `x-codex-turn-state`
(`src/server/responses/combo-stream-preflight.ts`). Those two headers are the identity a
mismatched body would corrupt -- the model the origin actually served, and this proxy's own turn
handle, bound at issuance and redeemed against the upstream turn token at the physical send --
while volatile and hop-by-hop headers (`date`, `x-request-id`, `request-id`,
`cf-ray`, `server-timing`, `x-ratelimit-*`, `openai-processing-ms`,
`content-length`, `transfer-encoding`, `connection`, `keep-alive`) are
ignored because the client already holds the original's values. A mismatch is cancelled and the
original bytes and error are preserved; the check runs when the recovery accepts the replacement
and again when it lands.
A terminal HTTP refusal on the authorized replacement takes precedence over the original reset
or EOF. Before commitment, HTTP delivery retains the original quota evidence for a wire refusal
and publishes its sanitized error. A verified [xAI Legacy 403](../providers/xai-grok.md#legacy-privacy-mode-403)
settles the replacement with fixed guidance. A refusal code observed during the replacement probe
still selects the fixed refusal if the body cannot be read again. Caller cancellation takes precedence.
After commitment, the original head carries a single fixed-text
`response.failed` event with `response.retryable: false`.
`src/server/responses/passthrough-completion.ts` binds the published head to the main quota proof
of the attempt that produced it ([OpenAI tiers](../providers/openai-tiers.md)). Direct streaming
clients get an SSE comment on their first read after a deadline commit and then once per heartbeat
interval while the hold lasts. A window commit owes the same first comment at once: Bun's server
writes a response head only with its first body bytes, so a returned head with a silent body never
reaches the client. Combo streaming
children omit those timer-generated comments while their parent holds the headers, so those comments
cannot consume the retained-chunk cap. In all selection modes, the stall budget runs on upstream
reads: `src/server/responses/passthrough-completion.ts` guards the original body and any accepted
replacement before preflight, so each physical attempt is bounded from its own head and only its
non-empty reads restart the clock. A prelude read during selection and replayed later, or a generated
comment, cannot extend it, and the reset gate never resends a guard timeout. For canonical buffered
JSON, the collector reports the guard's failure as a stall timeout. The hold emits a comment only when
it reads non-empty upstream bytes or a replacement head lands behind a committed head, so the collector's own clock, which starts after
selection and sees only delivered bytes, never ends a turn before the guard would. The byte and chunk
caps and the collector's whole-turn ceiling remain in force. That ceiling runs from the moment selection began holding the head (`bufferedResetSelectionStartedAt` in `src/server/responses/passthrough-completion.ts`), so the selection wait counts against it while sends before selection do not (#8343).
Downstream cancellation or the request's abort signal ends the selection or hold at once, aborts an
in-flight replacement, and never awaits upstream cleanup.

- a non-control Responses event (apart from held reasoning or commentary and the Codex metadata
  frames) begins client-visible output or a tool/action item, after which the
  target is committed and cross-target replay is forbidden;
- a `response.failed` terminal arrives first, in which case the terminal is converted back through
  the ordinary bounded combo-failure classifier and may advance to the next declared target.
  An explicit `response.retryable: false` or a recognized no-replay transport code settles the
  current attempt. The native combo stream keeps the flag and rebuilds the error records with fixed
  text. A known policy refusal before output keeps its HTTP 400 projection and carries the same
  verdict through `x-should-retry: false`.
- a zero-output `response.incomplete` with no reason, `adapter_eof`, `missing_terminal_event`,
  `upstream_stall_timeout`, or an empty-output `max_output_tokens` limit follows the same failure path.
  A paused turn, `end_turn: false`, or `incomplete_details.retryable: false` keeps the terminal
  on its target, including when the reason is absent. Preflight reads incomplete details from the
  terminal event and nested response independently. Either carrier can veto replay. `src/bridge/sse.ts` records translated Anthropic
  `pause_turn` on the request context (`src/lib/client-error-body.ts`) and preserves the wire reason
  `max_output_tokens` and usage. Other explicit semantic or unknown reasons stay terminal;
- a top-level `error` arrives before output, in which case unknown, rate-limit, and server failures
  may advance unless `retryable: false` or a recognized no-replay transport code such as
  `upstream_response_refused` settles the attempt; explicitly non-retryable 4xx errors also remain committed;
  a bare error with no status field of its own but an integral numeric `code` in 400..599 takes
  that code as its HTTP status (`bareErrorStatus`), so it gets the same decision and cooldown scope
  as the same HTTP response; non-integral, out-of-range and string codes keep the symbolic mapping; an untyped
  error envelope commits the target and the relay reports its eventual failure without replay;
- another completed/incomplete terminal or the aggregate preflight byte or retained-chunk cap is reached,
  in which case the current target is committed conservatively.

These commit rules stop OpenCodex's own automatic resend. Once HTTP 200 is committed, an
external client's handling of the terminal SSE frame remains a separate boundary. In
[Codex 0.156.0](https://github.com/openai/codex/blob/rust-v0.156.0/codex-rs/codex-api/src/sse/responses.rs),
the `response.failed` parser does not read `retryable` and treats an unrecognized refusal code
as retryable. Fixed no-replay codes and `response.retryable: false` therefore do not guarantee
that this client will refrain from a new request after a committed head. Before the head is
sent, the [HTTP refusal status and retry directive](../data-planes/replay-refusals.md#client-projection) remain available; the proxy does not
mislabel a post-head failure as quota exhaustion, a prompt error or a policy violation.

The Codex WebSocket metadata channel writes `codex.rate_limits` and `codex.response.metadata` into
the same body, usually before `response.created`. These frames are rebuilt from quota and header
metadata, so the preflight treats them like the lifecycle preamble: they neither commit the child
nor end inspection. A minimal single-field JSON relay heartbeat (`{"type":"keepalive"}`, with either
an absent or matching `event: keepalive` SSE name) is also non-committing and does not start the
1,000 ms prelude hold timer (while preserving any hold deadline already running, and staying within
the existing byte and chunk caps); any extra field, replay-unsafe mark, or conflicting SSE event
name still commits conservatively. Any other unknown event type still commits. A zero-output
`server_is_overloaded` refusal that follows a rate-limit frame while the preflight is still
inspecting (below its byte and chunk caps) therefore advances to the next target;
tests/responses/combo-codex-ws-overload-failover.test.ts covers that hop (#8107), and
tests/routing/combo-stream-prelude-guards.test.ts plus
tests/server/server-combo-zero-output-failover.test.ts cover the minimal JSON `keepalive` path
(#9927).

The buffered bytes are replayed unchanged before the reader continues. Native passthrough and eager
relay identity markers are restored on the wrapped response so Windows/Bun stream paths and deferred
logging retain their existing owners. A failed child keeps its physical attempt receipt and usage,
while the successful child remains the logical request result.

`src/server/responses/core.ts` holds the admitted turn lease across the whole combo ladder.
Refused child relays can unbind without settling the parent; the accepted stream keeps its binding
after the ladder returns, until completion or cancellation. Buffered/exhausted exits release the
ladder binding in `finally`. tests/server/server-combo-zero-output-failover.test.ts covers failover,
accepted stream lifetime, cancellation, and exactly-once attached-lease release.
Plain admission leases without controller binding do not register or unregister a ladder controller.

An explicit `reason: null` stays terminal. Reasonless incomplete snapshots with semantic output
stay committed. tests/routing/combo-stream-preflight.test.ts pins these boundaries.
Hop warnings in `src/server/responses/core-combo.ts` name the status and the closed condition from
`classifyUpstreamCondition` ([proxy-owned error detail](../data-planes/error-detail.md)); upstream codes,
messages and bodies stay out. tests/responses/responses-combo-exhausted-error.test.ts pins that log boundary.

A `runTurn` adapter has the equivalent boundary in `preflightAdapterEvents` (`src/adapters/run-turn-queue.ts`), streaming and non-streaming alike: when its first meaningful event is a tool call the current request did not declare, and no earlier replay-unsafe heartbeat recorded a side effect, `src/server/responses/run-turn-execution.ts` projects the fail-closed undeclared-tool refusal as a pre-commit 502 so the combo can hop with the unchanged catalog. After any output or a replay-unsafe heartbeat the refusal stays with that child. Chat Completions and Anthropic Messages inbound requests do not use this classification. The same heartbeat also decides an ordinary pre-output adapter error or an empty end: after a replay-unsafe heartbeat the child's 502 is marked non-replayable, so the combo stops on it instead of sending the turn to the next target.

A native Messages child uses `src/server/messages-native-preflight.ts` after the native log tap,
so the tap retains byte-stall/size/cancellation ownership. SSE media types are matched case-insensitively. Its bounded prelude accepts only an
empty-content `message_start` and `ping` as replayable. As in the native tap, the last untrimmed SSE event name must match the payload type (or be absent); a mismatch commits conservatively. A structured retryable `error` before
any other event returns to the ordinary combo failure classifier unless a later frame read with it commits; any content block (including
a tool start), unknown/malformed payload (a named event without data included; comment-only blocks are skipped), terminal or byte/chunk cap commits conservatively.
Buffered bytes replay unchanged. A collected failure after that commitment is non-replayable, while first output waits for a content frame the tap has seen.
For combo children, a bounded observer before frame transforms preserves the original read boundary for the replay decision. Complete harmless pings may follow a refusal; an unfinished following frame or a named empty frame commits conservatively. The observer stops after that decision or semantic output, and leaves ordinary standalone streaming and log ownership unchanged.
Preflight retention is charged to the translator budget and released on delivery/cancellation.
The Messages ingress offers its parsed body as that source by reference, with no ingress copy, and
only when no effort override rewrites it.
Native plans enforce the captured caller model scope, including internal calls with broad host admission. The same native executor binds the accepted stream to the parent's held lease, carries observed
usage on cancellation, and reports terminal errors without treating them as successful rows.

HTTP 410 remains terminal by default. It advances and cools only the exact combo target when the
structured code or message explicitly identifies a model lifecycle event (end-of-life, retired,
deprecated, sunset, decommissioned, or no longer available). An unrelated application-level 410 is
not retried.

> Decision record: [ADR-0071](../decisions/ADR-0071-combo-streaming-commit-boundary.md)

## Combo selection keepalive

A streaming combo selection can outlast an intermediary's idle limit while preflight holds every
child head (#8326). `handleComboResponses` in `src/server/responses/core.ts` therefore runs the ladder
through `selectComboWithKeepalive` (`src/server/responses/combo-selection-keepalive.ts`) when
`comboSelectionKeepaliveApplies` holds: `stream: true`, the `comboSelectionKeepalive` option that only
the HTTP `/v1/responses` route in `src/server/index/serve-options.ts` sets, no WebSocket transport, a
Responses inbound wire and no internal decision call. Chat and Messages ingresses, WebSocket frames
and non-streaming turns keep the selected response and its status unconditionally.

If selection settles within `COMBO_SELECTION_KEEPALIVE_THRESHOLD_MS` (15 s), the ladder's own
response object is returned unchanged, including a rejection, so zero-output failover and the real
HTTP status of an all-targets failure stay exactly as above. Otherwise a 200 `text/event-stream`
head is returned whose first read yields `: keepalive`, and another comment is owed every
`COMBO_SELECTION_KEEPALIVE_INTERVAL_MS` (15 s) until selection settles. Behind that head an accepted
SSE child is relayed byte for byte; any other outcome becomes one `response.failed` event whose
`error` and `last_error` carry the failure envelope's `code`, `type` and display-safe message, with
the original status written to `logCtx.terminalHttpStatus` for the request log. A ladder that throws
after the head becomes `server_error` with proxy-owned copy and status 502. The chosen child's headers
and identity markers cannot reach a head that is already committed. The combo ladder lease is
still released when selection settles, because the keepalive wraps the whole ladder.

The committed head is an unmarked SSE response, so the ingress request-log tap records its terminal;
`comboSelectionKeepaliveLadderOptions` drops the ingress native-passthrough log callbacks once the
head is committed so the request is logged once. Cancelling the committed stream aborts the signal
the ladder runs on, stops the timer and cancels a child body that arrives later. An already aborted
request never commits a head. The clock is an injected seam; tests advance it manually
(tests/routing/combo-selection-keepalive.test.ts,
tests/server/server-combo-selection-keepalive.test.ts).

## Upstream account quota exhaustion failover

Free-tier `single request` / `err_free_prompt_cap` prose also cannot authorize a hop or provider cooldown on 400/422. The structured `free_rate_limited` code still hops on both statuses, with no cooldown because the cap is request-local.

A structured account-window exhaustion code (`usage_limit_exceeded`, `usage_limit_reached`, `1308`, `insufficient_quota`) makes `comboFailureDecision` hop even inside a 400 / `invalid_request_error` envelope, ahead of that terminal stop. Exhaustion prose alone never reaches that arm, and quota prose inside a 400 or 422 response stops instead of hopping: a request-validation body can quote prompt or parameter text back. `ACCOUNT_EXHAUSTION_TEXT` (`usage limit reached`, `token-plan ... quota has been exhausted`, and account/weekly/monthly/daily quota exhausted or exceeded wording) only lengthens a target's cooldown to `MAX_COOLDOWN_MS` on other statuses.

`src/server/responses/run-turn-execution.ts` passes the original adapter event code separately
from its classified verdict to `src/bridge/errors.ts`. When formatting a 400/422 produces
`insufficient_quota`, a response-identity WeakMap retains that original code (or its absence).
`src/server/responses/core-combo-failure.ts` and policy-candidate fallback read that provenance
before treating the serialized code as upstream evidence. Account-lease and translator-budget
response wrappers carry the original marker, including an absent upstream code, to their rebuilt
responses. A prose-derived quota code cannot authorize a hop or provider scope
on 400/422; genuine upstream exhaustion codes remain authoritative on both statuses. Rebuilt
failure responses retain the same distinction. Raw upstream envelopes carry their own code;
the formatter's client-facing classification and cyber-policy precedence remain intact.

Account exhaustion stays target-scoped in `comboFailureCooldownScope`: it names one account, and a provider row can carry several pooled accounts whose healthy siblings must stay eligible on the next request. Provider scope remains reserved for provider-wide evidence (rejected or unpaid credentials, the existing `GoUsageLimitError` / monthly-cap and billing arms).

The Devin direct chat adapter (`src/adapters/devin/cloud-direct/chat.ts`) maps a Connect `failed_precondition` trailer to 429 only when it carries explicit spent-window wording (`TRAILER_EXHAUSTED_RE`: usage limit reached, out of credits, a weekly/monthly/daily/usage quota or usage window that has been or is exhausted). Per-minute, per-hour and rate wording vetoes that evidence. Only a 429 spent window earns the constant `usage limit reached` label, which survives formatting as target-local exhaustion with the 10-minute fallback instead of becoming provider-scoped `insufficient_quota`. Raw trailer text stays inside the parser. Unqualified exhaustion, transient quota preconditions and request-specific preconditions such as MCP configuration errors stay 400 and stop.
Coverage: tests/routing/router-combo-failover-classification.test.ts, tests/providers/devin-hardening.test.ts, tests/server/error-fidelity.test.ts, tests/codex-integration/combo-codex-exhaustion-cooldown.test.ts, tests/server/server-combo-quota-code-provenance.test.ts, and tests/responses/responses-combo-run-turn-classified-failure.test.ts.

Native Chat child error bodies follow [the owned client-body contract](../data-planes/error-detail.md#client-error-bodies-chat). Combo classification consumes the retained legacy envelope through the ordinary bounded reader, while headers and response identity retain their original owners.

## Local workflow send refusals

A root workflow send ceiling stops the entire Combo ladder before another target is dispatched.
`src/server/workflow-refusal.ts` marks that locally constructed response as non-replayable;
`src/server/responses/core-combo-failure.ts` and `src/server/chat-completions.ts` preserve its
`x-opencodex-local-refusal` header and browser exposure when rebuilding the response. This propagation
requires the in-process proxy-error marker as well as the header: an upstream 429 cannot stop
ordinary failover by supplying the same header. The wire body remains `rate_limit_exceeded`.
The message says no additional provider request was sent when the current request already has
physical sends; an admission refusal before its first send retains the no-provider wording.
Coverage: tests/responses/chat-native-spend.test.ts and tests/responses/responses-spend-contract-c.test.ts.

For a named hosted Advisor, union capability admission counts only destinations that can forward the scoped declaration. An otherwise eligible text-only destination can still receive an image-omission fallback under `degrade`.

## Committed terminal cooldown and degenerate completion failover

When a streaming combo child commits output to the client and then terminates `incomplete`,
`coolComboTargetForCommittedTerminal` in `src/combos/failover.ts` records a bounded cooldown for
that target under its configured alias selector (`pick.target`) and writer generation, so future
picks route around it. `src/server/request-log-terminal-status.ts` captures a closed reason from the
first incomplete terminal, checking both the event and its response snapshot. A refusal in either
carrier takes precedence. Display diagnostics and error messages do not select the cooldown.

- `max_output_tokens` applies a 10-minute cooldown when the turn is unpaused and the serving attempt's
  output tokens reach the routed provider and model's configured or native ceiling (`resolveOutputCeiling`).
  `src/server/request-log-committed-terminal.ts` reads the serving attempt's usage. The request row
  still totals usage across attempts. `src/server/responses/core-combo.ts` carries the committed child's
  pause marker and late native terminal reason to the parent. Devin targets without a configured ceiling are
  ineligible for this cooldown because the Devin preset does not declare one.
- `upstream_stall_timeout` applies a 60-second cooldown, recording the timeout even if finalization overwrote the
  serving attempt status with a client-facing 5xx code.
Existing live cooldowns with a later expiration (e.g. upstream Retry-After) are never shortened by a
committed terminal write.

Responses combo preflight holds reasoning and commentary for up to 1,000 ms from the first buffered
client-visible event, including `response.created`. A terminal within that window can trigger
`degenerate_completion` when its output contains only reasoning and commentary text. A terminal-only
snapshot can itself supply the prelude. Refusals and other non-prelude content commit the original
stream whether they arrive in a separate frame or only in a terminal snapshot. A terminal error on
either carrier preserves the upstream verdict instead of becoming a synthetic degenerate failure. An explicit
`end_turn: false`, `incomplete_details.retryable: false`, or semantic reason such as `content_filter`
on either the terminal event or the response snapshot vetoes degenerate and zero-output replay.
When both carriers allow replay, `max_output_tokens` on either carrier takes the zero-output limit
path and retains its dedicated error code. With prelude output, the limit commits the stream.
Hold expiry commits the original stream. The next hop remains subject to eligibility and send budget.
Coverage: tests/routing/combo-committed-terminal-cooldown.test.ts, tests/routing/combo-stream-preflight.test.ts,
and tests/routing/combo-stream-prelude-guards.test.ts.

Native WebSocket rate-limit metadata preserves recognized ChatGPT plan labels, including prolite and promax, and drops unknown labels.
