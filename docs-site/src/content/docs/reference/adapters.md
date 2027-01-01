---
title: Adapters
description: The provider adapters — what each targets, how it builds requests, and its quirks.
---

An **adapter** translates between opencodex's internal request/response model and one provider wire format. Every adapter implements `ProviderAdapter`. The following excerpt is abbreviated; the complete, authoritative interface is in `src/adapters/base.ts`:

```ts
interface ProviderAdapter {
  name: string;
  buildRequest(parsed: OcxParsedRequest, incoming: IncomingMeta): AdapterRequest | Promise<AdapterRequest>;
  fetchResponse?(request: AdapterRequest, ctx?: AdapterFetchContext): Promise<Response>;
  parseStream(response: Response, budget: TranslatorBudget): AsyncGenerator<AdapterEvent>;
  parseResponse?(response: Response, budget: TranslatorBudget): Promise<AdapterEvent[]>;
  runTurn?(parsed: OcxParsedRequest, incoming: IncomingMeta, emit: (event: AdapterEvent) => void): Promise<void>;
}
```

`buildRequest` lowers an `OcxParsedRequest` into an upstream HTTP request; `parseStream` /
`parseResponse` lift the provider's reply back into internal `AdapterEvent`s. `fetchResponse` lets an
adapter own retries/timeouts, while `runTurn` supports transports that cannot be represented as one
HTTP fetch followed by one response stream. [`bridge.ts`](/reference/architecture/#the-bridge)
then turns the events into Responses SSE.

## Shared tool argument repair

The bridge repairs integral floats in integer fields and safe bare integers in string-only
fields against the tool's schema. Unsafe integers, overflowing numbers and unrepaired non-integral
decimals retain their exact tokens while safe siblings are still repaired. Nested arrays and duplicate keys retain every
unsafe token, so repairing a timeout cannot silently change an unrelated identifier.

## External task input on translated Responses routes

Codex task coordination can deliver input as `function_call_output` with nonblank
`id`, `name` and `namespace` fields and no `call_id` property. OpenCodex maps this
complete envelope to a user message before adapter translation. Its output must be
nonblank text or a fully supported array of text and `input_image` URL parts. Text
and image order are preserved; image detail `original` maps to `high`.

Empty content, malformed or opaque parts, file-id-only images and partial envelopes
remain invalid. Ordinary function/custom tool results still require a nonempty
`call_id`. The envelope metadata identifies a compatibility shape and grants no
additional permissions. Native passthrough and routed (portable) compaction apply the same user-turn mapping to their raw bodies; the direct native `/responses/compact` forward keeps its existing raw-body rules.

## Video input on translated routes

A video reaches a model only on a wire with a published video carrier. Clients send it as the
Responses part `{"type": "input_video", "video_url": "…"}` or the Chat Completions part
`{"type": "video_url", "video_url": {"url": "…"}}`; `url` is a base64 `data:` URL or a URL
the upstream fetches itself.

An inline video must be exactly `data:<type>/<subtype>[;<attribute>=<value>]...;base64,<payload>`,
where the payload is standard base64 with a length that is a multiple of four, at most two `=`
only at the end, and no URL escapes, whitespace or URL-safe characters. Every other spelling is
refused. One decoder applies this for input admission, the refusal check, both Chat conversions
and the Gemini and Chat builders, which send its canonical base64, so no two of them can disagree
about a clip.

| Route | Carried as |
| --- | --- |
| `google` | `inline_data`, or `file_data` for YouTube and Gemini Files API URLs (see [`google`](#google)) |
| `openai-chat`, for a model whose input modalities include `video` | the Chat `video_url` part, in user messages |
| Responses passthrough (`openai-responses`, Azure) | the original `input_video` part, unchanged |
| every other route | refused |

The Chat `video_url` part is model-specific: OpenRouter, Qwen on DashScope's OpenAI-compatible
API and Kimi document it, but most Chat models have no video input. The translated Chat adapter
therefore sends it only when the routed model declares video through
`modelCapabilities.<id>.inputModalities`, `modelInputModalities` or the provider-wide
`inputModalities`. The Moonshot preset declares it for `kimi-k3` and `kimi-k3.1-pro`. xAI's
Grok chat models do not accept video input as of 2026-11-25 (xAI documents text and image input
for `grok-4.6` and `grok-4.7`), so a video sent to Grok is refused.

A refused video returns HTTP 400 with code `unsupported_input_modality` before anything is sent,
so a combo moves on to a member that can read it.
Previously the translated Chat, Anthropic and Cursor routes replaced the clip with a text marker,
Gemini flattened an unfetchable URL into one, and the request went upstream anyway. A video
outside user content (system, assistant or tool output) has no converter on any translated route
and is refused too, as is a video in a developer message on the Chat route. An inline video larger
than 50 MiB decoded is refused on every translated route; send the provider's file URL instead.
Responses passthrough and native Chat forward the original body and leave size and support to
the upstream. A Chat request that is translated is checked for both cases (a `video_url` outside
user content, or over the cap) before its conversion builds anything, and answers the same HTTP
400 `unsupported_input_modality`. Input
admission charges inline video by size at about 1,250 bytes per token (a clip in any other
form is charged its largest possible size, since Responses passthrough still forwards it) and a fetched URL as one
minute (6,000 tokens). The refusal names neither the URL nor the bytes.

## Codex (App Server) input

The `codex-app-server` provider sends images and audio in user messages to the installed Codex CLI
as native turn input.

| Input | Accepted | Limit |
| --- | --- | --- |
| Images | inline base64 PNG, JPEG, WebP and GIF | 3 MiB each, 16 per turn |
| Audio | inline base64 WAV and MP3 | 4 MiB each |
| All attachments in one turn | | 5 MiB |

Sizes are decoded bytes. An image `detail` of `low` is not supported by the CLI, so the image is sent
at the default detail. A JSON schema response format, a `fast`, `flex`, `default` or `priority`
service tier, and hidden reasoning summaries are forwarded for the turn.

These requests return HTTP 400 before the CLI starts:

- `unsupported_input_modality` for remote or file-backed images, attachments outside user messages or Codex function results,
  documents, video, local file paths, and requests over a size limit.
- `unsupported_capability` for tools without a resumable caller identity or for unsupported declarations
  such as hosted tools. Compaction and `tool_choice: "none"` omit tools.

For a request with attachments, OpenCodex then reads the model list of the installed CLI. A listed
model must declare the attachment's type. A model that is not in the list can receive images, and audio
is refused. Update the Codex CLI if it is too old for an attachment or option and rejects the turn.
OpenCodex does not resend the turn without the attachment.

These later refusals are also 400 errors. A streaming request receives them as the HTTP status until the
CLI accepts the turn, for at most 30 seconds. After that the response has started, and the error arrives
in the stream.

### Client functions

Use plain function tools with automatic tool choice. The installed CLI must confirm
`isolatedDynamicTools` or the request fails with `unsupported_capability`. Function names can use
up to 128 letters, digits, underscores or hyphens. Built-in names and names starting with `mcp`
are reserved. OpenCodex forwards the calls to your client for execution.

For HTTP, follow [session reuse over HTTP](#session-reuse-over-http). Omit `previous_response_id`,
`conversation` and `stream_id`. For WebSocket requests, stay on the same connection and thread.
Keep the same manually selected profile, model, instructions and tool definitions.

Return every call ID in the batch exactly once within 150 seconds. Responses clients send
`function_call_output` with text or inline `input_image` data URLs under the image limits above.
If the model lacks image support, OpenCodex returns HTTP 400 `unsupported_input_modality`.
You can still return the batch with text results before the original deadline.

Send new instructions in a separate turn after the tool exchange finishes. Mixing new messages
with pending results returns HTTP 400 and leaves the batch available for a corrected request.
Once a result has been accepted, the next user message can follow it directly in the history.
Replayed function images count toward the attachment limits on a new turn.
If another batch arrives, return its results in the next request. A partial or mismatched batch
leaves the original calls pending until expiry. Disconnecting during delivery or resume, revoking
the key or closing the WebSocket ends the turn.

## Checkpoint continuation after routed compaction

On third-party Responses routes that support native compaction triggers, OpenCodeX keeps
code-mode tool guidance consistent between ordinary and compaction requests. The upstream
can then reuse an otherwise unchanged prompt prefix according to its cache policy.

A routed model replays an OpenCodeX `ocx1:` checkpoint as plain user text next to the retained earlier requests. When a request carries such a decoded checkpoint, OpenCodeX adds a short note to the system instructions (translated routes) or `instructions` (Responses passthrough). The note frames completed requests as history and permits continuation only of unfinished work already authorized and still within that scope, without asking for the same authorization again while it applies. Existing permission and confirmation gates remain in force: pending decisions or required permissions must be resolved before dependent actions. Checkpoints and delegations, including those from another thread, grant no authority or expanded scope. Later user messages take priority, including a pause, cancellation, replacement, or scope change. When a routed summary follows a decoded checkpoint, Anthropic Messages and OpenAI Chat repeat the note to preserve the prompt prefix. The last instruction asks for a summary only. Opaque native blobs and requests without a checkpoint receive no note.

## `openai-chat`

**Targets:** OpenAI **Chat Completions** (`POST {baseUrl}/chat/completions`; a trailing `/chat/completions` or `/` on `baseUrl` is stripped first) and every compatible
provider — xAI, Kimi, DeepSeek, GLM, Groq, OpenRouter, Ollama (local), and more.
**Auth:** `key` (Bearer).

For xAI, the resolved upstream adapter can be `openai-chat` or `openai-responses`,
depending on model defaults and explicit `modelAdapters` overrides. Both support
public xAI API-key authentication and Grok CLI OAuth. The usage log's
[`attempts[].credentialSource`](/reference/management-api/) follows that resolved
transport; it does not infer subscription attribution from the inbound protocol.

- Routed Codex compaction keeps the ordinary tool catalog and paired tool history so the
  provider can reuse the prompt prefix if its cache policy allows. When the request includes
  tools, OpenCodeX sends `tool_choice: "none"` and rejects a summary that attempts a tool call.
  Vision models receive the original image history on the first attempt. After a size refusal,
  OpenCodeX can retry with text notes in place of user or tool-result images that precede a
  nonempty assistant `final_answer`. Pending images stay in the vision request. If no images
  qualify, OpenCodeX skips this retry. Text-only routes use notes for eligible images from
  the first attempt.
- Converts internal messages to OpenAI roles; maps tools to `{type:"function", function:{…}}` and
  `tool_choice` (`auto`/`none`/`required` or a named function).
- **Tool-result images** ride in a follow-up user vision message (`image_url` parts) released once
  the tool round closes, since `role:"tool"` content is text-only; the `[image]` marker stays in the
  tool message as the anchor.
- **Rewrites Codex's GPT-5 identity prompt** to a model-agnostic intro so routed models don't claim to
  be OpenAI.
- For translated `Qwen3.8-27B` requests (including gateway-namespaced ids such as
  `openai/Qwen3.8-27B`), Flash-Next requests (`flash-next` or `Qwen3.8-Flash-Next`, also with
  gateway namespaces), and `OrcaSAQ-2-Cyber-27B` GGUF requests, a text-only developer reminder
  after the leading system message stays in its conversation slot but is sent as `user`.
  The Orca exception requires `GGUF` in the final model segment before any optional colon
  quant tag; non-GGUF Orca variants keep their configured developer-role behavior.
  These pinned chat templates — for example
  [Qwen3.8-27B's](https://huggingface.co/Qwen/Qwen3.8-27B/blob/1d4bf0f2ff6012fd82039f2fa52739d0dd7c60c0/chat_template.jinja) —
  reject later `system` messages and do not accept `developer`, while later `user` messages
  are valid. This preserves order but cannot preserve developer-role precedence. Other models
  keep their configured developer-role behavior; native Chat passthrough is unchanged.
- On `qwen3.8-flash-sfnx-arena`, a pending command in Codex Code Mode gets a reminder
  to poll it with `tools.write_stdin` inside `exec`. The adapter accepts a command receipt
  or a single running session reported by Desktop. XML returned as assistant text stays text.
- **Clamps `reasoning_effort`** to the model's advertised subset when an exact tier is unavailable;
  `xhigh` and `max` remain distinct labels unless a provider explicitly configures an alias. The
  adapter **omits it entirely** for ids in `provider.noReasoningModels`.
- Streams `delta.content` (text), `delta.reasoning_content` (thinking), and `delta.tool_calls[]`;
  collects `usage`. Providers listed in `reasoningDetailsModels` (MiniMax M-series) instead read
  structured `delta.reasoning_details` segments, whose `text` arrives as cumulative snapshots and
  is prefix-diffed, and replay preserved reasoning as a `reasoning_details` array.
- For `api.mistral.ai`, both response paths also accept typed `text` and `thinking`
  arrays. Text keeps its bytes and order; thinking stays separate from the answer.
  Adjacent text blocks share inline-tag parsing; typed thinking resets it.
  Unsupported or malformed array blocks return an upstream error. Other hosts
  keep their existing behavior. This does not add Mistral signature replay.
- Canonical key-auth Mistral Chat (`https://api.mistral.ai/v1`) maps `max_completion_tokens` to
  `max_tokens` while keeping an explicit non-null `max_tokens`, and drops `user`, `store`, `thinking`,
  `include_reasoning`, `reasoning` and `top_k`. It also drops `reasoning_content` from every message in the
  history, which reasoning-capable Chat clients replay and Mistral rejects with HTTP 422, and no
  reasoning replay restores it on that destination. Its preset folds developer messages to system by
  default; an explicit `foldDeveloperRoleToSystem: false` overrides this. Native Chat also follows
  the configured model effort ladder: an unsupported `medium` becomes `low` for the bundled
  DeepSeek/GLM ladders. Mistral Large 4 keeps its supported `medium` rung.
- On that canonical destination, native Chat responses normalize typed arrays in both SSE deltas
  and JSON messages: text becomes string `content`, thinking becomes `reasoning_content`.
  OpenAI-compatible clients receive strings rather than rendering array objects as `[object Object]`.
- Schema-validation 4xx errors retain a bounded list of recognized field names and error types in
  Logs failure details. Upstream messages, submitted values and unknown location keys are omitted;
  the client-facing error message policy is unchanged.
- Suppresses bare `<tool_call>` text when it duplicates a structured call, and collapses two
  immediately adjacent identical blocks when exactly one structured call agrees with their function
  and input. A doubled `input` is reduced to one copy, joined either directly or by one newline,
  and only when the arguments object holds no key besides `input`. Trailing whitespace after the
  pair is suppressed; mismatched or example markup remains visible.
- ClinePass uses the live-verified gateway format `reasoning: { enabled: true, effort }` (or
  `{ enabled: false }` when reasoning is disabled); its public API docs do not currently specify
  this request shape. The adapter preserves requested `low`, `medium`, `high`, `xhigh`, and `max`
  tiers, accepts reasoning deltas from either `delta.reasoning_content` or `delta.reasoning`, requests
  streamed usage with `stream_options.include_usage`, and reads usage from non-stream response envelopes.

Streaming tool calls retain their identity when a provider first sends an ID,
then associates that ID with an index, and later sends index-only argument
fragments. Those fragments assemble into one call with the original name and
complete arguments; parallel calls retain separate identities.
When present, streamed tool-call indexes must be non-negative safe integers. Non-numeric
values and negative, fractional, or unsafe numbers terminate the stream with an upstream
error before identity matching. Missing and null indexes remain absent-index placeholders;
numeric strings are not coerced.

## `ollama-native`

**Targets:** Ollama's own **Chat API** (`POST /api/chat`) rather than its OpenAI-compatible
surface. The built-in `ollama-cloud` provider is registry-selected onto this adapter; it can also
be configured on a separately named custom or self-hosted Ollama provider with
`adapter: "ollama-native"`.
**Auth:** `key` (Bearer) for cloud/custom endpoints; no credential is sent to loopback or
`authMode: "local"` targets.

- **Registry selection is load-bearing.** The built-in `ollama-cloud` row keeps the base URL
  `https://ollama.com/v1` for `/v1/models` live discovery, while inference is normalized onto
  `POST https://ollama.com/api/chat`. A config-level `adapter` is discarded for that provider row.
  Ordinary built-in local Ollama stays on `openai-chat`; choosing `ollama-native` for a local or
  self-hosted endpoint is an explicit provider-configuration decision, detected by host so a
  non-Ollama destination is never silently rewritten.
- **Model metadata:** `/v1/models` carries no per-model metadata, so for canonical Ollama Cloud the
  adapter's provider enriches each discovered id through a *bounded* `POST /api/show` (256 KiB per
  response, 8 s per request, concurrency 4, 48 requests, a 12 s deadline for the whole phase) to fill
  the true context window and vision capability. The show request is same-origin and never follows a
  redirect; failures degrade that one model and never fail discovery.
- **Streaming:** Ollama's native NDJSON. Text and `message.thinking` deltas are forwarded as they
  arrive; a turn completes only on a `done: true` terminal record, and buffered `done: false` or a
  missing terminal suppresses partial text and tool calls entirely.
- **Reasoning:** maps onto Ollama's native `think` field (`low`/`medium`/`high`/`max`, plus
  booleans), clamped to the model's advertised ladder, and honours the `__omit__` sentinel semantics
  upstream configures.
- **Images:** sent natively in the message `images` array where the model is vision-capable; video
  is refused rather than mis-sent, and remote image URLs are not fetched.
- **Tools:** declared in Ollama's native shape, streamed tool calls are whole-call records with
  object-valued `arguments`, and tool-result replay is paired strictly by call id and tool name.
  Valid native call IDs distinguish calls even when the provider repeats a function index.
  Repeated IDs update the same call's arguments; ID-less entries fall back to index, then position.
  Calls retain first-seen order. With `parallel_tool_calls: false`, a second distinct provider call
  still fails the turn closed before any tool call is emitted.
  Codex may record assistant commentary before a pending call's results. Text/thinking with no
  new tool calls is deferred until the batch is settled, so genuine results remain beside their
  originating calls. A new tool-call batch still settles the preceding one; missing results retain
  an explicit unknown-status marker. Additional outputs for an open call join in arrival order;
  output arriving after its batch settles is preserved as explicitly attributed conversation
  text, after any pending call/result pair. Unknown call IDs and mismatched tool identities remain
  invalid; this does not create or execute another tool call.
  Generated attribution for late outputs shares a 256 KiB per-request JSON-byte budget. Exceeding
  that budget refuses the request with HTTP 413 `request_too_large` instead of truncating tool identities or output.
  The error message names the cause and the limit. To continue, start a new thread: compacting on
  the same Ollama route resends the same history and is refused again, unless compaction is routed
  to a different provider.
  `tool_choice: "none"` and `auto` behave normally; **`required` or an exact named choice fails
  closed**, because Ollama's `/api/chat` has no `tool_choice` field to enforce it with.
- **Structured output is refused on canonical Ollama Cloud.** Ollama currently documents structured
  outputs as unsupported on its Cloud, and Cloud does not enforce the `format` field, so OpenCodex
  fails that request closed rather than returning unconstrained prose in answer to a schema-shaped
  request. Local and custom `ollama-native` endpoints keep Ollama's native `format` mapping
  (`json_object` → `"json"`, `json_schema` → the schema object).

## `openai-responses`

**Targets:** the OpenAI **Responses API**. **`passthrough: true`** — normally forwards the raw request
body and response, with narrow compatibility rewrites for routed gateways.
**Auth:** canonical OpenAI `forward` relays only the safe caller-header allowlist; noncanonical
`forward` uses configured static headers without relaying caller authorization; `key` uses the
configured provider key.

When a routed gateway returns a flattened tool name such as `multi_agent_v1__spawn_agent`
with `"namespace": null` or no namespace field, OpenCodex restores the namespace and tool name
in JSON and streamed responses. The alias must be authorized by the current request. A conflicting
namespace is preserved.

When history from Google is replayed to canonical ChatGPT Codex or the official OpenAI Responses
API, the adapter removes item-level `extra_content` from the outgoing HTTP request or WebSocket
create. Native `/responses/compact` applies the same projection. The original history keeps the Google
thought signature for later Google turns. Other Responses gateways retain their extensions.

OpenAI-operated destinations receive replayed `url_citation` annotations with missing or invalid
titles and indices repaired. This applies to ordinary HTTP/WebSocket requests and native
`/responses/compact`. Custom gateways keep the original annotations even when
`supportsNativeCompactEndpoint: true` enables native compaction. Citation repair leaves the
client's stored history unchanged.

The adapter preserves the incoming client's `User-Agent` as a fallback in both auth modes because
some Responses-compatible providers use the Codex client fingerprint for compatibility behavior.
An explicitly configured provider `User-Agent` remains authoritative regardless of header casing;
if the caller sends none, OpenCodex does not invent one. Additional caller metadata can be selected
with `forwardClientHeaders`; provider `headers` win for this option, and credential or transport-owned
names are refused. Canonical ChatGPT forward auth retains its separate fixed header allowlist.
Only `originator`, `x-client-request-id`, `x-codex-app-version`, `user-agent`,
`x-codex-window-id`, `x-codex-installation-id`, `session-id`, `session_id`, and `thread-id` are
supported by `forwardClientHeaders`;
arbitrary names and wildcard prefixes are rejected on load/write and ignored at runtime.

For a custom gateway that requires original Codex client metadata (for example, a sub2api
account with `codex_cli_only` enabled), select only the fields its operator requires.
If it requires the caller's window identifier, opt in on that provider:

```json
{
  "forwardClientHeaders": [
    "originator", "user-agent", "x-codex-app-version", "x-client-request-id",
    "x-codex-window-id"
  ]
}
```

This preserves only values the client actually sends, including across native compact fallback.
WebSocket clients retain their original `User-Agent` and app-version metadata through the
handshake, with the same provider forwarding policy as HTTP clients.
Responses authentication preparation preserves that permitted metadata before the final
provider transport applies its header policy, for both HTTP and WebSocket turns.
Both identifier headers are off by default on custom providers and require separate selection.
Add `x-codex-installation-id` only when the trusted destination also requires it: an installation
identifier can correlate requests across sessions. Selecting a window identifier does not enable
the installation identifier. Removing a name stops this option copying it on subsequent requests;
it does not erase identifiers already received by the destination. Provider `headers` remain
authoritative, and this option does not filter identifiers already present in the request body.
Missing identifiers are never generated, and connection tests or model discovery do not acquire
a Codex identity through this option. These headers preserve caller metadata; they do not prove
that the caller is an official client or grant permission under a gateway's access policy.

### Native compaction on custom gateways

Responses compatibility alone is not evidence of native compaction support. Custom gateways
continue using portable text summaries unless the operator declares the relevant capability:

- `supportsNativeCompactionTrigger: true` preserves v2 `compaction_trigger` requests and native output.
- `supportsNativeCompactEndpoint: true` opts key/local/forward routes into the separate v1 endpoint.
  OAuth retains routed compaction and its existing credential lifecycle. V2 support does not imply v1 support.
- `decodesNativeCompactionBlobs: true` preserves native blobs on subsequent turns when there is
  no known serving-provider mismatch. Neither generation flag implies this replay capability.

Custom native v1 also honors `preserveResponsesReasoningContent: true` for plaintext reasoning
input, just like ordinary custom Responses requests. Absent or `false` keeps content blank;
OpenAI-operated compact destinations keep blanking even if the flag is set. Internal `ocxr1:`
envelopes are always removed. Plaintext preservation is independent of the generation flags,
native blob replay capability, and serving-identity checks.

If the custom provider also requires adjacent tool results (`requiresAdjacentResponsesToolResults: true`),
both ordinary Responses and native v1 remove opaque reasoning ciphertext and require plaintext replay.
Missing `reasoning_text` is filled from the item's `summary_text`, or a minimal placeholder if no
usable summary exists. Existing plaintext is preserved. OpenAI-operated compact keeps its own policy.

For a gateway whose **v2 generation and replay** have both been verified, merge these fields into
its existing provider configuration, retaining its real URL and configured authentication:

```json
{
  "adapter": "openai-responses",
  "supportsNativeCompactionTrigger": true,
  "decodesNativeCompactionBlobs": true
}
```

These flags do not make the gateway an official OpenAI destination, forward caller credentials,
change account selection, or bypass normal compatibility sanitization. Validate an actual compact
response and continued conversation, not just HTTP 200. Keep blobs on the backend that minted them;
cross-provider compaction routing overrides still use portable summaries. V1 fallback summaries
remain portable even when the destination separately accepts v2 triggers. Native-capable routes
are excluded from portable emergency compaction recovery for their respective protocol.

Adapter selection does not select the upstream transport. Eligible requests can use the
[upstream WebSocket proxy route](/reference/proxy-formats/#json-and-sse-output); invalid or unsupported
WebSocket proxy settings fall back to HTTP/SSE. HTTP fetch-based Responses handling uses the
[configured outbound fetch](/reference/configuration/server/#server-fields): a server SOCKS5 proxy from
`config.proxy` or a SOCKS5 `ALL_PROXY` uses the built-in tunnel when `NO_PROXY` does not exempt
the target. Scheme-specific HTTP(S) proxy variables retain their separate native handling;
non-SOCKS `ALL_PROXY` is not a native HTTP fetch route.
Internal model decisions, compaction responses, combo failover, and native Responses delivery accept valid event-stream media
types regardless of casing or parameters, including `Text/Event-Stream; charset=UTF-8`. Other explicit
media types retain their original format even when a parameter mentions `text/event-stream`. Native delivery also identifies JSON by its exact media type; a JSON name inside a parameter does not select the JSON decoder. Its existing missing-header SSE fallback and plaintext V2 event validation still apply.

Noncanonical Responses gateways receive Codex's client-executed `tool_search` declaration as a
collision-safe public function tool. Matching request history and JSON/SSE function calls are
translated back to the private `tool_search` lifecycle for the client. Canonical OpenAI forward
keeps the native private type unchanged.

Requests with `authMode` other than `"forward"` convert Codex `agent_message`
items containing nonempty arrays of supported plaintext parts into public user messages, preserving those parts and readable author/recipient
metadata. `agent_message` is private to the ChatGPT Codex backend, and the routed
destinations reported so far reject the entire body with
`422 unknown item type "agent_message"` — and because Codex replays sub-agent history on
every turn, that failure repeats for the rest of the thread. This conversion leaves
encrypted or unknown content unchanged. Providers using `authMode: "forward"` retain
these items unchanged. For xAI Responses on HTTPS `api.x.ai` or `cli-chat-proxy.grok.com`
using the standard port, a nonblank string child result is also converted into an `input_text`
part with its exact whitespace and newlines. Other destinations retain string-valued items;
blank strings and mixed encrypted/unknown parts are not partially converted.
See [agent messages](/reference/configuration/providers/#routed-agent-messages)
for the separate opt-in encrypted-task recovery behavior.

Meta Responses also receives Codex's current `additional_tools` declarations in the public
`tools` array. The catalog is captured before history normalization: replayed declarations
and historical tool-search discoveries cannot activate tools for the new turn. Current
namespace, custom-tool and long-name aliases retain the existing normalization and response
restoration. Current declarations keep their parameter schemas when search results repeat a tool.
Historical custom calls retain their existing function-call representation without granting
those old tools current authority. Nested function definitions become public declarations.
Malformed or unrepresentable namespace catalogs return HTTP 400 before inference, including
requests with string or omitted input, rather than being partially promoted.

For Meta Responses at the exact `api.meta.ai` host, OpenCodex omits the unsupported
`output.encrypted_content` include requested by Codex Desktop. Meta otherwise rejects the
request before inference. `reasoning.encrypted_content` and other include entries remain
intact, so stateless reasoning replay is preserved. The same exact-entry normalization
applies to xAI and to Kimi Code at its exact HTTPS Responses endpoint
(`https://api.kimi.com/coding/v1/responses`); unrelated Responses destinations keep their original include list.
The exact [OpenCode Go Responses endpoint](https://opencode.ai/zen/go/v1/responses) uses the same
output-include cleanup across its models because some backends reject the field. This preserves
`reasoning.encrypted_content` and other include entries, and the cleanup itself does not drop encrypted
reasoning history. When `authMode` is not `forward`, a provider that lists the model in
`arkKimiResponsesModels` still runs the separate Ark Kimi strip first. It removes `encrypted_content` only
from an unreferenced reasoning item with an empty summary and no other fields, when the item follows a
user message or a matched function call and its output, and precedes a user message or, after such a
tool pair, a developer message.

These request-shape fixes do not change account entitlements. Meta limits Muse Code
subscription credentials to the Muse Code client; other clients require a separately
billed Meta API key. A subscription key can therefore return HTTP 403 through OpenCodex
even when the request shape is valid. OpenCodex answers that refusal in one sentence: it is a
plan restriction on a valid credential rather than a rejected or expired one, and the
supported path is the `meta-model` provider with a pay-as-you-go key, not a re-login. See
[Meta's subscription rules](https://dev.meta.ai/docs/muse-code/subscriptions).

For xAI Responses, `auto` or `none` tool selection is omitted when normalization leaves no tools
in the request, including when cached-only search is removed. Valid forced function selections
remain intact. Replayed custom tool calls with missing or invalid item ids receive stable ids
when their call id, name, and input are strings; their call/result pairing is preserved.

The canonical ChatGPT Codex forward destination also normalizes two public Responses shapes that
its stricter backend rejects: fully textual `system` messages inside `input` are appended to the
top-level `instructions` string in request order, and the top-level `truncation` field is removed.
This rewrite is destination-scoped. Key-auth public/custom Responses providers and noncanonical
forward gateways keep both fields unchanged; a multimodal system message is never partially folded
or silently dropped.

For canonical forward continuations, client-only `prompt_cache_breakpoint` properties are removed
recursively within bounded traversal limits. When `store: false`, `item_reference` rows are also
omitted because the destination cannot resolve an item it did not persist. Function/tool `call_id`
pairs and `reasoning.effort` are preserved.

[Luna Reserve compatibility](/reference/cli/providers-accounts/#luna-reserve-alongside-routed-models)
uses this canonical ChatGPT-forward path, not key-auth or arbitrary Responses gateways. It retains
the safe caller-header allowlist and destination-scoped request normalization described here.
OpenCodex sends its Reserve capability header on the owned main-account usage lookup; that header
is not itself permission. Eligible compatibility requests recheck credential-bound authorization
at dispatch. Conversation and compaction are supported; vision helpers, web-search helpers, and
standalone search relay are not.

For `key` auth, [`retryOn429`](/reference/configuration/) applies here too: a pre-stream 429
waits and replays the identical request on the same key before any other handling, exactly like
the translated `openai-chat` / Anthropic request path. Custom `runTurn` transports are not part
of the HTTP retry loop.

- DeepSeek's stateless Responses parser receives provider-scoped history normalization: hook-injected
  context moves after an unambiguous tool-call/result batch. Parallel calls remain grouped before
  their matching outputs so every call stays in the reasoning-bearing assistant turn. Tolerant
  providers and ambiguous duplicate, missing, or out-of-order call IDs keep their original input order.

- `forward` URL → `{baseUrl}/responses`. A `key` provider defaults to the legacy `{baseUrl}/v1/responses` construction.
- A `key` provider may set a validated relative `responsesPath`; the adapter removes one trailing slash from `baseUrl` and sends `{trimmedBaseUrl}{responsesPath}`. For Ark Agent Plan, use `baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3"` with `responsesPath: "/responses"`.
- In `forward` mode only a safe header allowlist is relayed (`FORWARD_HEADERS`): authorization,
  ChatGPT account id, and the OpenAI beta/originator/session headers. This is the ChatGPT-login path
  that also powers the [sidecars](/guides/sidecars/).

## Command Code session affinity

The OAuth `command-code` adapter derives an opaque `x-session-id` from the client
thread identity, then the reasoning-replay conversation identity. When neither is
available, it uses a prompt-cache key only if the integration has explicitly
classified that key as belonging to one conversation. Shared or unclassified cache
keys do not establish session affinity; requests without a usable identity receive
a fresh session ID. Recovery and cached-history replay preserve this classification.

The API-key `commandcode` provider uses Chat Completions for most model ids and the
Anthropic Messages adapter (`x-api-key`) for `claude-*` ids, which Command Code serves
only on `/provider/v1/messages`; the pin applies only while the provider points at that
endpoint. The `tokenlab` provider uses the same endpoint-bound pin for `claude-*` ids, which
TokenLab declares for Chat and Messages only, on `https://api.tokenlab.sh/v1/messages`.
Command Code supports forwarding `prompt_cache_key`; this is separate
from the OAuth adapter's session header and does not guarantee a provider cache hit.
The OAuth `command-code` preset streams `/v1/generate` as NDJSON. If the stream ends
before a finish event or reports a connection failure, the proxy reports an error. Clients
can distinguish a partial answer from a completed turn and must respect any retry veto.

MiMo tool-call markup echoed by the gateway as text is removed when it duplicates a real call. Markup
after ordinary prose, including a marker split across later deltas of the same text block,
is held and removed only if a native call carries the same content. Otherwise it is
released as text and never restored as a call. It waits only while a native call it could
duplicate is still open, counting the first call of the same tool that starts after the
markup; once those close without a match, it is released right away. Reasoning or other events arriving in
between no longer release a held envelope. After a clean stop or tool-call finish, a
complete bare declared-tool envelope with no native counterpart is restored as a real
call; an interrupted or failed turn leaves the markup as text. A bare call the parser
cannot read is dropped rather than printed
when it still opens, closes, and names a declared tool, and either the real call for that
tool arrives or the turn finishes cleanly. A freeform call echoed without its
`</function>` close counts as complete once `</tool_call>` arrives. This applies to every
MiMo model Command Code serves.

Command Code also lists its System One decision models (`typesafe/jev`,
`typesafe/jev-1.14.0`) in its model catalog, but serves them only at
`POST https://api.commandcode.ai/provider/v1/systemone`. Neither Command Code preset offers them
as chat models, and a chat request that still names one (for example a saved selection) is
answered with a 404 `model_not_found` that points at that endpoint, without reaching Command
Code; a combo or routing policy that lists one moves on to its next target. To use JEV for
routing decisions, add a `jev-decision` provider whose `baseUrl` is that endpoint and name it as
a JEV combo's `decisionProvider` (see [Combos](/guides/combos/)).

## `anthropic`

**Targets:** Anthropic **Messages** (`/v1/messages`).
**Auth:** `key` (`x-api-key` by default, or `Authorization: Bearer` with `apiKeyTransport: "bearer"`) or `oauth` (Bearer + `anthropic-beta`, for Claude Pro/Max).

- Converts messages to Anthropic content blocks (text, base64 image, `tool_use`, `thinking`).
- Caller system instructions retain top-level `system` placement by default, including OAuth.
  An operator can set `providers.<name>.anthropicOAuthUserInstructions: true` for a provider to
  opt into compatibility placement for translated OAuth requests only. With this option,
  caller system instructions move to the beginning of the first
  user turn. If the history starts with an assistant message, the adapter adds an initial user
  turn for those instructions. The compatibility identity, OpenCodex tool contract, checkpoint
  continuation guidance, and system prompts for requests initiated by the proxy remain in top-level
  `system`. Relocated instructions have user-role priority.
  When prompt caching is enabled, the adapter adds an explicit breakpoint to those instructions.
  API-key requests and native Messages passthrough keep their existing instruction placement.
- Routed Codex compaction keeps the client tool catalog, system prompt and tool-selection
  options to preserve their prompt-cache prefix. Summary requests disable search/media
  sidecars; upstream-hosted tools retain their declarations with `tool_choice: none`, as does a
  mandatory tool choice, while the advertised catalog stays the same. When the ordinary turn
  would declare the sidecar `web_search` tool (for example Exa or the ChatGPT helper), the summary
  declares the same tool and keeps the replayed searches with their recorded results, but never
  searches. Images before the last final answer are replaced with a short note in the summary
  request. With `anthropicStableImageHistory: true` they stay for a model that reads images, because
  replacing them would rewrite the cached prefix. If the provider refuses that summary for its size (a
  context overflow or HTTP 413), it is sent once more with the notes, whatever the recovery settings.
  A summary that attempts a tool call fails without publishing a function call or replacing
  history. A successful summary returns exactly one compaction item. With image-context recovery off, requests
  continue to use the existing image normalization and single tighter-image retry after HTTP 413.
- `anthropicStableImageHistory: true` keeps earlier image history byte-identical while a
  conversation grows past Anthropic's image limits, so the prompt cache is not rewritten on every
  turn. Past 100 images, the oldest are replaced with text in blocks of 20; past the image byte
  budget, older images are shrunk until the total is at 80% of the budget. To reach that budget later,
  PNG and JPEG images over 256 KiB of base64 are sent as WebP (quality 90) when that saves at least a
  quarter and fits the per-image limit, and no image is shrunk because of its age. When such an
  image has to shrink for the budget or after HTTP 413, it is tried as WebP again at the lower size and
  quality under the same conditions; every other image follows the ordinary normalization. Off by
  default; without it each new image past a limit changes one older image.
- `anthropicImageContextRecovery: true` enables one recovery after an upstream image-context HTTP 413.
  The proxy summarizes an older complete part of the conversation with tools and reasoning disabled,
  then makes one smaller resend that retains the newest image and the current turn. The billable
  summary is limited to 1,024 output tokens or the original wire limit, whichever is lower.
  Both sends use the original credential, Messages URL, send and spend budgets, and cancellation
  signal. The proxy returns the refusal if the proposed cut covers a developer instruction,
  a recovery leg cannot reserve spend under an enforced ceiling, or the account or endpoint changes. This option
  defaults to off and applies to routed requests through this adapter, including search and media
  bridges when their send accounting can admit recovery. Under an enforced spend ceiling, each
  send in the recovery flow uses its own reported usage, including HTTP errors. When the provider
  reports no usage, the send's reservation estimate continues to count toward the limit.
  A recognized replay refusal from the summary ends recovery before the smaller resend and
  defaults to `x-should-retry: false`. An explicit veto always applies. If `replayRefusalRetryable` is enabled,
  `upstream_reset_replay_refused` without an explicit veto can return HTTP 502 and `x-should-retry: true`.
- Translated Anthropic Messages reasoning replay shares the request translation budget, including
  encoding/decoding copy overhead. Requests exceeding it return HTTP 413 with
  `translation_buffer_limit`; signatures and opaque reasoning data are never truncated to fit.
  Native Anthropic passthrough uses its separate body-size contract.
- **Extended thinking math:** Anthropic requires `max_tokens > thinking.budget_tokens`. The adapter
  maps reasoning effort to a budget (minimal 1024 … max 32000), then computes a safe `max_tokens` with
  output headroom, and **drops `temperature`/`top_p`** when thinking is enabled (Anthropic forbids
  them there).
- **Models without a thinking off switch:** Claude Opus 5.6 and Sonnet 5.6 reject both `thinking: disabled`
  and `between_tools`, so reasoning effort `none` is sent as `output_config.effort: "low"`. They also reject a
  forced `tool_choice`, like Opus 5.5, Sonnet 5.5 and Fable 5.1. OpenCodex refuses such a request by default when it
  forces a tool the client runs, except from OpenCode 1.x. See [Forced tool choice on Claude models](/guides/protocol-paths/#forced-tool-choice-on-claude-models).
- **Adaptive thinking display:** adaptive-thinking models (Opus 4.7+, Sonnet 5, Fable) are asked
  for `thinking.display: "summarized"`, so a long think reaches Chat and Responses clients as
  reasoning deltas instead of minutes of heartbeats. A request that hides the reasoning summary
  (`reasoning.summary: "none"`) keeps the provider default. Native Opus 5.5 and later on `api.anthropic.com`
  defaults to `display: "updates"`; explicit `reasoning.summary: "concise"` or `"detailed"`
  selects `"summarized"` without the updates beta. See [Opus 5.5 progress updates](/guides/providers/#claude-opus-55-progress-updates).
  The provider or exact-model `thinkingDisplay` setting overrides that default:
  `summarized` forces `display: "summarized"`, `updates` keeps progress commentary, and
  `omitted` drops the display field so a Chat client receives no reasoning deltas during the
  think. An explicit request summary still wins. See
  [provider configuration](/reference/configuration/providers/).
- **Structured output:** Responses `text.format` and Chat Completions `response_format` requests
  with `type: "json_schema"` become Anthropic `output_config.format`. The format merges into an
  existing adaptive-thinking output configuration, preserving a compatible `output_config.effort`.
  Routed Anthropic Messages requests preserve the same format through stored-OAuth translation.
  The adapter mirrors the Anthropic TypeScript SDK's supported JSON Schema subset: unsupported
  constraints are moved into `description` as model guidance, `oneOf` becomes `anyOf`, and object
  schemas receive `additionalProperties: false`. A root `$ref` retains its adjacent `$defs` so the
  local reference remains resolvable. OpenAI envelope fields such as schema `name`, envelope
  `description`, and `strict` are not part of the Anthropic wire format. JSON object mode without a
  schema has no Anthropic equivalent and is not translated.
  In the reverse direction, translated Anthropic output schemas retain the caller's original
  schema. `strict: true` requires an object root without a root union and complete closed objects
  throughout nested properties, array items, unions and definitions: `properties` must be an object,
  `additionalProperties` must be `false`, and `required` must contain exactly its property names.
  Incomplete objects, unknown schema keywords, and values outside OpenAI's documented strict
  subset use explicit `strict: false`; the classifier uses an allowlist rather than chasing each
  unsupported constraint separately. The proxy does not invent
  required fields, close an open object, or discard the caller's schema merely to obtain strict mode.
- Always sends `anthropic-version: 2023-06-01`. Streams `content_block_delta` (`text_delta`,
  `thinking_delta`, compatible `reasoning_delta`, `input_json_delta`). The SSE decoder preserves
  event state across fetch chunks and accepts a terminal `message_stop` without a trailing newline.
  At `message_stop`, the translated stream emits its terminal outcome and ends without waiting for
  upstream EOF. Later pings or comments do not turn that completed message into a web-search stream
  error. Pings and comments before `message_stop` still keep long thinking turns alive; refusals
  remain non-retryable incomplete outcomes and upstream error stop reasons remain failures.
- For routed Anthropic Responses turns with client tools, a bounded terminal guard detects the
  high-confidence case where the user requested an action but Claude ends with an execution claim
  and no tool call. It performs at most one internal continuation; normal answers, clarification
  questions, tool-using turns, and transport-incomplete responses are not auto-retried.

## `google`

The Gemini-compatible `/v1beta` inbound can opt in to source-preserving generation over the
canonical `google-antigravity` OAuth provider with `protocols.rollout.geminiNativeAntigravity: true`.
The default is off. This applies to Gemini inbound requests after routing and admission. See
[Native Gemini with Antigravity](/reference/proxy-formats/#native-gemini-with-antigravity).

**Targets:** Google **Gemini**, **Vertex AI**, and Antigravity **Cloud Code Assist**. AI Studio uses
`/v1beta/models/{model}:streamGenerateContent`; the other modes use their native Google endpoints.
**Auth:** API key, Vertex ADC, or Google Antigravity OAuth, selected by `googleMode`.

For the Google Vertex AI dashboard preset, Project ID and Location are optional fields. With
an empty API key, the proxy uses ADC on the **proxy host**, unless `GOOGLE_CLOUD_API_KEY` is set;
that environment key takes precedence. ADC also needs a project and location, supplied in the
form or by `GOOGLE_CLOUD_PROJECT` / `GCLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION` on the proxy
host. Adding the provider does not verify that credentials or permissions are usable. A key
without an explicit project uses Vertex express mode.
The dashboard preset uses a static catalog seeded by the configured default model. With ADC its
connection test mints a new access token on every run, never reusing a cached one, which proves the
credential but not Vertex permissions; the provider shows as verified once the proxy has minted a
token from the current ADC source, and only while ADC is the credential the row uses. A keyless row
with `GOOGLE_CLOUD_API_KEY` set sends that key, so it is never shown as verified from ADC. An API
key on a static catalog is not tested.
Existing Vertex rows without `liveModels` retain live discovery through the generic discovery endpoint.
Use `liveModels: false` for a static catalog; Settings can switch between the two modes.

- **Location denials are permission errors, not invalid requests.** Google rejects unsupported
  geographic or datacenter locations with HTTP 400 `FAILED_PRECONDITION: User location is not
  supported for the API use.` The proxy reports this as `… location not supported: …` and
  classifies it as `permission_error` with code `location_not_supported`, so a client does not
  misread a network-location refusal as a malformed prompt. The direct HTTP response keeps the
  upstream 400; message-only terminal paths infer 403 (permission class). The restriction itself
  is Google's — the proxy does not route around it.
- System prompt → `systemInstruction`; messages → `contents[]` (assistant → `model`); tools →
  `functionDeclarations`. Data-URL images → `inline_data`. WAV and MP3 audio in user messages →
  `inline_data` (`audio/wav`, `audio/mp3`), except for Claude models on Antigravity, where it is
  refused. Audio in a tool result is refused. A Chat Completions request carries user audio here only
  with a directly selected model or from a [union combo](/guides/combos/) whose Google target declares
  audio input: a routing policy, or a combo without `capabilityPolicy: "union"`, refuses it first. A tool result
  flagged as an error is sent as `functionResponse.response.error`, Google's documented key for a failed call; other results use
  `response.result`.
- Vertex project endpoints use `aiplatform.googleapis.com` for `global`,
  `aiplatform.us.rep.googleapis.com` and `aiplatform.eu.rep.googleapis.com` for the `us` and `eu`
  multi-regions, and `<location>-aiplatform.googleapis.com` for a region such as `us-central1`.
- Vertex AI and Antigravity retry a `429` only when the response carries retry evidence, such as a
  valid `Retry-After` header, and surface hard quota exhaustion immediately.
- For Cloud Code Assist requests routed to `gemini-3.7-flash`, `gemini-3.8-flash`, or
  `gemini-4-neon`, the proxy removes the three Claude Code / Claude Agent SDK identity-opener
  paragraphs when each stands alone as its own paragraph (an opener that shares a paragraph with
  other text stays in the prompt), and rewords two trigger sentences in the system prompt. These
  generations otherwise respond with `429 RESOURCE_EXHAUSTED` to those phrases.
- The shared tool-catalog guidance uses wording verified with Antigravity Gemini 3.8 Flash to
  avoid a prompt-triggered `429 RESOURCE_EXHAUSTED`. The available tools, argument constraints,
  and Codex code-mode helper rules stay the same. This does not suppress real quota errors.
- Tool-call ids are synthesized when Gemini omits them. Vertex and Antigravity preserve and replay
  opaque `thoughtSignature` values so tool-result continuations retain Gemini reasoning continuity.
  The signature cache is snapshotted to the config directory, so continuations also survive proxy
  restarts. On Vertex and Antigravity, when upstream rejects a request with any HTTP 400, or with
  `INVALID_ARGUMENT` or a signature error inside a 200 response, that conversation's in-memory
  signature replay entry is cleared so the next turn does not replay it. A rejection whose text
  names a signature also evicts the rejected signatures from the durable store; any other
  rejection leaves durable entries in place. The rejected request itself is not retried.
- Antigravity's Gemini 4 Argon requests include the selected thinking tier when thought summaries
  are enabled, allowing its thought summaries to appear in supported clients.
- **Malformed response shapes fail closed.** A claimed candidate, its `content`, or its
  `content.parts` that is not the documented container terminates the turn with a
  `google response contained invalid …` error naming the structural reason and the offending
  value's type — never its contents. Absence is handled separately from corruption: an absent,
  `null` or empty `content` or `parts` still completes the turn normally, a streaming chunk whose
  `candidates` is absent, `null` or empty is skipped so the turn completes on a later terminal
  frame, and a buffered response that carries no candidate at all returns
  `google response contained no candidates`. A root `data: null` keepalive frame is still skipped as
  padding.
- **Rate limits and quota follow Google's typed error details.** A `429` whose `ErrorInfo.reason` is
  `QUOTA_EXHAUSTED` or `INSUFFICIENT_G1_CREDITS_BALANCE` is quota exhaustion and is not retried; on
  Antigravity `RATE_LIMIT_EXCEEDED` is a short rate limit even when the message sounds like quota. A
  valid `Retry-After` header, including zero, takes precedence. If it is absent or invalid, a
  delay stated in the body (`RetryInfo.retryDelay`, `quotaResetDelay`, or "after 1h2m3s" in the
  message) sets the earliest next attempt. A delay longer than the retry ceiling returns the
  `429` with the effective `Retry-After`.
- **Usage and finish outcomes are the same on every Google mode.** Reported output tokens include
  Gemini's thinking tokens (`candidatesTokenCount` plus `thoughtsTokenCount`), and input tokens include
  `toolUsePromptTokenCount`, which Google reports for search grounding and URL context. A turn that ends
  with `MALFORMED_FUNCTION_CALL`, or with `MAX_TOKENS` after a tool call started, fails with HTTP 502
  `upstream_error`. So does a turn ending with `UNEXPECTED_TOOL_CALL` or `MALFORMED_RESPONSE` when no
  text, image or tool call reached the client; thought text does not count. A stream that has already
  sent output answered with HTTP 200, so there the same `upstream_error` arrives as the stream's error
  event. When visible output did
  arrive, `MALFORMED_RESPONSE` ends as a content filter, as `SAFETY`, `IMAGE_SAFETY` and the other block
  reasons do, and `UNEXPECTED_TOOL_CALL` ends as a normal stop. A prompt Google refuses before generating
  (`promptFeedback.blockReason`) returns HTTP 400 `invalid_prompt` naming only the reason, never Google's
  message; Codex does not retry it and a combo does not fail over on it.
- Tool-call batches are closed by one immediately adjacent user turn containing one ordered
  `functionResponse` per representable call. Interrupted histories receive an explicit missing-result marker;
  duplicate or standalone results are preserved as marked text (and image siblings) rather than
  emitted as invalid unpaired `functionResponse` parts.
- **Video input and agentic processing.** The OpenAI-compatible content part
  `{"type": "video_url", "video_url": {"url": "…", "processing": "agentic"}}` is accepted on both
  the Chat and Responses ingress routes. `url` is required; `processing` is optional and is
  upper-cased onto the Gemini part as `media_processing` (`STATIC` is Gemini's default, `AGENTIC`
  requests agentic video understanding). The field sits on the **part**, beside `inline_data` or
  `file_data`, so it applies to inline bytes and fetched URIs alike — it is not the Interactions
  API's `processing`. A request that omits `processing` gains no field, so existing callers are
  unchanged.

  Three URL forms are handled, and only three:

  | `url` | sent as |
  | --- | --- |
  | canonical base64 `data:` URL (see [video input](#video-input-on-translated-routes)) | `inline_data` with the data URL's media type, without parameters, and its canonical base64 |
  | YouTube watch URL (`youtube.com`, `youtu.be`, `m.`/`music.`/`-nocookie` variants) | `file_data.file_uri` |
  | `https://generativelanguage.googleapis.com/<version>/files/<id>` — the Files API resource form, where `<version>` is `v1`, `v1beta` or `v1alpha` | `file_data.file_uri` |

  Any other remote URL is refused before send with HTTP 400 `unsupported_input_modality`, because
  the adapter has no media type for it and no evidence Gemini will fetch it; it used to become a
  `[video: <url>]` text marker the model answered about. The allowlist is matched on the parsed
  URL's host and path over HTTPS — not on a substring — so a look-alike host does not become a
  `file_data` reference the proxy asks Gemini to fetch. The path is anchored at the start, so the
  resumable-upload endpoint (`/upload/<version>/files/<id>`) is *not* accepted: it is not a
  readable resource, and `file_data.file_uri` asks Gemini to dereference what it is given. `file_data` carries `file_uri` only; no
  guessed `mime_type` is attached.

- **Inline image output:** when the model is one of the explicit image-capable chat IDs
  (`gemini-3.1-flash-image`, `gemini-2.0-flash-preview-image-generation`, or
  `gemini-3-pro-image-preview`), the adapter sends `responseModalities: ["TEXT", "IMAGE"]`.
  Standalone media-generation IDs such as `gemini-3-pro-image` are not included. Returned
  `inlineData` parts are materialized under the configured OpenCodex `artifacts/` directory and
  surfaced as markdown image links to the authenticated opaque route
  `/v1/opencodex/artifacts/<id>` (not `file:` URIs or host filesystem paths). Each image is capped
  at 50 MB and each response at 100 MB of decoded data; malformed base64 payloads are rejected.
  Artifacts are pruned automatically when the count exceeds 200 files.

## `kiro`

**Targets:** the Amazon CodeWhisperer Streaming `GenerateAssistantResponse` service used by Kiro
(`https://runtime.{region}.kiro.dev/`).
**Auth:** Kiro OAuth access token as Bearer, with region/profile metadata from the Kiro credential.

- Builds Kiro `conversationState`, maps Codex tools and tool results, and sends image blocks supported
  by the Kiro wire.
- Keeps at most 20 inline images per message and 100 per request. Older history images are omitted
  first when the request exceeds the limit, with a text marker on affected messages; recent images
  in the current turn remain available.
- When an inline image data URL lacks image bytes or a comma, omits that image with a text marker
  in its user turn or tool result. Remote image references use a separate marker; neither marker
  repeats the URL.
- Coalesces adjacent outputs from the same original tool call into one Kiro result. Text remains
  ordered, images retain the existing per-message limits, and any error flag remains set. User,
  developer, assistant or another tool's output ends the group. Distinct original IDs that map
  to the same normalized Kiro ID are rejected.
- Combined outputs keep real text and failure information without inserting an empty-output hint
  for a later blank chunk. A single result keeps its existing normalization; an entirely text-empty
  group receives one fallback, with neutral wording when images or an error flag are present.
- Treats a client `parallel_tool_calls: true` value as permission rather than a wire requirement.
  Kiro remains serialized: the routed catalog advertises no parallel-tool capability and the
  adapter sends no parallel-control field upstream, but ordinary Codex tool turns are not rejected
  solely because the client permits parallel calls.
- Accepts Responses `text` controls that are not structured output — `text.verbosity` and
  `text.format: {"type":"text"}` — without forwarding them. Kiro has no wire field for either, so
  they are ignored rather than rejected.
- Sends at most 48 client tools and 96 KB of converted tool JSON per request, and cuts each tool
  description to 1,024 characters (9,216 for `gpt-5.6-sol`). Tools loaded through tool search and the Codex code-mode
  execution tool are admitted first; the model is told which tools were omitted. Set
  `OCX_KIRO_TOOL_BUDGET=off` in the proxy's environment to send the whole client catalog, and
  `OCX_KIRO_TOOL_DESCRIPTION_LIMIT=off` to send full descriptions. Both are read when a request is
  converted, apply to every Kiro model, and leave other limits unchanged. Disabling the budget
  removes the limit itself, so there is nothing to prioritize or omit: every declared tool goes
  on the wire in declaration order, the omission notice disappears, and a client that declares
  more than Kiro accepts gets the upstream `ValidationException` instead of a trimmed catalog.
  Request sizes then grow with the client's own catalog. These switches are an opt-out for an
  account measured to accept the larger request, not a way to make an oversized catalog safe.
- Strips the JSON Schema keywords Kiro's validator rejects (`pattern`, `minLength`, `maximum`,
  `additionalProperties` and 25 others) from tool and structured-output schemas, except the
  keywords a probe measured a model taking. `claude-opus-4.5` keeps all of them. `claude-opus-5.5`
  keeps the twelve keywords the Claude Desktop and Claude Code catalogs carry (`$schema`, `additionalProperties`, `pattern`, `format`, `minLength`, `maxLength`, `minimum`, `maximum`, `exclusiveMinimum`, `minItems`, `maxItems`, `propertyNames`),
  measured on production traffic; `claude-sonnet-5.5` keeps `pattern` and `maximum`. Their other keywords
  stay stripped, because nothing sent them to those models. Every other Kiro
  model, including the other Claude ids, keeps the full strip. The exception is per model and per
  keyword because this wire already separates Claude models on reasoning effort, and a keyword
  Kiro rejects fails the whole request rather than just costing the model a hint.
- Emulates structured output (Responses `text.format` of type `json_schema` or `json_object`, and
  Messages `output_config.format`). The Kiro wire cannot constrain the response shape, so the
  adapter advertises a private output tool whose input schema is the requested schema and returns
  that tool's input as the response text. A plain-text reply that is already the requested JSON is
  accepted as is. Any other reply, including an empty one, gets one bounded retry when the model stopped cleanly (a reply cut by the output-token limit, a content filter or a full context window ends with that stop's own error instead), and if the retry also fails the request ends
  with an `invalid_kiro_structured_output` error. Prose is not returned as the structured answer;
  commentary preceding a real client tool call can still stream with that call.
  Without `strict: true` the check covers JSON syntax, the root type and the root's required
  properties. With `strict: true` the whole value is checked exactly against the schema, and a
  strict schema outside this subset is refused before the request is sent:
  - `type`, `properties`, `required`, `additionalProperties`, single-schema `items`, `enum`,
    `const` and `anyOf`. A `const` or `enum` value that contains a number is refused: the proxy
    receives the request already parsed, so a number such as `1.0000000000000001` arrives as `1`
    and an exact match could accept a value the caller excluded.
  - `$ref` only to `#/$defs/<name>` or `#/definitions/<name>` at the schema root, with `~0` and
    `~1` as the only JSON Pointer escapes. References such
    as `#`, `#/properties/...` or `#/default`, nested `$defs`, and reference cycles that never
    reach a property or item are refused, and so is a `$ref` with an assertion keyword beside it
    (drafts disagree on whether such siblings apply), a `$id` below the root, and `$anchor`.
  - `minLength`, `maxLength`, `minItems` and `maxItems` as non-negative integers.
  - `minimum`, `maximum`, `exclusiveMinimum` and `exclusiveMaximum` as safe integers or decimals
    with at most 15 significant digits. The model's numbers are compared exactly as written. This is
    a heuristic for the bound itself: a bound written with more digits than a double holds can still
    arrive rounded, so a value within about one unit in the last place of the bound may be judged on
    the wrong side.
  - `multipleOf`, `pattern` and `patternProperties` are refused in strict mode. Without
    `strict: true` they are accepted and left to the light checks above.

  Validation work is capped per answer (10,000 schema checks plus 16 per JSON value, 128 schema
  levels deep), including `const`/`enum` comparisons and every pass over `required` lists, object
  entries, long strings and long numbers. A strict format without a JSON object schema is refused,
  and so is a `type` list that repeats a type. An answer that needs more counts as not
  matching the format. A strict schema with more than 10,000 nodes, or more than 10,000 values in
  its `const`/`enum` literals, is refused. Error messages name the failed check only, never a
  property name or path from the answer or the schema.
  A Messages `output_config.format` schema always gets the `strict: true` checks, even when it
  has optional properties and is therefore forwarded to OpenAI-compatible destinations without
  `strict`: Anthropic promises an answer that conforms to the schema. A Messages schema outside
  this subset is refused before the request is sent.
- Decodes `application/vnd.amazon.eventstream`, reconstructs text/thinking/tool events, detects
  truncated tool JSON, and estimates usage because the upstream does not return token counts.
  Decoder teardown initiates cancellation without waiting for transport cleanup to settle, so a
  stalled cleanup promise cannot hold the decoder open after the consumer stops reading.
- Uses the configured `baseUrl` verbatim when it is custom. A canonical
  `runtime.{region}.kiro.dev` URL follows the imported credential's API region; only that canonical
  shape is eligible for one budgeted fallback to `q.{region}.amazonaws.com` after an endpoint,
  signature, DNS, or connection failure, or HTTP 502/503/504 received before output.
  After an HTTP error, Kiro requires a conclusive replay-safety check before endpoint fallback
  or throttle recovery. An inconclusive check yields `x-should-retry: false` without `Retry-After`.
- Owns replay-safe connection-reset recovery, that single eligible endpoint fallback, one OAuth
  refresh/replay after HTTP 401, and bounded recovery for transient Kiro 429s. A shared cooldown and
  single post-cooldown probe prevent concurrent requests from exhausting independent retry budgets;
  hard quota failures are not retried on that same account, and other service errors are not replayed. Every Kiro physical send uses
  configured provider egress. A header deadline before the physical send returns HTTP 504. After a
  POST is sent, a header deadline returns `upstream_reset_replay_refused` under the
  [client retry policy](/reference/proxy-formats/#replay-refusals). Caller cancellation stops the turn.
  Final HTTP 5xx bodies use fixed public text without upstream detail.
- Its non-streaming parser drains the same event stream for the web-search loop.
- Reports per-account usage. `AmazonCodeWhispererService.GetUsageLimits` on
  `https://management.{region}.kiro.dev/` returns the plan allowance, which becomes the
  monthly quota window for that account; a free-trial balance is reported as its own window.
  The region comes from the account's profile ARN, then its stored API/SSO region. An AWS
  Builder ID account has no profile ARN of its own, so the probe sends the same Builder ID
  service profile that generation requests use; that fixed ARN never selects the region. An
  unreadable or unrecognised response is reported as unknown rather than as zero usage, and
  an account whose overage is enabled is not treated as exhausted merely for passing its
  limit. The operation is undocumented by AWS, so treat the numbers as best-effort.
  A non-Builder-ID account without a usable profile ARN makes no usage request; usage is
  unavailable while an earlier same-login quota bar remains visible. Known quota and
  exhaustion evidence survive restart only for the same login, each until its own reset
  or ten-minute lifetime. Missing, old, or malformed evidence becomes unknown.
  The plan's precise credit balance is retained with that identity-fenced quota reading.
  Separately, Kiro `meteringEvent` credit values are measured request spend: the last value
  within a physical response is used, and credits from separately billed sends are added.
  Token usage remains estimated; credits are never inferred from tokens. Requests with hosted
  search or image tools retain the adapter's full prompt estimate in Usage and daily activity,
  including replayed history, even when the model does not invoke those tools.
- After an admitted request, reads that account's available models from the regional management
  service without delaying the request. Cached results add model IDs to the shipped catalog.
  Empty or unrecognised replies retain the shipped list and any last good account list. Model
  membership guides eligible-account preference; unknown IDs still go upstream. Reported input
  limits inform context windows, conservatively combined with shipped limits when evidence is partial.
  Accounts that have not served have no list evidence yet.
- Participates in multi-account rotation. With two stored accounts, a request-rate refusal
  cools the refused account briefly; an exact `MONTHLY_REQUEST_COUNT` or
  `OVERAGE_REQUEST_LIMIT_EXCEEDED` refusal on HTTP 400 or 429
  excludes it until the observed reset or evidence expiry. A confirmed HTTP 403 suspension
  quarantines that account in process, while an ordinary 403 does not rotate. Reactive
  rotation remains available when `oauthAccountFailover.enabled` is false. Refusal-aware
  selection before the first send requires proactive preference, with the provider setting
  taking precedence over the global setting. A completed turn from the same login clears an
  older exhaustion verdict. Each rotated bearer carries its own profile ARN and region.

### Completion semantics

Kiro assistant text carries no dependable end-turn phase of its own. Its terminal `metadataEvent`
can carry a native `stopReason`, but Kiro can label progress prose as `END_TURN`. On tool-enabled
turns, `END_TURN` and `STOP_SEQUENCE` therefore prove only that the inference stopped; ordinary text
remains commentary and enters the one bounded completion validation.

`END_TURN`, `STOP_SEQUENCE`, or a missing stop reason may use the compatibility path. Other explicit
reasons have already terminated the inference upstream, so the adapter reports them instead of
spending another model request: an output-token limit surfaces as incomplete output that a client may continue, while
context-window exhaustion surfaces as a non-retryable context-length error rather than as truncated
output. Filtering and guardrail stops surface as filtered incomplete output, and a `TOOL_USE` stop
that arrives without an actual tool call is reported as a contradiction rather than treated as
progress.

When an ordinary client tool exists, opencodex adds a private
`codex_kiro_final_answer` tool to the upstream request; progress text streams as commentary and
cannot terminate the turn. The adapter consumes the private call, emits its answer as final text,
and never exposes the private tool to Codex or Claude Code. Because the stop reason only arrives at
the end of the stream, assistant text in a tool-enabled turn is held until either a real tool call
starts or the stream ends, then releases it as commentary unless the private tool supplied the final
answer. When the web-search sidecar is active, released
commentary still streams ahead of the terminal event; only the events needed to decide whether the
model requested a synthetic search remain buffered.

A question the model cannot proceed without is also a final answer. The injected contract tells a
routed model that when it needs a decision, a piece of information, or a clarification only the user
can give, it should deliver that question through `codex_kiro_final_answer` and stop, rather than
writing the question as ordinary text and continuing. Such a turn arrives like any other completed
answer: final text with the turn ended, not commentary and not a client tool call. Without this,
the contract described only "still working" and "fully complete", and a model holding a blocking
question had no way to say so — the observed result was a question and a self-override emitted as one
message, followed by another tool call from the same inference.

If Kiro stops without calling the completion tool, the adapter makes one continuation. Reasoning-
only retries preserve the original valid user/tool-result turn rather than manufacturing an empty
assistant message; visible progress is replayed with a non-empty adapter-owned instruction. Before
transport, the generated conversation is checked for alternating roles, non-empty structural turns,
and matched tool-use/result ids. Empty tool output receives a neutral non-empty placeholder. The
retry cannot recurse: an empty or reasoning-only retry is returned as retryable incomplete, while a
real client tool call keeps the turn open. A completion-tool answer is always emitted as
`final_answer`, even when it exactly repeats prior commentary, because phase correctness is more
important than cosmetic de-duplication. Tool-free requests retain normal text completion behavior.

The continuation's instruction tells the model that its ordinary text has not reached the user, and asks it to call `codex_kiro_final_answer` with the complete final answer if the task is complete, submitting its previous reply unchanged when that reply already was the answer. A model that answered a trivial request in plain text therefore keeps its answer, instead of being told to continue a task it had already finished.

### Reasoning effort

The GPT-5.6 family and the GPT-6 models (`gpt-6-sol`, `gpt-6-luna`, `gpt-6.1-sol`,
`gpt-6.1-terra`) use `additionalModelRequestFields.reasoning.effort`; the Claude ids listed
below use `additionalModelRequestFields.output_config.effort`.
For `gpt-5.6-luna` and `gpt-5.6-terra`, only `low`, `medium`, `high`, and `max` use the
verified native path. Their `xhigh` selection retains the previous bounded thinking
instructions in user content because that native rung has not been verified. `gpt-5.6-sol`
and the GPT-6 models keep their native `low`, `medium`, `high`, `xhigh`, and `max`
behavior through that same `reasoning.effort` field.

Kiro accepts `output_config.effort` for `claude-opus-5`, `claude-opus-5.5`,
`claude-opus-4.8`, `claude-opus-4.7`, `claude-opus-4.6`, `claude-sonnet-5.5`,
`claude-sonnet-5`, `claude-sonnet-4.6`, and `claude-haiku-5.5` at `low`, `medium`,
`high`, `xhigh` and `max`, with one exception: `claude-opus-4.6` and `claude-sonnet-4.6`
reject native `xhigh`, so that rung keeps the emulated thinking block.

Kiro has no `minimal` rung. On all nine models except `claude-opus-5` and `claude-opus-5.5`,
`minimal` keeps the emulated block instead of failing a request that worked before native effort
was enabled. Those two Opus 5 models, and the GPT models that carry native effort, reject
`minimal` with a 400 `invalid_request_error` before anything is sent.

The surfaces report that refusal differently. A Responses request puts a sentence naming the model
and the rejected effort in `error.message`. The Messages and Chat Completions paths put their fixed
condition copy there instead — `The provider rejected the request.` — because those paths replace an
adapter detail with their own sentence rather than relaying it. Only Responses names the model and
the effort. Stream and non-stream requests read identically on every surface: the refusal is raised
while the wire payload is built, so no stream has opened and no request has gone upstream.

A caller's `ultra` is reduced to `max` during parsing. The configured pins
`pinnedReasoningEffort`, `modelPinnedReasoningEfforts` and `modelPinnedEfforts` are applied later;
for models with native Kiro effort, the adapter also folds a pinned `ultra` to native `max`.
For models using emulated reasoning, a pinned `ultra` is dropped and the request is sent without
a reasoning signal.

`claude-haiku-4.5`, `claude-opus-4.5` and `claude-sonnet-4.5`, along with any Kiro
model not listed above, use emulated reasoning at every effort; an advertised effort control is
not proof of native support.

## `cursor`

**Targets:** Cursor's `agent.v1.AgentService/Run` over HTTP/2 Connect streaming at `api2.cursor.sh`
by default. With `upstreamHttpVersion: "http1.1"` (or `"h1"`), uses Cursor's HTTP/1.1
compatibility pair: `agent.v1.AgentService/RunSSE` for server output and
`aiserver.v1.BidiService/BidiAppend` for client messages.
**Auth:** Cursor OAuth/access token from `provider.apiKey` or the forwarded authorization header.

- Uses `runTurn` rather than the ordinary fetch/parse path. Requests, server events, tool arguments,
  usage checkpoints, and client replies are encoded with `@bufbuild/protobuf` schemas in
  `cursor/gen/agent_pb.ts` and framed as Connect messages.
- Decodes compressed replies asynchronously with a 16 MiB per-frame ceiling, a 200× expansion
  limit with an 8 MiB floor, and a 32 MiB cumulative allowance per turn. The allowance applies to
  frames carrying the compressed flag and counts both decompressed output and unchanged `identity`
  payload bytes. Identity frames do not reserve additional decoder output capacity. Exceeding a
  compression limit fails the turn. Releasing earlier frames does not replenish the allowance.
- Compression-limit failures use the internal transport code `payload_too_large`; unsupported
  encodings and decoding failures use `invalid_flags`. The adapter reports a sanitized error message
  without forwarding these codes to clients. Translator-buffer budget failures are reported
  separately with the public error code `translation_buffer_limit`.
- Replays conversation state through content-addressed blobs, maps server tool calls back to Codex,
  discovers live Cursor models through the protobuf `GetUsableModels` RPC, and retries only before a
  run request is committed to the wire.
- After a successful no-tool turn, the adapter keeps Cursor's returned ConversationStateStructure
  in a process-local store and reuses that checkpoint on the next validated linear continuation
  instead of rebuilding the full root history. Tool-result turns reuse the last completed-turn
  checkpoint plus only the uncovered suffix when the covered message boundary is known.
  Ref-less prefix lookup requires a remembered Cursor conversation or stable client thread
  (including the bounded Desktop session/thread fallback) and a checkpoint owned by that same
  provider conversation; otherwise it full-replays.
  Compaction, helper/shadow isolation, account/model mismatch, missing refs, decode failures,
  forced-fresh recovery, and invalid_argument retries fall back to the existing full replay. A
  process restart drops the in-memory store and full-replays. Cursor Connect still does not expose
  authoritative cache_read_tokens, so OpenCodex usage is not a cache-hit counter.
  The bounded Desktop fallback stores only a process-local HMAC-derived owner; raw session/thread
  headers and OAuth/authorization material are never written to checkpoint state. Cursor's
  OAuth-backed live transport and account-filtered model discovery remain experimental; see the
  [provider guide](/guides/providers/) and [Cursor provider configuration](/reference/configuration/providers/#cursor-provider-adapter-cursor)
  for login and transport settings. Checkpoint reuse itself is automatic and has no user setting.
- External-model tool continuations keep the latest actual user request in the active action;
  automatic summaries and standalone ambient-browser context remain historical context.
  Blank or image-only user input does not revive an older request. Grok 4.6 code-mode guidance
  requires explicit result emission and never assumes an empty completed cell emitted output.
  Missing output calls for a read-only state check, not replay of a completed side effect.
  Repetition advice resets on a new user/developer turn and permits requested polling.
  If carried checkpoint roots exceed the replay
  budget, available history is rebuilt under the same limits. These repairs do not guarantee
  identical wording or reasoning behavior between Cursor and xAI routes.
- Honors `upstreamHttpVersion` for both live model discovery and inference. `auto`, `http2`, and `h2`
  preserve the existing HTTP/2 transport; only `http1.1` and `h1` select compatibility mode.
- Exposes Cursor Router as `cursor/auto` plus explicit `cursor/auto-cost`,
  `cursor/auto-balance`, and `cursor/auto-intelligence` entries. Explicit levels are encoded in
  `requested_model.parameters` while the legacy `cursor/auto` entry retains the account/team default.
- Sends regular `cursor/grok-4.5` tiers with Cursor's exact live-discovery wire ids
  (`cursor-grok-4.5-low`, `-medium`, or `-high`). Keeps `cursor/grok-4.5-fast` selectable while
  sending the canonical `grok-4.5` model with separate `effort` and `fast=true` parameters.
- Cursor-native local filesystem/shell/network execution is denied by default. Explicit `mcpServers`
  and `desktopExecutor` integrations have separate opt-ins; `nativeLocalExec: "on"` enables the
  broader built-in executor and bypasses Codex approval/sandbox semantics, and legacy
  `unsafeAllowNativeLocalExec: true` remains equivalent only when `nativeLocalExec` is unset.
  Foreground `shellArgs` and `shellStreamArgs` are an exception: both are rejected before spawn
  on every platform until kernel-backed descendant ownership is available. Use client shell tools;
  background-shell execution and other native operations retain their existing policy.
- The denial reply follows the request catalog. Explicit Claude-family Cursor models receive
  factual wording that names the available tools without instructions to hide or avoid discussing
  the redirect. Factual routing commentary can precede the next tool call without ending the turn.
  When no client or configured MCP tools are available, Claude models are asked to answer without
  tools or report the limitation instead of calling nonexistent shell/edit tools.
  Other models, including Auto/default, retain the existing silent-redirect wording and commentary
  guard. Tool availability, execution policy, and approval/sandbox behavior are unchanged.
  In code mode — a freeform unified `exec` and no bare shell bridge — the redirect points inside `exec`, where
  shell, file, search, and fetch are nested `tools.<name>(...)` helpers of the JavaScript cell,
  and never recommends the top-level shell bridge code mode does not expose. Cursor can defer the
  Codex tools, `exec` included, behind its own `GetDynamicTools`/`CallDynamicTool` pair, so
  code-mode guidance tells the model to call `CallDynamicTool` with namespace
  `opencodex-responses` and the listed tool name when a listed tool is missing from its top-level
  list. A model can still try a Cursor-native tool first; that attempt is denied as before. A flat catalog that
  carries `shell_command`/`exec_command` or a non-freeform unified `exec` keeps the bridge wording;
  a catalog that carries neither — an orchestrator client exposing only its own Responses tools,
  for example — is redirected to the request's actual wire names, so the model is pointed at a
  tool that exists rather than at an alias it cannot see.
- A unified diff sent to `apply_patch` is converted to a Codex patch when its file lines have the Git
  form `--- a/name` and `+++ b/name`, with `/dev/null` for an added or deleted file. A date after such
  a name, as `diff -u` writes it, is ignored, and file mode changes in such a diff are left out.
  - A name in double quotes can contain the octal bytes that Git writes for non-ASCII characters. They
    are read as the real name. The diff is not converted if a name cannot be read reliably, for example
    because it has another escape, or octal bytes that are not valid UTF-8 or stand for U+FFFD. It is
    also not converted if path cleanup in OpenCodex or Codex would remove white space at the start or
    end of a file name. Spaces at the end of a file line count only when Git's tab follows them.
  - Cursor leaves the entire diff unchanged if a file name appears on the wrong side or the file
    lines disagree with `diff --git`, a rename, or a new or deleted file mode. Codex can then reject
    the patch before changing any files.
  - Use Git prefixes throughout. Plain names such as `--- old.txt` and `+++ new.txt` prevent conversion.
    A deletion can use `--- old.txt` if `diff --git a/old.txt b/old.txt` confirms the name.
  - One file that is binary, copied, or renamed without text changes keeps the whole diff from being
    converted.
  - A diff of several files without `diff --git` lines is usually still split correctly when the line
    counts of a hunk are off by one, but the text can be ambiguous. A pair of file lines with two
    different names, as in a rename, can be read as an edit of the file before it.
  - Without `diff --git` lines, a `--- a/name` line and a `+++ b/name` line with the same name right
    before `@@` always start a new file, even in a diff of one file with exact counts. If a hunk ends
    by removing the text `-- a/name` and adding `++ b/name`, these two edits are lost and the next
    hunk is applied to `name`.
  - `diff --git` lines with exact hunk counts avoid the last two cases.
- A recognized Cursor data-policy gate is reported with its title, the action it requires, and the
  Cursor Dashboard review URL instead of a bare `failed_precondition: Error`. Recognition is limited
  to the known structured detail: unknown or malformed details keep the generic Connect error, no
  upstream text, button, URL, or consent action is forwarded or executed, and the failure stays
  non-retryable. Reviewing and accepting a data policy remains a user action in Cursor itself.

Codex-compatible shell schemas retain sandbox permissions, justification, reusable
prefix rules and login mode. Freeform tools expose one required string `input`
and preserve its tool-specific guidance, such as the required patch envelope;
bare `exec_command` and `shell_command` names are reserved for non-freeform shell
bridges. Namespace a custom freeform tool that uses either name. These schema
declarations do not grant approval or change execution policy.

## `devin`

**Targets:** Cognition's `exa.api_server_pb.ApiServerService/GetChatMessage` over HTTPS Connect
streaming at `server.codeium.com`.
**Auth:** Devin/Cognition API key from `provider.apiKey` or the forwarded authorization header.
Login first tries to import the credential the installed Devin CLI already holds: `devin auth
login` completes the CLI's own PKCE sign-in and writes a `devin-session-token` to its
`credentials.toml`, which is the same credential `SeatManagementService.RegisterUser` mints for a
browser sign-in. When no usable CLI credential exists, login falls back to Auth0 browser sign-in
and exchanges the pasted token via `RegisterUser` for a long-lived API key. `devin-cli` survives
only as a deprecated alias — `ocx login devin-cli` still routes to `devin`, and a saved
configuration that names the old id is rewritten at startup.

- Uses `runTurn` rather than the ordinary fetch/parse path. Requests and server events are encoded
  with manual protobuf framing in `devin/cloud-direct/wire.ts`; the ordinary `buildRequest` /
  `parseStream` path is disabled.
- Named conversations reuse a trajectory across sequential turns, scoped to the resolved credential
  and tenant host. Own-thread identity takes precedence over session markers (`session_id`,
  `session-id`, or `x-session-affinity`). When an own-thread identity and a nonempty
  `x-codex-parent-thread-id` are both supplied, their pair identifies the conversation,
  so equal own IDs under different parents remain separate. Standalone own and session-only
  identities retain their existing precedence; a shared parent alone is not a conversation identity.
  Overlapping turns receive distinct IDs. The proxy retains at most 256 entries in memory,
  evicts only inactive entries, and releases claims after completion, failure, or cancellation.
  Restarting the proxy clears retention. Unnamed calls continue allocating an ID per request.
  This supports continuity but does not guarantee an upstream cache hit or a particular saving.
- Reasoning continuity carries provider signatures across turns. If Cognition refuses a signed
  Anthropic replay before visible output, Devin retries once with the signature withheld and the
  thinking text preserved. Responses clients keep live text/tool streaming: a late turn signature
  receives its own output index after the owning item closes, avoiding duplicate text and
  unfinished-tool errors in index-keyed clients. Replay pairs the trailer only with adjacent
  assistant output; matching IDs are checked when present, while ID-stripping clients remain supported.
- Live model discovery via `GetCascadeModelConfigs`; the static seed is filtered against the
  account's live roster so models not on the plan drop out instead of failing at request time.
- Tool definitions are encoded in the request and tool-call events are decoded from the response
  stream. Cognition enforces a per-tool-description length limit (6,998 chars) and an exact-phrase
  blocklist; the adapter sanitizes known triggers and truncates over-long descriptions before
  encoding. Known trigger rewrites also apply to the leading system prompt (request field #2).
- `OPENCODEX_DEVIN_SANITIZE_DATA_SURFACES` is off by default and enables only for the exact value
  `"1"`; an unset variable or any other value leaves history data outside the sanitizer. When
  enabled, it also rewrites joined message text (#3), tool-call `arguments_json` (#6.3), image
  captions (#10.3), and replayed thinking (#11). Tool names, tool-call IDs, and image bytes remain
  untouched. This changes literal history received by the model, including quoted file content
  and tool arguments. If a rewrite changes thinking, that prompt sends the rewritten #11 text
  without its original #12 signature or #18 signature type. Unchanged thinking preserves both
  signature fields byte-for-byte, even when another data field changes; signature-only replay
  also remains intact. Rewritten thinking therefore uses unsigned replay, which can weaken
  signed reasoning continuity for that turn. This option does not guarantee upstream acceptance.
- Devin/Cognition API keys have no refresh endpoint. If Cognition rejects a stored key with 401,
  OpenCodex marks that account for reauthentication and can use another signed-in account for
  the turn. Run `ocx login devin` again for a revoked browser-login key. A CLI-imported account
  can follow a later `devin auth login` key rotation only when its stored account ID or email
  matches the minted CLI identity. Imports without a stored identity require an explicit
  `ocx login devin` after rotation. A legacy `devin-cli` slot for that same account may already
  hold the new key; a different account holding it blocks adoption. If the CLI file is
  temporarily unreadable or the identity check is unavailable, retry after it recovers. A paused account stays paused
  during this recovery and returns 403.
- Only the credential is local when the CLI import path is used. The turn itself goes to
  Cognition either way, so the import and browser login paths differ in nothing but where the
  credential came from. Install the CLI with
  `curl -fsSL https://cli.devin.ai/install.sh | bash` or `brew install --cask devin-cli`, run
  `devin auth login` once, then add the provider.
- An earlier build shipped a second adapter under the id `devin-cli` that ran the turn as an
  Agent Client Protocol session against a local `devin acp` child process. It is gone. A saved
  configuration that still names that adapter is rewritten to `devin` at startup, including a
  custom-named row such as `"devin-acp"`.
- The chat request is calibrated, not guessed. Three things gate it together: the credential is the
  session token doubled and dash-joined in an `Authorization: Basic` header while the protobuf body
  keeps one copy, the request envelope goes up uncompressed, and `Metadata` #31 carries a
  732-character device fingerprint whose length — not value — the service checks. Inside
  `CompletionConfiguration`, #2 is the output cap and #3 is `max_newlines`, sent at a fixed large
  value; swapping those two makes every turn fail with an opaque `invalid_argument`. With no caller
  or configured cap, the output cap is the selected model's own ceiling from the catalog, and 8192
  only when the catalog is unavailable. A temperature of exactly 0 is refused, so
  it is clamped to the smallest accepted value.
- A pre-output 429 with a stated recovery delay is surfaced immediately by default, releasing the
  admitted turn's shared capacity. Set `OPENCODEX_DEVIN_STATED_RESET_WAIT_MS` to a positive cumulative
  allowance in milliseconds to wait for the full stated delay and replay the same request up to twice.
  The allowance has a one-hour ceiling; an absent, empty, invalid, or negative value disables waiting.
  An opted-in standalone wait keeps the HTTP turn and its shared active-turn slot open throughout the delay.
  Streaming turns start SSE on a safe cooldown heartbeat, then schedule heartbeats every 500 ms or less
  during the wait so the stall watchdog stays fed. A later pre-output 429 may still rotate to another
  eligible OAuth account; without one it is reported inside the already-open stream. Buffered Grok
  turns retain an HTTP 429 and `Retry-After` on a final refusal.
  Combo children surface the pre-output 429 immediately, even when waiting is enabled, so the combo
  can try its next target without holding an uncommitted response. Delays exceeding the remaining
  allowance on standalone turns surface the original 429 without an early retry. The
  final 429 preserves the stated delay as a cooldown hint. A `~` in its message marks a delay recovered
  from a secondhand trailer sentence rather than an exact header value.
- For Codex Responses streams, known typed rate-limit failures with a valid delay are normalized to
  `rate_limit_exceeded` with `Please try again in Ns.` before the original redacted detail.
  This lets Codex honor the stated delay and use its native reconnect notification without
  adding a reasoning item to conversation history. Client retries are finite and controlled by
  the client's `stream_max_retries`; this does not promise recovery after app shutdown or restart.
  Leave `OPENCODEX_DEVIN_STATED_RESET_WAIT_MS` unset or `0` to let the client own the wait.
  A positive proxy allowance keeps the existing proxy-owned wait; the client only learns of a
  final refusal afterwards, and client retries can multiply the proxy's per-request attempts.
  Combo target/account failover and Grok HTTP 429 handling retain their existing ordering.
  The exact UI placement and text depend on the Codex version; this is not a custom countdown.
  Message-only rate-limit errors use the same longest-delay-first formatting. Typed errors
  without a usable delay retain their original code. Client retries create new HTTP requests;
  they do not share one proxy request's send counter or cumulative wait allowance. This
  compatibility mapping does not replace the controls of an explicitly enabled proxy wait.
- Experimental unofficial bridge; not shown in the dashboard preset by default. See the
  [provider guide](/guides/providers/) for login instructions.

The model id you pick is a model family, and the reasoning effort picks the
variant. With no effort, the family's own default variant is used: `swe-1-7`
selects `swe-1-7-medium`, `swe-2` selects `swe-2-high`, and `swe-2-1` (SWE-2.1)
selects `swe-2-1-medium` even though the catalog's bare `swe-2-1` row is its Low variant. An effort changes only
the effort and lands on the lowest variant at or above it, or the highest one
below when nothing is above, so a missing rung never turns reasoning down:
`swe-1-7` at `high` selects the Max row `swe-1-7`, `swe-2` at `low` selects
`swe-2-medium`, and `kimi-k3` at `medium` selects `kimi-k3-high`. `fast` selects the Fast variant and `1m`, `max-1m` or `none-1m`
the 1M-context variant where the family has one; otherwise they change nothing.
A suffixed id such as `claude-opus-5-high-fast` keeps its variant without an
effort, and with one keeps its Fast and context settings unless that would lower the
effort: with no Fast row at or above the effort, the regular row is used instead.
An id naming a variant your account has disabled is sent as named when the effort
still lands on it, so the request fails with that variant's own error rather than
quietly switching tier. Resolution never moves
to another family. When the account catalog is unavailable, the effort is
appended to the id instead, except on SWE-2 (Medium, High, Max) and SWE-2.1
(Low, Medium, High, XHigh, Max), where it still rounds onto one of the family's
own lanes and `fast`, or an id ending in `-lightning`, selects that lane's
Ultrafast row.

## `zed`

**Targets:** Zed Hosted AI's `POST /completions` endpoint at `cloud.zed.dev`.
**Auth:** Zed native-app account identity plus access token, exchanged for a short-lived LLM token.

- Uses the native RSA callback login (`ocx login zed`) and pairs the returned `user_id` with the
  access token for account-scoped user and organization lookups.
- Wraps the existing Anthropic Messages, Google Gemini, OpenAI Responses, and xAI Chat builders
  inside Zed's provider envelope, then unwraps Zed's NDJSON/SSE events back into `AdapterEvent`.
- Fetches a bounded, account-scoped live model roster for display and provider-family inference;
  the roster is not a model allowlist, so a caller-supplied model id is still forwarded.
- Experimental, unofficial, and not endorsed by Zed. Using it may break Zed's terms of service
  and can get the Zed account limited or suspended; that risk is the user's to accept.

## `agy-acp`

**Targets:** the official Antigravity CLI (`agy acp`, 1.5.3 or newer) as a local child process over the Agent Client
Protocol v1 (newline-delimited JSON-RPC on stdio).
**Auth:** none in OpenCodex; the CLI owns its Google sign-in.

- When the desktop app starts its bundled proxy, the proxy inherits `OCX_AGY_ACP_DELEGATION` from the app's own
  environment. Connecting to an existing proxy leaves that proxy's setting unchanged.
- `runTurn` only: drives an ACP child process (`initialize`, `session/new` or `session/resume`, `session/set_config_option`, `session/prompt`).
  When the CLI advertises `sessionCapabilities.resume`, an initialized child can stay alive for up to 15 minutes (up to 8 live processes) to serve a matched follow-up directly via `session/prompt` without re-spawning.
  The model and thinking level are selected through the options the CLI advertises; the selected Gemini model must be
  confirmed before the prompt and stay selected during it, or the turn fails closed.
- The conversation is flattened into one text prompt; system and client-tool instructions travel on `session/new` when
  the CLI advertises either `sessionCapabilities.systemPrompt` or `_meta.antigravity.systemPrompt.append`. The flattened
  prompt bounds total text (including any fallback instruction prefix) to 180,000 UTF-8 bytes so multi-byte histories stay
  within the CLI's request budget, preserves recent anchors and paired tool calls/results contiguously from newest
  backwards, and opens with a fixed `[truncated]` notice when older history is cut, telling the model that earlier history
  was omitted or shortened to fit the budget. A tool result that carries media is replayed as its own text, with image
  blocks in place and document, audio and video parts as short markers, never as JSON or encoded data. When the CLI
  lacks separate system prompt support, the system block is prepended to the flattened prompt and shares that UTF-8 budget.
- With automatic tool choice, a client tool catalog over the bridge's 128-tool limit still works when it is a Codex
  code-mode catalog (one freeform `exec` that advertises `ALL_TOOLS`, and no separate shell tool): only `exec` (and
  `wait`) is listed for the model, which calls the other helpers inside `exec`. Any other oversized catalog fails
  with an error that names the tool count and the limit.
- ACP has no way to force a tool call, so a forced `tool_choice` (a named tool, `"required"`, or allowed tools in
  required mode) is refused with `invalid_request_error` before the turn starts: HTTP 400, or an error event when
  the response is streamed. Send `"auto"` or omit it.
- Each ACP prompt accepts at most 100 inline image parts. Retained images over the per-image (4 MiB) or total (6 MiB)
  encoded limits are re-encoded smaller before the prompt is sent, oldest first; a valid image that still cannot fit is
  replaced by a short text note instead of failing the turn. An oversized image that cannot be decoded still fails the
  request with the size error. A retained continuation applies these limits to its new delta unless ACP requires a full replay.
- When the CLI advertises `sessionCapabilities.resume`, eligible completed `end_turn` and captured client-tool turns retain their ACP session ID and private workspace (up to 64 entries, 30 min TTL).
  A follow-up on the same local WebSocket, under the same admission and conversation, with the same model, selected Antigravity account, and system text
  either reuses the live child (when the effective client tool catalog, including tool choice, and CLI binary are unchanged)
  or resumes via `session/resume` with only the new messages; otherwise, or if resume fails, names another session ID, or
  its reply carries no usable model selector, the turn falls back to `session/new` with full replay. A tool-result follow-up whose earlier history changed (for example
  after client-side compaction) retires the kept session and starts fresh. HTTP requests follow
  [session reuse over HTTP](#session-reuse-over-http). Revoking an API key retires its sessions. Reconnects, explicit branches, and frames whose metadata names another thread or forks away
  from the socket's thread start fresh. A frame that starts a new history (`history_initialization: "new"`) also starts fresh. Codex Desktop repeats that marker on every tool round of the turn, so a repeat that immediately follows it on the same socket, for the socket's thread, the same `turn_id` and `request_kind: "turn"` with no fork parent, keeps the socket's retention scope; the kept session is still matched against the model, system text and history as above.
- The context in use reported to the client never falls below the size of the client's own transcript. A resumed
  session receives only the new messages and a full replay is clipped to the 180,000-byte budget, so the CLI's own count
  can be far below the history Codex holds and later replays in full to another model. Usage therefore reports the larger
  of the CLI's checkpoint and an estimate of the whole request (system text, history, tool results and tool schemas) as
  the context in use (`total_tokens`). Request logs and cost keep the CLI's own input and cache counts. When that
  history nears the window, Codex's automatic compaction runs on this provider unless the row is restricted. The refusal then asks the user to run
  `/compact` or to route automatic compaction to another model with `compactionRouting` (its `triggers` must include `"auto"`).
- For replay troubleshooting, enable provider debug with `ocx debug provider on`. Every translated `session/prompt`
  emits `agy-acp:prompt-delivery` with `mode` (`"full-replay"` or `"resume-delta"`), ingress/prompt byte counts, the
  180,000-byte budget, total/kept/dropped/clipped block counts, image count, and whether the selected user anchor (the
  latest substantive user block, or the last nonblank metadata-only user block when no substantive user message exists)
  was preserved or clipped. When history is clipped, `agy-acp:prompt-budget` additionally reports pre-clip ingress and
  post-clip prompt byte counts, block counts, image count, and the same anchor flags. The byte counts measure the
  flattened prompt text, where each inline image is a short placeholder; image payloads are sent as separate blocks and
  are limited by the per-image and total image caps instead. Every nonblank user block newer than the latest substantive
  request is kept as a priority block too, even when it looks like client metadata. `agy-acp:failure` reports a fixed
  failure code. None of these diagnostics includes prompt or child text or content hashes.
- Permission requests are answered `cancelled`, file system and terminal requests from the CLI are not executed, and
  errors carry fixed text: the CLI's stderr and its error messages are never returned. Every
  `session/new` and `session/resume` disables `agy`'s built-in local file, command, and subagent tools (while keeping
  `search_web` enabled), with or without client tools. Client tools staged via the `opencodex` MCP server are ordered canonically for prompt-cache stability. If
  a refused built-in tool permission ends with `end_turn` and empty output, OpenCodex returns `502 agy_acp_cancelled`
  instead of an empty `200` (`max_tokens` still returns a truncated result). Mid-turn RPC quota errors map to fixed
  `agy_acp_quota_exhausted` (`rate_limit_error`, with any strictly validated RFC 3339 reset timestamp), returned as HTTP
  `429` before output streams or as a `response.failed` event on an already-started HTTP `200` Responses stream;
  transient transport drops fail retryably without keeping the wedged child, and corrupted thinking signatures retire
  the session ID so the next turn starts fresh via `session/new`. Cleanly idle-reclaimed sessions suppress `agy`'s false
  `"server restart"` notice on the first cold-resumed turn.
- OpenCodex scans answer and reasoning text for supported credential patterns, including values split across ACP frames.
  For quoted JSON OAuth fields, whitespace and line breaks around the colon can also span frames.
- A private workspace starts empty when created (containing only its own empty temp directory) and may persist across matched follow-ups of the same session.
  Before a retained workspace is removed or handed to a new child, cleanup waits for the previous child's process tree to exit; when that cannot be confirmed, the workspace is retained.
  On POSIX, cleanup confirms that the CLI's process group is gone before removing the workspace.
  A descendant that deliberately leaves the group is outside that check. Removing the workspace exposes no
  pre-existing user files.
- Offline `agy --version` probes use only the minimal scoped environment allowlist. Networked `agy acp --sandbox`
  subprocesses (turns and live model discovery) inherit host proxy and CA trust variables (`HTTP_PROXY`, `HTTPS_PROXY`,
  `ALL_PROXY`, `NO_PROXY`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `AGY_CA_CERT`, `NODE_EXTRA_CA_CERTS`) with loopback bypass (forwarded without
  provider-egress validation) or apply the provider row's validated `proxy`/`noProxy` override (see
  [provider proxy settings](/reference/configuration/providers/)). Malformed provider `proxy`/`noProxy` settings prevent
  launching the networked ACP subprocess (the offline version probe may already have run): inference turns fail with
  fixed HTTP `400 agy_acp_invalid_proxy` without exposing URLs or credentials, while live discovery reports a provider
  failure so the catalog records `provider` and falls back to the stale or configured catalog.
- `end_turn` completes; `max_tokens` truncates the answer. A `refusal` ends a Responses stream with `response.failed` and `invalid_prompt` so Codex stops retrying.
  `max_turn_requests`, an unrequested `cancelled` and an unknown stop reason fail the turn.
- Every request the proxy admits can use the provider by default. With `restrictToLocalInteractive: true` on the row, or
  `OCX_AGY_ACP_DELEGATION=0` in the environment that starts the proxy, it refuses subagent, spawned-thread, Codex memory
  and automatic compaction turns, combo members and combo decision calls, subagent-fallback routing, and requests that are
  not local. Chat Completions, Responses and Responses Compact then return `403 agy_acp_interactive_only` or
  `403 agy_acp_local_only`. Gemini and Ollama generation routes apply the same policy and return HTTP 403 in their native
  error format. Responses WebSocket applies the automatic compaction check to each frame. Manual compaction remains
  available. OpenCodex determines locality from the observed connection and refuses requests carrying recognized
  forwarding headers. A loopback relay or SSH port forward that adds none can still appear local, so declare the reverse
  proxy in `dashboardTrustedProxy` or keep this port out of the relay. `OCX_AGY_ACP_DELEGATION=1` allows requests even on a
  restricted row, and a `1` in a project `.env` file is ignored.
  See the [API-key catalog](/guides/api-key-catalog/#antigravity-cli-acp-local).

## Session reuse over HTTP

Local CLI and app-server providers (`antigravity-acp`, `cursor-acp`, `grok-acp`, `claude-cli`, `codex-app-server`)
can continue a kept session on the next Chat Completions or Responses request. Two conditions apply:

- **The caller is known.** Send a current OpenCodex API key, or call without one from a client on the same machine.
  A request without a key that a tunnel or reverse proxy marks with forwarding headers starts fresh. A raw TCP
  forward such as `ssh -R` adds none, so its clients count as local. Callers with
  different keys, or with a key and without one, never share a session.
- **The request names its conversation.** OpenCodex reads the `thread-id` header first. Without it, the first of
  `session-id`, `session_id`, `x-session-id`, `x-session-affinity`, `x-opencode-session`, `x-conversation-id` and the
  body field `prompt_cache_key` applies. Values longer than 256 characters are ignored.

Use one value per conversation. The history, model and system prompt must still match, so a reused name alone never
continues another conversation. A request with `previous_response_id` or `conversation` starts fresh, and Messages
requests need a `thread-id`. Aside sends `session_id` once its profile is exported again.

## `azure-openai` (alias: `azure`)

**Targets:** **Azure OpenAI**. Wraps `openai-responses` (so also `passthrough: true`).
**Auth:** `key` via the `api-key` header (not Bearer).

Azure requests omit the unsupported output.encrypted_content entry from include,
while retaining reasoning.encrypted_content and all other entries. This also applies
to openai-responses configurations targeting a resource under .openai.azure.com.
When no entries remain, include is omitted.

- Delegates request building to the Responses passthrough, validates that `baseUrl` contains no
  unresolved template placeholder, and replaces `Authorization` with `api-key`. The configured URL
  targets Azure's v1 Responses API directly, so the adapter does not append `api-version`.
- Shares the Responses recovery for reasoning state another provider produced: after a
  `400 invalid_encrypted_content` it resends once without that state. See
  [Proxy formats](/reference/proxy-formats/) under "Switching providers in an existing conversation".

## Image utilities (`image.ts`)

Shared helpers used by the vision-aware adapters:

- `parseDataUrl(url)` — split a `data:<type>;base64,<data>` URL into `{ mediaType, base64 }` for
  Anthropic/Google image blocks.
- `contentPartsToText(content)` — flatten content parts to text for text-only tool messages
  (an undescribed image becomes a short `[image]` marker, never a token-exploding base64 blob).

## Grok Build terminal snapshots

Requests marked with `x-opencodex-grok: 1` opt into a narrow Responses terminal
repair. If `response.completed.response.output` is missing or empty, opencodex
can reconstruct it from real, uniquely indexed, contiguous `output_item.done`
items whose raw fields satisfy the supported shapes. Deltas alone do not create
output. Malformed, contradictory, duplicated, gapped or oversized evidence keeps
the empty terminal unchanged; failed and incomplete responses never become success.

The marker is a client-selected compatibility option, not authenticated identity
or a permission grant. Unmarked clients retain their existing behavior. This
repair runs before the separate provider `responsesSnapshotRepair` option and
does not enable that broader lifecycle repair. Existing tool-search, custom-tool,
function-completion and undeclared-tool handling keep their established order.

### DeepSeek and Claude Code Artifact

For the official DeepSeek Chat Completions endpoint, opencodex relaxes regex and
`anyOf` constraints in Claude Code’s built-in `Artifact` tool schema to avoid
schema-validation HTTP 400 errors. Strict mode is omitted for this tool. Fields
defined only inside an `anyOf` are no longer constrained by that union; the tool
must validate its inputs. Other tools and providers retain their existing behavior.

## Microsoft 365 Copilot

The `m365-copilot` adapter owns native Microsoft ChatHub WebSocket turns from `runTurn`. It reuses Chat tool lowering internally and emits the normal OpenCodex events; it requires no separate compatibility server. See [setup and limitations](/guides/m365-copilot/).
