# Routed Reply Labels

The optional `routedReplyLabels` block contains an explicit boolean `enabled` and a dashboard `locale`
from `src/combos/reply-label.ts`. `src/config/schema/combo-page.ts` parses it with the other Combos page
settings. Missing or malformed settings leave labeling off.
An explicit disabled block retains recognition of labels in earlier assistant messages.

## Dashboard setting

`src/server/management/reply-label-routes.ts` owns GET and PUT on `/api/combo-reply-labels` and is
dispatched from `src/server/management/combo-routes.ts` for exactly that path.
Both require a human dashboard session. GET returns the running hub's enabled flag and language
(null before configuration). A toggle supplies `enabled`, the opposite `expectedEnabled` and a supported
`locale`. A stale flag returns 409 with the current setting. A language-only update can change an
enabled setting and cannot enable one. The persisted mutation lock serializes writes and the handler
applies only this field to the live config. An unavailable file produces a conflict without a state
projection.

`gui/src/components/route-board/ReplyLabelSetting.tsx` places the shared switch in Models → Combos.
The dashboard's own language stays browser-local. Enabling sets the hub language for future labels.
`gui/src/App.tsx` forwards explicit choices after their catalog is displayed, including choices made
outside Combos. Initial catalog loading and a second browser opening the page do not change the hub.
When the two languages differ, the setting displays the hub language and offers explicit synchronization.
`gui/src/reply-label-settings.ts` captures the API target when the user acts, orders requests by hub and
publishes only the last result. A relay can move to another hub behind the same address. Choices still
queued or waiting for a catalog then send nothing, and the setting reads the new hub before it is enabled.

## Delivery and replay

For opted-in loopback Codex HTTP turns, `src/server/responses/reply-labels.ts` captures the original
selector and one final request-log entry in the authenticated request closure. The normal log writer
still receives that entry. `src/server/responses/reply-label-evidence.ts` checks the conversation digest
that the request log derives from the same headers, so a forked thread matches the session it inherited, plus
terminal status, route kind, last successful physical attempt and any served/wire identities. A
routing decision can identify a combo or policy but cannot identify the winner after fallback.
Ambiguity suppresses the label. Effort comes from the last attempt. A matching effective effort and
explicit wire field on one send show the sent value as unconfirmed. Requested effort is routing intent.
An attempt marked `reasoningOmitted` was sent without the requested effort, because normalization found
none left for the target or the Chat adapter dropped it. Its effort is not reported.

A direct route whose settled model the selector already names returns its original response, so a fixed
selection never waits for closing frames. Unresolved, delegated, aliased and rewritten routes are judged
from the final entry.

`src/server/responses/reply-label-output.ts` runs after accounting and before delivery to the client. It
passes live deltas through and retains at most 32 closing frames. The response terminal has 8 seconds
from the first held closing frame of the last part, and the stream 750 ms to close after the terminal.
JSON bodies, individual SSE events and retained closing bytes have a 4 MiB limit. Overflow, cancellation,
malformed data or a missing successful terminal suppresses decoration. For one final prose message it
appends one Markdown suffix consistently to the delta stream and snapshots. Tool iterations, JSON
content, commentary, subagents and native WebSocket delivery have no suffix. Copies and saved history
include the text.
`src/server/responses/reply-label-pump.ts` drives either body through one transform stage and releases
held bytes before a source error. `src/server/responses/reply-label-json.ts` is the JSON stage.
`src/server/responses/reply-label-amend.ts` checks and amends held SSE closing frames, and
`src/server/responses/reply-label-message.ts` finds the final prose message in a snapshot and patches it.

The terminal confirms a streamed reply in one of two ways. A nonempty `output` must contain a copy of the
message, at the output index the finished item states if it states one. An explicitly empty `output`
carries no copy. The message must then have a single part, and its deltas, exactly one text closure,
exactly one part closure and the finished item must agree with each other. A missing or null `output`,
or a nonempty one without the message, suppresses the label. In both cases an output index that the
finished item states must be a non-negative integer. In a streamed multipart message every earlier
part must also have streamed its finished text and closed it with exactly one text closure and one part
closure. Its deltas and closures must name the finished item and its output index. When the next part
starts, the earlier part's held closures pass the same identity, decision, sequence and event-type checks
as the last part's, and a control event among them that needs a stream binding or carries response
headers suppresses the label. The next part's delta must follow them in sequence. More text for a part
after it closed, or another message opened while closures are held, also suppresses the label. A streamed
multipart message without text deltas keeps its original bytes. A JSON body carries every part and is
compared with its whole text. A blocking decision on the final message, in a JSON body or on the
terminal's copy, suppresses the label. Only that message is read, because the response echoes request
fields such as tool schemas. The model names of the created and terminal responses and the response
header must agree too. After a routing profile falls back, OCX writes the caller's selector or a
placeholder as the response model, and those two names are ignored in that comparison.
`src/server/responses/reply-label-closing.ts` binds the response, lane and model identity and recognizes
output-free control events and signed reasoning after the message.
`src/server/responses/reply-label-notices.ts` judges `response.metadata` notices without interpreting
category names. Among the closing frames every flag and decision must hold its exact neutral value, and an
unreviewed event or identity suppresses the label. Notices also reject unreviewed fields. The text, part and
item closing events may carry ordinary extra fields such as `logprobs`, but a different `response_id`, a
`replayUnsafe` value other than `false` or a blocking decision on them suppresses the label. Earlier notices are scanned for decisions only.
One that blocks, hides or holds this reply, or names no item, suppresses the label in any shape. All of
these events are forwarded unchanged apart from consistent sequence numbers.

