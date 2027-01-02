# Anthropic Thinking-Signature Recovery

`src/server/responses/anthropic-thinking-recovery.ts` owns one request-scoped recovery for
Anthropic history rejected as bound to another conversation. The exact backtick-bearing
signature-validation phrase and the conversation-binding phrase must both be present.
The request must contain a signature that the real Anthropic adapter would replay, or a
nonempty redacted-thinking block. The adapter's existing signature predicate is shared.
[Proxy-managed Persistent](../catalog-effort-clamp.md#proxy-managed-persistent-turns) and
fixed turns retaining ordered Persistent history propagate a binding refusal without a
signature-stripping retry. This applies to both HTTP and the initial stream error.

`src/server/responses/adapter-dispatch.ts` checks a complete, bounded, display-safe HTTP 400
error body; non-replayable responses remain terminal. `src/server/responses/adapter-delivery.ts`
checks initial HTTP-200 adapter errors before terminal/empty-completion guards. Both use the
same opaque-recovery guard and the existing request send budget, pacing and rebuild owner.
Only harmless heartbeats may precede a streamed recovery: text, thinking, boundaries, tool
activity and replay-unsafe heartbeats fence replay. The rejected iterator closes before refetch.

Recovery records only digests of the opaque blocks actually serialized by the adapter, using
`src/adapters/anthropic-rejection-memo.ts`. The request-local policy removes those blocks and
leaves plaintext history and newly issued thinking intact. If bounded collection is unavailable, recovery is withheld rather than risking a byte-identical resend.
A replacement HTTP refusal retains its status, safe error message/type and code; its body is
not parsed as SSE. A recognized replay-refusal code at the root or in the structured error, including one retained from an earlier bounded inspection, instead uses the fixed message and [retry policy for that code](../data-planes/replay-refusals.md#client-projection). That verdict takes precedence over context-overflow wording. Explicit terminal event verdicts and the response's no-retry directive prevent signature recovery and empty-completion resends in both streaming and buffered delivery. A replacement constructed as a local auth/budget refusal retains process-local
ownership in its projected event for the [Chat error contract](../data-planes/error-detail.md#client-error-bodies-chat). Its status, retry decision and Responses representation remain unchanged. Cancellation, budget exhaustion and a second rejection cannot trigger another
signature recovery. Empty-completion retries in `src/server/responses/adapter-continuation.ts` share this guard and
rebuild through their existing pacing/send owner. Ordinary continuations after output cannot
recover signatures. Anthropic has no `runTurn` recovery.

Combo signature repairs share the [physical-send allowance](responses-spend.md#prepaid-initial-sends)
with initial sends and later targets, including generic providers without an opt-in retry policy.
The HTTP and initial-stream repair paths settle each physical send once; a pacing refusal leaves
the unsent repair uncharged. Recovery preserves the original thinking classification and stripping.

Only a delivery-validated completed response with actual text/tool output and an observed
successful terminal can memoize the rejection. Errors, incomplete/empty responses, missing
terminals, cancellation and changed principal or serving identity cannot memoize it. The key in
`src/responses/reasoning-replay-cache.ts` includes the principal, thread and durable serving identity;
keyless callers have a separate namespace. Anthropic records a successful recovery with a five-minute
TTL and a 256-payload digest cap. A merged set that cannot fit uses the existing blanket policy.
The shared cache keeps [xAI veto evidence](../providers/xai-grok.md#reasoning-ciphertext-refusal) selective.
`src/server/responses/core-replay.ts`
binds a memo only for the current serving scope. Legacy unproven history retains the independent
blanket strip on a serving-identity change. Rejection recovery does not infer permission from prefix hashes.

## Messages block ownership

A thread may include several Messages routes, even before [proxy-managed Persistent](../catalog-effort-clamp.md#proxy-managed-persistent-turns)
is selected. The JSON and SSE bridges use `src/responses/anthropic-progress.ts` to put a proxy
authentication tag inside each scoped `ocxr1:` carrier containing a signature or redaction.
The tag covers the signed text, ordered opaque data, adjacent-item references, optional historical
verification receipts, thread, caller namespace and the serving provider, destination,
adapter, model and credential identity. Messages binds the effective API key transport
and all resolved static header overrides to that identity. A gateway can select a workspace
through a header even if the destination URL stays the same. Only private digests participate
in replay. The send and tool-release guards recheck the transport during a Persistent stream.
The tag uses the existing replay salt and durable route identity where available. A process-local
identity cannot restore access after a restart. No owner identifiers travel in the tag.
The original provider signature and redacted blocks remain unchanged.

`src/responses/parser.ts` retains each proof until `src/server/responses/core-replay.ts` checks
the final serving scope on every binding. An unverified carrier is omitted from signed replay.
A return to a previously selected model can retain its own verified blocks from the first send.
Visible assistant text, tool calls and results remain in order. Legacy untagged Messages ingress
continues to work outside the proxy-managed history path. A live Persistent turn additionally
requires its original owner and the exact admitted request prefix. Any loss of a current
signed block stops that turn before another send. This check never authorizes recovery or retry.

tests/responses/responses-anthropic-thinking-signature-recovery.test.ts exercises the actual
Anthropic adapter with synthetic HTTP/SSE; tests/responses/responses-anthropic-thinking-recovery.test.ts
pins heartbeat/side-effect fences, exact classification, iterator cleanup and memo boundaries.

## Hosted search iterations

Search history uses the bridge's signature snapshot semantics: consecutive signature updates,
including intervening heartbeats, replace one block's signature. The next semantic event closes
that block, so a genuine empty thinking-block start remains a separate signed block.

`src/server/responses/sidecar-execution.ts` supplies the same request-owned policy to
`src/web-search/loop.ts`. Only the current routed-model iteration is rebuilt; completed searches,
tool results, and history remain intact. Request caches are invalidated and the rejection policy
persists into later iterations. HTTP 400 classification runs after existing 429/key recovery.
`src/web-search/progress-stream.ts` has an opt-in typed adapter-error handoff before its normal
exception conversion, with a per-send semantic/replay-unsafe fence and original-body cleanup. Explicit `retryable: false` events and recognized replay-refusal codes retain that typed handoff even without a thinking-recovery policy. A response-level replay veto also keeps its terminal event intact. Each failed iteration observes bounded refusal evidence before any same-target retry, credential rotation or repair; empty and forced-answer retries honor the accepted response's veto.
A streamed replacement gets a fresh header deadline; an HTTP refusal retains its current deadline.

The Anthropic search HTTP receipt admits a repair against the shared dispatch budget and settles
it once. Ordinary direct search sends retain their existing reporting contract; Combo bookings
and credential-hop permits are settled rather than charged twice. Recovery is conservatively
unavailable with enforced spend accounting because this legacy direct search lane cannot prove
receipts for earlier ordinary sends. No explicit caller or Combo allowance is increased, and the
ordinary search iteration limit/admission behavior is unchanged.

Only a validated current model iteration contributes completion/output evidence; search cards
cannot establish memo success. The final bridge completion still commits the memo, subject to
cancellation and unchanged serving scope. Ordinary replacement HTTP errors keep status/type/code.
The formatter withholds non-replayable diagnostics. The shared Anthropic HTTP formatter for search and media
applies the [fixed replay-refusal contract](../data-planes/replay-refusals.md#client-projection)
when the bounded probe or delivery body identifies a recognized code. A probe's verdict survives
a failed delivery-body read. A failed repair is terminal, including a replacement 429, and ends the
credential/rate-limit ladder. The actual-adapter hosted-search contract lives in
tests/responses/responses-web-search-thinking-signature-recovery.test.ts.

## Replayed hosted searches across requests

A Responses `web_search_call` preserves only a search card from the original Anthropic turn.
Even a cached result cannot reconstruct every block that preceded later thinking. On first-party
adaptive requests to models with preserved thinking, `src/adapters/anthropic.ts` pairs the
[thinking binding beta](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks)
with `prefix_mismatch_behavior: "drop_block"` when signed or redacted thinking follows a reconstructed
search result on the wire. Anthropic decides which blocks still match. This adds no retries,
changes no stored history and leaves the existing replay refusal and send budgets intact.
The check in `src/adapters/anthropic-wire.ts` matches parser-assigned search IDs as the serializer
pairs each tool result with its call, including when the wire allocator rewrites the ID.
A fresh search, a caller tool named `web_search` or thinking only before the result does not opt in.

## Lossless in-memory search continuations

`src/adapters/anthropic-replay.ts` captures known Anthropic assistant content blocks from the
original SSE frames only for search streams explicitly opted in by the loop. Private WeakMaps
bind complete snapshots to terminal events and then to loop-owned assistant messages; request
parsers, clients, response persistence and logs cannot supply or receive this metadata. The
collector validates ordered start/delta/stop indices and message completion, charges retained
bytes incrementally, and releases unclaimed attempts on cancellation and claimed snapshots when
the loop exits. Unknown blocks/deltas, dropped malformed frames and incomplete histories make
continuation fail before any hosted search executes. Every block start fences signature retries,
including server tools that have no public adapter-event representation.
Capture budget pressure invalidates and releases only that capture, preserving ordinary parsing
and healthy final answers. A further hosted search still requires a complete lossless snapshot;
unavailable capture never authorizes a lossy continuation or another physical search.

`src/web-search/anthropic-history.ts` supplies canonical tool identities while the raw snapshot
preserves text-block boundaries, citations, original input objects, opaque thinking and block
order on the wire. Parallel calls stay in one assistant turn; their results keep the existing
search budgets and duplicate-query suppression. Tool-name/id rewrites must agree with the raw
snapshot or serialization fails closed. This is request-local search fidelity, not a durable
cross-request transcript format or a guarantee for unsupported provider block types.
Signed progress commentary remains signed thinking in the loop's internal history, so a later
binding refusal can identify and remove that payload while preserving completed search results.

Anthropic forced-answer nudges are appended once to request-local history and remain in their
original sent positions. An empty-answer retry retains the same declared tool catalog and changes
only `tool_choice` to `none`; it does not remove definitions. `src/adapters/anthropic-tool-catalog.ts`
shares the effective advertised catalog between serializer, system guidance and search-loop setup,
including `allowed_tools` restrictions and Opus 5.5 named-tool compatibility narrowing. This avoids
changing bound tools/system or widening permissions during the retry. Other adapters keep their
existing empty-answer policy. Hosted search disabled by the incoming choice remains disabled.

tests/adapters/anthropic/anthropic-replay.test.ts pins opt-in ownership, cancellation, malformed
indices, bounded admission, forged/expired snapshot rejection and idempotent budget release.
Nonconforming or repeated tool IDs fail before search execution, including IDs already present
in the request-local history, rather than waiting for the next serializer to reject normalization.

## Image/video model iterations

`src/images/loop.ts` uses the same request-scoped recovery supplied by
`src/server/responses/sidecar-execution.ts`. Both HTTP 400 and initial stream refusals rebuild
only the current model send. Completed media calls and their tool results remain in loop history;
recovery cannot repeat a media fulfillment. The loop keeps its pacing slot and fresh replacement
header deadline. Replacement failures retain status/type/code and release unused permits.
The physical-send hook distinguishes an image-model POST handed to the executor from a pre-dispatch timeout. An owned response-header deadline after dispatch uses the fixed no-replay refusal, including a thinking-recovery replacement; a deadline before dispatch remains an ordinary timeout, and caller cancellation retains its own outcome.
As in search, enforced spend without authoritative earlier-send receipts withholds recovery.
Send-budget refusals in later iterations retain the same non-retryable 429 identity as initial
admission refusals, including after a completed media call.

tests/responses/responses-anthropic-thinking-signature-recovery.test.ts covers media repair,
completed tool retention, progress fences, and empty-completion recovery. Legal oldest-thinking
removal, changed system prompts on Sonnet 4.5 tool continuations, and rotating image URLs remain
upstream decisions, covered by tests/responses/responses-anthropic-legal-history.test.ts.
