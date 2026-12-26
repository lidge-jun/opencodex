# Responses Wire Shapes

## Client rate-limit retry advice

With a valid delay, `src/bridge/internal.ts` maps typed HTTP 429 `rate_limit_error` codes `resource_exhausted`, `rate_limit_exceeded`, and `slow_down` to `rate_limit_exceeded`. `src/lib/retry-delay.ts` formats typed and message-only rate-limit advice with the longest lower bound first; competing original hints are retained under an explicit provider-detail label. Message-only `Retry-After: N` advice accepts a sentence-ending period after the number, but does not recover a numeric prefix from malformed decimals. Other explicit verdicts, proxy replay budgets and event ordering are unchanged. Signed Anthropic progress follows the [progress-update contract](../providers/anthropic-progress.md). This creates no reasoning/history item; client retry policy, Grok HTTP status and combo preflight stay intact.

## Adapter incomplete reasons

`src/bridge/sse.ts`, `src/bridge/response-json.ts`, and `src/protocols/encoders/adapter-events.ts` normalize explicit incomplete reasons with `truncationReasonFor(reason) ?? reason`: known output-limit aliases become `max_output_tokens`, and refusal/filter aliases become `content_filter`. `src/responses/incomplete-reason.ts` applies the same classifier to native Responses JSON and SSE delivery in `src/server/responses/passthrough-delivery.ts` and to WebSocket frames in `src/server/responses/codex-ws-wire.ts`, including native control chains. It copies only changed `incomplete_details.reason` metadata, leaving output content and all other response fields intact. The compaction parser in `src/adapters/openai-responses/passthrough.ts` also normalizes its internal incomplete event. `tests/responses/incomplete-reason-normalization.test.ts` covers native HTTP delivery, WS terminal normalization and both adapter parser formats. `tool_call_end.incomplete` preserves unfinished function/custom items without argument-done frames in SSE, buffered JSON and direct encoders; it does not itself terminate the turn or complete those arguments. `src/bridge/sse.ts` closes an open message/call before emitting a late signature carrier at a fresh index; terminal output positions match added/done indexes, while truncated/error calls remain incomplete. Its `aft` carrier binds replay to the adjacent preceding output ID under the [Devin reasoning contract](../providers-and-adapters.md), preserving thinking/signature adjacency after prefatory output without changing ordinary block-signature ordering. `tests/responses/reasoning-envelope.test.ts` covers visible/hidden reasoning, success/truncation/error terminals, safe tool status before pending-signature flush, carrier retention on iterator EOF/throw/stall, malformed and undeclared tool rejection, and exact index-keyed delta consumption. Hidden thinking/redacted events do not issue unfinished calls; independent signed blocks are budgeted and deferred until safe tool closure, preserving exact payloads and fresh indexes. When buffered hidden raw reasoning precedes resumed text, the current message closes before the carrier is emitted; consecutive text deltas without buffered raw reasoning stay in one item. Cancellation/overflow discard undeliverable queue ownership rather than continuing emission after close.
Unknown reasons remain verbatim, including `adapter_eof`, `max_messages`, and `steered`; message, retryability, usage, and incomplete status are preserved. `tests/adapters/bridge-nonstreaming-terminal.test.ts` covers both Responses projections and real passthrough parsing; the direct Chat and Messages parity suites cover the client-wire outcomes. The Chat writer does not depend on that upstream pass alone: `chatCompletionsIncompleteOutcome` in `src/chat/outbound.ts` classifies through the same `truncationReasonFor` table for the SSE converter (and the collector that folds it), the direct encoder in `src/protocols/encoders/chat.ts` and `responsesJsonToChatCompletion`, so a raw alias such as Volcengine Ark's `length` still ends with `finish_reason: "length"` (or `content_filter`). Reasons outside the table, including `adapter_eof`, `upstream_stall_timeout`, `missing_terminal_event`, `max_messages` and `steered`, remain Chat errors. `tests/responses/chat-incomplete-length-reason.test.ts` covers the converter outcomes and the handler's streamed and buffered wire.

## Compaction image input

