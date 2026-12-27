# Settled Request Reclaim

Releasing references does not return memory while no full collection runs, and overlapping sessions can keep the idle
collection of `src/server/memory-watchdog.ts` from ever finding zero active turns (#10279). So each admitted turn reports
its decoded body size when its lease ends: HTTP from the request body facts in `src/server/admitted-http-turn.ts`, a
Responses WebSocket create from its frame size in `src/server/index/websocket-handler.ts`. When the reported sizes reach
32 MiB, one `Bun.gc(true)` runs 100 ms later, whatever else is active, and the count restarts. The collection is
synchronous because the asynchronous mode left most of these strings in place. It rests at least one second and at least
20 times its own duration, capped at 60 seconds, so its share of the event loop stays below about 5% until a single
collection takes three seconds. The idle rule and its own 60-second interval are unchanged.

Every Responses WebSocket create reaches the pipeline as the frame its socket parsed (`attachParsedRequestBody`). A local
socket detaches the containers with `src/lib/detached-json.ts` and shares the strings. No internal request body is
serialized, and none stays referenced for the turn. A running passthrough turn still holds two copies of its images: the
parsed input, which the continuation store needs, and the serialized outbound body, which a retry needs.
`tests/server/image-turn-memory-reclaim.test.ts` covers the trigger, the rest, both transports under overlap and the
copies a running WebSocket turn holds.
