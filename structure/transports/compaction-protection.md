# Routed Compaction Protection

## Configuration and scope

`src/config/schema/compaction-protection.ts` owns the strict, optional
`compactionProtection` block: nonempty `sourceModels` (exact resolved
provider/model or provider/* selectors), integer `historyMaxTokens` from 256 to
100000 and optional integer `maxRapidCompactions` from 1 to 10 (default 3).
`src/config/schema/config-schema.ts` drops a malformed optional block on load;
`src/config/diagnostics.ts` rejects it on writes and `src/config/load-degrade.ts`
warns without including raw values. Omission leaves existing behavior unchanged.

`src/types/config.ts` declares the optional public policy; `src/types/request.ts`
declares its private, request-local budget field.
`src/server/responses/compaction-protection.ts` evaluates the final resolved route,
clears any inherited private budget and sets the request-local budget only for
selected non-OpenAI-operated Responses destinations. Other adapters and native
OpenAI-operated destinations do not acquire this policy. No new persistent
conversation state, credential or timer is introduced.
The history budget does not require lane identity. The rapid guard additionally
requires `affinityLaneFromRequest`: thread/session/parent identity, then
`x-opencode-session`, then a usable non-Hermes conversation fallback. A parent
qualifies a specific child thread/session when both exist. Authenticated
admission without a principal cannot bind. Without a lane, budget eligibility
remains but no rapid-compaction refusal occurs.

## Outbound history projection

`src/responses/compaction-history-budget.ts` budgets text-only historical user
requests before the latest readable plaintext or portable checkpoint. The newest
original pre-checkpoint request is protected as possibly unfinished. Checkpoints,
later/current input, instructions, context wrappers, images/files, tool items and
unknown structures remain intact. Whole messages are selected newest-first with
the existing heuristic estimator; no Unicode or structured block is sliced. An
omission notice states that canonical history is unchanged and the checkpoint
grants no authority. This is not a hard total-context cap.

`src/adapters/openai-responses/passthrough.ts` applies the projection after all
replay-index consumers and before portable checkpoint lowering, for generation
and summarization. Unresolved previous-response references are not projected.
Candidate provenance is captured on cloned original items before repair, with
non-serialized symbols that survive spreads. A repaired tool result cannot
become a candidate or displace the newest original request. If a later rewrite
loses provenance, that item is protected from removal.
Canonical raw input, item identity, replay prefix lengths and session files are
unchanged. The [checkpoint continuation contract](responses.md#decoded-checkpoint-continuation)
and all existing permission and cancellation gates remain authoritative.

## Rapid compaction circuit

`src/server/responses/compaction-loop-guard.ts` owns a process-local map, capped at
1024 lanes and a 30-minute TTL. Principal/thread/final-model lanes and task/turn
identities are HMAC digests using an ephemeral process key; raw conversation text
is not retained. Compactions less than ten minutes apart form a rapid chain until
eight accepted ordinary HTTP generations reset it. Acceptance is not semantic
progress; [semantic progress ownership](responses.md#semantic-progress-ownership)
remains with the client. Restart clears these counters.

The default allowance is three automatic compactions; the fourth is refused
before upstream dispatch. New task text, an explicit new turn, an agreed manual
compaction trigger, sufficient accepted requests or the reset window clears the
chain. Manual compaction does not consume an automatic allowance. Every supplied
authoritative manual metadata copy must agree; WebSocket handshake metadata
cannot exempt a request. Accepted receipts are single-use and cannot advance a
replaced task's entry.
Task identity includes multimodal user messages and recognized external-task
envelopes independently of text-only removal eligibility. The first explicit
turn ID resets a chain previously lacking turn metadata; omitted IDs do not.

`src/server/responses/core-pipeline.ts` records accepted ordinary requests only on
an OK HTTP response. The refusal uses `src/lib/client-error-body.ts`'s closed
`compaction_loop_detected` sentence, HTTP 400 and `invalid_request_error`. It is
proxy-marked and nonreplayable, not a context overflow. It asks for budget review,
a new instruction in the existing conversation or one manual /compact, rather
than blindly retrying an unchanged automatic compaction.

## Evidence

`tests/responses/compaction-history-budget.test.ts` covers immutable raw input,
181 historical user items, whole Unicode/multipart messages and native isolation.
`tests/responses/compaction-loop-guard.test.ts` covers resets, failed requests,
stale receipts and finite memory. `tests/responses/compaction-protection.test.ts`
covers strict configuration, principal/transport isolation, actual handler wire
projection, canonical previous-response replay and stopping before upstream.
These offline contracts do not prove multi-day model behavior.