`src/server/responses/reply-label-history.ts` removes the reserved ending on replayed final assistant
messages in local Responses and compact requests, including after disabling or changing languages.
Identical assistant-authored endings match the same grammar.

The permanent tests verify attribution from the final successful send, history cleaning, HTTP ingress
with fallback and replay, the dashboard setting routes and their reconciliation on the Combos page,
effort text and omitted efforts, and the consistency of the SSE wire and its closing events.

## Behavioral invariants

- Language. Codex requests have no dashboard session, so the hub stores one explicitly selected
  language. A language-only write never opts in, even when it races a toggle from another browser.
  A saved preference also advances the live-save baseline, so an unrelated later save cannot replay it
  over a newer value on disk. A refused or stale write never replaces the current one, and a stale
  toggle's authoritative answer is never replayed. Only a successful explicit choice changes the hub.
  The sidebar handler lives in `App`, because the picker can close before the catalog loads. An API
  base alone never names a hub.
- Routes. The reply label routes answer only a human dashboard session, and any other method or path
  falls through to the remaining management routes. Native passthrough writes its final log once, for
  whichever of terminal, cancel or send failure comes first.
- Attribution. The router's kind qualifies a reply, and its selected target never names the answer.
  A picker prefix or an encoded slash is removed only when the synthetic row confirms the normalized
  base, and a real combo whose name ends in `--fast` keeps that name. An automatic selector is never
  shown as a physical model. Selector, provider, account and other private names never reach the label.
  A selector echoed as the served model is discarded only when the response header confirms the final
  send. A contradictory header vetoes the label, and the header alone never names the winner.
- Effort. Normalization records an omission on the request context for the whole target. A send that
  carries reasoning clears only its own attempt's marker, so a later rebuilt send without a reasoning
  control, such as an account-change recovery, is reported as omitted again.
- Replay. OCX parses the request itself and changes only a final assistant message whose ending matches
  the label grammar. A match does not prove that OCX added the ending, so it also removes an identical
  assistant-authored ending. Prompts, nested tool values and commentary never match. Image redaction
  runs on every request, while labels are removed only from original Responses requests and compact
  requests. A label is recognized only as the complete grammar of one language catalog, including the
  effort value.
- Streams. A payload cannot hide a conflicting SSE event name such as `error`, and an event with
  empty data keeps the original bytes. Comment keepalives and data-less pings keep the label.
  Heartbeats cannot hold the final item past the deadline, and only this response's terminal starts
  the short close deadline. A finished progress message does not use up the reply's deadline. A
  fragmented event grows its buffer geometrically. If an optional rewrite fails, the original frames
  are still delivered. Codex can ask OCX to omit some fields from deltas, and the final copies carry
  them anyway.
- Closing and notices. A lane counts only when both ends bind it and every occurrence agrees. Names that
  OCX itself writes as `response.model` say nothing about the answer. Before the terminal, the held
  closing frames may include the output-free events `keepalive`, a replay-safe `response.heartbeat`
  without a lane or on the confirmed lane, `response.metadata` that is empty or marks safety buffering,
  `codex.rate_limits` with valid quota windows, and `codex.response.metadata` whose headers pass
  validation. Those headers are the `x-reasoning-included`, credit and safety-buffering flags with the
  string `"true"` or `"false"`, the active limit, the credit balance, quota windows and a repeat of the
  HTTP model header. The decoder treats SSE comments and any other block without a data line, such as
  `event: ping` or `id:` alone, as comments, so they may appear anywhere among the held frames. After
  the terminal, only those blocks and the `[DONE]` marker may follow. A block whose `data:` line is
  empty is an event with an empty payload. Like any typed event after the terminal, such as
  `response.heartbeat`, it leaves the original bytes unchanged. Output, tool data or an identity change
  inside a notice is never neutral, and display counts as visible only for an explicit `show`. In a
  notice decision or category flag, a string such as `"false"` is never the neutral value, an empty
  classifier pair is unused, and per-input results refer to other items. Before the closing frames, a
  decision that names no item counts against any reply, and active, non-record or string-valued category
  flags on the inherited item do too.
