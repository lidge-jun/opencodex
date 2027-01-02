# Settled Request Reclaim

Releasing references does not return memory while no full collection runs, and overlapping sessions can keep the idle
collection of `src/server/memory-watchdog.ts` from ever finding zero active turns (#10279). So an admitted turn reports
the request bytes it handled when its lease ends. When the reported sizes reach 32 MiB, one `Bun.gc(true)` runs 100 ms
later, whatever else is active, and the count restarts. The collection is synchronous because the asynchronous mode left
most of these strings in place. It rests at least one second and at least 20 times its own duration, capped at 60
seconds, so its share of the event loop stays below about 5% until a single collection takes three seconds.

Before any turn settles, the watchdog can also collect on its one-minute sample. With active turns it checks whether
the largest of RSS, external memory and ArrayBuffer memory reaches the warning threshold (4 GiB by default). The
warning log has its own rate limit. With no active turns the sample instead requires 32 MiB of free JSC heap reserve.
Either sample rule waits at least 60 seconds from the start of the last collection and honors its rest. Every collection
cancels pending settled work and resets the byte count. Only successful calls increment `gcRuns`.

What a turn reports comes from `handledRequestBytes` in `src/server/request-body-facts.ts` and, on a WebSocket, the frame:

- HTTP reports the decoded body the shared reader measured, in `src/server/admitted-http-turn.ts`. Native Gemini has its
  own reader and notes its size itself.
- A Responses WebSocket create reports its frame size in `src/server/index/websocket-handler.ts`. A frame accepted by a
  running turn's native control channel is reported when it arrives.
- History restored from `previous_response_id` is added by `expandRequestHistory` in
  `src/server/responses/replay-owner.ts`, because a chained turn sends a small message and rebuilds the whole conversation.

Not counted are a body refused before its size is recorded, a `generate: false` warmup frame, media a provider adapter
downloads, history a routed `/v1/responses/compact` restores on the internal request it builds, and history restored for a
Gemini `previous_interaction_id`. They wait for the next collection.

Every Responses WebSocket create reaches the pipeline as the frame its socket parsed (`attachParsedRequestBody`). A local
socket detaches the containers with `src/lib/detached-json.ts` and shares the strings. Requests the proxy sends to itself
do the same through `createInternalJsonRequest` in `src/server/internal-json-request.ts`: combo children, the Chat and
Messages bridges, native Gemini and Ollama generation, and the compaction children. `readIngressJsonBody` in that file
takes the attached body once. A policy candidate after a failed one and a JEV decision call still serialize theirs.
The ordinary passthrough relay keeps parsed input for continuation storage.
A translated adapter keeps its serialized request for an identical resend. `releaseSettledRequestBody` in
`src/server/responses/adapter-send.ts` drops that body at the first text or tool call of a streamed answer, after which a
later leg rebuilds it. The first leg of an answer buffered for a non-streaming client does not release it; a continuation
leg does, in both modes.
`src/server/responses/passthrough-delivery.ts` passes only request headers to long-lived inspection and quota callbacks.
The combo guard reads the outbound request during setup. A web-search bridge keeps the body for continuation;
opt-in deferred reset selection clears its recovery closure, options and setup references as soon as preflight settles
while its held response continues streaming.
An [incremental upstream WebSocket](upload-reduction.md) drops the delta's full recovery text at response commitment.
tests/server/image-turn-memory-reclaim.test.ts covers the trigger, the rest, both transports under overlap,
chained turns and the copies a running turn holds on a WebSocket, a combo, the Chat bridge and a translated adapter.
