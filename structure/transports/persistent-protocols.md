# Protocols of proxy-managed Persistent turns

[Proxy-managed Persistent turns](../catalog-effort-clamp.md#proxy-managed-persistent-turns) work on one
shape for requests and replies. This page describes how each upstream protocol joins it. A provider
that is not described here cannot hold a grant.

`src/adapters/persistent-protocol.ts` is the plug-in point. A protocol supplies `check`, which reads the
exact final request and names the reason it must not be sent, and `view`, which presents a checked
request in the Messages block shape. The turn owner compares each view with the previous request and
with the answer it streamed. The adapter's `parseStream` confirms a whole tool batch before the first
call leaves it. Every request list is closed. An unknown field, item or part ends the turn, because it
could change the model, the effort or who runs a tool.

A grant names the protocol that routing uses for that model. `routedWireAdapter` in
`src/providers/routed-wire.ts` answers that for routing, admission, catalog and dashboard alike, and
`persistentWire` in `src/config/provider-persistent.ts` decides whether a grant can cover it. A grant
never crosses between the two OpenAI protocols and Messages or Gemini. Omitting `target.adapter` means Messages.

| Protocol | Models | Efforts |
| --- | --- | --- |
| `anthropic` | The registry's Claude ids. Signed thinking binds the served model, so the reply must name the requested id or a dated snapshot of it. | The model's own list. Older models take a thinking budget that must fit in `maxOutputTokens`. |
| `openai-chat` | Any id. | The list that ordinary turns use. |
| `openai-responses` | Any id, unless native Persistent or a forwarded login owns it. Meta destinations and models whose upstream streaming is switched off are excluded. | As above. |
| `google` | Any id on an AI Studio key or an Antigravity login, except image models. | Only levels that reach the wire under their own name. The service lowers others without an error. |

`default` stands for no effort on the wire. It is the only choice while no level is known, and it is
withdrawn as soon as levels are declared. `effortCap` does not rank it. The catalog adds one ordinary
level beside it, because Codex selects the only level of a model by itself. `ownReasoningLevels` keeps
both generated levels out of every list of the model's own levels.

## Without signed thinking

Only Messages signs its thinking. The other protocols compare text, calls, results and the reasoning
they streamed. Their shared reader, `checkedEvents` in `src/adapters/openai-chat/persistent.ts`, closes
what an ordinary turn tolerates.

- The reply's model name is not compared. Gateways report other names, so a swapped model goes unnoticed.
- A call beside an unclear end is withheld. A stream that stops without any end mark, a broken frame, invalid
  UTF-8 and an output item that says it is not complete end the turn as an error. Text with an unknown finish
  reason, or with only `[DONE]` on Chat, is shown without a review. A length limit ends the turn as incomplete.
- A call in a reply without tools is discarded, and so is a second call where one was allowed.
- Servers that number calls from zero in every reply get fresh ids for the whole turn.
- The verdict is the last line of the review. An unclear one hands the answer back without an error.
- Reasoning counts toward the review's limit, which is at most 8,192 tokens here and 4,096 on Messages. A lower
  `maxOutputTokens` lowers it too.
- Usage that never arrives keeps the reservation. `maxRequests` and the byte limit still bound the turn.

## Responses

An ordinary Responses turn relays the client's own body and the provider's own stream. A managed turn
has private replies, so `src/adapters/openai-responses/persistent.ts` writes the body from the parsed
conversation, sends it through the ordinary rewrites of that provider and reads the reply as adapter
events. `response.completed` is required. Encrypted reasoning stays in `TurnReasoning` for the length of one
turn, at most 8 MiB and 64 MiB across all turns, and is put back beside the call or text it preceded. The client, the reviewer, the
logs and the disk never see it. Meta is excluded, because its reply without tools removes the
declarations. A summary directly after an ordinary Responses turn cannot start a managed one.

## Gemini

`src/adapters/google-persistent.ts` checks the AI Studio request and the Antigravity envelope, including
the project, the wire model and the thinking level. `googleWireTarget` in `src/adapters/google-models.ts` is the
one source for that mapping. The request address is part of the check, because AI Studio names the
model there. A lost thought signature may be replaced by the adapter's placeholder. A different one
is an error. A call that announces more arguments, or stands beside a blocked prompt or after the end, fails
the turn. A retired id that Antigravity serves with another model gets no grant. Vertex uses ambient credentials that a grant cannot name, so it stays closed.

## Accounts

`persistentLoginDispatch` in `src/server/responses/provider-persistent-authority.ts` binds a login to its
account and sign-in. A refreshed token keeps the turn. A pause, a new sign-in or the user's own switch
ends it. Anthropic logins keep their stricter binding to the credential generation. The local caller
counts by the account in its sign-in token, which Codex renews inside a long turn. A keyless local
server binds its destination, and an unresolved key reference never becomes a request without a key.

## What stays closed

Adapters with `runTurn` (Cursor, Devin, the ACP agents, Claude Code, Codex app-server, Step, CodeBuddy,
Qoder, Microsoft 365 Copilot) and Kiro own their session or resend inside it. There is no final
request to check before each send. MiMo Free exchanges a temporary credential and resends by itself.
Copilot `auto` picks a model for each request. The dashboard shows `persistentMode.ineligible` for all of them.

One contract covers every protocol and Google service. It checks each request before the send, releases a tool
batch only after a clear end, and books every review and continuation against the turn's limits.
