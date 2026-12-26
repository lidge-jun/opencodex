# Routed Reply Labels

The optional `routedReplyLabels` block contains an explicit boolean `enabled` and a dashboard `locale`
from `src/combos/reply-label.ts`. Missing or malformed settings leave labeling off.
An explicit disabled block retains recognition of labels in earlier assistant messages.

## Dashboard setting

`src/server/management/reply-label-routes.ts` owns GET and PUT on `/api/combo-reply-labels`.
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
`gui/src/reply-label-settings.ts` orders requests by API target and publishes only the last result.

## Delivery and replay

For opted-in loopback Codex HTTP turns, `src/server/responses/reply-labels.ts` captures the original
selector and one final request-log entry in the authenticated request closure. The normal log writer
still receives that entry. `src/server/responses/reply-label-evidence.ts` checks the conversation digest,
terminal status, route kind, last successful physical attempt and any served/wire identities. A
routing decision can identify a combo or policy but cannot identify the winner after fallback.
Ambiguity suppresses the label. Effort comes from the last attempt. A matching effective effort and
explicit wire field on one send show the sent value as unconfirmed. Requested effort is routing intent.

`src/server/responses/reply-label-output.ts` runs after accounting and before delivery to the client.
It passes live deltas through, retaining at most 32 closing frames for 750 ms. JSON bodies, individual
SSE events and retained closing bytes have a 4 MiB limit. Overflow, cancellation, malformed data or a
missing successful terminal suppresses decoration. For one final prose message it appends one Markdown
suffix consistently to the delta stream and snapshots. Tool iterations, JSON content, commentary,
subagents and native WebSocket delivery have no suffix. Copies and saved history include the text.
`src/server/responses/reply-label-history.ts` removes the reserved ending on replayed final assistant
messages in local Responses and compact requests, including after disabling or changing languages.
Identical assistant-authored endings match the same grammar.

`tests/server/reply-labels-e2e.test.ts` covers HTTP ingress, fallback and replay.
`tests/responses/reply-label-output.test.ts` and `tests/responses/reply-label-evidence.test.ts` cover
wire consistency and attribution.
