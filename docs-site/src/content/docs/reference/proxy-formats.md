---
title: Proxy API Formats
description: Wire-level reference for the Responses, Chat Completions, Anthropic Messages, model catalog, WebSocket, realtime, and compaction surfaces.
---

opencodex presents one local proxy in several client dialects. A Codex client can speak the
Responses API, an OpenAI-compatible app can speak Chat Completions, and Claude Code can speak
Anthropic Messages without requiring every upstream provider to implement every format.

The normal translation path is:

```text
client dialect → internal Responses model → provider adapter → provider wire format
provider events → internal adapter events → client dialect
```

The Responses representation is the center of the bridge. Native-compatible routes may skip parts
of the translation and pass a request through, but authentication, routing, admission control, and
response safety still happen at the proxy boundary. Configure the listener and admission keys in
[Configuration](/reference/configuration/); use [Combos](/guides/combos/) when one public model id
should select among several targets.

## Replay refusals

When an upstream failure carries `x-should-retry: false`, the proxy stops automatic retries and
combo fallback. A Responses SSE error with `retryable: false` stops automatic recovery, including
an opaque-state rebuild. A terminal refusal on an authorized Responses replacement uses fixed
error text on both native and translated routes. Native Responses keeps an observed replacement
refusal code even if the replacement body fails during delivery. Caller cancellation takes
precedence. Native Responses stops on a recognized JSON refusal code even when the provider
reports completion. A bare stream error carrying a veto ends the turn with one failure event.
Direct and Combo routes use fixed error text for terminal replay refusals, including a veto in
the incomplete details of a response that has no separate error record. When a recognized refusal is
returned as an HTTP error, it defaults to 429 and `x-should-retry: false`. With [`replayRefusalRetryable`](/reference/configuration/server/)
enabled, an ambiguous `upstream_reset_replay_refused` without an explicit veto uses HTTP 502
and `x-should-retry: true`. A completed `upstream_response_refused` or an explicit veto on a
recognized code always uses 429/false. Other explicit vetoes keep their existing status.
Stream events carry the corresponding `response.retryable` value. Buffered replies omit `Retry-After`. Only recognized incomplete reason codes are exposed on these terminals.
Native and translated Responses
and native Messages honor recognized refusal codes in HTTP 429 bodies before retrying on the
same key. Genuine upstream rate limits still inform the sending account's cooldown.
Translated Responses also checks replacement errors for refusal codes before rotating credentials.

When translated Messages receives a recognized refusal in `response.failed` with
`response.retryable: false`, the SSE error includes the same fixed message and error code.
The stream keeps the HTTP status already sent to the client.

If the proxy cannot complete a retry-safety check on an upstream error body, it stops automatic
retries for requests without an independent replay guarantee. This includes Compact account
failover after HTTP 402.
Responses, Compact, Chat Completions and routed Messages include `x-should-retry: false`
and omit `Retry-After` on those errors. The original upstream headers still inform quota
and cooldown tracking.

If the proxy re-asks a provider to finish an incomplete turn, a replay refusal on that
continuation also uses fixed error text. This applies to HTTP errors and to error events
inside successful HTTP responses. Buffered Responses reports the failed turn and includes the
corresponding retry directive. Buffered Chat Completions and routed Messages use the status
for the recognized code and preserve the error status for an uncoded veto.

Native Anthropic Messages passthrough preserves an explicit upstream `x-should-retry: false`
when its body guard returns HTTP 504 for a stall or HTTP 502 for exceeding the byte limit.

When a non-streaming Messages request folds a Responses stream or direct provider events with
a recognized replay refusal, it returns the same code, fixed message and retry directive in the
Messages error, with the status described above.

If native Anthropic Messages inference was dispatched and its upstream response-header deadline
expires, the proxy returns `error.code: "upstream_reset_replay_refused"` under the same policy.
The inference may already have run upstream.

## Function tool strictness on Chat input

When Chat Completions is translated to OpenAI's Responses API or the ChatGPT backend,
function tools keep Chat's non-strict
default: an omitted `strict` is sent as `false`. Explicit `true` and `false` are preserved;
legacy `functions` also stay non-strict. Optional arguments remain optional, including
Computer Use's alternative element-index and coordinate selectors. This does not rewrite
the caller's parameter schema or change the defaults for native Responses requests,
Chat destinations, or third-party Responses providers.

## Required tools on buffered native combo routes

A combo checks buffered native `openai-responses` JSON results when `tool_choice` is `required`
or selects a named function/custom tool. A completed result without the required call becomes
HTTP 502 with `error.code: "required_tool_contract_unsatisfied"`. The combo may try another eligible
target before delivering the response, subject to its existing fallback policy and send budget.
If no eligible target succeeds, the client receives the typed error instead of a false completion.
A hosted call for a declared capability can satisfy `required`; a mismatched hosted call returns
HTTP 400 with the same error code and `x-should-retry: false`, since the hosted action may already
have executed. No fallback occurs in that case. Usage remains recorded.
Auto/none choices, incomplete results and unknown tool contracts keep their existing behavior.
Direct native routes remain separate. Translated Chat routes have their own guard, described below.

## Required tools on streaming native combo routes

For `stream: true`, native Responses combo children also fail an unmet required or named tool
choice with `required_tool_contract_unsatisfied`. The caller's mandatory choice remains binding even
when a target filters out its tool or lowers the outbound choice to `none`. Configured hosted-image
substitutions can fulfill the original choice only when applied to the request actually sent,
including after queued revalidation. A fully held text-only completion can advance to
another eligible target. Known reasoning frames are held for at most one second from the first frame;
later frames do not extend that deadline. Expiry releases the buffered stream and commits the target,
preserving any pending upstream read. Text, tool events, unknown/opaque output and buffer limits also
commit the current target. Namespace selectors and call echoes share the authorized alias restoration.
After that boundary, missing calls produce `response.failed` without another target request; already delivered
output and usage remain intact. Hosted execution evidence also prevents replay, even when the final
snapshot omits it. If a `response.completed` event or its nested response carries a non-empty
`error` or `last_error` verdict, the combo keeps that target. Streaming clients receive the
provider's terminal event. Buffered clients receive a JSON error with the mapped HTTP status.
OpenCodex records the failure and any reported usage without saving the response for
`previous_response_id` replay.
Auto/none, incomplete results and unknown contracts retain their existing rules.

Refusal text alone preserves a completed response. OpenCodex masks provider credentials in individual
refusal fields as they arrive, including refusal parts in message items. Ordinary output and tool
arguments keep their original content.

## Required tools on translated Chat routes

Before sending, the proxy rejects a mandatory tool choice that the selected Chat destination cannot
represent, such as `computer_use` or a required allowed-tool list containing MCP selections. A direct
route returns HTTP 400 without an upstream request. A routing profile can continue to another
originally eligible destination under its configured fallback policy, preserving the original choice.
An explicit nonempty catalog with `required` is also refused when no tool survives in the full parsed Chat catalog, including tools supplied through input items. A surviving client tool keeps a mixed catalog eligible; hosted web search retains its later sidecar handling.
If no eligible target remains and all attempted candidates were locally incompatible, the profile returns the same HTTP 400 diagnostic;
the Responses API returns HTTP 503 for an exhausted combo, naming the mandatory-tool constraint. Other failures
retain their existing error handling. Copilot Auto uses the final negotiated model and wire for this check.
A local incompatibility before inference does not count as a model send, including after a session refresh.
Negotiating a replacement account or model does not rewrite the attribution of an earlier physical send.
If a send-budget limit stops traversal first, the proxy retains the preceding failure instead of blaming tool compatibility.

A translated OpenAI Chat response must contain a complete selected client tool call when
`tool_choice` is required, names a tool, or uses a required allowed-tool selection. If the upstream
finishes normally without one, the turn fails with `required_tool_not_called` and preserves usage.
Already streamed text stays visible; the proxy does not replay the request or switch targets after
that output. A streamed Responses reply ends with `response.failed`; an admitted buffered Responses
envelope has `status: "failed"` even when its HTTP status is 200. Check the envelope status.
Auto/none choices and truncated outcomes keep their existing behavior. This guard covers translated
Chat client-tool catalogs; catalogs containing proxy-executed sidecars, native passthrough and other
adapters retain their existing completion rules.

## MiMo bare tool-call recovery

On translated OpenAI Chat routes, `mimo-v2` and dotted `mimo-v2.*` model IDs can recover a
complete bare `<tool_call>` block as a call to an exact declared freeform tool when the response
contains no structured tool calls. Prose around the block is preserved; fenced and inline-code
examples, nested headers, undeclared tools and identified wrappers remain literal. Recovery is
bounded to 128 calls, 4 MiB total and 2 MiB per candidate. Long streamed prose may release the
original markup before terminal recovery; errors never dispatch recovered calls.

## Upstream redirects

Credential-bearing model, image, video, and search requests do not automatically follow HTTP redirects, including same-origin redirects. Configure the final upstream API URL instead of a redirecting alias. A redirect does not cause the server to resend credentials or the request body to its destination. The response owner retains its existing error or relay behavior; native Responses and compact routes can return the original 3xx and `Location` to the client. Client redirect behavior is separate from this server transport policy.

## Console upload rejections

An exact Console or Console Go `Invalid upload request.` HTTP 400 from a canonical
OpenCode Zen/Go generation endpoint receives one retry after 800 ms. The proxy reuses
the same serialized request and records the recovery in Logs. Other 400 errors,
custom destinations, cancellations and repeated upload rejections remain failures.
This does not retry filtered model responses or interrupted streams.

## Codex-native ordinary Lite hosted-search history

