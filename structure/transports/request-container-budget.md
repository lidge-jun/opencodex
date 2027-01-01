# Request Container Budget

`src/server/request-container-budget.ts` shares 4,000,000 objects and arrays between all client requests in progress.
A request with more than 20,000 is charged once. An HTTP body is counted and charged before it is parsed. A WebSocket
frame is counted, parsed and built into a request first, and `src/server/index/websocket-handler.ts` charges it then,
so a refused frame has been parsed once. The size limit of a single frame still applies before that, and the parsed
value goes away with the refusal.

The charge is attached to the turn lease and ends with it. Gemini `countTokens` has no turn, so `runAdmittedBodyRead`
in `src/server/admitted-http-turn.ts` holds the charge until its answer is ready. A request that the proxy builds for a
retry, a combo target or a translation has no owner in `bindRequestContainerOwner` and is never charged again. A request
that is alone always fits.

A refusal is a local 503 `server_busy` with `Retry-After: 5`, and every catch between a reader and the admitted turn has
to let it through with `rethrowRequestContainerCapacity`. The admitted turn then takes the refused child thread out of
`maxDistinctChildren` again, as it does for a full body queue. On a WebSocket a refused frame does not become the first turn.
A frame that steers or continues a running native turn is charged before it reaches the control channel. Its charge is
attached to the running turn when the channel accepts it, and a refusal leaves that turn running. These charges add up
until the turn ends, so only the first large frame of a turn is sure to fit when no other request is running. The budget
tracks a running turn's own charge through `tryCharge(containers, owner)`: `fitsWithoutOthers` decides whether the frame
could fit once every other turn released its charge. If it could, the refusal is the retryable 503 `server_busy` with
`Retry-After: 5`. If the turn alone would still exceed the limit, the frame is refused with 413 `inbound_body_too_large`
without `Retry-After`; the running turn stays intact so the client can reduce the frame or cancel, and retrying it
unchanged cannot succeed. A valid `response.inject` stays below the counted size.
A `response.create` naming an earlier response checks capacity before it can supersede the active turn.
Only a continuation that the channel recognizes counts against that turn. A refused replacement leaves the old turn available for steering.
tests/responses/ws-native-steering.test.ts covers these frames, including both refusal outcomes.
tests/server/inbound-container-budget.test.ts covers the routes, the release on every ending and the refusal.

The size of one request is limited separately, by `MAX_JSON_BODY_CONTAINERS` in `src/lib/json-container-count.ts`.
The byte allowance of raised body limits is a third gate, see [byte accounting](byte-accounting.md).
