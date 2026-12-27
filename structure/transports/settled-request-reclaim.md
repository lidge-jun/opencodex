# Settled Request Reclaim

Releasing references does not return memory while no full collection runs, and overlapping sessions can keep the idle
collection of `src/server/memory-watchdog.ts` from ever finding zero active turns (#10279). So an admitted turn reports
the request bytes it handled when its lease ends. When the reported sizes reach 32 MiB, one `Bun.gc(true)` runs 100 ms
later, whatever else is active, and the count restarts. The collection is synchronous because the asynchronous mode left
most of these strings in place. It rests at least one second and at least 20 times its own duration, capped at 60
seconds, so its share of the event loop stays below about 5% until a single collection takes three seconds. The idle
collection shares the count, the rest and the last run, so the two never run back to back.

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
socket detaches the containers with `src/lib/detached-json.ts` and shares the strings. No internal request body is
serialized, and none stays referenced for the turn. A running passthrough turn still holds two copies of its images: the
parsed input, which the continuation store needs, and the serialized outbound body, which a retry needs.
`tests/server/image-turn-memory-reclaim.test.ts` covers the trigger, the rest, both transports under overlap,
chained turns and the copies a running WebSocket turn holds.