When the final outbound request declares no hosted search tool (no `web_search` or `web_search_preview` entry in `tools` or in a Lite `additional_tools` wrapper, including after the provider's unsupported hosted tools were removed), every Responses destination receives unreferenced replayed `web_search_call` history as the same labeled assistant reference notes described below, with or without the opt-in. Native Sol answered such history with a generic `server_error` (#7250), so a conversation that searched on another model can continue on a route whose current request has no search tool. A function tool named `web_search` is not a hosted declaration. No search tool is added, no search is rerun, and no result is invented; same-input `item_reference` cells stay structural. A request that does declare hosted search keeps structural history unless the opt-in below applies.

Ordinary requests that declare hosted search retain structural hosted-search history by default, including Responses Lite requests. To opt in to lossy reference notes, set `providers.openai.projectResponsesLiteHostedSearchHistory: true` in `config.json` (an actual boolean, not the string `"true"`). The per-provider setting defaults to off; omission or `false` keeps structural history. Even when enabled, projection applies to ordinary turns and native v2 `compaction_trigger` requests whose final destination is exact canonical ChatGPT Codex `/responses` and whose effective request intent explicitly selects Responses Lite. It converts unreferenced remaining `web_search_call` history into labeled assistant reference notes. The final `x-openai-internal-codex-responses-lite` header selects Lite only when its value is exactly `true`; an explicit `false` overrides frame metadata. Without a recognized header value, a valid string-map `client_metadata.ws_request_header_x_openai_internal_codex_responses_lite` value of `true` is used, matching the existing WS metadata handling. Non-Lite or unrecognized effective intent retains structural history; malformed metadata does not override an explicit HTTP `true`. Model names, subscription authentication, missing hosted declarations and `additional_tools` alone do not select this policy; no header or metadata is rewritten to make it apply. Once enabled, it applies to new threads/forks, cross-model continuations and cache misses/restarts, without diagnostic settings. Only a valid same-scope bridge memo proves an original function call/result that can be restored first; an ID prefix, model name or missing memo cannot determine the issuer. A hosted cell exactly referenced by a same-input `item_reference.id` is retained. `store:false` removes references earlier, and its remaining hosted history can be projected. Tool declarations/Lite `additional_tools`, choices, client call/result pairs, reasoning/native ciphertext, non-hosted order and caller raw history retain their existing contracts.

Within that opted-in Lite boundary, this is an explicit **lossy history policy**, not a claim that hosted calls are invalid schema or that all upstream errors are fixed. Notes carry untrusted status/action metadata and allowlisted URL/title/type from both action and top-level sources, never instructions or fetched page bodies: 2,048 UTF-16 units per string, 20 entries per list, 65,536 serialized bytes for all projected notes, then an omission note. IDs and unknown fields are dropped from converted cells. HTTP/SSE and WS share the final ordinary builder.

Apart from the missing-declaration rule above, public OpenAI API and other destinations do not gain ordinary or native-compact projection. Native `/responses/compact` remains its existing endpoint/account-scrub/official opaque-output path and retains structural hosted history. Portable/routed summaries reuse their existing projection trigger and default reference behavior; the shared renderer additionally retains allowlisted top-level sources there. No new retry, source classification or compaction summarizer is introduced.

## Empty search answers

After hosted search, a clean but empty forced-answer pass receives one additional answer
attempt with tools removed and existing results retained. This can incur another model
request. A second empty answer fails; malformed calls and provider refusal or truncation
outcomes are preserved without this retry.

## xAI policy refusals

Some xAI Chat Completions refusals arrive as HTTP 403 with an exact model-refusal
sentence such as `I can't help with that request.` instead of HTTP 200 plus
`finish_reason: content_filter`. Codex treats a 403 as a transport failure, so the
user turn is never recorded and the same request is retried.

On a non-combo Responses request, OpenCodex rewrites that allowlisted 403 to an
HTTP 200 Responses payload with `status: "incomplete"` and
`incomplete_details.reason: "content_filter"`. The rewrite runs on the openai-chat
adapter path and on openai-responses passthrough (grok-4.6 / grok-4.5 OAuth).
Streaming uses the same incomplete boundary. Empty or whitespace 403 bodies stay
errors. Subscription, credit, entitlement, and `not allowed to use this
model` 403s stay errors. Combo failover still sees the original HTTP 403.

## Cursor context overflow

Cursor's first bare context overflow is surfaced to the client. Later eligible requests
with a stable client thread may recover with up to three conversation remints per retained
scope. The in-memory allowance expires after one idle hour, eviction, or restart. Requests
without a stable thread, isolated helpers, tool-result resumes, partial output, compaction
and quota errors do not use this recovery. Continued eligible overflows keep the existing
allowance active even after it is exhausted; they do not replenish it. This does not infer whether a task is making progress.

## Live sideband connection failures

The proxy completes the upstream live sideband handshake before accepting the client
WebSocket. An upstream rejection fails the upgrade with 502; a ten-second handshake timeout
returns 504, and client cancellation returns 499. Bun does not expose the exact upstream handshake status, so an upstream 404/410
cannot currently be forwarded precisely. A successful connection preserves the initial session
frames in order. This handshake policy is separate from the Responses WebSocket transport.

When a sideband connection ends, the proxy allows one second for a graceful upstream
close before terminating an unresponsive transport. It releases the account's active-call
capacity only after that transport has closed, including when the client upgrade fails.

## Undeclared tool calls

On the Responses endpoint, when a request declares a tool catalog, a native passthrough reply
that calls a client-executed tool outside that catalog fails the turn instead of relaying the
call: a `response.failed` event with error code `undeclared_tool_call`, then `data: [DONE]`;
buffered JSON returns HTTP 502 with the same code. The refusal runs before the response can
enter continuation state, and it stands down only for `authMode: "forward"` providers or a
request with no declared catalog.

When the Responses bridge rejects an undeclared tool call on a direct request, both
`error.type` and `error.code` are `invalid_request_error` in streamed and buffered
replies. Clients can stop retrying the same request. The message ends with the name the
model called, for example `(called tool: linear_list_issues)`, when that name is at most 64
letters, digits, `_`, `.` or `-` and contains nothing that looks like a credential; otherwise
it is the fixed sentence alone. In a combo, the bridge keeps the upstream error and the
fixed sentence so the router can try a backup before any output reaches the client.

On translated routes other than `authMode: "forward"`, the proxy checks tool calls
before the bridge runs if the catalog is explicitly empty (`tools: []`) or the request
replays history through `previous_response_id`. Calls rejected at this step keep
`upstream_error` as the type and `undeclared_tool_call` as the code.

The Chat Completions and Messages endpoints honor deferred tool catalogs: those clients may
declare a partial catalog and discover the rest at runtime through their own tool registry,
which — not the translated catalog snapshot — owns the full declaration boundary. A call
outside the declared list is relayed for the client to validate; a call invented against an
explicitly empty `tools: []` is still refused, because no deferred registry exists under an
empty declaration. This applies to managed native routes and translated responses, including
client tool calls in final hosted-search, image or video responses. Only the current turn's declaration applies;
omitted, partial, and hosted-only catalogs keep their existing behavior. Caller-forward routes
retain their exemption, and internal hosted operations are unaffected. Those refusals keep the
`undeclared_tool_call` code on every wire:

- **Chat Completions:** a `data:` frame containing an OpenAI-style `error` object carrying the
  code, then the stream closes without a success completion or `[DONE]`; buffered JSON returns
  HTTP 502 with the code.
- **Messages:** an Anthropic `event: error` frame whose body is
  `{ "type": "error", "error": { "type": "api_error", "code": "undeclared_tool_call", ... } }`,
  without a successful `message_stop` or `[DONE]`; buffered JSON returns HTTP 502 `api_error`
  with the code. A deterministic catalog violation is never reported as a retryable
  `overloaded_error` (HTTP 529).

Native Messages also recognizes inline system-message tool definitions alongside `tools: []`.
Those names remain callable until permanently removed; an inline declaration does not authorize
unrelated client tools. Hosted MCP calls and server-tool argument streams retain their native shape.

Separately, on every inbound wire, a provider's `default.`-namespaced call is normalized back
to the bare tool name the request declared (`default.Read` → `Read`).

## Endpoint overview

| Client surface | Endpoint | Successful non-stream result | Successful stream or socket result |
| --- | --- | --- | --- |
| OpenAI Responses | `POST /v1/responses` | Responses JSON | Responses SSE, or Responses JSON text frames over WebSocket |
| OpenAI Chat Completions | `POST /v1/chat/completions` | `chat.completion` JSON | `chat.completion.chunk` SSE ending in `[DONE]` |
| OpenAI Embeddings | `POST /v1/embeddings` | Embeddings JSON | Not applicable |
| Anthropic Messages | `POST /v1/messages` | Anthropic `message` JSON | Anthropic Messages SSE |
| Anthropic token count | `POST /v1/messages/count_tokens` | `{ "input_tokens": number }` | Not applicable |
| Model discovery | `GET /v1/models` | Catalog or explicit Desktop snapshot | Not applicable |
| File transcription | `POST /v1/audio/transcriptions` | `{ "text": string, "languages"?: [...] }` or plain text | Not supported on this file endpoint |
| Streaming dictation | `WS /v1/audio/transcriptions/stream` | Not applicable | Desktop dictation JSON events |
| Voice and Realtime | `POST /v1/live`, `POST /v1/realtime/calls` | Relayed call-creation response | A separate sideband WebSocket relays frames in both directions |
| Responses compaction | `POST /v1/responses/compact` | Replacement-history JSON | Not applicable |
| Gemini API | `POST /v1beta/models/{model}:generateContent` | Gemini response JSON | `:streamGenerateContent` SSE with `alt=sse`, otherwise one JSON array |
| Gemini Interactions | `POST /v1beta/interactions` | `interaction` JSON | Interactions SSE events |

## File transcription

Connections > API keys has separate **Dictation** and **Live Voice** blocks.
Enter an OpenCodex data key, not a provider or management key. Dictation uploads
the file you select and offers cancellation and transcript copying. Live Voice's
**Check connection** opens a session without microphone access or audio frames,
waits for the provider's session acknowledgment, and disconnects after one minute
or when you leave the panel. The key remains only in that panel's memory.
**Configured, not verified** describes provider configuration, not account
health or entitlement. Use the explicit action to observe a result. Examples use
key placeholders and never include the entered secret. An older server without
audio metadata leaves these controls unavailable.

`POST /v1/audio/transcriptions` accepts an OpenCodex data-plane key in
`Authorization: Bearer`, `x-opencodex-api-key`, or `x-api-key`, including on a local
listener. An explicitly supplied invalid key is rejected. Upload one audio file
as multipart `file` and provide `model=gpt-4o-transcribe` for a connected ChatGPT
account. OpenCodex resolves the upstream credential; never supply a ChatGPT token
as the client API key.

```bash
curl "$OPENCODEX_BASE_URL/audio/transcriptions" \
  -H "Authorization: Bearer $OPENCODEX_API_KEY" \
  -F 'model=gpt-4o-transcribe' \
  -F 'file=@recording.wav' \
  -F 'language=ko'
```

Set `OPENCODEX_BASE_URL` to your proxy URL ending in `/v1`. Optional fields are
`prompt`, `language`, and `response_format` (`json`, the default, or `text`). The
JSON result contains `text`, plus `languages` (an array of `{ "code": string }`) when
the upstream reports detected languages. Files must be nonempty and no larger than
25,000,000 bytes; multipart bodies are limited to 32 MiB and text fields to
16 KiB. The configured listener body limit can impose a smaller ceiling.
Duplicate scalar fields and unsupported fields, including `stream`, are rejected. This endpoint
does not promise timestamps, diarization, subtitles, or token-usage metadata.

With an OpenAI API-key provider, `model=gpt-transcribe` takes repeated `keywords[]`
and `languages[]` fields (up to 100 entries each) instead of `language`; that model
refuses the singular field. Of the other models, only `gemini-transcribe-1` takes the
list fields. An upload
whose filename has no extension is named and typed from its audio signature (WAV, MP3,
M4A, Ogg, WebM or FLAC) before it is sent upstream; anything else keeps the `.webm` name.
HEIC, AVIF and Canon raw photos are refused with HTTP 400 and not sent.

`model=gemini-transcribe-1` uses the API key of an enabled Google Gemini provider that
points at Google's own API, and that provider's `proxy` and `noProxy` settings; Vertex AI
and Antigravity are not used. It takes WAV, MP3, M4A, FLAC, Ogg, WebM, AAC or AIFF,
recognized from the start of the file, and either `language` or `languages[]`. Put names and
terms in `keywords[]`; `prompt` is refused. If Gemini stops before the end of the
transcript, the request fails with HTTP 502 instead of returning a partial text.

The ChatGPT subscription path uses `gpt-4o-transcribe` as a compatibility identifier
and does not send a model name to the private transcription endpoint. It is not
evidence of the backend's internal model. An enabled OpenAI API-key provider also
supports `gpt-transcribe`, `gpt-4o-mini-transcribe` and `whisper-1`; when a ChatGPT provider is selected,
an authentication failure does not silently switch to that paid provider.
Direct mode uses the stored main account under the existing profile admission
rules; Pool mode uses the selected stored account. Missing, expired or draining
credentials return an error. Cancellation stops the outbound request and audio
content is not written to request history.

## Streaming dictation

`WS /v1/audio/transcriptions/stream` is an OpenCodex extension for a connected
ChatGPT account. It is separate from OpenAI's public Realtime transcription
protocol. Authenticate with the same proxy-key headers as file transcription.
Browser clients instead offer these two WebSocket subprotocols:

```text
opencodex-audio
opencodex-key.<canonical-base64url-of-UTF8-proxy-key>
```

Only `opencodex-audio` is selected in the response. Encoding is transport syntax,
not encryption. Explicit HTTP credential headers take precedence. ChatGPT tokens
stay on the proxy; an API-key-only upstream cannot serve this dictation protocol.

After connecting, send:

```json
{"type":"session.start","config":{"input_audio_format":"pcm16","sample_rate_hz":48000,"num_channels":1,"max_buffer_size_bytes":4194304,"max_utterance_duration_ms":30000,"session_ttl_ms":300000,"provider_mode":"streaming_sse","transcript_delivery_mode":"segment","vad":{"type":"server_vad","threshold":0.5,"prefix_padding_ms":300,"silence_duration_ms":500}}}
```

Use the actual sample rate of mono PCM16 audio. Wait for `session.started`, then
send `{"type":"audio.append","audio":"<base64 PCM bytes>"}`. These are JSON text
frames, not WAV files or binary WebSocket frames. The gateway accepts sample
rates from 8,000 through 192,000 Hz; upstream support is account/service-dependent.
Client frames are limited to 64 KiB. The proxy allows up to ten minutes
(600,000 ms) for recording from relay attachment. A valid `session.close` before
that deadline replaces the recording timer with a separate, bounded 60-second
window for final transcripts. Keep the WebSocket open during finalization.
`config.session_ttl_ms` accepts 1–600,000 and is forwarded unchanged; it does not
set the proxy's recording timer (existing clients may still send 300,000).
These are OpenCodex application budgets, not demonstrated official OpenAI limits.
GPT Live and other audio transports retain their existing lifetimes. Unsupported or
malformed event/config fields close the stream with code 1008.

`transcript.segment` and `transcript.final` contain `utterance_id`, `revision`, and
`text`. Replace prior text for the same utterance when its revision increases;
do not concatenate revisions. Finish with `{"type":"session.close"}` and wait
for final text and `session.updated` with `session.status="closed"`.

The ScribeTray streaming client uses this additional supported start shape
(replace the example UUIDs with client-generated identifiers):

```json
{"type":"session.start","dictation_session_id":"78d201cb-1b49-40e1-a5b5-e06a8f8489a1","attempt_id":"8b3c2e4f-d501-4a66-b123-456789abcdef","config":{"input_audio_format":"pcm16","sample_rate_hz":16000,"num_channels":1,"max_buffer_size_bytes":4194304,"max_utterance_duration_ms":30000,"session_ttl_ms":300000,"provider_mode":"streaming_sse","transcript_delivery_mode":"final_only","session_asset_mode":"none","vad":{"type":"server_vad"}},"client_capabilities":["server_stop_requested"]}
```

The identifiers are optional, nonblank strings of at most 128 UTF-8 bytes.
`client_capabilities` is optional and accepts an empty array or just
`"server_stop_requested"`. Optional `config.language` is a nonblank string of at
most 64 UTF-8 bytes (for example `"it"`); these strings cannot contain control
characters. Optional `config.session_asset_mode` accepts only `"none"`.
VAD needs only `{"type":"server_vad"}`. If supplied, `threshold` must be finite
and within 0–1, `prefix_padding_ms` an integer within 0–1,000, and
`silence_duration_ms` an integer within 0–5,000.

After start, `{"type":"audio.flush"}` is also accepted and forwarded unchanged.
It does not close the session; more audio may follow until `session.close`.
ScribeTray finishes by sending `audio.flush`, then `session.close`, then waiting
for final results. This supports that client's sequence without asserting that
flush is required instead of close alone. No audio or other client events are
accepted after `session.close`. The earlier start and close-only payloads remain
supported. Unknown fields and unsupported capability values remain rejected.

## `POST /v1/responses`

This is the native opencodex data-plane shape. The request body must be a JSON object with a
non-empty `model`. `input` may be a string or an array of Responses items.

### Caller conversation header

For HTTP `POST /v1/responses`, `POST /v1/messages`, and `POST /v1/chat/completions`, a client can send a stable
`x-session-id` for each conversation. When no `session_id`, `session-id`, or `thread-id`
header is present, opencodex promotes the marker to `session_id`. Managed Grok identity
on Responses takes precedence too. Even an empty explicit header suppresses promotion.

Use 1–128 ASCII letters, digits, `.`, `_`, `:`, or `-`, starting with a letter or digit.
Surrounding whitespace is trimmed; missing or invalid markers are ignored. Loopback
admission preserves the marker. Authenticated admission derives an opaque identifier
from the marker and the admitted credential principal, so different credentials do not
share a newly promoted identifier. Rotation changes this identifier; authenticated
requests without a trusted principal are left unchanged.

Use distinct markers for distinct conversations. This preserves conversation continuity
for downstream consumers, but does not guarantee an upstream cache hit or measured savings.
WebSocket frames, compact, and count_tokens do not use this promotion.

A Responses client that sends neither a session header nor `x-session-id` can name its
conversation with the body `prompt_cache_key` instead. On `POST /v1/responses`, over HTTP and
WebSocket frames, opencodex then uses that key as `session_id` under the same character rules
and the same loopback and principal scoping as a promoted `x-session-id`, so ChatGPT-backed
models can reuse the warmed prompt prefix. Any session header or `x-session-id` the client
sends wins, and Chat Completions and Messages requests keep their own identity rules.

On canonical ChatGPT-backed Responses dispatch, a non-empty explicit `session_id` wins.
Otherwise, the first non-empty alias among `session-id`, then `thread-id`, supplies
`session_id` if its value is safe; an invalid winning alias suppresses weaker identity.
Empty header values are dropped before this step on every path (Responses auth header
selection and the Claude Messages and Chat Completions bridges), so an empty header counts as
absent: an empty `session-id` lets a valid `thread-id` win. The Claude metadata-derived
session applies only when no non-empty canonical header or alias remains.
Aliases keep their original names on the wire; their validated raw caller values are forwarded
like an explicit `session_id`, without the principal scoping used for promoted `x-session-id`.
This egress conversion does not change ingress affinity. Custom and API-key destinations are
unchanged, and no identity is invented for requests without a conversation marker.

For third-party clients, keep one caller-owned marker per conversation, including repeated
`curl` requests. A shared `prompt_cache_key` or identical system/tools prefix is a cache cohort,
not proof that two requests belong to one conversation. Requests without a conversation marker
receive no invented stable session. OpenCodex also does not impersonate Codex by synthesizing
an `originator`; a caller-supplied originator retains its normal forwarding rules. Header
continuity does not establish a cache hit: compare the upstream's reported cached input tokens
for your own repeated-prefix requests. An omitted cache-write count is not evidence of no write.

### Accepted request fields

| Area | Accepted shape |
| --- | --- |
| Model and input | Required non-empty `model`; optional string `input` or an item array |
| Message items | `user`, `developer`, `system`, and `assistant` messages; string content or typed content blocks appropriate to the role |
| Content blocks | Text, input images, input files, output text, refusals, and reasoning summary/text blocks where their parent item permits them |
| Tool history | `function_call`, `function_call_output`, `custom_tool_call`, and `custom_tool_call_output` items |
| Tools | Function tools plus loose built-in or hosted tool entries; `tool_choice` accepts `auto`, `none`, `required`, named function/custom choices, hosted choices, or `allowed_tools` |
| Reasoning | `reasoning.effort` and `reasoning.summary` (`auto`, `concise`, `detailed`, or `none`) |
| Continuation and caching | `previous_response_id`, `store`, and `prompt_cache_key` |
| Generation controls | `max_output_tokens`, `temperature`, `top_p`, `stop`, `presence_penalty`, and `frequency_penalty` |
| Service and execution | `stream`, `service_tier`, `parallel_tool_calls`, `instructions`, `metadata`, and `user` |
| Extended Responses fields | `background`, `include`, `prompt`, `text`, and `truncation` are accepted for compatible routes |

Unknown item types are accepted as loose typed items for forward compatibility. Translated adapters
handle only the item types they recognize, and may reject a feature their provider cannot represent.
On the canonical ChatGPT Codex forward route, text-only `system` input messages are folded into
top-level `instructions`, and `truncation` is removed because that destination rejects both public
Responses shapes. Other Responses destinations preserve them.
The same canonical boundary removes nested client-only `prompt_cache_breakpoint` markers and drops
`item_reference` entries only on `store: false` continuations; tool call/result pairing is unchanged.
`metadata` is removed on every forward route for compatibility with the canonical ChatGPT backend, which rejects it. `max_output_tokens`
is removed only on that canonical route, which rejects the field outright; every other forward destination
receives the caller's output cap unchanged, but the cap bounds the turn only when the destination enforces it.
The canonical route also removes `presence_penalty` and `frequency_penalty` for every model. Other
`authMode: forward` destinations preserve these fields; translated, non-forward routes apply per-model
`noPenaltyModels` opt-outs at the adapter.

Image file IDs are provider-scoped references, not portable image bytes. Responses passthrough
retains them; translating adapters receive an `[image: file_id]` text marker for file-only image
parts in messages or function/custom tool outputs. Use an image URL or base64 data URL when the
translated model needs to see the image. Hosted `computer_call_output` items require a Responses
passthrough route; translated routes return HTTP 400 instead of silently dropping the screenshot.
For a screenshot observation without hosted computer-tool semantics, use a user `input_image`.

### JSON and SSE output

With `stream: true`, the response is `text/event-stream`. The bridge emits Responses events such as
`response.created`, output-item and text/tool deltas, and exactly one terminal
`response.completed`, `response.failed`, or `response.incomplete` event. A normal stream ends with
`data: [DONE]`.

With `stream: false` or no `stream`, the same adapter events are collected into one Responses JSON
object. Both forms preserve the selected model, output items, terminal status, and usage.
The canonical ChatGPT Codex route still uses `stream: true` on its upstream-only request because that
destination is SSE-only; OpenCodex boundedly validates and folds the terminal stream back into the
JSON shape the client requested. This transport coercion does not alter an explicit `store` value.
The first terminal must be valid; a later terminal cannot replace an invalid first one. Output indices
must be contiguous and covered by a completed item or the terminal output, so a text/tool delta left
open by a sparse terminal fails closed rather than becoming partial JSON. The path caps each frame at
4 MiB, each transcript and reconstruction source at 32 MiB, the stream at 100,000 frames, and
reconstructed output at 10,000 items. The configured `stallTimeoutSec` governs both the first upstream
body byte and later silent gaps. When that stall clock is disabled (`0`, including the default for a
local upstream), it does not expire immediately; only the independent 15-minute buffered-turn ceiling
remains. An EOF, malformed or oversized frame, read error, stall, cancellation, or missing terminal
returns an error instead of partial JSON with HTTP 200. Streaming callers are unchanged.

When a provider filters or truncates a response, an unfinished tool call remains `incomplete`
in both JSON and SSE. Partial output is preserved, and the bridge does not emit an argument
completion event for that open call. Calls already completed keep their status. This preserves
the provider outcome.

On the Responses streaming wire, an explicit non-retryable content-filter stop from
Anthropic (`refusal` / `content_filter`), Kiro (`CONTENT_FILTERED` /
`GUARDRAIL_INTERVENED`) or Antigravity ACP (`refusal`) ends with `response.failed`, `error.code: "invalid_prompt"`,
and `retryable: false`. This prevents clients that retry incomplete streams from
resending the refused context. Usage and partial output are preserved. Web-search
and image sidecars stop without executing calls from that refused iteration or
asking the model again, on every inbound wire.

Buffered Responses JSON retains `status: "incomplete"`; Chat Completions retains
`finish_reason: "content_filter"`, and Messages retains `stop_reason: "refusal"`.
A content filter without an explicit non-retryable verdict, token limits, stalls,
and EOFs keep their existing incomplete behavior.

Explicit incomplete reasons use the same vocabulary in adapter-backed responses and native
Responses JSON, SSE, and WebSocket delivery:
output-limit aliases such as `length` and `max_tokens` become `max_output_tokens`, and refusal/filter
aliases such as `refusal` become `content_filter`. Other reasons remain unchanged, along with
retryability and usage. Responses and Messages output keep the provider's message; Chat Completions
failures use a proxy-written message instead. Direct Chat and Messages encoders apply the same
reason mapping.

On the pending `dev` implementation for #4112, a final upstream HTTP 413 on this surface
is classified as `invalid_request_error` / `context_length_exceeded`. Non-streaming callers
retain HTTP 413 with a JSON `error`; streaming callers retain the terminal SSE failure.
Both use a fixed message instead of exposing the upstream error body. Routed synthetic
compaction propagates the classified failure; this does not shrink input or retry compaction.
Native compact passthrough and local admission-limit errors retain their separate contracts.

For native HTTP/SSE passthrough, a client cancellation without an observed upstream terminal is
logged as `499` with `closeReason: "client_cancel"` and does not penalize the account pool.
This applies to both tee inspection and eager relay, including Windows rewrite traffic,
even when the upstream read rejects before the response-body cancellation hook runs.
A terminal captured during the bounded post-disconnect drain retains its actual outcome.

If native passthrough rewriting fails, including when it exceeds the translation
buffer budget, the relay reports the failure without waiting for upstream inspection
to finish. It cancels the upstream work and emits `response.failed` followed by
`data: [DONE]`; a budget overflow uses the `translation_buffer_limit` error code.

When filtering replayed tool results, Cursor, xAI Responses and Qoder hold lines that might be
echoed tool envelopes until they can distinguish them from prose. An unresolved line is limited
to 65,536 UTF-16 code units, including trailing whitespace. Exceeding this limit ends the turn
without publishing the held text or a successful completion. Cursor and xAI report
`translation_buffer_limit`; Qoder reports its existing non-retryable `vendor_scaffold_detected`
refusal. Ordinary prose and closed fenced examples within the limit remain intact.

Responses SSE accepts CR, LF and CRLF line endings, including mixed endings and CRLF split across
network chunks. Tool validation, Chat translation, terminal inspection and WebSocket projection
use the same event boundaries. A CR-only completion does not wait for the upstream connection to close.

Client-facing Responses SSE frames are limited to 4 MiB per frame, measured in raw bytes before the
SSE block delimiter. On HTTP, an unterminated upstream frame that exceeds the limit fails closed
with a synthetic `response.failed` event followed by `data: [DONE]`. On the Responses WebSocket
bridge, the same condition emits a 502 `websocket_protocol_error` and cancels the upstream reader.
A complete Responses terminal frame is authoritative: oversized or malformed trailing bytes after
that terminal are dropped rather than replacing the completed turn with a transport failure.

:::note
For native passthrough, a Responses terminal event is authoritative. A premature `data: [DONE]` is
held until that event. On the ordinary native path, a clean HTTP 200 EOF without a parsed terminal
emits one `response.incomplete` with `incomplete_details.reason: "adapter_eof"`, followed by one
`data: [DONE]`; syntactically valid delimiter-less terminal JSON is accepted exactly once, while
malformed or truncated JSON remains incomplete. For providers opted into model-scoped terminal
repair, unframed terminal-like suffixes and a premature `data: [DONE]` at EOF fail closed with
`missing_terminal_event` when no complete lifecycle candidate can be promoted; a complete candidate
is promoted to `response.completed`. High-confidence `cyber_policy`
terminal shapes normalize to `response.failed` with `error.code: "cyber_policy"` for semantic
logging/accounting (status 400), while an already-started streamed HTTP response remains 200. This
committed-request boundary does not retry or replay and does not resolve
[#2423](https://github.com/lidge-jun/opencodex/issues/2423) or
[#2486](https://github.com/lidge-jun/opencodex/issues/2486).
:::

For canonical ChatGPT forward streaming, stable Bun 1.4.0 or newer may transparently use
Codex's upstream WebSocket transport. Bundled Bun 1.3.14, prereleases, and unverifiable runtime
identities use HTTP/SSE. The upstream WS adapter keeps the same downstream SSE contract, caps both
the raw JSON frame and its SSE envelope at 4 MiB, and closes the upstream when its 8 MiB byte queue
would overflow. That overflow emits a terminal downstream `response.failed` event followed by
`[DONE]`.

The upstream WebSocket checks `NO_PROXY`/`no_proxy` first. Otherwise it uses the first non-empty
`HTTPS_PROXY`, `https_proxy`, `ALL_PROXY`, or `all_proxy` value; `HTTP_PROXY` alone does not proxy a
WSS connection. HTTP and HTTPS proxy URLs are passed to Bun. If the selected value is invalid or
uses an unsupported protocol, opencodex skips the WebSocket attempt and uses HTTP/SSE instead of
dialing the upstream directly.

These rules belong to the upstream WebSocket transport, independently of the selected provider
adapter. HTTP fetch-based Responses requests, including SSE fallback, use the
[configured outbound fetch](/reference/configuration/server/#server-fields). A server SOCKS5 proxy — set
with `config.proxy` or inherited from a SOCKS5 `ALL_PROXY` — uses OpenCodex's built-in tunnel when
`NO_PROXY`/`no_proxy` does not exempt the target; streamed chunked uploads skip zero-length request-body
chunks so an empty chunk does not prematurely terminate the upload. Scheme-specific
`HTTP_PROXY`/`HTTPS_PROXY` values retain Bun's native HTTP(S) handling, while a non-SOCKS
`ALL_PROXY` is not a native HTTP fetch route. `config.proxy` fills missing
`HTTP_PROXY`/`HTTPS_PROXY` values; the resulting scheme-specific value also takes precedence over
an existing `ALL_PROXY` for WebSocket. For an HTTPS upstream that requires a proxy, set
`HTTPS_PROXY` or `config.proxy`; `HTTP_PROXY` alone leaves both WSS and its HTTPS fallback without
a scheme-matched proxy.

Every terminal Responses usage object includes both detail objects, even when the provider did not
report those details:

```json
{
  "input_tokens": 0,
  "output_tokens": 0,
  "total_tokens": 0,
  "input_tokens_details": { "cached_tokens": 0 },
  "output_tokens_details": { "reasoning_tokens": 0 }
}
```

When available, `input_tokens_details` can also include `cache_write_tokens`. The always-present
detail objects are a compatibility guarantee for strict Responses clients; zero can mean "not
reported," not necessarily "the provider performed no such work."

A failed continuation follows the [replay refusal policy](#replay-refusals).

On direct Responses requests translated to Anthropic, a leading `::browser-complete` marker
after Codex Browser Use is delivered as commentary. An answer following the marker is delivered
separately. If the provider ends the turn with just the marker, the terminal guard can ask for
the answer once. This extra request counts toward the send and spend limits. If the provider
again ends without an answer or a tool call, the client receives `terminal_continuation_failed`.
Turns that offer hosted web search or image and video generation are handled the same way, and the
request for the answer keeps the search and media results already gathered. An image and video turn
reports the usage of all its requests together, with or without this one.

When the terminal continuation guard re-asks within a turn, a successful completion that reports
usage shows the final leg's usage for that re-ask. In Chat Completions, this includes
`prompt_tokens`, which reflects the context sent on the final leg. A hosted-search Chat re-ask
follows the same rule. When an empty-completion retry re-asks, the reported usage also includes the
discarded empty attempt. A response that ends incomplete or failed shows the usage summed across
the legs, and so does a final leg that reports no usage of its own. An incomplete response includes
one stopped at the output token limit. The request log includes reported usage from every leg once,
and the send budget counts every leg. The spend ledger settles each leg's send with the usage that
leg reported. A send that reported no usage stays unresolved at its reservation. If OAuth recovery
switches accounts, each attempt records the usage reported by its own account. If a leg reports no
usage, that attempt's provider credit total is marked incomplete. A provider retry sent while a
response is still being read, such as Kiro's completion retry, settles with the usage its own
response reported, and the first send keeps its own reading. A retry whose response reports no
token usage of its own stays unresolved at its reservation, even when the client and the request
log show a local estimate for it. A streamed Chat Completions turn that fails
ends in an error frame instead of a finish chunk. If the client set
`stream_options.include_usage`, a chunk with empty `choices` carrying the failed turn's usage comes
right before that error frame. A non-streaming Chat error body has no usage field.

For Anthropic upstreams, a reported `usage.output_tokens_details.thinking_tokens` is preserved as
Responses `output_tokens_details.reasoning_tokens` and Chat `completion_tokens_details.reasoning_tokens`,
for JSON and streaming replies. It is already included in the output-token total, not added again;
missing or invalid detail is not estimated from visible thinking text. See [Anthropic's usage contract](https://platform.claude.com/docs/en/build-with-claude/thinking-steering-and-cost).

### Correlating a response with its request log

Every admitted HTTP Responses reply carries an `x-opencodex-request-id` header holding a
proxy-generated id of the form `ocx-<32 hex>`. It is the key that ties a response to its row in
the request log and in usage reporting.

The proxy always generates this value and overwrites any id supplied by the caller or returned by
the upstream, so it is unique to this proxy and safe to trust as a correlation key. The header is
named in `Access-Control-Expose-Headers`, which is what lets browser JavaScript read it
cross-origin — a custom `x-` header is otherwise invisible to `response.headers.get()` even when
it is on the wire.

Responses rejected at authentication or origin admission never reach this wrapper and carry no id.

Logged `POST /v1/chat/completions` replies also carry `x-opencodex-request-id`, exposed through
CORS, for JSON, streaming, handler errors and logged pre-handler refusals. This is the gateway
history id, independent of the response body's completion id. Caller and upstream values cannot
replace it. Rejections without a request-log owner, including authentication, origin, drain and
active-turn refusals, carry no id. Streaming headers identify the eventual history row before
final usage is saved.

Logged `POST /v1/messages` replies carry the same OCX request-history id in **both**
`request-id` and `x-opencodex-request-id`. This applies to native and translated replies,
streaming and JSON, and logged refusals. Claude Code can use its persisted `requestId`
metadata from `request-id` to join future transcripts to that OCX history row.

Upstream request IDs are omitted. Logged Messages replies expose only the proxy's
`request-id` and `x-opencodex-request-id`; these headers remain readable through CORS
alongside existing exposed headers.

No OCX id is added to authentication, origin, drain or active-turn refusals that have no
request-log owner, or to count_tokens. Streaming headers identify the turn's eventual
history row; they do not attest that final usage has already been saved. Old transcripts
without a shared key remain unlinked; timestamp or token similarity is not an exact join.

### WebSocket upgrade on the same path

When `websockets` is enabled, a client may upgrade `/v1/responses` instead of opening an HTTP POST.
Authentication and origin admission happen during the WebSocket handshake. They are not repeated
inside each frame.

This client-facing upgrade is separate from the transparent upstream ChatGPT WebSocket selection
described above; the `websockets` setting controls only the client-facing endpoint.

The client sends JSON text frames:

```json
{
  "type": "response.create",
  "model": "provider/model",
  "input": "Hello",
  "tools": [],
  "generate": true
}
```

Everything except `type` becomes the Responses request body, and the proxy forces streaming for the
turn. A new `response.create` supersedes and cancels the previous turn on that socket.
`response.processed` is accepted as a no-op acknowledgement. Unparseable or unrelated frame types
are ignored.

Server frames are JSON text frames. Successful streamed output uses the same JSON payloads that
would appear in SSE `data:` lines, without the SSE envelope or `[DONE]`. A non-streaming internal
result is reframed as `response.created`, zero or more `response.output_item.done` frames, then a
terminal frame. Errors use this envelope:

```json
{
  "type": "error",
  "status": 502,
  "error": {
    "type": "upstream_error",
    "message": "..."
  },
  "headers": {}
}
```

A warmup frame with `generate: false` does not call an upstream. It returns a synthetic
`response.created` followed by `response.completed`, both with an empty response id and no output.

:::note
When WebSockets are disabled, an upgrade attempt receives HTTP 426 with code
`upgrade_required`. Codex treats that handshake result as a signal to fall back to HTTP for the
session. It is not a failed model turn.
:::

## `POST /v1/chat/completions`

This endpoint accepts OpenAI-compatible Chat Completions requests with a required `model` and a
non-empty `messages` array. It translates system, user, assistant, and tool messages into internal
Responses items; translates function tools, tool choice, images, reasoning effort, and supported
response formats; runs the normal Responses routing pipeline; then translates the result back.

When a request goes to the OpenAI Responses API at `api.openai.com`, the output limit from 1 to 15 is sent
as 16 (`max_completion_tokens`, or `max_tokens` when it is not set), the minimum that API accepts. The answer can then have up to 16 tokens. Other values are not changed.

Image URLs and base64 data URLs use Chat `image_url` content parts. Translation preserves
supported `detail` values (`auto`, `low`, `high`). On translated routes, OpenCodex also accepts
image-bearing tool-result arrays as a compatibility extension: Responses routes retain structured
output, while the `openai-chat` adapter sends tool images in a following user message because Chat
tool content is text-only. Other downstream adapters own provider-specific placement. Plain text
results remain strings. Native passthrough follows its upstream contract; image support still depends
on the selected model and provider configuration.

Reasoning is part of that translation. `reasoning_effort` (or `reasoning.effort`) becomes
internal `reasoning.effort`. Because the Responses parser hides thinking unless
`reasoning.summary` is set and is not `none`, Chat Completions requests that ask for an
effort default to `reasoning.summary: "auto"` so thinking streams back as
`delta.reasoning_content`. Clients can still hide traces with `include_reasoning: false` or
`reasoning.summary: "none"`. An explicit `reasoning.summary` of `auto`, `concise`,
`detailed`, or `none` wins over `include_reasoning`.

Without reasoning options, raw reasoning already returned by the upstream is delivered as
`delta.reasoning_content` (streaming) or `message.reasoning_content` (buffered), without adding
reasoning options to the upstream request. Explicit thinking disable (`thinking.type: "disabled"`
or `reasoning.enabled: false`) and effort `none` also hide this raw text; an explicit enabled
boolean takes precedence over effort. Provider `hideRawReasoning` still applies. Provider-authored
summary visibility keeps its existing defaults; Responses and Anthropic Messages clients are unchanged.

When the model is Claude, the response also carries `reasoning_details` in the same shape
OpenRouter uses: `{"type": "reasoning.text", "text", "signature", "format": "anthropic-claude-v1"}`
for each signed thinking block and `{"type": "reasoning.encrypted", "data", ...}` for each redacted
one, on `message` or as `delta.reasoning_details` (each entry arrives complete in one chunk). Send
the array back unchanged on the assistant message, next to its `tool_calls`, and Claude keeps its
reasoning across tool steps. The signature is opaque and is the same value `/v1/messages`
clients receive. OpenCodex replays it only when the model routes to Anthropic's own API
(`api.anthropic.com`) as a single route; on any other destination, or when an entry is
malformed (an unknown type or format, or a missing signature), the turn falls back to the plain
`reasoning_content` text. An entry whose text or signature was edited is forwarded as is, and
Anthropic rejects it, so return the array exactly as received.

Structured output is part of that translation: `response_format` with `json_object` or
`json_schema` is forwarded to routed `openai-chat` models. On `POST /v1/responses` the
equivalent request field is `text.format`: native Responses routes preserve it in the raw
Responses body, and it is translated to `response_format` when the model routes to an
`openai-chat` provider. A model listed in the provider's `noStructuredOutputModels` omits
`response_format` on that chat wire; sibling models keep the translation. Unclassified backends
receive the field and return their own error instead of the proxy guessing their capability.

Non-streaming output has `object: "chat.completion"`. Streaming output uses SSE objects with
`object: "chat.completion.chunk"`, choice deltas, a terminal choice with `finish_reason`, and
`data: [DONE]`. Tool-call and usage information are translated back where the source events carry
them. On a native Chat route, the upstream may end its stream with a bare `data: [DONE]` line that has
no blank line after it. Any other incomplete event at the end of the stream is an error.

Error responses and streamed error frames on this endpoint use proxy-written messages. The proxy
classifies a provider failure into a fixed condition, such as rate limited, quota or credits
exhausted, context window exceeded, model unavailable, location not supported, or account
verification required, and returns the fixed message for that condition. Policy refusals, replay
refusals, and proxy limits have their own fixed messages. The HTTP status, `error.type`,
`error.code`, and `Retry-After` keep their meaning, so clients that branch on codes such as
`context_length_exceeded`, `insufficient_quota`, or `rate_limit_exceeded` behave as before.

If a streaming Chat request receives a complete JSON Responses result upstream, the proxy
synthesizes SSE from the converted completion. It preserves answer and reasoning content,
function tool calls (with a separate stream `index` for each call), usage, and the converted
`finish_reason`, including `tool_calls` and `length`. This fallback delivers the completed result
in chunks; it cannot provide token-by-token delivery before the upstream JSON response arrives.
It does not issue an additional inference request. An incomplete response caused by the output
token limit or content filtering retains `length` or `content_filter`, even if it includes tool
output. Other incomplete boundaries return an upstream error instead of claiming a normal finish.

Refusal text stays separate from answer text: JSON completions use nullable `message.refusal`,
and streaming chunks use `delta.refusal`. Native Chat JSON-to-SSE and SSE-to-JSON conversions
preserve that field; native streaming relay preserves the provider's refusal deltas. On translated
Responses streams, refusal parts are buffered until the terminal event and emitted once in their
original output/content order. Compatible repeated or sparse snapshots do not duplicate or erase
text. Contradictory refusal snapshots and buffer overflow produce a typed error without a successful
finish or `[DONE]`. This preserves the upstream refusal; it does not introduce a proxy policy decision.

Because the internal execution path is Responses-based, a provider adapter can impose a narrower
feature set. For example, a request feature that cannot be represented by the selected adapter is
returned as an error instead of silently changing its meaning.

## `POST /v1/embeddings`

`POST /v1/embeddings` serves an OpenAI-compatible embeddings request for one explicit `provider/model`. The provider adapter must be `openai-chat`, and the native id must be an exact entry of `embeddingModels`. A bare model id, a combo id, an unknown provider, or a model that is not listed answers `404` with `model_not_found` and is not sent upstream. Providers whose `authMode` is `oauth` or `forward` are refused. Embedding combos are out of scope, and Link ingress does not expose this route. The unauthenticated loopback socket serves it the same way it serves `POST /v1/chat/completions`.

Admission matches Chat Completions: `Authorization` bearer and `x-opencodex-api-key` are accepted, and `x-api-key` is rejected. A configured key's model scope is applied to the resolved provider and native model id. The JSON body may include `model`, `input`, `dimensions`, `encoding_format` (`float` or `base64`), and `user`. Any other field is rejected. `model` is replaced with the native id before the request is sent, and caller `Authorization`, `x-api-key`, and `x-opencodex-api-key` values are not forwarded. The provider credential is sent as `Authorization`. A destination that is private or metadata is refused unless `allowPrivateNetwork` is set, and nothing is sent. A successful upstream JSON body is returned unchanged. Any other upstream status, including a redirect, becomes one fixed error. The upstream body, status text, and `Location` are not echoed. `prompt_tokens` and `total_tokens` from the upstream `usage` object are stored on the request log as input and total tokens with output tokens of zero. Missing usage is not estimated, and the request is not retried.

Each proxy process reserves up to 32 MiB per embeddings response from a shared 128 MiB allowance. Up to four reservations can be active at once. Each lasts until the proxy finishes streaming the response or the stream is cancelled or fails. The proxy can finish writing to transport buffers before the client finishes reading. When capacity is full, the proxy returns `503` with `Retry-After: 1` before contacting the provider. The provider must return valid UTF-8 JSON.

Once a slot is reserved, the proxy has ten minutes to wait in the provider queue and read the full response, even for local providers. Shorter timeouts still apply. On expiry the proxy releases the slot and returns `502`. This deadline ends before delivery to the client.

## `POST /v1/messages` and `count_tokens`

These endpoints speak the Anthropic Messages dialect used by Claude Code and compatible clients.
Most requests are translated to Responses, routed normally, then translated back to Anthropic JSON
or Anthropic SSE.

On translated requests, refusal text in the messages of a Responses upstream arrives as `text`, and
a completed turn has `stop_reason: "refusal"`. A completed turn with a client function call has
`tool_use`. A completed turn with `end_turn: false` and no such call is an error, also when it contains
a refusal. After OpenCodex normalizes the upstream's reason, an incomplete turn has `max_tokens` for
`max_output_tokens` and `refusal` for `content_filter`. A reason it does not recognize is an error.
The request's provider credentials are masked in this refusal text.

When the upstream streams, its refusal deltas are held and sent when the turn ends in one of these
ways, after the other content. The refusal text in the final response replaces them, unless it is
missing or only the beginning of what was streamed. Text that appears only in other refusal events
is not used, and a function call counts only if the stream announced it with
`response.output_item.added`. A failed turn sends an error without the held text.

When a translated request goes to the OpenAI Responses API at `api.openai.com`, a `max_tokens` from 1 to 15 is sent as 16,
the minimum that API accepts. The answer can then have up to 16 tokens. Other values are not changed.

Native and caller-forward SSE use error-response normalization only when the first non-comment
field of a block is exactly `event:error` or `event: error`. Leading comments pass through without
consuming that slot. Data/id/retry/other-event/unknown-first blocks retain their bytes and delivery timing,
even if a later field names error; their error data is outside this normalization scope. Final
contained errors contain only the error declaration, data fields and terminator; id, retry, comment,
unknown and repeated event fields after the declaration are omitted, also when data is empty.
No possible-event prefix is delayed. Split CR/LF delimiters preserve delivery of later events and stream completion.

After an eligible declaration, one error suffix is held up to 1 MiB. Within the bound, a later
non-error rename replays the original suffix unchanged after the boundary decision; that suffix is
delayed. Otherwise the full selected SDK diagnostic determines fixed error wording and recovery.
Above the bound, even a later rename forces api_error with no code and the fixed sentence
`The provider stream reported an error.`, containing no compaction phrase. This OVERSIZE-1M
exception changes error data/recognition with HTTP status unchanged. The independent FOLD-502
exception changes native non-stream collected-error envelopes from 200 to 502; it retains their
existing payload presentation. Buffered successful passthrough bodies retain their original bytes.

On translated Messages requests, reasoning replay shares the request's translation budget.
Envelope admission includes encoding/decoding copy overhead, not just the original signature
length. Requests exceeding this budget return HTTP 413 with `translation_buffer_limit`;
signatures and opaque reasoning data are never truncated to make a request fit. Native
Anthropic passthrough retains its separate body-size contract.

Base64 and URL image sources are translated in user messages and nested tool results. File-backed
images (`source.type: "file"`) require native Anthropic passthrough; translated routes return a
fixed HTTP 400 error asking for base64 or URL input. OpenCodex does not resolve another provider's
file storage or upload the referenced image on the caller's behalf.

When replay history contains an image-bearing tool result without its adjacent call, the
Anthropic and Command Code adapters retain the image in a provenance-labeled user carrier rather
than embedding its bytes in prompt text. They do not invent a successful tool call. Results for
valid pending calls still precede these carriers, preserving the upstream pairing contract.

For Cursor external models, data-URL screenshots in the active trailing tool-result batch are
attached to the continuation request. The existing 12-image active-attachment limit applies to
the whole batch. Bounded source labels remain beside the attachments even if older history is
pruned. Native Composer/MCP handling, historical-image recall, and remote-URL omission policy
are unchanged; this does not promise every model can see every image source.

Native Anthropic passthrough is eligible only when all of these are true:

- native passthrough has not been disabled in Claude Code configuration;
- the requested model begins with `claude` or `anthropic`;
- the request carries a native Anthropic bearer or `x-api-key` credential;
- on a non-loopback listener, the request also carries valid proxy admission only in
  `x-opencodex-api-key`; and
- no configured alias or model map claims that model id for a routed target.

An eligible request is forwarded in the Anthropic dialect so native beta headers, thinking
signatures, and subscription identity remain end to end. Otherwise it takes the Responses
round-trip.

The dedicated admission header is never forwarded. Proxy admission secrets found in
`Authorization` or `x-api-key` are also removed; a separate genuine Anthropic credential is
preserved. Ambiguous comma-joined credential headers fail closed instead of being forwarded.

`POST /v1/messages/count_tokens` follows the same model resolution and passthrough decision. A
native-eligible request is forwarded to Anthropic's count endpoint. Other requests use the local
documented estimate over system content, messages, and tools and return:

```json
{ "input_tokens": 123 }
```

For OpenAI Responses routes, the local estimate counts visible thinking text but not opaque
signatures or redacted reasoning. The same rule applies to the provisional input count in
`message_start`. If the stream ends with an error before `message_delta`, the client may see
only that estimate, not a provider-reported token count.

An unresolved date-shaped Desktop ID can also be a genuine native model missing from discovery.
Messages and count-tokens return HTTP 503 with the fixed `desktop_model_mapping_unavailable` error when the available
evidence cannot resolve that ID; this does not establish that the model is invalid. Unknown legacy
hash aliases still return HTTP 400. Neither case strips the date or falls back to another route.
Known IDs, registered mappings and exact `modelMap` matches keep their existing behavior, including
recognized real native IDs. Refresh model discovery or reapply the connected hub profile before
trying again; retrying alone does not guarantee resolution.

## `GET /v1/models`

Without `format=desktop-config`, the ordinary catalog contracts are:

| Contract | Trigger | Top-level shape | Model-id behavior |
| --- | --- | --- | --- |
| Anthropic model list | `anthropic-version` header or `?flavor=anthropic`, without `client_version` | `{ "data": [...] }` with Anthropic model-info entries | Claude Code receives readable ids; Desktop can receive its profile-specific alias family |
| Codex catalog | `client_version` query parameter | `{ "models": [...] }` | Native and routed entries carry the richer Codex catalog fields, visibility, effort, WebSocket, and multi-agent metadata |
| Plain OpenAI list | Neither trigger | `{ "object": "list", "data": [...] }` | Visible native ids are bare; routed ids are aliases or `provider/model` |

### Desktop configuration snapshot

`GET /v1/models?ids=desktop&format=desktop-config` explicitly selects the Desktop snapshot,
independently of user-agent detection. The response is `{ "version": 1, "models": [...] }`
with `Cache-Control: no-store`. The connected client sends `Accept: application/json`,
`anthropic-version: 2023-06-01` and its existing data credential; no admin token or profile
upload is involved. Entries are the hub-issued Desktop configuration models, not Codex catalog rows.

Combining this format with `ids=cli` or any `client_version` returns HTTP 400. Without the
format selector, the ordinary contracts above remain unchanged. When the Messages API is off,
the snapshot is `{ "version": 1, "models": [] }`; connected Desktop apply treats this as
unavailable and does not write a replacement profile. Old hubs returning an ordinary catalog
instead of version 1 are unsupported; the client does not fall back to locally generated IDs.

If a newer discovery supersedes the request, the hub returns HTTP 503 with the error code
`desktop_snapshot_busy` and `Retry-After: 1`. Connected apply leaves the existing Desktop
profile byte-for-byte intact.

The snapshot remains a read-only model-list contract; it is not a key-rotation or profile-upload
API. Connected Desktop key migration, recovery and disconnect operate through the existing client
lifecycle. Rotation preserves model entries and selections; CLI `rotation` distinguishes
`committed` from `rolled_back`. Disconnect restores owned settings or reports a known-legacy
standard fallback, preserving user fields and later valid selections. Conflicts or incomplete
recovery prevent a completion claim. Restart Desktop to load disk changes; disconnect does not
automatically revoke the hub key. See [Claude Desktop lifecycle](/guides/claude-code/).
Thinking replay and prompt-cache work remain separate in [#3719](https://github.com/lidge-jun/opencodex/issues/3719).

## Gemini API: `/v1beta/models` and `/v1beta/interactions`

The **Gemini API** switch under the dashboard's **Gateway endpoints** controls access to these
routes. While the API is open, **Usage examples** includes a copyable `generateContent` request.
See [API surfaces](/reference/configuration/server/#api-surfaces-apisurfaces).

Gemini clients, such as the google-genai SDK with a custom base URL, the `agy` CLI or a client reading
`GOOGLE_GEMINI_BASE_URL`, can reach the configured provider routes in Google's REST shape. The proxy
normally translates generation onto its Chat Completions path, so the route behind it can be any
provider. Eligible Antigravity generation can use [native passthrough](#native-gemini-with-antigravity) when enabled.
Authenticate with a proxy API key in `x-goog-api-key` or a `?key=` query parameter; the key is removed
from the URL and headers before the request is logged or forwarded. Errors use Google's
`{ "error": { "code", "message", "status" } }` shape.

- `GET /v1beta/models` lists `models/<provider>/<model>` for the routes the key may use, and
  `GET /v1beta/models/{model}` returns one. A model includes `inputTokenLimit` and `outputTokenLimit`
  when they are known. For `inputTokenLimit`, provider input and context-window overrides take precedence,
  followed by the matching `customModels[].contextWindow` and generated model metadata.
- `:generateContent` and `:streamGenerateContent`, under `/v1beta/models/` or `/v1/models/`, translate
  `contents`, `systemInstruction`, inline images, function declarations and calls, and
  `generationConfig`. Thought signatures on `functionCall` parts are carried in both directions. With
  `alt=sse` the stream is SSE; without it the answer is one JSON array, as Google's REST API sends it.
  For streaming responses, the Chat bridge buffers up to 2 MiB of arguments per tool call and 32 MiB of pending tool data
  per turn. Exceeding either limit ends the translated stream with an error.
  Hosted Gemini tools are ignored. A `candidateCount` other than 1, non-image inline data and file parts
  are refused with 400.
- `:countTokens` returns `{ "totalTokens": n }` from a local estimate and sends nothing upstream.
  `:embedContent` and `:batchEmbedContents` answer 501.
- `POST /v1beta/interactions`, or `POST /v1/interactions`, creates an interaction from `input` (text,
  base64 images, or steps including `function_call` and `function_result`), `system_instruction`,
  `function` tools, `generation_config` and a text `response_format`. A stream uses the Interactions
  events `interaction.created`, `step.start`, `step.delta`, `step.stop` and `interaction.completed`. A
  turn that ends in function calls has status `requires_action`. Fields the proxy cannot honor are
  refused with 400: `agent`, `background: true`, `webhook_config`, `environment`, `agent_config`,
  `safety_settings`, hosted tools, input content other than text and images, and non-text output.
  The routed provider applies its own safety policy.
- `previous_interaction_id` continues a stored interaction. The proxy keeps interactions in memory only,
  for at most 24 hours after the last write, and only the key that created one can read, continue or
  delete it; a keyless loopback caller shares one owner. Retention is best effort: each key keeps at most
  200 interactions and 16 MiB, the proxy keeps at most 1,000 and 64 MiB in total, and the proxy's memory
  budget can remove interactions earlier. Keys make room only by removing their own oldest interactions.
  A keyless loopback write can remove only stored turns on the path back from its `previous_interaction_id`,
  including that interaction itself. IDs unique to sibling branches and IDs from other conversations stay available.
  If the eligible turns cannot make room within the owner and global limits, the proxy returns the answer without storing
  the new interaction and keeps every unexpired entry. This applies to both keyed and keyless writes.
  The proxy also skips interactions larger than 8 MiB or the configured inbound body limit, whichever is smaller.
  A buffered answer reports whether it was kept in `x-opencodex-interaction-stored: true|false`. A restart forgets them all, and a missing
  or expired id answers 404, so a client should keep its history to resend it. A request with
  `store: false` is not kept. `GET /v1beta/interactions/{id}` returns a stored interaction, `DELETE`
  removes it, and `POST /v1beta/interactions/{id}/cancel` answers 400 because nothing runs in the
  background. Both Interactions aliases return `Cache-Control: no-store`.

## `POST /v1/live` and Realtime sideband

### External API keys

External clients use an OpenCodex key in any supported audio credential header,
or the browser subprotocol pair described above. Standalone
`WS /v1/live?model=gpt-live-1.1-codex` uses the Frameless protocol. An omitted model
defaults to that identifier, Codex's current GPT-Live model; `gpt-live-1` and
`gpt-live-1.1` are proxy aliases for `gpt-live-1-codex` and `gpt-live-1.1-codex`, and
the same aliases apply to a call-create session. A key scoped to a live model is judged
on the resolved name, and such a key must name its model: a session without one,
`/v1/realtime/calls` without a session and a Realtime socket without `model=` are refused for it. When `POST /v1/live` carries no session, OpenCodex writes one
with that default model and the destination's default voice: `cove` for a ChatGPT
account and `marin` for an OpenAI API key. A session you send keeps its own fields; only a model alias in it is resolved.
This is not a claim that every public OpenAI Realtime SDK or API key supports GPT-Live.

For a new standalone connection, send the source-compatible initialization below
after socket open and wait for `session.started` with a nonempty `session.id`.
An updated-session event with the same shape is also accepted by the native client.

```json
{"type":"session.update","session":{"instructions":"","audio":{"output":{"voice":"cove"}},"delegation":{"type":"client"}}}
```

Frameless uses `input_audio.append` and `output_audio.delta`, unlike dictation's
`audio.append`. A connection-only check needs no microphone or audio frames; send
`{"type":"session.close"}` and close the socket after readiness. Delegation
events are work requests, not readiness signals, and the external client owns
their execution and responses.

For WebRTC, post an SDP offer to `/v1/live` as multipart `sdp` and optional JSON
`session`, JSON `{sdp, session?}`, or raw `application/sdp`. The response contains
the answer and a proxy-relative `Location` with an opaque `rtc_ocx_` call ID. Join
that location using the same proxy key. The proxy resolves the creating provider
and physical account even if Pool selection changes. Unknown, expired or
other-key aliases fail before an upstream connection. Client key rotation
preserves ownership by key ID; replacement of a keyed upstream credential
requires a new call. Existing-call sidebands do not need another session update.

Call bindings last 30 minutes, are bounded to 1024 entries per server, and end on
server restart. Socket lifetimes are bounded independently; media travels
directly over WebRTC and is not proxied. The proxy never executes delegation
requests. OpenAI account availability is established by the actual upstream
response, not by the presence of a model name in the dashboard.

### GPT-Live sessions

OpenCodex also relays OpenAI's public GPT-Live session API for external keys, through
an enabled OpenAI API-key provider only. A ChatGPT account is never used for it, and a
request without that provider receives 400.

- `POST /v1/live/sessions` takes JSON `{ "session": { "model": ... }, "transport": { "type": "webrtc", "sdp": ... } }`
  (at most 1 MiB) and answers like the API, `201 { "session": { "id" }, "transport": { "type", "sdp" } }`.
  `session.model` is required, and a key scoped to models is judged on it. SIP transport is refused.
- The returned `session.id` is an OpenCodex alias bound to the creating key. Only that key can open
  `WS /v1/live/sessions/{id}/attach`, which reaches the session's server-side control connection.
- `WS /v1/live/sessions` opens a session whose model arrives later in `session.start`, so a key
  restricted to a model list cannot open it.

`OpenAI-Safety-Identifier` is forwarded when the client sends it. OpenCodex does not carry the
WebRTC media; the client connects to OpenAI with the returned SDP answer.

### Native Codex compatibility

Native API-key-mode callers on the trusted local listener may use the exact
credential configured for the canonical OpenAI API tier. Other presented bearer
values require a registered proxy key or an explicit, matching ChatGPT
token/account pair; an arbitrary key prefix is not proof of native credentials.
Credential-free trusted-local native calls retain their existing behavior.

`POST /v1/live` accepts the ChatGPT/Codex App Frameless call-creation surface.
`POST /v1/realtime/calls` accepts the OpenAI Realtime call-creation surface. opencodex selects an
eligible OpenAI-family route, normalizes the call-creation request for the upstream authentication
mode, and relays the bounded response.

After call creation, clients may join a sideband WebSocket using any supported inbound form:

- `/v1/live/{callId}`
- `/v1/realtime/calls/{callId}`
- `/v1/realtime?call_id={callId}`

The proxy normalizes the upstream join URL and then transparently relays text and binary frames in
both directions. Client protocol headers are preserved while upstream authentication remains
proxy-owned.

Call creation and the sideband join must run under the same OpenAI account, or the join is refused
upstream (`404`). Both legs carry Codex's `session-id` and `thread-id` headers; in Pool mode the
account choice is bound to that pair (process-local), so a join that reaches the proxy reuses the
account that created the call, while Direct mode forwards the caller's current bearer on both legs.
The relayed client headers are exactly `openai-alpha`, `x-session-id`, `session-id`, `thread-id`,
`originator`, `x-oai-attestation`, `x-codex-turn-metadata`, and `voice-session-id` (the client voice
session id, separate from the realtime `x-session-id`)
(`LIVE_CLIENT_PROTOCOL_HEADERS` in `src/server/live.ts`); each is relayed only when the caller
sent it, and none is invented.
`Authorization` and the ChatGPT account id are proxy-owned on ChatGPT-backed routes (Pool replaces
them with the stored account, Direct forwards the validated caller bearer) and an API-key provider
gets its own bearer. Codex only sends the join to the proxy when `experimental_realtime_ws_base_url`
points at it; `ocx start` injects that key next to `openai_base_url` (see
[Codex integration](/guides/codex-integration/)).

## Checkpoint replay on routed providers

On routed providers, OpenCodex labels text-only user requests before the latest readable checkpoint (portable `ocx1:`/`ocx2:` or plaintext) as historical context in the model prompt. It applies the same label to external tasks replayed in standalone `function_call_output` items before that checkpoint. This helps distinguish completed requests from unfinished work. The original text or content blocks remain available alongside the checkpoint. Paired outputs replay as tool results. User input after the checkpoint remains current, including newly delivered tasks, pauses, cancellations and replacement requests. Checkpoint or tool prose grants no new authorization, and pending permissions still apply. This prompt framing does not restore external task envelopes omitted by the client or guarantee a model's task selection.

History labels use short boundaries, with one retained item carrying the full checkpoint guidance rather than repeating it around every request. This reduces gateway-added context that a client's local post-compaction token estimate cannot see; it does not change the client's compaction budget or guarantee that every compaction loop is resolved.

## `POST /v1/responses/compact`

Compaction returns replacement history for clients that need to shorten a long Responses
conversation.

| Route type | Behavior |
| --- | --- |
| Canonical ChatGPT or official OpenAI route | Tries the native `/responses/compact` endpoint with the resolved account and model authentication; HTTP 404 falls back to a regular Responses compaction turn |
| Explicitly opted-in custom `openai-responses` gateway | `supportsNativeCompactEndpoint: true` tries the native v1 endpoint for key/local/forward auth using the provider's normal Responses transport; HTTP 404 uses portable fallback; OAuth retains routed compaction and credential resolution |
| Other routed model | Runs an internal, non-streaming, no-tools compaction turn with a `compaction_trigger`; requires exactly one synthetic `compaction` item whose `encrypted_content` is an `ocx1:` envelope; decodes that summary into v1 replacement history |

The custom v1 endpoint capability is independent of v2 `supportsNativeCompactionTrigger`
and of `decodesNativeCompactionBlobs` for replay. None grants canonical OpenAI identity or
caller credential forwarding. Cross-provider overrides remain portable; v2 success alone
does not establish support for `/responses/compact`. See [provider configuration](/reference/configuration/providers/).

Malformed OpenCodex-owned retained-compaction input (`ocx2:`) on a compact
request returns HTTP 400 with `error.type: "invalid_request_error"` before
routing, account selection, credential refresh, or upstream dispatch. This
caller validation error does not trigger upstream retries or record a failure
against a pooled Codex account.
A well-formed envelope from a newer OpenCodex version is not malformed. OpenCodex
cannot read its summary, so it handles the item like native encrypted state from
a provider.

If the native compact endpoint returns HTTP 404, OpenCodex retries compaction through a regular
Responses turn with the same model selector and session headers. Canonical ChatGPT fallback
turns use upstream SSE; the compact caller still receives JSON. A completed native opaque
compaction item is preserved, while an `ocx1:` summary is decoded into replacement user history.
Failed or incomplete fallback turns return an error instead of replacement history. Other
native compact statuses retain their existing handling.

Codex names a bare OpenAI-family model (for example `gpt-5.6-sol`) for its compaction turns
regardless of which provider the operator routes ordinary turns to. Ordinary requests reserve
such ids for the canonical `openai` provider. On the compaction surface only — `POST
/v1/responses/compact` and a `POST /v1/responses` turn carrying a `compaction_trigger` — a bare
native model with no enabled canonical `openai` provider falls back to the configured
`defaultProvider` as the summarizer instead of returning 404. The fallback applies only when the
default provider is enabled and is not itself an OpenAI-family entry; account-qualified selectors
such as `side/gpt-5.6-sol` still fail closed. The proxy logs one notice per provider when this
fallback engages. Configurations with an enabled canonical `openai` provider are unchanged.

Inbound bodies on both `/v1/responses` and `/v1/responses/compact` retain the shared 256 MiB
wire/decompression admission limit. Application-level size rejection returns HTTP 413 with
`type` and `code` both `invalid_request_error`. Its message includes a bounded diagnostic suffix,
for example:

```text
Decompressed request body exceeds 268435456 bytes [measurement=decoded_lower_bound; bytes=268435457]
```

| Measurement | Meaning of `bytes` |
| --- | --- |
| `declared_wire` | Numeric `Content-Length` declared by the sender; rejected before reading, not a measured decoded size |
| `observed_wire_lower_bound` | Wire bytes encountered when reading stopped; the complete body may be larger |
| `decoded_exact` | Exact size of the buffer supplied to the identity decoder or returned by a decoder |
| `decoded_lower_bound` | Admission limit plus one after inflation aborts; a lower bound, never the exact decoded size |

The suffix contains only a fixed category and a finite numeric byte value. Rejected bodies are
not read or inflated further, parsed for item counts, or retained for diagnostics. Legacy errors
without measurement provenance retain the limit-only message. Bun's listener can reject an
oversized wire body before application diagnostics run, so not every 413 carries this suffix.
A lower-bound diagnostic cannot establish the complete compact payload size. The admission
limit and retry behavior are unchanged.

Native compact responses are buffered with a separate 32 MiB maximum, including responses whose declared
`Content-Length` already exceeds the limit. The compact-specific failures include:

| Status | Type or code | Meaning |
| --- | --- | --- |
| 400 | `invalid_request_error` | Invalid JSON/body shape or missing model |
| 404 | `invalid_request_error` | The requested model cannot be routed |
| 499 | `client_cancelled` | The client cancelled while forwarding or buffering |
| 502 | `compact_response_too_large` | Native compact output exceeded 32 MiB |
| 502 | `upstream_error` | Connection, read, or synthetic compaction turn failure |
| 502 | `invalid_response_error` | The synthetic turn did not produce exactly one valid, non-empty `ocx1:` compaction item |

## Authentication matrix

On a loopback-only bind, data-plane admission does not require a configured key. On a remote bind,
use the matrix below. “Dedicated” means `X-OpenCodex-API-Key`; the other columns mean
`Authorization: Bearer ...` and `x-api-key`.

| Surface | Dedicated | Bearer | `x-api-key` |
| --- | --- | --- | --- |
| `/v1/responses` HTTP and WebSocket | Accepted | Accepted | Rejected |
| `/v1/responses/compact` | Accepted | Accepted | Rejected |
| `/v1/chat/completions` | Accepted | Accepted | Rejected |
| `/v1/messages` and `/v1/messages/count_tokens` | Accepted | Accepted | Accepted |
| `/v1/models` | Accepted | Accepted | Accepted |
| `/v1/live`, `/v1/realtime/calls`, and sideband joins | Accepted | Accepted | Accepted |

Responses-family and Chat requests accept a proxy key in the dedicated header or Bearer field. On native routes, the selected stored Codex credential replaces the admission bearer; on other routes it is removed. It is never an upstream credential. Use the dedicated header when also supplying a separate provider bearer.

A keyless, non-OAuth Cursor route may use that separate caller bearer, but never a proxy secret or automatic ChatGPT-main enrichment. Combo/policy selection and actual shadow/thread-spawn rewrites do not transfer raw caller credentials to new targets. Canonical OpenAI routing can restore the caller’s single non-proxy bearer after an internal route change only when its JWT carries a ChatGPT account claim and any explicit account header matches that claim. Forwarding caller authentication to optional OpenAI sidecars requires a single JWT and a matching explicit `chatgpt-account-id`. Opaque bearers are not restored across route changes, even with an explicit account header. Otherwise, the final target needs its own configured, OAuth, or stored credential; otherwise it fails locally. A thread-spawn marker alone does not strip credentials.

Chat's optional stored-main enrichment for a keyless Cursor request is deferred until an OpenAI helper is actually planned and a canonical Direct candidate is available. An unrelated Cursor request does not acquire a native-main claim through this enrichment, so it does not delay profile switching. Helper credentials still obey startup and switch fences and remain separate from the Cursor bearer. Pool and account-qualified helpers retain their existing account selection.

Claude replay retains main auth only as a turn-claimed in-memory snapshot and reconstructs it only for a final canonical ChatGPT route.

:::caution
Data-plane keys are not management credentials. The management API uses a separate admin secret;
see [Management API](/reference/management-api/). Never reuse one secret for both planes.
:::

## Common error vocabulary

Errors use the client dialect's envelope where needed, but these status/code meanings are stable:

| Status | Type or code | Meaning |
| --- | --- | --- |
| 401 | `authentication_error` | A required proxy admission credential is missing or invalid |
| 403 | `origin_rejected` | A Responses/OpenAI data-plane request or WebSocket upgrade came from a disallowed origin |
| 503 | `combo_unavailable` | Every target in the selected combo is unavailable, in cooldown, disabled, or otherwise ineligible. `error.combo` carries the cause class and target counts; see [Why do I get `combo_unavailable`?](/guides/combos/#why-do-i-get-combo_unavailable) |
| 400 | `unreadable_encrypted_agent_task` | An encrypted v2 worker task has no eligible canonical ChatGPT target or direct key-auth Responses target explicitly trusted with `allowEncryptedV2AgentTasks: true` that can consume it |
| 426 | `upgrade_required` | The Responses WebSocket transport is disabled or the upgrade failed; use HTTP |

Anthropic-origin failures are rendered in Anthropic's error envelope, so the origin rejection is a
403 `permission_error` on that dialect rather than the OpenAI-style `origin_rejected` body.

## Encrypted-content hygiene

The proxy treats genuine backend ciphertext as opaque. Structurally valid ciphertext is preserved
byte for byte: opencodex does not decrypt it, translate its contents, or re-encrypt it for another
provider.

Some agent hooks have historically placed plaintext control text in an `encrypted_content` slot.
For compatibility, the proxy separates that plaintext into text parts while retaining any
structurally valid Fernet runs unchanged. If an `agent_message` loses all encrypted parts during
that repair, it becomes a normal user message. If a current v2 task remains genuinely encrypted
but the selected routed target cannot read native ChatGPT ciphertext, opencodex fails with
`unreadable_encrypted_agent_task` instead of sending unreadable bytes to that provider. See
[Sub-agent Surface](/guides/sub-agent-surface/) for the client behavior around worker tasks.

History is handled too, and differently, because losing a replayed message should not end a
conversation. A replayed `agent_message` that mixes readable text with backend ciphertext cannot
be lowered to a public message, so a routed Responses destination would otherwise receive the
ciphertext along with an item type only the ChatGPT backend declares. Before dispatch, opencodex
replaces that ciphertext with `[encrypted content omitted]` — the same marker it already
substitutes after an upstream decrypt failure — which leaves the item lowerable and the readable
text intact. The provider never sees the ciphertext or the private item, and the conversation
continues. Combo targets are repaired individually, since each receives its own copy of the
request. The canonical ChatGPT Codex backend is exempt because it is the destination that minted
and can read those bytes; a `forward` provider pointed at any other origin is not exempt.
Explicitly trusted `allowEncryptedV2AgentTasks` routes and translated Chat or Anthropic wires are
unaffected, as are other item types such as reasoning and tool-output blobs, which keep their
existing decrypt-failure recovery.

### Switching providers in an existing conversation

A replayed reasoning item carries `encrypted_content` that only the provider and credential that
produced it can read. When opencodex knows the conversation was last served by a different
provider, it removes that blob before sending and keeps the item's summary. If that provider also
used a different endpoint or credential, the item's `rs_…` id is removed too, because it names an
item the new destination cannot look up. When it cannot know,
for example after a proxy restart, the new destination rejects the blob instead: OpenAI and Azure
OpenAI answer `400 invalid_encrypted_content`. opencodex then resends the request once without the
previous provider's reasoning state. The blob goes, and so does the reasoning item's `rs_…` id,
because that id names an item the previous provider stored and the new destination would answer
`Item with id 'rs_…' not found`.

This recovery applies to every adapter that speaks the Responses wire, so `openai-responses` and
`azure-openai` behave the same way. After a successful recovery, later turns of that conversation
on the same destination drop the foreign state before the first send for the next five minutes,
without another rejected round trip. The resend counts against the request's normal send budget.
An ordinary 400 and a 429 are never retried this way, and neither is a 5xx, with one narrow
exception: a 502 whose body is the exact encrypted tool-output decrypt rejection, sent for a request
that carries encrypted tool output, gets the same single resend. A second rejection reaches the
client unchanged. If that happens, start a new conversation on the destination provider.

### Malformed tool-call history

Routed requests tolerate malformed serialized function arguments as an empty object.
Two bounded history repairs preserve usable arguments: a missing JSON object prefix,
and MiMo's trailing `</function></tool_call>` envelope with a missing closing quote or brace.
A repair must decode to a JSON object. Valid JSON values containing those tags are preserved.

## Native Gemini with Antigravity

Enable the canonical `google-antigravity` provider, sign in with `ocx login google-antigravity`,
then open the Google Antigravity **Accounts** tab and turn on **Native Gemini passthrough**.
The dashboard and JSON config use the same setting:

```json
{
  "protocols": {
    "rollout": {
      "geminiNativeAntigravity": true
    }
  }
}
```

The default is off. Use the usual Gemini-compatible API at `/v1beta` with
`x-goog-api-key` or `?key=` for an OpenCodex admission key. An eligible selector such as
`google-antigravity/gemini-3.8-flash` uses the native leg for `generateContent` and
`streamGenerateContent`. The proxy chooses the Cloud Code Assist model from the resolved
route. With OAuth account failover enabled, it can choose another usable account according
to that account's discovered models and the configured strategy. If the selected account
is known to lack the model and no replacement is allowed, the proxy returns 403. The token
and project always come from the same account. Other providers and `/v1` requests use the
Chat bridge.

Native generation uses the Antigravity provider's [outbound proxy settings](/reference/configuration/providers/#what-the-route-covers).
OAuth token exchange and refresh use the process-wide route.

The proxy preserves successful request and response JSON source, including unknown fields,
large integers, function arguments, and thought signatures. Streaming uses SSE with
`alt=sse` or a streamed JSON array otherwise. `GET /v1beta/models` and model lookup include
eligible, live-discovered Gemini models from the Antigravity discovery cache alongside configured
models. Refresh the Antigravity model list in OpenCodex to populate the cache. Native wire aliases
are available when the exact selector routes to that Antigravity model and the admission key
allows it. Requests sent through the native path show **Gemini → Gemini · Native** in the
dashboard's request logs. When a completed response reports token counts, the log displays
them and computes the end-to-end output rate. For models with a matched official rate, the
`~$` column estimates the equivalent Gemini API cost from reported input, output and cache-hit
tokens. The amount is an API price reference for Antigravity OAuth sessions.
The log details show the selected provider and model and the router's selection reason.
The upstream attempts table shows each send's status, opaque account label and recovery reason.
If an upstream 401 triggers a successful credential refresh and replay, the refusal and replay appear
as separate attempts. When only some attempts have an estimate, the log shows the known cost subtotal
and the number of attempts that could not be priced.
The log details also show the named reasoning tier or explicit thinking control and the first
visible output time for a stream. Decode throughput is estimated from the observed output
window when it includes the reported reasoning output.

If an upstream payload contains bound account credentials, the proxy returns a generic
Gemini error. A valid upstream `[DONE]` or a Gemini error ends stream delivery.

Send identity-encoded JSON. Request and buffered response bodies and SSE events have a
16 MiB cap. A lower `maxInboundBodyBytes` also applies to requests. Upload inactivity has
its own timeout. The first send and up to one 401 recovery on the same account count
against workflow physical-send ceilings. For root, identity, and pool token budgets, each
send reserves estimated input and the requested `maxOutputTokens` for each candidate.
An insufficient budget returns 429 with `workflow_spend_exhausted`. Completed requests
settle against Gemini's reported input and output counts. A send without final usage retains
its reservation amount as unresolved spend.
