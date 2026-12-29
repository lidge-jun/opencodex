# Routed Reply Labels

The optional `routedReplyLabels` block contains an explicit boolean `enabled` and a dashboard `locale`
from `src/combos/reply-label.ts`. `src/config/schema/combo-page.ts` parses it with the other Combos page
settings. Missing or malformed settings leave labeling off.
An explicit disabled block retains recognition of labels in earlier assistant messages.

## Dashboard setting

`src/server/management/reply-label-routes.ts` owns GET and PUT on `/api/combo-reply-labels`, loaded on
demand by `src/server/management/combo-page-routes.ts`.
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

`tests/server/reply-label-ingress.test.ts` covers attribution, history cleaning, the dashboard setting
routes, and HTTP ingress with fallback and replay. `tests/responses/reply-label-output.test.ts` and
`tests/responses/reply-label-closing.test.ts` cover wire consistency and closing events.