For translated routed compaction, `src/responses/compaction-images.ts` replaces earlier user and
tool-result images with a short reopening note only when a later nonempty `final_answer` message
exists. This structural boundary does not prove the image was analyzed: text and source references
remain, and the note asks the next model to reopen unresolved visual evidence. Pending images and
commentary-only or unphased histories stay intact. Sidecar preparation projects parsed messages before
vision planning. The projection does not rewrite `_rawBody` or stored history; later vision preprocessing
may rewrite the request-local raw body for transport safety. Normal generation and native compaction
stay unchanged. Both routed v1 and v2 pass through this boundary; raw Responses gateways retain their existing text-only compaction conversion. On the Anthropic Messages adapter, the provider opt-in `anthropicStableImageHistory` skips the projection on the first attempt, so the summary reads the cached prefix of the turn before it. When the provider refuses that attempt for its size (HTTP 413 or a worded 400/422 overflow), `src/server/responses/adapter-dispatch.ts` applies the projection and sends the summary once more, independent of the image and compaction recovery settings. An overflow or emergency retry and a model that needs vision preprocessing use the notes from the start.
The [decoded checkpoint continuation contract](responses.md#decoded-checkpoint-continuation) governs the conditional system note and its authorization limits.

## Direct MCP calls in code mode

On routed bridge or converted-custom passthrough paths, when the request declares a
freeform/custom code-mode `exec`, a structured call to
`mcp__<server>__<tool>` can be restored as an `exec` call to the matching nested host tool.
The same applies to a provider-added `default.` prefix when neither explicit `default.` nor
`default__` identity was declared.
The request must carry verified custom-tool provenance: an ordinary JSON function named
`exec` does not authorize this repair. Explicitly declared MCP tools keep their identity,
legacy shell catalogs stay unchanged, and unknown nested tools fail at the host.
Names and arguments are serialized as data; plain-text tool-call transcripts are never
promoted into executable calls by this rule. Native forwarding and injection lack this
restoration step, so their undeclared-tool guard still rejects a direct MCP call.

Per-wire request and stream shapes on the Responses data plane: mixed-wire model defaults, xAI
agent-message continuation, declared-tool membership by inbound wire, and passthrough SSE stream
shapes. The endpoint, dispatch, and credential rules they build on are in
[Responses transport](responses.md).

## Mixed-wire provider defaults

Registry `modelWireDefaults` select an evidence-backed upstream protocol for an exact model without
changing the provider-wide adapter. Explicit, allowed `modelAdapters` configuration always wins,
including an entry that opts the model back into the provider-wide wire. Defaults are applied only
while the configured provider still matches the registry transport, so reusing a preset name for a
different custom destination does not inherit its upstream assumptions. Object-form defaults may
also narrow the decision by inbound protocol and authentication mode; an auth-scoped default must
not leak from a subscription transport into an API-key or forwarded-credential route.

Alibaba Token Plan (Beijing) keeps `openai-chat` provider-wide but defaults `qwen3.8-flash`,
`qwen3.7-plus` and `glm-5.3` to `openai-responses` for Responses inbound only; Chat and Anthropic
inbound stay on Chat and its measured prefix-cache behavior. The entry sets
`preserveResponsesReasoningContent` beside the pins, because the Responses serializer reads that
flag rather than the Chat-side `preserveReasoningContentModels` list, and this gateway accepted
replayed plaintext reasoning content live. `qwen3.7-plus` sends effort as a `reasoning.effort`
string on this wire instead of the numeric `thinking_budget` the Chat wire applies. The intl sibling
stays unpinned. `tests/providers/alibaba-token-plan-wire-defaults.test.ts` covers the pins and the
replay flag.

Trusted custom Responses relays may opt into `preserveResponsesInputItemIds` and `preserveResponsesMessageMetadata` for launcher replay (#6220). Ordinary destinations still strip IDs when `store: false`, except a hosted `web_search_call`'s (#9300), and private `internal_chat_message_metadata_passthrough`; xAI custom-call ID repair remains active.
Exact upstream IDs in a provider’s `arkKimiResponsesModels` opt in to the Ark Kimi Responses projection. Drop only `output.encrypted_content` from includes. Drop only the cipher on an unreferenced empty-summary reasoning item immediately before a user message when preceded by a user or matching function call/result pair. A developer message is also an eligible following boundary, but only after a matching function call/result pair; a preceding user alone does not qualify. Preserve meaningful or unknown fields, and leave forward auth and other models untouched. Google metadata follows the [destination-scoped replay projection](../providers/google.md#google-tool-call-thought-signature-replay). The final serializer also applies captured exact-model compatibility axes: `src/adapters/openai-responses/passthrough.ts` drops only `output.encrypted_content` from `include` when `responsesOutputEncryptedContent` is false. It removes only `search_content_types` from hosted-search declarations, including promoted additional tools, when `responsesWebSearchContentTypes` is false, using `src/adapters/openai-responses/web-search.ts`. This runs after request transforms and preserves reasoning-item encryption, `external_web_access`, and unrelated search fields. `src/server/adapter-resolve.ts` carries the captured true, false, or absent state through refresh.

xAI keeps `openai-chat` provider-wide; Grok 4.5/4.6/4.7 subscription Responses default to native `openai-responses`, retaining namespace, hosted-search and reasoning-replay normalization. The reserved `xai` OAuth transport is name-pinned
to the Grok CLI gateway even if its saved base URL differs; custom provider IDs do not inherit this
default. Exact xAI Responses destinations, including the US regional API, omit only `output.encrypted_content` from `include`; other entries remain unchanged. Meta at the exact `api.meta.ai` host shares this normalization, as do Azure adapters and resource hosts under .openai.azure.com, including when configured with openai-responses. Kimi Code shares it only at its exact HTTPS Responses endpoint (`https://api.kimi.com/coding/v1/responses`, default port; #8075). OpenCode Go shares it only at the exact final `https://opencode.ai/zen/go/v1/responses` resource (#8702): its model backends differ in acceptance, so the optional include has one common destination policy rather than a model-name allowlist. The existing final-URL predicate excludes lookalike hosts, other resources, credentials, queries and fragments. Array-valued includes lose only that exact entry; reasoning encryption, other/unknown entries, malformed values and caller input stay unchanged, and an emptied include is omitted (`tests/providers/opencode-go-grok46-responses.test.ts`). Unrelated destinations retain their include list ([request compatibility](../providers/xai-grok.md#responses-request-compatibility)). API-key requests, translated Chat/Anthropic defaults and other Grok models retain their
existing wire and tier policy. The OAuth lane is service-tier classified per model
(`modelSupportsServiceTier` on the registry entry, live-probed 2026-09-13 and 2026-09-23;
`devlog/_fin/260923_grok47_parity/010_probe-evidence.md` records 4.7): grok-4.7, grok-4.6, grok-4.5,
grok-4.3, grok-4.20-0309-reasoning, grok-4.20-0309-non-reasoning, grok-build-0.1 and
grok-composer-2.5-fast accept `service_tier: "priority"` over Grok OAuth and echo it, so those
routes resolve Fast-eligible, publish `--fast` rows, and forward a caller-sent tier on either wire (`chatServiceTier: true`) — except OAuth grok-4.7, whose Fast serializes `grok-4.7-build-fast` with no tier ([xAI Grok](../providers/xai-grok.md#oauth-fast-tier-priority-processing)).
grok-4.20-multi-agent-0309 stays unclassified with its
caller-tier pin: the gateway accepts the field but answers `service_tier: "default"`, a live
downgrade rather than a fast tier.

Startup removes legacy Grok 4.5/4.6 Chat overrides once and persists the provider-owned
`xaiResponsesDefaultVersion` marker. Later explicit Chat choices survive restarts. The migration
rebases under the config mutation lock; unavailable persistence warns and uses an isolated in-memory
projection without overwriting invalid disk state. Read-only config loading does not migrate.

The Z.AI coding plan gets the same shape for a different reason. Its registry row owns a fixed
destination, so `routedProviderConfig()` already rewrites a config written against the retired
Chat endpoint (`/api/coding/paas/v4`, `openai-chat`) onto Responses at `https://api.z.ai` on every
request. Startup persists that same canonical pair to the `zai` row once and records
`zaiResponsesDefaultVersion`, so the dashboard, `ocx doctor` and direct config readers stop showing
an endpoint the runtime never uses and the per-boot discarded-base-URL warning stops. The rewrite is
behavior-preserving because it only touches a row the router canonicalizes anyway; Chat stays
reachable per model through `modelAdapters`. A custom-named provider at the retired endpoint is not
migrated — the router leaves its wire alone, and `destinationAliases` already supplies its metadata.

The dashboard's Chat Completions switch and `ocx provider edit xai --xai-chat on|off` share the
existing `modelAdapters` lane. On writes Chat for both models; off writes Responses. Unrelated
overrides remain intact. The legacy PATCH field `xaiResponsesOptIn` retains its direction:
true selects Responses, false now writes explicit Chat rather than deleting entries. Its derived
`xaiResponsesOptInState` reflects effective Responses-inbound routing, including registry defaults;
only genuinely different effective wires report mixed. A switch write also records the migration
version (without lowering a future version), and provider-form overwrites retain omitted choices.

Native routed Responses code-mode turns also receive the shared result-emission contract in both
instructions and the lowered exec input description: a bare awaited helper return is discarded by
the host, so visible results need `text(...)` or `notify(...)` in that first call. Paired exec outputs
containing only an empty completion/failure wrapper use the shared explanatory annotation. The
normalizer skips populated or multimodal results, unpaired calls, shell-only catalogs, portable compaction and OpenAI-operated destinations.
Routed native v2 compaction uses the ordinary code-mode normalization to keep instructions, tool descriptions and replayed results cacheable. The trigger stays at the end of the input.
Normalization preserves valid JavaScript and cannot reconstruct output that the host never emitted.

Routed code-mode turns also carry the host contract for the nested helpers, stated in the same three
injection sites as the result-emission rule (shared catalog nudge, Cursor code-mode guidance, native
routed Responses instructions): `tools.apply_patch` takes one string that opens and closes with the
bare patch marker lines (blank lines or indentation around them are tolerated; a decorated or missing
marker is rejected), the isolate has no `import`/`require`, and a command that outlives
`yield_time_ms` is polled through `write_stdin` with empty `chars` rather than a shell sleep loop.
When a code-mode exec result still carries one of the host's failure strings ("expects a string
input", "The first line of the patch must be", "The last line of the patch must be", "Unsupported
import in exec"), the native routed Responses, Kiro, and Cursor result paths append a one-line
recovery hint naming the broken rule; flat shell bridges and foreign MCP namespaces are never
annotated, Responses and Kiro additionally require the request's verified code-mode catalog, Cursor
matches the exact `exec` name under its `opencodex-responses` provider without catalog context, and
Cursor's error classification and Kiro's whitespace and failed-wrapper grouping are unchanged. Both
halves live in `src/adapters/exec-tool-result-normalize.ts` so the pre-call and post-hoc wording
cannot drift. This guidance and annotation change rewrites neither the model's JavaScript nor its
patch payload; the name-alias normalization in `src/responses/code-mode-helper-compat.ts` also
compiles `view_image` into the declared `exec` and surfaces its `image_url` through `image()`, and
the host still rejects a malformed call exactly as before. Anthropic, Google, OpenAI-chat and
command-code result paths have no exec-result seam today and are not annotated.

> Decision record: [ADR-0040](../decisions/ADR-0040-responses-http-sse.md)

> Decision record: [ADR-0041](../decisions/ADR-0041-responses-http-sse.md)

## xAI string agent-message continuation

`normalizeRoutedAgentMessages` owns raw Responses `agent_message` lowering. Its existing
nonempty all-readable array behavior remains shared by non-forward destinations. The optional
`allowStringContent` argument defaults to false and is enabled only by the non-forward adapter
call when `isXaiResponsesDestination` recognizes HTTPS `api.x.ai` or `cli-chat-proxy.grok.com`
on the standard port. A nonblank string becomes one `input_text` part with the original text;
the same author/recipient attribution is retained and the private transport item id is removed.

This addresses readable child-result delivery (#3907), not scheduling or decryption. Blank, malformed,
ciphertext-only and mixed unknown/encrypted content stays unlowered here; backend ciphertext is replaced by the
[omission marker](../subagents.md#routed-agent-message-ciphertext-egress) before it can reach a routed destination.
Forward destinations never enable the option. The parser and encrypted-task recovery owners are unchanged, and no
broad content-schema validation or adapter-wide string conversion is introduced. Mocked server fixtures cover
parent, child, and parent-result continuation over SSE and JSON while preserving actual tool-call/result pairs.

OpenCode Go documents `gpt-5.6-luna` on `/zen/go/v1/responses` while sibling models use its Chat or
Anthropic endpoints. The built-in preset therefore selects `openai-responses` only for Luna and
keeps the provider-wide `openai-chat` default for other non-pinned models. This endpoint correction
does not set `modelResponsesUpstreamStreaming`: client `stream: true` remains real upstream
streaming until a current-runtime reproduction justifies a separate bounded-JSON compatibility
policy.

Explicitly selected Codex Lite ordinary unreferenced hosted-history lowering follows [the hosted-search continuation boundary](../providers-and-adapters.md#hosted-search-continuation-binding); non-Lite/unknown requests, native compact and public API retain structural history; portable compaction keeps its existing trigger and default projection. Go's non-forward Responses request path moves valid `additional_tools` wrappers into top-level
`tools` through `src/adapters/opencode-go-additional-tools.ts`. Placement runs after existing
custom/search/namespace lowering and before code-mode, compaction and final hosted-tool pruning.
It reads per-item replay provenance without recalculating wire identities or response aliases. The matcher reads the constructed
send URL, resolving it with URL semantics, and requires HTTPS `opencode.ai`, the standard port
and exact `/zen/go/v1/responses`. Normal and endpoint-inclusive bases or split `responsesPath`
configurations agree; a custom path resolving to Zen or elsewhere does not acquire Go placement.
Credentials, query, fragment, foreign hosts and other resource paths are excluded. The existing
URL constructor canonicalizes trailing base slashes before this check. Malformed wrappers remain unchanged and
the shared mixed-ciphertext agent-message gate remains fail-closed. Responses passthrough clones and tags historical and current input items before any rewrite, including identity repair; symbol provenance survives message replacement, prompt-cache cleanup, filtering and tool lowering without entering serialized requests. Promotion uses provenance rather than positions in shortened input. Discovery-source filtering follows the [current-turn catalog contract](responses.md#responses-httpsse) before nested tool definitions enter a live catalog.

The canonical `opencode-go` registry entry defaults to `statelessResponses: true` because Go
rejects reasoning ciphertext combined with `previous_response_id` (#3838). Existing derive
logic fills absent values and preserves explicit false; renamed custom configurations receive
no new destination-based migration. The existing stateless pass sets `store: false`, removes
stored continuation parameters, and repairs orphan calls/results without claiming execution
success. A local replay-cache hit supplies history; a miss cannot reconstruct it, so callers
receive `previous_response_not_found` before upstream dispatch and must resend complete history
without `previous_response_id`. An xAI Responses body that still has both that id and `instructions` after normalization is refused the same way, before any upstream send, so the current instructions are not dropped and nothing is sent. That refusal is not specific to the stateless flag: it covers every
destination that cannot see the prefix this process failed to restore, which is every destination
except the native Responses passthrough. The passthrough forwards the id and keeps its
upstream-owned state. A task-scope mismatch uses the same generic refusal even when the supplied
input appears complete, because the proxy cannot prove that it contains the full conversation.
The internal mismatch reason, stored scope and state contents never enter the client response;
the caller retries explicitly with complete history and no `previous_response_id`. When `v2-plaintext` or `plaintextV2AgentMessages` is enabled, local replay requires the same admitted caller principal and nonblank own `thread-id`; bound state remains bound after disabling. Default `v1` retains parent-thread-scoped continuation for unbound state, including default loopback callers. See the [retention contract](responses.md#responses-httpsse).
Combo history and provider continuation use the same exact opaque response ID throughout ownership validation and lookup.
`PROVIDER_OWNED_CONTINUATION_WIRES` in
`src/responses/continuation-ownership.ts` is deliberately empty and records why the three
candidates do not qualify: devin re-sends the whole conversation each turn, cursor reads its
`checkpointRef` out of the same expired store and otherwise falls back to `full-replay`, and kiro
rebuilds `conversationState.history` from the turns it was handed. A missed expansion on any of
them would forward the current turn alone under a normal 200 — the whole conversation replaced by
one line, with nothing in the response saying so. This also replaces kiro's former
`invalid_request_error`, which told the client to start a new session and therefore skipped the
recovery Codex performs on `previous_response_not_found`. Retention is the other half: local
continuation state is held for `RESPONSE_TTL_MS` (24 hours), long enough that an ordinary idle gap
resumes by expansion rather than by asking the client to replay. Routed custom-tool lowering requires the same recovery when a delta
custom result has no local call, because its original wire type cannot be established and guessing it
would send an unmatched result upstream. The check resolves the selected wire protocol and the
request's own tool declarations after final route selection, so stateful destinations keep their
upstream-owned native function and native-only custom continuations. Explicit input still receives
orphan repair; this path asks the client to replay rather than reconstructing history. Content-channel reasoning stays content in SSE, JSON and stored replay output; native
summary items and opaque blobs retain their upstream representation. Full-content replay
fingerprints compare the same client-visible items without content-to-summary conversion.
It does not change streaming selection or Chat model routes. Go fixtures cover Luna, Grok
and Muse against both response formats.

The canonical OpenCode Go transport derives `x-opencode-session` from the existing hashed session
lane and the final per-model wire protocol. One conversation keeps one opaque affinity value within
each protocol across ingress surfaces, retries, and key rotation, while Gemini, Anthropic, Responses, and
Chat turns use separate namespaces and sibling subagents remain distinct. Destination recognition
uses the original routed provider while the generated hash uses the settled adapter, so selecting an
Anthropic hard pin cannot make the canonical Go destination disappear from transport recognition.
An operator-supplied header wins case-insensitively. Renamed providers are covered only when their
fixed key-auth destination still matches the registry; custom and lookalike URLs receive nothing.
OpenCode Go's exact `claude-haiku-5-5`, `minimax-m2.5`, `minimax-m2.7`, `minimax-m3`, and `union-alpha`
model ids are hard-pinned to Anthropic from every inbound; Haiku uses Messages in Go's [endpoint table](https://opencode.ai/docs/go/#endpoints).
The exact `gemini-4-argon-contributor` follows the [Go Gemini transport contract](../providers/google.md#opencode-go-gemini-transport). Siblings retain Chat or Responses. This wire choice and the session namespace
do not assert upstream availability after the Messages endpoint accepts the session header.
`src/adapters/openai-responses/web-search.ts` also drops the provider-rejected
`search_content_types` and `indexed_web_access` fields from plain `web_search` tools while
preserving preview tools. The two OpenCode Zen destinations gate that on a Contributor Muse id
because they serve nothing else; on the direct Meta destination (`https://api.meta.ai/v1/responses`)
the destination is the whole predicate, because Meta's refusal is a gateway schema rule for every
Muse model it serves, its default `muse-spark-1.3` is not a Contributor id, and a missing model id
still strips. Because the predicate is the host, a custom provider pointed at that exact URL gets the
same strip.
Meta's `api.meta.ai` route uses `src/adapters/openai-responses/muse-tool-catalog.ts` to capture current declarations before history rewrites or deduplication: current wrappers become `tools`, declarations retain their schemas over search discoveries, historical discovery stays replay data, and historical custom calls retain their conversion without live authority. Historical catalogs are not validated as current declarations; once input items carry replay provenance tags, the tags decide membership instead of the numeric prefix, so an earlier rewrite that shortened the input (Zed lifting a replayed wrapper) cannot shift the boundary. The reserved `functions` group and nested function definitions become public function declarations. Catalog validation also covers string/omitted input; unrepresentable namespace children and malformed current catalogs fail locally with HTTP 400 (`tests/responses/responses-muse-tool-choice.test.ts`).
Direct Meta Muse / Meta Model Responses (`https://api.meta.ai/v1`) also rejects function tool
names longer than 64 characters or containing characters outside `[a-zA-Z0-9_-]`. After namespace
flattening, `src/responses/muse-tool-name-alias.ts` rewrites those identities on the `api.meta.ai`
host only — every model, including default `muse-spark-1.3` — and records
`convertedMuseToolNameAliases` on the adapter request. Restore runs hashed-to-original before
namespace restore and before the undeclared-tool guard, covering stream payloads, non-stream JSON,
continuation cache, inspection, and failover rebuilds.
Restore matches the tool identity on `function_call`, `custom_tool_call`, `function`, and
`custom` objects and on `response.function_call_arguments.{done,delta}`, whose `name` sits
outside any item and is read directly by the undeclared-tool guard.
The restorable map is narrowed by `tool_choice` the same way `authorizedAliases` narrows the
namespace layer: upstream still receives the whole aliased catalog, but a tool the caller
disabled for the turn cannot be restored back into an executable client name.
Arguments, user text, and schema property names are never rewritten. Mixed-model Responses providers resolve native custom-tool support through the exact final wire model's `modelCapabilities.responsesCustomTools` declaration before adapter construction. An absent model declaration inherits provider `supportsResponsesCustomTools` (operator value or registry default); when neither is set the legacy native passthrough stays. Native compact applies only this resolved flag (`projectCapturedCustomToolPolicy`) and keeps the provider's own wire, so a `modelAdapters` override cannot rewrite a native compaction blob. `src/server/adapter-resolve.ts` projects the resolved value onto the call-local provider used by HTTP, WebSocket, continuation, retry, rotation, fallback and combo rebuilds, so no saved provider object is mutated and no model-name family is inferred. The native compact path in `src/server/responses/compact.ts` applies the same lowering and final validation to complete custom call/result history before its direct send; portable compaction already uses the ordinary adapter path.
> Decision record: [ADR-0042](../decisions/ADR-0042-responses-http-sse.md)

> Decision record: [ADR-0043](../decisions/ADR-0043-responses-http-sse.md)

## Declared-tool membership by inbound wire

Inbound declaration membership and schemas remain unchanged by Google's
[tool-schema loss report](../providers/google.md#google-tool-schema-loss-reporting). Only the final
Google wire compiler observes and reports compatibility narrowing; the Responses bridges neither
derive nor consume that report.

`declaredToolNames` carries the request's tool catalog into both bridges, and it does two separate
jobs that are separately controlled. The passthrough guard reads the same CR/LF/CRLF event and
field boundaries as Responses-to-Chat projection, including mixed and split line endings; the
[shared SSE framing contract](byte-accounting.md#stream-buffer-accounting) owns that behavior.

Normalization runs on every inbound wire. `normalizeDeclaredToolName` and `declaresCodeModeExec` in
`src/types/tools.ts` read the same set to map a provider-invented `default.` namespace back to the
declared bare tool and to rewrite code-mode helper names into the declared `exec`. Both return their
input unchanged when the set is absent, so the set reaches the bridge on every wire and enforcement
is expressed by a separate flag rather than by withholding it.

The passthrough guard resolves an emitted name through that same `normalizeDeclaredToolName`, so whatever it admits it must also EMIT under the resolved name. The two halves disagreed once:
`normalizeDefaultNamespaceInItem` implemented only the bare-tool case (#4176), so a
`default.`-prefixed code-mode helper was admitted as `exec` (#4412) and then relayed verbatim.
The bounded helper vocabulary includes the goal lifecycle calls that Codex advertises inside its
unified `exec` description (`create_goal`, `get_goal`, and `update_goal`). Routed providers that
echo one of those nested names, with or without an invented `default.` prefix, are restored to the
declared `exec` and compiled back to the matching `tools.<helper>(...)` call. A genuinely declared
bare goal tool keeps its bare identity, and a catalog declaring neither that tool nor `exec` still
fails closed.
`default.view_image` is not a legal Responses tool name, and Codex stores what it receives, so the
one relayed item was refused by `^[a-zA-Z0-9_-]+$` on every later replay of that conversation and
the task could not be compacted or continued (#5095). The rewrite now falls back to the resolver
whenever `isSchemaValidResponsesToolName` (`src/responses/tool-name-aliases.ts`) rejects the emitted
name, and only then, so a name the upstream accepts is never reshaped by this branch. A name that
resolves to nothing declared stays refused by the #1700 guard, which is the pre-existing and
intended outcome: an invalid name that cannot be resolved must end the turn visibly rather than
reach stored history.

Stopping the emission is only half of it, because Codex stores what it received. A conversation
that already contains one `default.`-prefixed call name is refused on every later turn that
replays it, so the task cannot be compacted or continued at all and no upgrade reaches it.
`repairLegacyDottedToolCallNames` (`src/responses/legacy-dotted-tool-name-repair.ts`) repairs the
replayed item on the way out, in `buildRequest` beside `backfillWebSearchQueries` and again in
`src/server/responses/compact.ts`, which forwards the caller's body directly. It runs before the
canonical-destination split because the reported failure was a side chat on a plain OpenAI model
inheriting history a routed provider had damaged.

What it will resolve is bounded on purpose, and only replayed `input` items are eligible — the
caller's tool catalog is never rewritten. A dotted spelling the catalog itself declares is a real
tool identity and is left alone; a suffix claimed by two declared identities is ambiguous and is
left alone; a suffix that names exactly one declared tool, or one of the code-mode helper spellings
in `CODE_MODE_HELPER_WIRE_NAMES` (which a code-mode catalog never declares), resolves to that name.
There is no rule that strips whatever precedes the first dot: a legitimate tool name may contain
one in another provider's vocabulary, and a replayed item names a call that already happened, which
is the worst place to guess.

Membership enforcement refuses a routed provider that names a tool the request never declared:
`src/bridge/sse.ts` emits `response.failed` and `src/bridge/response-json.ts` returns a failed
response. On direct requests the bridge reports `undeclared client tool` with type and code `invalid_request_error` (#1700, #9710). Earlier catalog guard refusals keep `undeclared_tool_call`.
The direct refusal appends `(called tool: <name>)` for a plain identifier (rules in [error detail](../data-planes/error-detail.md)). Combo attempts keep the upstream error and fixed sentence for failover before the first output. Codex
executes a top-level tool call, so a hallucinated `apply_patch` — which under code mode exists only
as a nested `tools.apply_patch(...)` helper inside `exec` — is refused before it reaches the
runtime, where it previously surfaced as a bare `aborted` with the file untouched.

Translated Responses delivery enforces declared-name membership. Native passthrough computes
`undeclaredToolGuardActive` in `passthrough-dispatch.ts` and applies it in `passthrough-delivery.ts` before continuation state.
Chat and Anthropic retain their delivery behavior for absent, partial and hosted-only deferred catalogs.

A current-turn explicit empty catalog restricts client output on managed native Chat and Messages,
translated adapter and run-turn delivery, direct client encoders, and final hosted-search, image
or video output. Calls outside current-turn declarations become `undeclared_tool_call` before
client delivery or continuation state, without a successful terminal after refusal. Other current
declarations remain usable; internal hosted-search, vision, image and advisor work stays unchanged.
Native Messages includes inline system-message definitions, honors permanent removals and re-offered
known definitions, and compares restored OAuth names. Hosted `server_tool_use` and `mcp_tool_use`
input deltas are tracked separately from client-executed `tool_use` blocks.

Ingress `clientDeclaredEmptyToolCatalog` (`src/server/chat-completions.ts`, `src/server/claude-messages.ts`)
survives omission during translation. Preparation snapshots declarations after direct decoding, before hosted-tool rewrites.
Direct decoders expose current function names, including legacy Chat functions, without translating
the conversation again or duplicating retained reasoning-budget charges. Explicit `tools: []` or empty
`additional_tools` activates the restriction; replayed declarations neither activate it nor grant names. Delivery
normalization uses those names; direct custom `exec` helpers use the bridge compiler. Refusals keep `undeclared_tool_call` in buffered envelopes and endpoint
projections; Messages sees `api_error`, never `overloaded_error`. Caller-forward routes retain their
exemption; `default.` normalization remains separate.

## Selection outlives the declaration check

Declaration and selection are different questions, and the guard above answers only the first.
`tool_choice: "none"`, a forced selector and an `allowed_tools` allow-list each narrow a catalog
without removing a declaration, so a name can be declared and forbidden at the same time — and a
guard that compares names against the catalog passes it.

The gap is reachable because a repair can put such a call back.
`createGrokResponsesSparseTerminalBlockRewrite` in `src/server/grok-responses-snapshot-repair.ts`
rebuilds a terminal `output` the upstream never sent from the items it collected during the turn.
`src/server/responses-request-tool-scope.ts` reads the boundary the request states, and the repair
applies it to what it publishes: a client call outside the selection is left out of the
reconstruction. The scope comes from the final outbound body, after every removal, rename and
translation, so a catalog that ends up empty there authorizes no client call whatever the selector
still says. An absent catalog states no boundary, exactly as it states none for the declaration
guard.

Selection matching follows request-local identity correspondence instead of regenerating a set of
name spellings. The outbound selector keeps its exact kind and wire name; namespace lowering
contributes only its collision-checked `{namespace, name, kind}` aliases, and the Muse length rewrite
composes its final wire alias over those identities. After client-facing restoration, two namespaces
that share one basename remain distinct, as do a function and a custom tool that share one name. A
custom call may match a function selector only when the same request records that exact
custom-to-function conversion; malformed narrowing selectors and contradictory alias maps fail
closed. Payload restoration still precedes sparse-terminal reconstruction, so the scope compares the
restored call through that correspondence while preserving its item and call identifiers.

The refusal is narrow and it is visible. Only the offending item is dropped, so the assistant text
that arrived in the same turn still reaches the client rather than being discarded with it. Because
the turn no longer ended the way the upstream said it did, the reconstructed terminal is published
as `response.incomplete` carrying `incomplete_details.reason: forbidden_tool_call`, not as a clean
`response.completed` with a quietly shorter output. The repair edits nothing but the terminal it
synthesizes; the raw stream remains the declaration guard's to police.

The selection is kept honest on the way out as well. `src/adapters/xai-web-search.ts` omits an
`auto`/`none` selector once normalization has left nothing for it to select, because xAI answers
that request with a 400. A forced function selector is preserved: a selector this proxy cannot
honor is a client input error, and `src/server/responses/passthrough-dispatch.ts` already answers
it with one.

Those two omissions are not the same edit, because the scope above is read from the body this
normalization produces. `auto` selects from the catalog, so removing it from a request with an
empty one states nothing new. `none` is a prohibition, and on a request whose catalog this
normalizer emptied it is the only place the turn's client-call boundary is written down. Dropping
the word alone would let the reconstruction hand back a call the caller ruled out, and nothing
behind it would catch that: the repair runs on the grok client surface, while the declaration
guard stands down whenever the provider's `authMode` is `forward` — which is what the xAI OAuth
lane is. So the prohibition is restated as the explicit empty catalog, which carries the same
deny-all, which the scope and the declaration guard both already read that way, and which this
destination receives unchanged whenever a caller sends one itself.

## Passthrough SSE stream shapes (#314)

`src/server/responses/core.ts` selects one of two native passthrough SSE shapes per request. Both apply the client-only [hosted-image projection](../data-planes/images.md#hosted-responses-image-display) after continuation-cache observers. On client delivery, both mask credentials in completed-response diagnostics and refusal parts while preserving the event type, ordinary message content and tool arguments.
`src/lib/errors.ts` selects the first nonblank string in the canonical upstream message precedence (error, last_error, response error, incomplete details, then a flat error event). Malformed or blank fields cannot hide a later valid diagnostic; retained text is not rewritten.

- **Default outside Windows: tee + background inspection.** `upstreamResponse.body.tee()` sends
  branch[0] through a terminal-aware client relay while branch[1] is
  drained eagerly by `consumeForInspection`/`consumeForResponseLogMetadata`
  for terminal-outcome recording, quota, the passthrough continuation cache,
  and request logs. This remains the default shape on bundled Bun 1.3.14.
- **Terminal-aware eager bounded relay** (`src/server/relay-eager.ts`). Windows
  uses this single-reader shape for rewrite traffic and for no-rewrite traffic
  selected by `selectEagerPath` in `src/lib/bun-stream-caps.ts`; the latter keeps
  `legacy-tee` and known-bad-runtime `auto` on tee as documented. When selected,
  `response.completed` closes the client stream even if upstream keeps HTTP/SSE
  alive. Darwin uses it for no-client-rewrite traffic only (neither image-gen
  aliases nor item-id repair) and is explicit-only: `auto` stays tee even after
  a future threshold bump. One eager reader, a byte-bounded client queue and a bounded post-cancel
  discard-drain replace the tee without an additional JS rewrite wrapper. Producer teardown removes
  both upstream abort listeners, so a live controller cannot retain its completed native reader.
  The shared `createSseInspector` factory in `relay-inspector.ts` retains the complete inspection side effects,
  including the #44 late-terminal semantics.

Both client readers retain a bounded, redacted message and the refusal code of the winning bare verdict (the reducer precedence below). EOF synthesis also retains narrowly recognized rate-limit codes (`rate_limit_exceeded`, `rate_limit_error`) overload codes (`server_is_overloaded`, `overloaded_error`), and the client-refusal classes `invalid_request_error`, `authentication_error`, `permission_error`, `not_found_error` (400/401/403/404, the code repeating the class); recognized types apply only without an explicit code.
At EOF without a real terminal they synthesize `response.failed` rather than `adapter_eof`; a code without a message still
produces a terminal. Codex retries codes outside its fatal set, so code and message follow the same candidate precedence
(the reducer precedence below decides when refusal copy applies). A read failure after refusal reports that refusal (#5176).
The shared outbound rewrite masks diagnostics on real failed and incomplete terminals before SSE or buffered JSON delivery,
while preserving status and output; failed turns are not retained as continuation state. Buffered JSON masks selected credentials in synthetic bare-error fields before log inspection or client formatting; request logs keep transport status.
The delivering reader owns refusal evidence before EOF; asynchronous tee inspection cannot reliably supply it. The client ingress in `src/server/index/websocket-handler.ts` preserves the same in-process replay-refusal marker as the HTTP deferred logger before finalization: a synthetic 429 retains `upstream_reset_replay_refused` and `transport-ambiguous` on the row and serving attempt, with `terminalSource: synthetic` on the row. `src/server/responses/core-combo-failure.ts` carries that marker through child failure rebuilds, and the combo loop stamps the failed child attempt before adopting its log. Synthetic refusals stop before combo cooldown/account rotation and supply no quota reset or cooldown metadata. Genuine upstream 429s keep rate-limit attribution and health handling. This is independent of the upstream transport choice; `headers-only` does not prove upstream execution or quota exhaustion. `tests/responses/ws-replay-refusal-attribution.test.ts` checks direct routes; `tests/responses/combo-replay-refusal-attribution.test.ts` checks both combo ingresses, gateway and pool children, health/cooldown state and genuine 429 controls, with one send and no recovery.
Inspection applies the bare-error rule to typed errors and untyped SSE envelopes with an error object; their account status is provisional until a genuine terminal supersedes it through `src/server/request-log-terminal-status.ts`. One reducer in `src/server/bare-upstream-error.ts` decides which frame wins for every reader: the newest typed `error` frame outranks any untyped envelope, an untyped envelope replaces only earlier untyped evidence, and a genuine `response.completed`/`response.failed`/`response.incomplete` terminal supersedes both. The winning verdict derives one identity and status together — recognized class, explicit refusal (including verified refusal copy beside an unrelated code), stated WebSocket 5xx wrapper status, or the synthetic 502 — and the client tail, account inspector, request row and WebSocket row all read that same verdict, so a losing frame cannot leave one reader's code beside another's status. Untyped evidence cannot replace an earlier typed provisional status in either direction of arrival. A recognized untyped error remains authoritative after a subsequent read failure, including quota and overload classes; an ordinary unrecognized untyped error keeps the transport failure that followed it. Copy-only untyped policy evidence waits for a genuine terminal or stream end; an explicit `cyber_policy` code follows the existing immediate policy-terminal path. No client receives an untyped frame: the terminal boundary reduces its verdict and withholds it, so SSE and WebSocket clients alike receive the eventual Responses terminal, whose copy is masked by the outbound credentials and refused whole when it repeats a value this request sent (credential-named values whole or by any excerpt of 8+ characters (configured credential keys and tokens alike), other non-correlation values whole; decided from the request's own headers, which also guard that request's row, so no global eviction opens it) or a recorded sent value; request-correlation identifiers are not credentials and stay readable (a value too large to keep makes the registry incomplete, so that copy fails closed). The client rewrite passes bare evidence (untyped envelopes and typed `error` frames) through unchanged, so the tee boundary behind it classifies the provider's own frame as the inspector does; the boundary redacts each typed `error` frame it forwards after classifying it, and an untyped policy terminal keeps only its guarded message, the default policy type and the event sequence. The relay registers each verdict tail with its verdict, so a client-stream reader that never saw the withheld frame records that verdict. Caller cancellation takes precedence. Unknown codes retain `upstream_error` / `upstream_server_error` in the client tail; buffered JSON callers keep their own presentation status. Classification adds no replay or retry.
Native recovery preflight keeps the rejected body reader and bounded prefix for normal mid-stream failure, without decrypt retry.

Native Responses may rebuild once when encrypted function/custom-tool output or
agent-message content receives the exact known decrypt rejection before output
commits. Recovery replaces only encrypted parts with an omission marker, preserves
the raw request object used by continuation persistence guards, and uses the same
adapter and cancellation path. A missing Content-Type is allowed only under the
existing successful streaming condition. Default combo preflight classification
is unchanged; only the native recovery caller supplies the exact error predicate.

Both shapes carry the inbound caller-abort signal separately from the turn/shutdown
controller. A caller-driven read rejection is 499/client_cancel without pool penalty;
a genuine upstream reset seen while reading the stream remains synthetic 502; the
pre-header case is a different verdict and is covered by
[ambiguous connection-reset replay boundary](responses-failover.md#ambiguous-connection-reset-replay-boundary).
An already received terminal, including
one completed by the error-path parser flush, retains its real outcome. Eager relays
remove the caller listener when done and close signal-cancelled downstream streams even
when the response-body cancel hook has not run.

The two-shape contract is mirror-commented in `src/server/index.ts`; the real
`core.ts` gate is source-invariant-tested by `tests/responses/passthrough-abort.test.ts`,
and the platform matrix lives in `tests/lib/bun-stream-caps.test.ts`. Keep all three
in lockstep with any passthrough-policy change.

A non-streaming canonical ChatGPT client still uses the destination's SSE-only upstream path.
The [Responses HTTP/SSE owner](responses.md#responses-httpsse) validates the first terminal
and strictly covered output indices before publishing JSON or serving state; see [ADR-6162](../decisions/ADR-6162-responses-http-sse.md).
Deferred inspection checks cancellation after each yield and commits serving-route state only
after the final abort check; a disconnect returns 499 without publishing that state or a terminal.
This buffered path makes no tee/eager choice. Failed and incomplete terminals mask selected outbound
credentials across the full event, including nested output and metadata, before JSON or SSE delivery;
synthetic stream failures use the same credential mask in both streaming relays. Refusal delta, part and item events are masked field by field before delivery. Buffered error-bearing completions use `deliverFailedCompletion` in `src/server/responses/passthrough-delivery.ts` to mask their JSON error.

> Decision record: [ADR-6162](../decisions/ADR-6162-responses-http-sse.md)

Canonical ChatGPT forward streaming has one transport-specific exception. A
stable Bun runtime at or above 1.4.0 may use Codex's upstream
`responses_websockets` transport; bundled Bun 1.3.14, prereleases, and
unverifiable runtime identities stay on HTTP/SSE. A successful upstream WS
response is re-encoded to the same SSE surface and forced through the bounded
eager single-reader relay instead of `tee()`: raw and enveloped frames are capped
at 4 MiB and the WS producer queue at 8 MiB. Overflow closes the upstream and
the downstream relay emits its terminal `response.failed` event plus `[DONE]`.
Pre-open HTTP fallback remains unmarked and follows the ordinary configured
stream path.

At the canonical ChatGPT destination, HTTP Responses Lite intent is copied into
the native per-frame WS metadata key, and the routing hint is derived from the
final outgoing model/tier. No caller identity is synthesized. Noncanonical
opt-in gateways keep their own metadata policy. Oversized/unsupported-runtime
HTTP fallback preserves the original HTTP body and Lite header.

No wire model carries a model-specific Lite override: the retired `gpt-5.3-codex-spark` body
normalization is gone, so Lite intent is whatever the caller or configured header says. A changed
Lite identity still retires the previous socket, and subsequent eligible requests with the same
identity can reuse the new socket. Malformed native metadata retains HTTP fallback eligibility
without rewriting its body.

Canonical WS quota and response metadata preceding the first Responses event are projected into bounded, allowlisted HTTP headers before commitment; each name and value follows the [response metadata header contract](../data-planes/error-detail.md#response-metadata-headers).
`src/server/responses/codex-ws-session.ts` also retains the `x-reasoning-included` upgrade header when Bun exposes its handshake event, promoting the bounded candidate only after `open` validates the connection; the seed keeps the header present but carries only an exact `true`/`false` or an empty value. No other upgrade header reaches the client: request ids, model, turn state, quota and credits are response-scoped. The session records the connection's `x-codex-websocket-max-message-bytes` on the validated upgrade and keeps it private to that socket. `readCodexWsAdvertisedMessageLimit` accepts one unsigned decimal with an optional `+` and leading zeros. Zero is valid. A missing, repeated, malformed or unsafe integer leaves the connection on the historical fallback. At `open`, `codex-ws-exchange.ts` checks the serialized frame in UTF-8 bytes. The advertised maximum is inclusive and can raise or lower the limit (openai/codex ed7ca22bb6). Only the fallback rejects frames at or above 16 MiB minus 64 KiB (#2426). An oversized ordinary opening or full recovery frame takes the HTTP/SSE path once before that frame leaves the socket. Native control requires WebSocket transport, so an oversized opening fails before attachment. At attach, the exchange passes the advertised limit to `setTransportMessageLimit`. Steering and injection check their submissions before sending or queuing them, and the exchange checks the final serialized frame. A typed `NativeSteeringError` lets the channel roll back a refusal and accept corrected input. See `tests/responses/codex-ws-handshake.test.ts`.
`src/server/responses/codex-ws-metadata.ts` rejects malformed or oversized raw headers and connection-nominated inclusion headers without changing transport failure or replay policy. Each canonical exchange starts from that connection signal; its own prelude metadata wins, including an explicit `false` value, and no prior exchange's metadata carries over. No signal is inferred from a model, configuration or encrypted input, and usage numbers are unchanged.
Later metadata remains in the SSE body, while quota observations update only the captured serving account; neither changes committed HTTP headers. The pre-output hold freezes the same snapshot at its first Responses event. A client-facing WebSocket upgrade is already complete before upstream dispatch and cannot acquire this HTTP/SSE response header retroactively.
`tests/responses/codex-ws-handshake.test.ts` and `tests/responses/codex-ws-handshake-validation.test.ts` cover the native loopback, reuse, bounds and failed-upgrade boundaries. Control frames remain bounded, and provider credential/cookie headers are not forwarded.
Once a WS create may have been sent, a missing prelude, overflow or
disconnect settles as a non-replayable gateway status before the first Responses
event, or as an errored SSE body after it, rather than as a retryable fetch
failure, so HTTP fallback cannot duplicate that inference. The one exception is a
socket that closed or errored before any Responses event on a provider that opted
into `retryOnReset`: the passthrough dispatch may spend the request's replacement
grant on one HTTP send (see [ambiguous-resend gate](responses-failover.md#ambiguous-resend-gate)). An authoritative upstream refusal before any output is not one of those ambiguous settles (#6969). On a held exchange (`preOutputRefusalHold`, set for canonical main only with explicit enabled `attempts`, and for Pool including its alternate-account send, never with native control), empty `response.created`/`response.in_progress`/`response.queued` frames and a `response.heartbeat` carrying no output, no unknown field and at most a non-negative safe-integer `sequence_number` are queued without committing for at most `providers.<name>.transientRetryOn5xx.holdMaxMs` (default 10,000 ms, configured range 1,000-120,000 ms, `0` or a disabled policy keeps the Pool default) and never past half of `connectTimeoutMs` after the send started, with the prelude headers frozen at the first one. A `response.metadata` notice with no response snapshot, no output, no side-effect mark and no field beyond `type`, `sequence_number`, `response_id`, `stream_id` and `metadata` is queued the same way. Every eligible lifecycle frame, notice and refusal uses the same output check in `src/server/responses/codex-ws-wire.ts`. Both the event and its response snapshot must have absent or empty `output` arrays and carry no output fields such as `item`, `delta`, `part`, or tool arguments. A bare `error` frame qualifies with a single transient 5xx wrapper status or, with no wrapper alias, the recognized overload class. A flat Responses error with exact `server_is_overloaded` code is normalized for the same projection; conflicting nested and flat codes do not qualify. A `response.failed` frame qualifies with the recognized overload class. A qualifying refusal settles as a replayable gateway status. A `replayUnsafe` mark other than boolean `false` on any parsed event or its response snapshot commits an eligible exchange before it can retry. This includes a mark on the refusal, an untyped event, or an extension event filtered from the client stream. Combo preflight applies the same rule before classifying a terminal. Quota or rate-limit identities, 4xx frames, conflicting response ids or competing aliases never qualify, and message text can only veto. A stream id qualifies only after an empty created response with a valid response id anchors a bounded lane, every Responses frame and its refusal retain that same lane, nested lane aliases agree, and the terminal is the exact structured 503 server_is_overloaded refusal. Missing, malformed, conflicting or unanchored lanes do not qualify. The existing strict correlation of reused sockets and the native-control exclusion are unchanged. Any other settle during the hold — output, an unqualified frame, socket death, silence, abort, size limits, the hold deadline — first commits the queued preamble, so it is the same committed body failure it was before. The dispatch restores a surviving projection to the original event stream (byte for byte, same markers and stage record) right after its Pool block.
A standalone no-response
exchange has a 90-second prelude deadline in addition to the upgrade deadline.
That prelude deadline is a ceiling, not a floor: the exchange runs under the
caller's abort signal, so a `connectTimeoutMs` shorter than 90 seconds cancels
an already-sent create before the prelude timer fires. After the first Responses event an exchange with the metadata channel keeps pinging on the same interval, and sends one ping at the commit unless an earlier one was answered; a peer that has answered a ping on that exchange and then delivers no frame and no pong for two consecutive intervals is treated as a dead socket, so the committed stream fails as a body error that the relay ends with its `upstream_reset` `response.failed` tail. This check never cuts a peer that keeps answering, however long the model is silent; that peer, like one that never answered a ping, still meets the client's own idle deadline (`tests/responses/ws-committed-liveness.test.ts`).
These are transport-fidelity guarantees, not a provider-billing guarantee.

Every exchange also leaves a content-free stage record (`CodexWsStageRecord`, #4191): create-frame bytes (measured on failure only — the committed-success record keeps it null so the happy path never byte-counts a megabyte replay frame), send completion, numeric close code, elapsed, first-frame and first-response-event durations, frame counters, liveness ping/pong counts, pool reuse, the OCX/Bun versions, and (#6740) `terminalEvent` — the normalized `response.completed` / `response.failed` / `response.incomplete` / `error` frame that ended a plain exchange, observed before any synthetic tail — with `terminalErrorStatus`, the wrapper status of a terminal `error` frame. Both are null when no terminal frame arrived, on native-control exchanges (which can end on an acknowledgement), and on rows written before they existed; malformed persisted values read as null without dropping the stage. The exchange pins the record on the resolved Response (`markCodexWsStage`, the same marker seam as `markCodexWsResponse`); `handleResponses` adopts it onto the serving attempt, and usage.jsonl persists it per attempt behind a drop-guard normalizer, so hand-edited rows cannot inject strings into the DTO. Later snapshots update the same response-local record in place, so an attempt holding the committed reference observes final success or failure counters. Each exchange supplies a complete fresh snapshot; separate responses keep distinct records. On eager-relay cancel-drain expiry, upstream cancellation finalizes the transport snapshot before the cancellation hook writes the usage row; an actual terminal observed within the drain still wins over cancellation. The record never carries conversation text, headers, close-reason text, or account identifiers, and it is not a fallback-eligibility signal: nothing it says permits a resend. The one replacement an operator can grant after a socket dies is the resend gate's decision (see [ambiguous-resend gate](responses-failover.md#ambiguous-resend-gate)).

Eligible complete-input creates can retain a canonical upstream socket within one selected account, credential, thread and turn.
Model/tier, immutable handshake headers and the selected outbound proxy must also match. Turn-state and turn-metadata headers are projected into their same-name per-frame metadata slots; explicit body values win.
The pool retains at most 32 sockets, expires idle sockets after 30 seconds, and retires a socket after five minutes or 32 successful exchanges (after active work finishes).
Cancellation, errors, idle unsolicited frames and shutdown dispose it. A busy key uses a separate one-shot connection rather than interleaving requests.
Private disposal requests graceful close, then schedules optional native `terminate()` after a one-second grace; successful retained release stays reusable.
That unrefed fallback holds only the socket and cleanup state, removes its close observer on timeout, and cancels both on early close.
Without native `terminate()`, disposal attempts `close()` without a fallback timer or observer; retained disposal requests close and optional terminate immediately.
`tests/responses/codex-ws-handshake-validation.test.ts` covers native stalled-peer teardown and optional-method cleanup.

This is connection reuse, not native incremental-input synthesis: complete HTTP
inputs are never trimmed and no previous response id is invented. Explicit
continuation IDs, named lanes, warmup and background requests remain outside this
pool. A fresh credential-dispatch guard runs before every warm send. Per-exchange
listeners, response/item correlation and metadata ownership detach before release.
No pool timer or shutdown registration exists before eligible traffic activates it.

Translated response request-log tracking and the heartbeat relay also reuse
`createSseInspector`. This keeps every client-facing SSE observation path on
the same byte-bounded, discard-and-resynchronize frame policy and ensures the
request-log, first-output, and terminal observers share one payload parse. First-output timing recognizes nonempty text, reasoning, function-argument, and custom-tool-input deltas; empty deltas, tool scaffolding, control/echo frames, and terminal snapshots do not start it.
The inspector records a structured `response.failed` status before invoking the
terminal observer. Native Responses, Chat Completions, Claude Messages, and WebSocket
request logs must therefore finalize through the context-aware terminal mapper; recognized
`cyber_policy` terminals stay `400 / cyber_policy` rather than collapsing to a generic 502.

Raw SSE inspection remains upstream-first: client-facing block rewrites run after observing the original
bytes. The [Grok Build compatibility contract](../providers/xai-grok.md#grok-build-responses-sse)
covers control-frame filtering and safe integer timestamp normalization on the client-facing stream.

The client-facing boundary treats the first Responses terminal as authoritative in both relay
shapes. High-confidence policy errors carried as `response.incomplete`, `response.failed`, or a
top-level `error` are normalized to one `response.failed / cyber_policy` event without changing the
refusal outcome; later bytes cannot create a second terminal. A clean HTTP 200 EOF with no terminal
instead emits one `response.incomplete` with `adapter_eof`, followed by one `[DONE]`. Delimiter-less
EOF candidates follow the owning repair policy: the native boundary accepts a structurally valid
terminal tail, while an opted-in terminal repair keeps its unframed suffix tainted and emits
`missing_terminal_event`. Pull/tee and eager relays therefore agree on terminal, sentinel, and
request-log accounting without promoting a truncated repair candidate. Terminal repair reconciles one delayed LF after a consumed CR delimiter, preserving its byte without treating it as an unframed EOF suffix; additional suffix bytes remain subject to the same strict check.

> Decision record: [ADR-0044](../decisions/ADR-0044-responses-http-sse.md)

## Inbound history and code-mode shell wire repairs

OpenGateway result-array and image-detail projection follows the [OpenGateway transport contract](../providers/opengateway.md).
Inbound function-call history with a missing JSON object prefix is repaired for every provider when restoring it produces an object. A terminal MiMo `</function></tool_call>` suffix is removed only when the remaining text parses as an object unchanged or after restoring a closing brace or quote and brace. Valid JSON containing these tags stays opaque; unrelated malformed arguments replay as `{}` without logging their content (`src/responses/parser.ts`). Regression coverage lives in `tests/responses/responses-mimo-envelope.test.ts`.
The parser tracks outstanding tool calls as it builds the conversation, so hosted shell output replayed as text stays on the assistant side until the batch drains or a user or developer message starts a new turn. Function-wrapper restoration supports `default.`-prefixed `exec` and `apply_patch` aliases while retaining the existing ambiguity and foreign-grammar boundaries.
For routed canonical `apply_patch`, an exact LF or CRLF opening marker unlocks only a monotonic completion-stable preview; a terminal decoration that normalization could remove stays buffered. Every success boundary verifies that authoritative repaired input retains an emitted preview as a prefix; disagreement fails the rewrite before completion or execution.

For a verified code-mode catalog, `src/responses/code-mode-shell-input.ts` recognizes a structured
`cmd` or `command` object submitted under `exec` and the canonical `input` wrapper. Only known shell
options and one command field are accepted, and any command that parses as JavaScript remains
unchanged, including ambiguous single identifiers. The helper compiler serializes recognized
arguments into `tools.exec_command(...)` and emits its result through `text(...)`; the proxy executes
nothing. JSON, native Responses and adapter-event SSE use the same completion rule. Possible
shell-object previews stay held until completion so raw JSON or shell text cannot precede compiled
JavaScript. Ordinary JavaScript stays progressive. Coverage: `tests/responses/responses-code-mode-shell-compile.test.ts`.

An explicit custom-tool denial also requests recovery for unmapped historical results without a live
catalog; history never adds current tool authorization. The custom-tool compatibility contract owns
lowering and final validation. Muse may wrap an already-flattened namespace identity such as
`default.mcp__server__tool` when the complete suffix exactly matches a declared namespaced name
and neither explicit `default.` nor `default__` identity exists. The custom code-mode `exec`
recovery above is a separate path for undeclared direct MCP names. Neither path can borrow a
manufactured bare alias. Outside code mode, unknown suffixes fail as undeclared tools; inside
code mode, the host rejects unknown nested tools. See [ADR-0099](../decisions/ADR-0099-responses-http-sse.md).

> Decision record: [ADR-0099](../decisions/ADR-0099-responses-http-sse.md)

## Mixed encrypted-content slots

A mixed `encrypted_content` slot may contain structurally valid Fernet runs alongside text.
`src/server/responses/encrypted-payload.ts` recognizes at most 64 runs per slot. Finding a
65th marks the slot as overflow: sanitization and agent-message stripping replace that
whole slot with `[encrypted content omitted]`, while unreadable-task detection remains
fail-closed. The scanner never emits an unexamined suffix as text. The limit constrains
part expansion without changing single-token replay or the separate 32-part task-recovery cap.

## Injected combo summary defaults

An injected combo default supplies `summary: "auto"` only when no summary was specified; caller
summary choices remain intact. Raw display and hidden-envelope replay follow
[reasoning display parity](../providers/chat-compat.md#reasoning-display-parity-hidethinkingsummary).
Final-route normalization preserves visible raw reasoning when the parsed request has a validated active thinking choice (an explicit `thinkingEnabled` boolean takes precedence over effort) and omits summary; explicit `summary: "none"` still hides it (passthrough strips that internal marker before the upstream send).
Provider `rawReasoningAsSummary: true` explicitly enables verbatim raw text on the summary channel only for final `openai-chat` routes with Responses inbound. SSE emits summary part added, text delta/done and part done. JSON and completed items carry `summary_text` plus a replay envelope marking its raw provenance. `hideRawReasoning` and explicit summary `none` take precedence. Native Responses replay applies the [raw reasoning replay policy](../providers/chat-compat.md#reasoning-display-parity-hidethinkingsummary) to the display copy.
The provider policy `hideRawReasoning` suppresses the raw `reasoning_raw_delta` channel only —
openai-chat `reasoning_content`, kiro tags, and Gemini thought parts on routes that do not return
thought summaries (direct and Vertex Gemini; a `cloud-code-assist` Gemini route emits its thought
parts as `thinking_delta` instead, so the switch leaves them visible) — while `thinking_delta`
summaries keep streaming. The option controls display, not confidentiality: a Responses bridge
route still sends the suppressed text to the client inside the txt-only `ocxr1` envelope
(`encrypted_content`, base64 JSON, echoed back for replay), while the direct Chat and Messages
encoders emit no envelope at all (the Chat wire has no field for one, and the Messages encoder
emits no thinking block for a signature-less close), leaving replay to the server-side cache the
delivery's terminal fold fills. That fold builds no `ocxr1` envelope (`omitHiddenReasoningEnvelope`),
so a block that fit the live stream cannot overflow the translator budget there and skip the cache
write. A fallback route without the option shows raw reasoning again. A native passthrough route
relays the upstream's own frames and ignores the option.

## Codex App visualization references

The Codex App draws an inline visualization from `U+E200 visualize U+E202 {json} U+E201` in an
assistant message, and its renderer turns that span into the plain directive
`::codex-inline-vis{path="…"}` before parsing. Several providers drop private-use characters before
the model reads them (every Claude route checked), so the model saw and repeated a bare
`visualize{…}` the app printed verbatim. `src/responses/visualization-directives.ts` rewrites each
such span in the parsed context — system prompt, string content and text parts of every role — into
that ASCII directive, following the app's own payload rules, and `parseRequest` applies it to the
context it returns. `_rawBody` is not touched, so native passthrough stays byte-identical and stored
`previous_response_id` history keeps the original text. The citation filter in
`src/responses/citation-markers.ts` is separate and never removes these spans (#6040). Its memory-citation escaper neutralizes a quoted `<oai-mem-citation>` tag as `&lt;` on Responses deliveries only: the Codex client hides the text from an opening tag to the first closing tag, or to the end of the stream when none follows. A candidate block is held WHOLE until its closing tag and released verbatim only when its body opens with a complete `<citation_entries>` list, or with a complete `<rollout_ids>`/`<thread_ids>` list when the entries are absent (the client's parser accepts either), so streamed deltas equal the final `output_text.done` text; an invalid, never-closed or over-16,384-UTF-16-unit candidate is escaped, by the same rule in the whole-string form. The visible copy of a signed progress update is escaped too, while its signed envelope keeps the raw text and the mirror check accepts either form. Both bridges take `escapeMemoryCitationTags` (default true); the delivery, run-turn and web-search/image sidecar paths pass false for Chat Completions and Messages, whose clients never parse the tag, and neither the Chat/Messages encoders nor their completion fold escape. Candidate scans look at most one hold limit ahead and share the next closing-tag search, so many unclosed candidates stay linear. Inside a code span the escape stays visible as `&lt;`, the accepted cost of keeping the rest of the answer. The Responses bridge keeps one escaper per message and charges its held bytes to the translator budget (`live_transient`), released when the message closes (`tests/responses/citation-markers.test.ts`).
`tests/responses/visualization-directives.test.ts` pins the payload rules, the linear-time scan and
the parser and Anthropic request paths.
