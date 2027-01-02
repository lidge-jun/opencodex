# Anthropic progress updates

For [proxy-managed Persistent](../catalog-effort-clamp.md#proxy-managed-persistent-turns),
`src/adapters/anthropic-persistent.ts` validates the Messages request and holds tool events until a clear end.
`src/adapters/anthropic-persistent-stream.ts` validates the streamed block sequence.
The parser retains ordered progress text, signatures, redactions and tool batches through replay.
A missing signature or incomplete batch stops the turn before any partial tool can run.
The commentary carrier shares the [per-block ownership check](../transports/anthropic-thinking-recovery.md#messages-block-ownership)
with ordinary signed thinking. The tag stays inside the client envelope.

`src/adapters/anthropic.ts` selects `thinking: {type: "adaptive", display: "updates"}` with
`thinking-display-updates-2026-08-18` by default only for Opus 5.5 and later on `api.anthropic.com`, for key and OAuth sends.
An explicit request `reasoning.summary` of `concise` or `detailed` selects
`display: "summarized"` instead, without the updates beta or progress-to-commentary classification.
This display choice also applies when effort is absent or `none`; it does not add or change effort.
Omitted summary, `auto` (the Codex default) and `none` keep the updates default. Local `hideThinkingSummary` controls summary
presentation independently; it does not select the upstream display. The selected display controls
both the generated beta header and response classification on every request, including adapter reuse.
An operator override sits above that default without changing it when unset (#8363): the provider
`thinkingDisplay` value, or the exact-model `modelThinkingDisplay` entry that wins over it, can force
`summarized`, keep `updates`, or select `omitted` (adaptive thinking with no display field). `updates`
is treated as `auto` on any model this adapter never sent it to, an explicit request summary still
forces `summarized` on every adaptive model, and `hideThinkingSummary` keeps its meaning only under
the `auto` policy. Every branch derives `progressUpdates` from the final body's `display`.
`src/types/request.ts` carries the complete signed update on its text-delta event.
`src/adapters/anthropic-progress.ts` uses this documented display contract to classify nonempty
thinking text as commentary, buffering one block under the translator budget until its final signature.
Signatures remain opaque; compatible gateways and other models keep their prior display mode.
Hidden-summary preferences suppress reasoning, not user-facing updates when the updates display is selected.
Signed history preserves source block order, including thinking between tool calls; unsigned
cross-provider history retains the adapter's preface-before-tools repair.
tests/adapters/anthropic/anthropic-progress-updates.test.ts exercises SSE/JSON presentation,
exact replay, mixed block order, explicit summary opt-in, adapter reuse, OAuth beta preservation and cancellation cleanup.

## Signed Anthropic progress commentary

`src/responses/anthropic-progress.ts` creates an empty-summary reasoning carrier followed by one
visible `phase: "commentary"` message for a documented Anthropic progress update. Its `ocxr1`
envelope stores the exact signed text and signature plus `upd`, the following message's ID.
`src/bridge/sse.ts` and `src/bridge/response-json.ts` preserve this pair even when summaries are hidden.
A later undeclared call [fails the turn](../transports/responses-wire-shapes.md) without replaying the progress update.
Compaction ignores signed progress events: only ordinary summary text enters the checkpoint,
and neither bridge emits the commentary pair during compaction.
`src/responses/parser.ts` removes only the adjacent commentary copy with matching ID (or no ID),
phase and text, leaving the original thinking block in source order. The text matches when it equals the
signed text exactly or its memory-citation-escaped form (the visible copy on a Responses delivery escapes a
quoted `<oai-mem-citation>` tag; the envelope keeps the raw text). Other edited copies remain.
`src/claude/outbound.ts` restores the signed thinking block and consumes the presentation copy on
both JSON and SSE conversions; ordinary locally hidden envelope text remains undisclosed.

`src/responses/assistant-replay.ts` preserves text, empty signed blocks, signature updates and
redacted blocks in order for the internal continuation builders in
`src/server/responses/terminal-guard.ts` and `src/server/responses/advisor-slot.ts`.
On guarded Anthropic Responses turns with a current `mcp__cua_repl__js` result, the terminal guard
recognizes a leading `::browser-complete{title="…"}` across text deltas. It closes the marker as
commentary with an assistant boundary, whatever the length of its title. Reasoning that arrives
before the marker is complete waits for the next text, for the end of the turn, or until 1,024 events
or more than 64 Ki characters wait. A heartbeat takes the place of each waiting event. Text that follows
takes the search sources, otherwise the message before the reasoning keeps them. Reasoning that went
out at that limit has closed this message, so the sources then only wait for later text. Signed progress
stays intact for replay and does not count as an answer. Inline answer text needs no extra send. A
marker-only `end_turn` uses the existing bounded continuation with a separate prompt that preserves
completed work. A second empty or marker-only end fails with `terminal_continuation_failed`.
tests/server/terminal-guard-server.test.ts exercises both SSE and JSON delivery.

`src/web-search/loop.ts` and `src/images/loop.ts` deliver their turns without that guard, so
`HostedBrowserTurn` in the same file applies the marker rules there. It splits the marker only on
the way to the client: the collected events, the live-delivery count and the replayed history keep
the provider's text. The one re-ask per request keeps gathered results, adds one iteration to the
loop's bound and default send allowance, and is not renewed by a search or media call in between.
Combo attempts, compaction and other inbound wires stay excluded.
tests/web-search/web-search-terminal-refusal.test.ts covers both loops.

Search sidecar Responses text follows the shared [identity snapshot reconciliation contract](../data-planes/search.md).
The fetch-based search loop records each Messages worker leg after final provider admission, including hosted Advisor requests subject to the send-time credential guard.

The hosted tool loops in `src/web-search/loop.ts`, `src/web-search/run-turn-loop.ts` and
`src/images/loop.ts` reconstruct progress events as signed thinking parts. Search's early
commentary path retains these events for the next iteration.
Intercepted search and image iterations emit their validated signed progress before fulfilling
the hosted calls, retaining the same blocks for replay and avoiding duplicate live updates. Unfinished calls never become executable search/media/advisor continuations; search history rejects an explicitly incomplete tool end.
