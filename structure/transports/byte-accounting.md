# Byte Accounting

Native result continuations and function-result injection follow [the mode-specific result and control contract](streaming-health.md#experimental-native-function-result-injection); this surface does not infer upstream support or alter its defaults.

Native steering follows [the shared WebSocket contract](streaming-health.md#experimental-native-mid-turn-steering); this surface's defaults remain unchanged.

Translated Chat inline-image normalization keeps retained wire bytes in its aggregate budget while process-wide native-decode admission and a decoded-pixel ceiling bound memory outside that byte accounting.
Microsoft 365 Copilot's bounded UploadFile workspace uses the provider_image_upload observation; its [provider contract](../providers/m365-copilot.md) defines image limits and conversation-bound attachment ownership.

Responses body-reader limits and lifetime handling follow the
[core module ownership](responses.md#core-module-ownership). Raised HTTP concurrency follows the separate admission contract below.

How opencodex measures request and stream bytes without allocating copies solely to count
them. These contracts are shared by request parsing, SSE rewriting, the provider adapters and
the translator budget, which is why so many documents link here rather than restating them. Response-attached WebSocket telemetry follows the [stage record identity contract](responses-wire-shapes.md#passthrough-sse-stream-shapes-314). Cursor's localized native-shell names follow the [routing-commentary guard contract](../providers/cursor.md#cursor-native-exec).

## Request-copy accounting

### DeepSeek image replay

First-party DeepSeek Responses bodies above 40 MiB can use
`src/server/responses/deepseek-image-files.ts` during credential-bound adapter construction.
Explicit per-model `modelCapabilities.<id>.deepseekImageFiles: true` declarations give owner consent
to separately persisted files; absent or `false` disables uploads. Only HTTPS api.deepseek.com
Responses POSTs for opted-in models qualify. The adapter captures the exact final wire model
before serialization, so unlisted models never enter the bounded preparation pool; the helper
also checks the parsed body model before uploading.

Old inline images become byte-identical Files references until the body is at most 32 MiB.
Files request one-hour expiry. The 512-entry cache holds credential/image hashes and opaque ids,
never plaintext credentials or images; expiry is at most 50 minutes and respects earlier server expiry.
Partial successes survive until expiry and can be reused on retry with the same credential.
Low-detail images stay inline; errors preserve client history and do not replay inference.

A 128 MiB repair-input ceiling and two concurrent preparations bound the additional workspace.
The translator budget observes the parsed string copy, conservative base64/decoded/Blob/multipart
workspace and replacement serialization; all temporary observations release on success, failure
and cancellation. These are externally capped observations, not permission to exceed arbitrary
translator collector limits. The original request and final retained wire body retain their existing owners.

Uploads use the selected provider transport, pacing and physical credential-generation fence.
A queued dispatch rebuild already holds its enclosing provider concurrency lease: only that nested
upload skips a second concurrency acquisition but still acquires an interval-only pacing slot,
avoiding a limit-one deadlock without bypassing upload rate limits or admitting a new turn.
The existing final physical-send fence still guards inference. Caller cancellation and a 60-second
upload deadline cover uploads and bounded response reads. Usage and client compaction stay truthful.

The optional Advisor protocol guard follows the [Advisor retention contract](../advisor.md#optional-subsystem-boundary).
Its raw leg, reconstruction and appended replay history use independent local counters, also
charged to the request translator budget when supplied by delivery or empty-completion retry.
These charges do not borrow the bridge's WeakMap event leases or the parser's call leases.

ACP host-tool capture uses the iterative JSON byte counter with depth and value-count limits
before serializing arguments for the host. The [adapter contract](../adapters/registry.md) defines the limits. Claude Messages translation charges same-model native reasoning incrementally during decoding, at the memory the decoded blob holds: one byte per character, or two when it needs UTF-16 storage. That charge is released immediately before the full translated body is charged as `request_copies`, because the body owns those same replay strings. The Antigravity direct plan retains its separately decoded conversation until the plan is released. The translated body reaches the Responses handler as parsed data bound to its one internal Request (`src/server/claude-internal-request.ts`), so no JSON string or UTF-8 copy exists to reserve. `src/lib/detached-json.ts` gives that Request its own containers, sharing only immutable strings, so the contents of string values are not copied. Building it reserves three times the body's serialized size without those contents, and then keeps that size as a charge. Object keys, numbers, punctuation and the quotes of strings all count. This is the reservation the former serialization made, minus the text it no longer copies, so no body is charged more than before. tests/claude-integration/claude-request-copy-budget.test.ts checks that. This budget counts serialized size. It does not bound the memory that a body's objects and arrays take, which can be larger. JSON strings built after the handoff are not part of this charge, and were not before. Compaction recovery and the OpenAI Chat adapter reserve theirs in the same budget. The OpenAI Responses adapter only records its final body, and a Combo child's request is not counted. Nor is it an upper bound for text. It counts JSON UTF-8 bytes, while one character above U+00FF anywhere in a request, such as an emoji, makes the parser store all of its strings at 2 bytes per character, so text can hold up to twice what is charged. JavaScript cannot see how a string is stored, and charging double for every such request would refuse long conversations that fit today (#10014). A replay-related translation-buffer refusal recommends switching models before `/compact`, since compaction on the same model replays the same history. tests/claude-integration/claude-native-replay-budget.test.ts covers admission and refusal, and `claude-native-reasoning-flood.test.ts` beside it covers the full two-turn replay.

Native Ollama late-output attribution uses `src/lib/json-byte-size.ts` to count the
parts as one JSON string before constructing its caption. The exact count includes
one pair of quotes, escaping, UTF-8 and surrogate pairs spanning parts, without a
joined or encoded measurement copy. The cumulative 256 KiB request budget admits
its exact boundary; tests/providers/ollama/ollama-native-v4.test.ts covers this rule.
Adapter-build budget refusals use the existing HTTP 413 formatter in initial and recovery
builds. Its wire error type/code is `request_too_large`, with the standard translation-buffer
message; `translation_buffer_limit` is the internal verdict. Ollama endpoint and adapter
abort-guard regressions cover refusal before the initial send or any recovery send.
Existing client-cancellation and deliberately preserved recovery-refusal precedence remain.
The late-attribution refusal is the one exception to that message: it throws
`OllamaLateAttributionBudgetError`, which reports the full 256 KiB limit, and
`lateAttributionLimitResponse()` in `src/server/responses/context-overflow.ts` returns the same
413 `request_too_large` wire with a proxy-owned message that names the cause, the limit and the
recovery (start a new thread). It is deliberately not a context overflow: a compaction on the
same Ollama route resends the same history and is refused again. A combo member's refusal
reaches the client only as that literal constant envelope (`isLateAttributionRefusal` requires
the exact constant, the local wire code, status 413 and a replayable attempt); every other
classification input is left untouched.

The Google tool-schema loss report retains fixed categories, bounded counts, and endpoint class
only. It copies no request content and adds no bytes to the upstream wire; see the
[Google provider contract](../providers/google.md#google-tool-schema-loss-reporting).

`src/server/request-decompress.ts` observes decoded text and reserialized JSON UTF-8 sizes without
encoded counting copies, drops the boxed wire `Uint8Array` after decoding, clears decoded bytes
after text decoding, and clears the JSON string right after `JSON.parse` before serialized-size
measurement and awaiting reservation settlement so wire, decoded, text, and parsed copies do not
overlap. Parsed-body accounting still uses the byte length of `JSON.stringify(parsed)`: numeric normalization can make it
larger than the input text. `src/server/json-serialized-bytes.ts` walks iteratively to avoid stack overflow and counts long escape-free strings as UTF-8 bytes plus two quotes.
JSON declarations of 2–16 MiB can guide buffer growth, never admission. When both declared and received sizes reach 2 MiB, JSON decoding uses a view; multipart keeps an exact-size buffer.
Wire and decoded sizes are captured before release, so request-body facts,
translator-budget observations, inbound reservations, limits, and error envelopes are unchanged.
tests/usage/request-decompress.test.ts covers wire-copy release, exact accounting across codecs and Unicode/numeric normalization, UTF-8 counting without encoded copies, release after malformed or optional empty input, and serialized-length parity with `JSON.stringify` including nesting it cannot walk.

An encoded request body's decoded size is bounded by its ratio as well as by the inbound limit (#3023): `decodeRequestBody` passes zlib a `maxOutputLength` of max(8 MiB, 200 x its wire bytes), never above the inbound limit (`compressedBodyDecodeLimit`), so inflation stops there and memory and time are bounded by it. A 2,067-byte zstd frame inflates to 64 MiB, so before this bound one tiny request could allocate up to the whole inbound limit. A body past the ratio bound fails with `CompressionRatioExceededError`, a `DecompressedBodyTooLargeError` (413 on every route that maps one) whose message names the compression-bomb guard and does not advise raising `maxInboundBodyBytes`. A body that decodes to 8 MiB or less is never refused for its ratio. The bound applies to every encoded body, a local Codex's own zstd included. Decoding is synchronous, so one decode runs at a time, but decoded bodies stay alive while their requests run; so an encoded body on a JSON data route joins the shared inbound budget (`withRaisedInboundBodyAdmission` in `src/server/inbound-body-admission.ts`) at every inbound limit, not only a raised one. It reserves what a body of its declared wire bytes is expected to decode to (`compressedBodyReservation`: 4 x wire bytes, at least 8 MiB, never above the ratio bound; or the whole limit without a declaration) before a byte is read. `decodeRequestBody` stops at that reservation, and a larger body first grows it to the ratio bound, waiting ahead of queued uploads for at most 120 seconds, then decodes again. One grown body at a time may take the total past the capacity, so growing bodies never wait for each other and the total stays below the capacity plus one body; without room it is refused with 503 `server_busy` and `Retry-After: 5`. The reader then sets the reservation to the measured size, growing it the same way when normalized numbers make the parsed body longer, and it ends when the response settles; a body that does not fit waits in the budget's queue or is refused with 503 `server_busy`, unread. Identity bodies at the default limit stay ungated, as before. tests/server/inbound-encoded-body-budget.test.ts covers the reservation, the growth, the shrink, the release and a refusal while identity bodies pass. Three frame shapes are pinned to what the runtime's zstd does: a truncated frame decodes to its complete blocks only (no error; the data plane then answers 400 because the JSON does not parse), concatenated frames decode in full with the ratio bound counting their total, and a frame header asking for a window above 128 MiB (zstd's default `windowLogMax` of 27) is refused before any output (400), while one at 128 MiB is accepted; since decoding is synchronous, at most one such window buffer exists at a time. tests/usage/request-decompress-ratio.test.ts covers zstd and gzip bombs, the floor, an ordinary body above it, the unchanged absolute limit, the data-plane 413, and the three frame shapes. A client JSON body may hold at most 1,000,000 objects and arrays (`MAX_JSON_BODY_CONTAINERS` in `src/lib/json-container-count.ts`). `JsonContainerCounter` counts them on the decoded bytes before `JSON.parse`, skips strings, and works over any chunk split. The shared reader counts an uncompressed body while it arrives and cancels the upload at the limit. A refusal is `TooManyJsonContainersError`, a `DecompressedBodyTooLargeError`: 413 on every route that maps one, 400 on Chat Completions, a 413 error frame on a WebSocket. It is decided before a provider is chosen. Handlers with their own reader use the same counter: live calls, native Gemini, the Claude intercept listener, and WebSocket frames. A `Request` the proxy builds from an accepted body is marked with `markInternalRequestBody` and is not counted again, because translation can add objects.

The final HTTP send in `src/server/responses/http-send.ts` encodes canonical ChatGPT
Responses/compact JSON strings of at least 1 MiB as a UTF-8 buffer; configuredOutboundFetch in
`src/lib/proxy-env.ts` encodes every other destination's string body before native Bun fetch, while
injected executors keep theirs. These copies are not counting allocations or retained continuations; existing limits, the serialization observation and nested dispatch are unchanged.
With the opt-in `upstreamRequestCompression`, an eligible body (1 KiB–16 MiB) is compressed there by
`src/server/responses/request-compression.ts`, while >16 MiB–128 MiB canonical bodies compress off the event loop (`Bun.zstdCompress` by default when unset, or configured codec; `"off"` disables it) under the shared 2-job concurrency bound before `beforeDispatch` (#10183). Gzip passes the original string to `Bun.gzipSync` (sync) or worker `zlib.gzip` (async), while async zstd passes the string to `Bun.zstdCompress` without a full-input UTF-8 Buffer copy; sync zstd still encodes a UTF-8 input buffer that briefly overlaps its coded output for that send. Neither codec retains these bytes beyond the send, and a canonical >16 MiB `PreparedUpstreamBody` drops its source string and coded bytes on mismatch or ineligible fallback. Admission limits and every byte observation still measure the uncompressed body; native codec workspace is not a counted JavaScript copy.
Optional [history slimming](upload-reduction.md#historical-image-and-tool-context) can shorten a
native Responses create before this encoding step. Native `/responses/compact` is encoded from
the complete context.

## Raised HTTP body admission

`src/server/inbound-body-admission.ts` reserves the full resolved `maxInboundBodyBytes` allowance
from the process-wide budget in `src/server/inbound-body-budget.ts` when it exceeds the 256 MiB default.
`maxConcurrentInboundBodyBytes` defaults to 1 GiB; an operator may explicitly select
512 MiB through 2 GiB. `src/lib/inbound-body-policy.ts` resolves omission, zero or invalid numbers to
1 GiB and clamps positive safe integers to that range. Startup captures the setting for all
listeners; a config edit requires restart. Configuration changes the existing owner without
discarding active leases or FIFO waiters; lowering capacity cannot erase outstanding charges.
`src/server/index.ts` owns this lease in `runAdmittedHttpTurn`, after authentication and origin
checks, before any request body is read. Identity bodies at default and smaller allowances do not consume this budget.
At a raised limit, missing or small Content-Length and compressed wire bodies do not reduce the upload reservation.
After successful bounded JSON parsing, the reader reduces it to the largest observed wire/decoded
size, including normalized JSON bytes whether or not the route uses a translator budget.
This reduction never exceeds the original allowance. The measured charge remains live;
parsing never frees the whole lease.
An already-aborted request or explicitly oversized declaration keeps the existing abort/413 path.

The lease covers upload, parsing, downstream awaits and response consumption. It is released on
response EOF/error or after producer cancellation settles, not when parsing or response headers
complete. Request abort after work returns cancels the producer even if the response is unconsumed;
abort during work waits for its response before cancelling. Abort and explicit cancellation share
one settlement/finalizer, which removes the abort listener. A pending read resolving as EOF during cancellation does not release it early. The
outermost response wrapper preserves bytes and metadata and adds no eager pull. Internal direct
combo/translation calls share their HTTP owner's reservation rather than reserving again.

The exact POST routes are Responses, compact, Chat Completions, Messages, count_tokens, image
generations/edits and alpha search. Image/search/count_tokens retain their configured per-body
limits. Management, audio, context relay and WebSocket frames retain their independent contracts.
Capacity pressure queues at most 32 unread uploads in FIFO order for at most 120 seconds.
Returning unused allowance or settling a lease wakes eligible waiters; abort and timeout detach
their timers/listeners without changing another owner's reservation. A disconnect after a grant
but before its caller resumes releases it without dispatch. Full/expired queues refuse before
protocol handlers, with HTTP 503, `Retry-After: 1`, and code
`server_busy`; Messages/count_tokens use the Anthropic `error`/`overloaded_error` envelope.
The HTTP owner preserves receiving-listener CORS and records the refusal without reading the body.

This is an allowance budget, not a measured RSS or parsed-heap cap. Explicitly selecting 2 GiB
permits four full 512 MiB uploads and increases potential peak memory on raised-limit deployments.
With the default 1 GiB budget, a full 512 MiB allowance fits while all other charges together are at
most 512 MiB. Parsed small requests with an explicitly larger
budget can overlap beyond four while their measured charges fit. Host RAM is not auto-detected.
It does not bound state beyond the HTTP lifetime or change default-cap concurrency.
tests/server/inbound-body-admission.test.ts covers lifecycle, cancellation races, protocol
envelopes, and real HTTP streams; tests/server/inbound-body-budget.test.ts covers FIFO/accounting.

## Stream-buffer accounting

The translator budget's `availableTurnBytes()` reports remaining hard capacity and excludes observation-only copies.
The high-water counter includes reservations such as a Cursor decoder's output ceiling and can differ from actual process memory usage. The [Cursor compression contract](../providers/cursor.md#structured-errordetails-compressed-connect-frames-and-h2-goaway) separately bounds cumulative decode work; releasing live-memory reservations does not replenish that allowance.

Responses terminal repair in `src/server/responses-terminal-repair.ts` measures each new decoded fragment in the shared incremental SSE block buffer.
Draining subtracts consumed bytes and retains the suffix count. Delimiter searches resume at the scan cursor, and consumed prefixes are compacted before yielding.
Replacement overlap admission, Unicode decoding, delayed LF handling, terminal decisions and teardown retain their contracts.
tests/responses/responses-terminal-repair.test.ts bounds byte-measurement work by input size for fragmented and coalesced frames and checks exact overlap admission with another retained owner.

`src/lib/tool-envelope-echo-filter.ts` retains at most 65,536 UTF-16 code units of
unresolved marker-line content, independently of its existing bounded fenced-code hold.
LF and CRLF settle the line without counting toward the limit. A CR at the limit is
held for one unit of lookahead and counts as content if LF does not follow. Whitespace
following a whole marker is classified one arriving scalar at a time; only line settlement or
prose divergence rescans the retained suffix. Exceeding the pending limit clears retained text
and permanently fails that filter with `TranslatorBudgetExceededError` (`live_transient`,
128 KiB), without releasing the candidate as prose or claiming a successful echo match.
tests/adapters/tool-envelope-echo-whole-line.test.ts bounds scanned input units at increasing
padding sizes and covers chunking, Unicode whitespace, exact-limit settlement and refusal.

`src/responses/citation-markers.ts` keeps unchanged streaming memory-citation text, including
literal `<` characters and complete real blocks, as input spans. Ordinary `<` characters advance
a cursor without an output fragment or body-lookahead slice; only a rewrite or held suffix
flushes the unchanged span. Full opening-tag candidates keep the bounded lookahead and 16,384-unit
hold limit. Output, held-byte accounting and Chat/Messages passthrough remain unchanged.
tests/responses/citation-markers.test.ts bounds slice counts and covers bridge delta/done parity.

Kiro (`src/adapters/kiro/stream.ts`) and Anthropic (`src/adapters/anthropic.ts`) tool-input collection keeps a per-call
UTF-8 byte total, measuring only the arriving fragment. Anthropic counts a surrogate pair split across fragments at its joined
size. Each new call starts at zero; transient replacement admission, per-call limits and close/cancellation release remain
unchanged. tests/providers/kiro/kiro-tool-byte-accounting.test.ts and tests/adapters/anthropic/anthropic-stream-hardening.test.ts
bound measurement work and cover Unicode byte limits and consecutive-call reset.

Command Code NDJSON in `src/adapters/command-code.ts` holds one `live_transient` charge for
its decoded buffer. Growth reserves only the positive byte delta; draining releases only the
removed bytes. Recounting an unchanged residual does not reserve it twice. Failed growth keeps
the previous charge owned until `finally` releases it, without releasing other owners' bytes.
The turn limit and transport-read accounting remain in force. tests/providers/command-code-buffer-budget.test.ts
covers exact-limit Unicode records across whole/one-byte reads and newline/EOF termination,
one-byte overflow, another retained owner, consumer return and upstream cancellation. Byte sizing
measures only new decoded text, including EOF replacement bytes; newline searches run only when
new text contains a newline, and only a drained residual is remeasured. The same tests bound total
measurement and search input by wire size for both newline and EOF termination.

Devin Connect-RPC in `src/adapters/devin/cloud-direct/chat.ts` compacts surviving chunks in place
and truncates the queue, or clears it when no bytes remain. No deleted-chunk
result array is allocated. Partial head slices and later
frames retain their order without one `shift()` per chunk. tests/providers/devin-stream-queue.test.ts
bounds prefix-removal calls and discarded-array slots on fragmented frames and covers split/coalesced headers and payloads,
Unicode, empty frames and gzip. Existing frame/inflation caps, EOS handling and teardown remain in force.

Native Ollama NDJSON in `src/adapters/ollama-native.ts` measures new decoded fragments without
allocating UTF-8 arrays. A fragment without a newline extends the cached residual byte count;
only a fragment containing a newline triggers splitting of the accumulated record. Complete
records and the remaining residual retain their independent size checks and existing reservation
order, including CRLF and EOF handling. The fatal streaming decoder emits complete code points,
so fragment counts remain exact across split UTF-8 reads. tests/providers/ollama/ollama-native-scaling.test.ts
checks linear measurement and splitting work, framing equivalence, invalid UTF-8 and cancellation.

`src/lib/pinned-http.ts` pauses its socket response when the receiving Web Stream queue fills
and resumes when the reader asks for more. For gzip and deflate, the final decoded queue also
gates subsequent socket input even when the decoder would accept more coded bytes.
The body inactivity timer pauses with local backpressure and re-arms when socket input resumes.
Cancellation and abort still release a paused connection. Native socket and decoder buffers are
separate from Web Stream queue accounting: one highly compressed input chunk can expand inside
the decoder before backpressure stops further socket delivery. Existing coded/decoded `maxBytes`
checks still apply, but this flow control is not a decoder-allocation or total process-memory ceiling.
tests/lib/pinned-http.test.ts observes actual receiver delivery, repeated pauses, exact resumed
bytes, pending-read timeouts and cancellation/error teardown.

`src/lib/eventstream-decoder.ts` retains only an incomplete EventStream frame in a geometrically
grown byte buffer. Fragmentation therefore requires linear aggregate copying; a complete frame in
one source chunk keeps its source view. Storage grows with received bytes rather than an advertised
length, and completed carry allocations remain owned by their yielded payloads. The four-byte
length and twelve-byte prelude are validated before copying subsequent payload bytes, including
the header-to-frame boundary. The 16 MiB frame and 128 KiB header limits, both CRC checks, truncated
EOF errors and reader cancellation remain in force. Teardown initiates cancellation and observes errors without awaiting transport settlement, so consumer return cannot hang on a never-settling cancel promise. Coalesced chunks may contain multiple valid
frames whose aggregate exceeds the per-frame cap. tests/responses/eventstream-fragmentation.test.ts
covers copy work, ownership, validation checkpoints and cleanup across split/coalesced input.

The Chat adapter's decoded carry contains only an unfinished line after each drain.
A network fragment with no newline retains the carry's already-counted UTF-8 size
instead of splitting and re-encoding the entire growing line. The append and
residual overlap reservations remain in their original order, including the
otherwise redundant reservation, so existing cap failures and high-water accounting
are unchanged. A fragment containing a newline drains through the existing parser.
Unicode decoder boundaries, CRLF handling, EOF, terminal repairs and call ordering
retain their contracts. tests/adapters/openai/openai-chat-parallel-stream.test.ts
covers fragmented work scaling and the Unicode/EOF boundary cases.

HTTP owners in `src/server/responses/core.ts`, `src/server/chat-completions.ts` and `src/server/claude-messages.ts` pass the request abort signal to `src/lib/translator-budget.ts`. An aborted request releases its owned translator budget even when its response body is never consumed. Abort finalization changes accounting only; the transport keeps ownership of producer cancellation and response terminal precedence. Explicit body cancellation also releases the budget before awaiting upstream reader cancellation. EOF and read errors share the same idempotent finalizer, which removes its abort listener. Responses lifetime wrapping in `src/server/responses/core-lifetime.ts` preserves native, eager-relay, preinspected-response, run-turn and nonreplayable markers, including through an outer serving-account lease. Both budget and account-lease finalization also carry replay-refusal provenance with `carryReplayRefusal`: deferred logging distinguishes synthetic transport-ambiguous refusals from genuine upstream 429 rate limits without changing the client response or replay policy. tests/responses/responses-translated-reset.test.ts covers attribution through each wrapper and their composition. tests/adapters/translator-budget-lifetime.test.ts holds cancellation pending and covers abort before wrapping, abort after wrapping, explicit cancellation, marker preservation and successful EOF.

Disposed budgets ignore late call, reservation, charge and observation work; reservations created before disposal cannot resurrect per-turn or aggregate counters. The same Bun contract checks both accounting scopes before any producer cancellation and while an explicit cancellation is pending. Every producer must honor its transport abort link; disposed accounting does not provide a byte cap to work that outlives its request.

Prepared success, cancellation and timeout responses retain their bytes, status and headers when wrapping starts with an aborted request; its dead request budget is disposed immediately. This observer does not replace a transport verdict with a different abort error or an artificial EOF.

Devin's [Messages ordering buffer](../clients/claude-desktop.md#devin-messages-output-ordering) charges retained
semantic events consumed from the independently bounded adapter queue to the shared translator
budget until downstream delivery. Cancellation and overflow release held events before producer shutdown.

`src/web-search/run-turn-loop.ts` charges retained iteration events and generated replay history to
the request translator budget. Each owner releases its own reservations on completion, error,
cancellation or consumer closure; a buffer-limit failure terminates without another search.

`src/server/messages-sse-error-filter.ts` keeps one confirmed first-field-error suffix in a single
allocation capped at 1 MiB, including original-order protocol fields for a within-bound rename.
Crossing the cap immediately drops that allocation and scans only finite framing state until the
boundary. Ordinary fields have no prefix hold or new limit. Boundary parse/stringify uses transient
O(1 MiB) objects, separate from the retained wire-byte cap. Cancellation, stream failure and failed
enqueue release the suffix. This client presentation copy does not admit against TranslatorBudget:
legacy tap/guard/rewrite bytes retain the original charges, so fixed frame growth cannot create 413.
The final existing enqueue stage runs the filter synchronously with no extra stream queue or timer.
tests/claude-integration/messages-sse-guard-errors.test.ts checks fixed growth near the turn limit;
tests/server/messages-sse-error-lifecycle.test.ts covers teardown and ordinary events above 32 MiB.

`src/server/sse-payload-rewrite.ts` shares an incremental block buffer with native Chat. It scans
only new input plus a three-character delimiter prefix and counts consumed blocks rather than
remaining suffixes. CR, LF and CRLF share partial-event, injection/drop and EOF behavior.
After an unsuccessful delimiter search, fragments without CR or LF cannot create a delimiter;
the buffer advances its scan cursor without passing the growing carry to the regex again.
Queued appends retain scan eligibility until drained. This adds no payload buffer or budget operation.
Surrogate-boundary accounting caches the final code unit from each fragment rather than indexing
the growing carry. A failed scan retains that boundary; emptying or clearing the buffer resets it.
Output admission precedes its single UTF-8 encoding;
failed enqueue and cancellation release the reservation without re-entering a disposed rewrite.
Old/new buffer overlap remains charged against the same translator cap.

Complete SSE blocks extract `data` fields with one indexed pass over the block rather than a
regular-expression split and intermediate line array. Colonless `data` fields, one optional ASCII
space after the colon, multiline joining, UTF-8 text and mixed CR/LF/CRLF input retain their
event-stream semantics. Payload and event-field repairs use the shared line rules, including
policy failures, custom tools, Copilot and Grok events; identity rewrites preserve
original wire bytes. `src/server/relay.ts` re-exports the canonical extractor and block splitter.
Empty byte results across the relay and `src/server/sse-frame-buffer.ts` reuse one immutable
zero-length view; non-empty frame ownership,
frame limits, cancellation and wire ownership remain bounded. The byte framer and inspection share
an unfinished-byte count for the native combo replay observer, without exposing or copying its buffer. They share
one CR/LF/CRLF delimiter scanner; WebSocket projection uses the canonical data extractor. A terminal
CR dispatches without awaiting EOF. A later LF extends that delimiter: byte delivery returns a
framing-only continuation, excluded from event-count limits and the next event's byte cap;
inspection consumes it without creating an event. The text rewrite relay keeps that continuation
outside rewrite/drop callbacks and settles injected nonfinal CR delimiters as CRLF.
The relay counts actual client enqueues, including late LF continuations suppressed by the Messages
filter; with no emitted chunk it keeps reading through the next event or EOF.
tests/responses/sse-payload-rewrite-continuation.test.ts binds that progress across rewrite, tap
and standalone filter delivery; endpoint coverage also preserves later event bytes.

`src/server/responses-custom-tool-repair.ts` continues to own retained routed argument bytes and
their charge/release lifecycle while it asks a per-call progressive reader from
`src/responses/progressive-freeform-input.ts` which prefix is safe to publish. The reader holds only
parse position and decoded text, and it neither charges nor releases translator budget; extracting
it from `src/bridge/sse.ts` does not create a
second retention owner or change terminal, failure, incomplete, or disposal release behavior.
Both callers keep one reader per open call, in their own call state, and feed it the growing
arguments. It resumes where the previous delta stopped, so the canonical value is decoded and
checked for a nested executable wrapper once per call; rescanning both on every delta made
one-character deltas quadratic in the body length.
Canonical routed `apply_patch` progress is also tracked by that owner. If authoritative completion
does not extend the emitted stable prefix, the owner releases every retained call and pending block
before raising the rewrite failure; the relay emits a failed terminal and never exposes a successful
tool completion with rewritten arguments.

`src/adapters/openai-responses/passthrough.ts` counts new compaction fragments, including surrogate pairs formed
across deltas, while retaining snapshot/done/delta precedence and existing terminal ownership.
The provider-opt-in tracker in `src/server/responses-snapshot-repair.ts` caches each open item's
UTF-8 text size and final code unit. It measures only incoming deltas, corrects split surrogate
pairs even across empty deltas, replaces the count for authoritative text snapshots, and refunds
the cached count on item closure. Per-item and aggregate open-text caps remain 8 MiB; crossing
either cap releases state and disables lifecycle reconstruction. tests/responses/responses-snapshot-scaling.test.ts
checks the linear measurement budget, Unicode boundaries, replacement, closure and cap refusal.
Serialized request and buffered-response observations use byte counts without measurement arrays.
The same rule applies to Anthropic, Google, and Chat response accounting; serialization itself is
preserved where the existing metric is the serialized JSON size.

Google SSE in `src/adapters/google.ts` measures each decoded fragment once and scans the retained
line only when new text contains a newline. After consuming complete lines, only the remaining
suffix is remeasured. Decoder EOF replacement bytes use the same admission-before-concatenation
path; old/new overlap remains charged until replacement commits. Fragmented UTF-8, residual EOF
frames, existing frame limits, terminal events and reader-release ownership retain their behavior.
tests/adapters/google/google-stream-fragmentation.test.ts bounds measurement and scan work by
input size and checks Unicode, exact EOF overlap admission, overflow and early-return cleanup.

MiMo standalone bare-call recovery in `src/adapters/openai-chat/standalone-bare-tool-calls.ts`
retains detached candidate inputs across bounded streaming prose release. Candidate records are
measured without serialization, charged to `live_transient`, bounded to 128 records / 4 MiB total
and 2 MiB per record, and released after consumption or disposal. Temporary detachment copies
have their own reservation; trailing prose is never retained by this recovery record.
Eligibility and already-released markup follow the [MiMo recovery contract](../providers/mimo-bare-calls.md#standalone-bare-call-recovery).

The buffered Chat collector in `src/chat/outbound.ts` computes a split surrogate pair's incremental
UTF-8 cost from the runtime's measured separate and joined sizes. It does not assume how a Bun
version prices a lone surrogate, so retained content, reasoning, and refusal fields enforce and
release the same exact budget on every supported runtime.

> Decision record: [ADR-0112](../decisions/ADR-0112-chat-collector-unicode-accounting.md)

`src/lib/translator-budget.ts` admits an event batch atomically from per-event serialized byte sizes
plus exact separators, without joining a second full JSON array. `src/lib/admission.ts` counts and
truncates diagnostic text at UTF-8 code-point boundaries without allocating arrays per character;
byte sizing retains TextEncoder's coercion behavior for legacy non-string runtime callers.
These optimizations do not add request queues, retry policies, or RSS-based admission gates.

Zed framing in `src/adapters/zed.ts` searches retained text for newlines only when newly decoded
text contains one. An incomplete line is not rescanned for every transport fragment. The existing
character ceiling is checked on every read, including reads without a newline; framing, Unicode
decoding, terminal suppression and EOF failure behavior stay unchanged.
tests/providers/zed-hosted-provider.test.ts bounds newline-search work and checks fragmented
UTF-8, split CRLF and coalesced frames.

The buffered collector in `src/adapters/zed.ts` charges each delegated event before retaining it
and releases owned events when collection fails. Its translated stream is cancelled on early exit
for every provider family. `src/adapters/openai-responses/passthrough.ts` releases partial text and
usage collectors on every exit, and compaction ciphertext unless its lease transfers with the
`done` event. The ciphertext lease is bound to the event object and its budget separately from
serialized-event retention; an uncharged ciphertext field never releases another owner's bytes.
Zed releases that source lease if collection fails. The SSE bridge releases both source leases
after each consumed or discarded event, including cancellation before its first pull, late events,
and processing failure. Buffered bridging keeps ciphertext charged through output admission and
releases all source leases on success or failure. Output retention remains independently charged.
tests/responses/compaction-event-ownership.test.ts covers those transitions and unrelated owners.

Translated media admission follows the [final-adapter input contract](../adapters/registry.md#untranslated-input-media). Supported inline WAV/MP3 audio is admitted on the Chat wire, and in user content on Codex (App Server), audio-capable Antigravity ACP and Google wires (except Claude on Cloud Code Assist), and charged by decoded payload size at the conservative 256-bytes-per-token proxy; remote or unsupported media and wires without a lossless carrier are refused. Native raw passthrough remains separate.
Canonical Responses identity sanitation and narrowly scoped pre-output combo recovery follow [request-local target compatibility](../runtime.md#request-local-target-compatibility); other adapter contracts remain unchanged.

Hosted Responses image display uses the allocation-free JSON byte counter to admit retained
metadata and projected output before saving artifacts or serializing expanded JSON/SSE.
The [Images display contract](../data-planes/images.md#hosted-responses-image-display) owns its
item/metadata limits and lifecycle behavior; raw continuation replay stays upstream-shaped.

## Response-log inspection

`src/lib/outbound-credential-registry.ts` rejects impossible two-code-unit prefix starts
before slicing an eight-character credential window. Each nonempty window/prefix index owns
an 8 KiB bitset of UTF-16 low-byte pairs; collisions still require the original exact
lookup, so Unicode and escaped spellings retain their matching behavior. Per-text work
remains linear and confirmation/KMP work retains its fail-closed budget. Once every long
secret has received a complete overlapping-occurrence scan, no further prefix walk is
needed. tests/responses/sse-untyped-credential-mask.test.ts bounds slice/lookup counts
and covers Unicode collisions, short values, overlapping spans and request isolation.

`src/lib/redact-folding.ts` uses an identity fold and UTF-16 offset map for ASCII
strings without escape introducers when decoding is enabled, and all ASCII strings
when it is disabled. The identity offset array is cached lazily and pattern matchers
request it only after a credential label matches; absent labels allocate no offset
array. Other strings keep the general Unicode/escape fold, preserving credential
matching coverage. tests/lib/redact.test.ts compares both paths.
Literal ASCII without label delimiters (`:`, `=`, `<`) or escape introducers
(`\`, `%`, `&`) bypasses label folding; token-pattern redaction still runs.

`src/lib/redact.ts` scans XML identifying attributes over disjoint tag spans rather than
searching the remaining suffix from each opening delimiter. Tag terminators are quote-aware,
so `>` inside a single- or double-quoted attribute cannot hide later credential attributes.
The decoded and raw passes
retain the original-offset mapping and mask a credential-bearing element through the rest
of the input. tests/lib/redact.test.ts counts delimiter searches and scanned characters across doubled inputs
without a machine-speed deadline, as well as malformed and escaped credential coverage.
The redactor masks bare Hub relay leases and values carried by `X-OpenCodex-API-Key`.

`src/server/response-log-body.ts` forwards raw response chunks on downstream demand.
Diagnostic retention is limited to 32 MiB for JSON and an 8 KiB prefix for other
HTTP error bodies. Fixed 64 KiB blocks also bound per-chunk bookkeeping. These
are retained-source-byte limits, not peak heap or response-delivery limits:
joining, decoding and parsing a bounded JSON body can temporarily use more memory.
An oversized JSON candidate is discarded immediately; partial JSON on read error
or cancellation never replaces model or usage metadata. Existing trusted metadata
is preserved. The existing parser and redaction path inspect complete admitted
JSON and bounded non-JSON error prefixes. EOF, read error and cancellation finalize
once; history records the original status, 502 or 499 respectively, without
rewriting the response status or bytes already sent to the client.

`src/server/inspection-tee.ts` paces the native SSE inspection branch against raw
client consumption before rewrites. Its 32 MiB read-ahead allowance is not a total
turn limit: long streams retain terminal, usage and continuation observation.
The allowance can be exceeded by one source chunk plus native tee prefetch; it is
not an RSS limit or a producer-side bound for push transports. Existing eager-path
selection, WebSocket bounds and SSE frame/output-item limits are unchanged.
Client departure releases pacing to the existing 15-second/32-MiB bounded drain.
A stream marked paced (`src/lib/paced-stream.ts`) changes that for its own request: the
inspection branch leads its client by one chunk instead of the allowance, the eager relay
queues one chunk instead of 8 MiB, and each stage that reads a paced source (the block
rewrite, the failed-tail relay, the translator-budget and account-lease wrappers, a combo
preflight's replay) queues
nothing ahead and marks its own output, so the chain reads as the client asks. Every relayed
Remote Link turn is paced, each target a combo dispatches for one included, with the link
WebSocket feature on or off (#8601, `remote-link.md`); its
upstream chunks are also cut into 256 KiB views (`sliceChunks`), so each stage holds a slice
rather than a whole source chunk. Unmarked streams keep every queue described above.
The slicer sits where delivery picks its relay (`passthrough-delivery.ts`), so the stages
before it are not paced: terminal repair and the web-search bridge, which wrap the upstream
body first, and the encrypted-output preflight in `passthrough-dispatch.ts` (through
`combo-stream-preflight.ts`, bounded to 4 MiB before it commits) each keep their default
queue of one upstream chunk on a paced turn. They are opt-in per provider or bounded, and
marking them would need the paced decision before the exchange is built.
A passthrough turn also keeps no parsed copy of its outbound body while it streams (`src/server/responses/passthrough-dispatch.ts`): the Responses adapter describes the body it serializes (`captureOutboundBodyFacts` in `src/responses/outbound-body-facts.ts`): its tool scope (the tool catalog, selection, parallel flag and tool-declaring input items) and whether it carries opaque or encrypted function-output state. The undeclared-tool guard, snapshot repair, Grok tool scope and the encrypted-output preflight read those facts, which are bound to the exact text. A body edited after serialization is parsed once instead (`outboundFactsOf` in `src/server/responses/core-opaque-recovery.ts`), so a large request's input is not held twice (#8601). A streaming combo
child's required-tool check (`src/server/responses/combo-required-tool-fulfillments.ts`) also
parses the outbound body once when it is built and keeps whether it denies every tool and its
tool declarations (shallow copies, which can share nested schema objects with the parse), never the
parsed body. A combo preflight's replay lets go of each buffered chunk as it hands it to the
client, and of all of them on cancel, so a committed child's prefix is not held for the rest of
its turn.
One tee branch's cancellation is never awaited by the wrapper, because that
promise may depend on its sibling. A hard owner abort discards pending candidates
rather than flushing them as successful terminals; genuine EOF/read-error tail
handling remains distinct.

tests/server/response-log-inspection.test.ts covers the real inspector/relay
composition, including a turn beyond 32 MiB, late usage/output, slow readers,
cancellation and read-error races. tests/usage/request-log-nonstream.test.ts
binds the bounded non-stream wrapper to request-log status and metadata behavior.

Retaining whole response bodies is the separate concern of `src/lib/bounded-body.ts`, whose cap,
deadline, and cancellation rules are specified in the [bounded ingestion contract](inventory.md#bounded-response-ingestion-and-orcarouter-login).

Upstream API-key usage follows the [physical-attempt account attribution contract](../dashboard-and-usage.md#upstream-key-account-attribution), independently of subscription quota observations.

## Terminal-continuation retention

`src/server/responses/terminal-guard.ts` retains at most 1,024 text/thinking/signature/redacted
content events and 65,536 aggregate JavaScript string code units per guarded turn. These are
semantic-retention limits, not UTF-8 byte accounting or a process-wide memory cap. Heartbeats,
tool-argument fragments, and events unused by continuation analysis/rebuilding pass through
without being retained or spending that allowance.

A real tool start, overflow, or trimmed text beyond 280 characters disables continuation analysis
and clears retained history. Each continuation has fresh counters. On [Anthropic browser turns](../providers/anthropic-progress.md#signed-anthropic-progress-commentary),
signed updates count toward retention but not the short text limit. A separate prefix of up to
280 characters recognizes the browser marker, including on the follow-up. Buffered splits transfer
the original event's lease to the replacement events. A marker alone after overflow fails visibly
without replaying partial history. Other events retain their terminal reasons and usage aggregation.
tests/server/terminal-guard.test.ts covers inclusive limits, split whitespace, passthrough,
reasoning replay, analysis shutdown, usage aggregation, and unsuccessful or absent terminals.

If creating a continuation throws or rejects, its error event carries usage already reported by
completed legs. Unknown usage stays absent rather than becoming a measured zero. This does not
invent usage for an unreported failed send, retry a failed factory, or turn failure into success.
Source-iteration exceptions still propagate to the caller. Returning the guard iterator closes
its active source; cancellation at an assistant boundary does not start the continuation callback.
The same focused tests cover these lifecycle paths and Unicode code-unit limit boundaries.

Native steering retains fixed phase deadlines and reconciled replay output; see the [steering stability contract](../transports/streaming-health.md#steering-deadlines-and-replay-completeness).

Native steering generation overrides, explicit public-API eligibility and the consent-gated wire probe follow the [shared control contract](streaming-health.md#steering-settings-public-api-and-diagnostic-probe); this owner does not change routing or execute diagnostic tools.

## Durable spill admission

The response snapshot writer reserves space for spill stubs and tombstones first. It writes UTF-8 entries backwards into a shared buffer so newest-first admission preserves map order in the version-2 JSON payload and the persisted ID list. Exact serialized entry bytes determine both caps, excluding the envelope and separators. Hashing, disk comparison and atomic writes use only the completed payload slice.
The initial allocation ignores resident size estimates above either cap. Those residents still qualify if their measured bytes fit. When space runs short, the writer doubles the buffer or grows it to fit the next entry, whichever is larger, up to the total budget plus framing. A small underestimate no longer reserves the entire budget. Repeated growth can copy the initialized suffix several times, with both buffers live during each copy. Stale estimates within the caps can still leave unused space.

`src/responses/state/spill-codec.ts` encodes compressible 128 KiB–16 MiB spill payloads
in self-contained JSON envelopes `{ "ocxSpillCodec": "zstd/1", "decodedBytes", "data" }`
(zstd/base64). The marker is a dedicated key, never `version`: the payload owns `version`
(`RESPONSE_SPILL_VERSION` in `src/responses/spill-store.ts`), so a plain record of any future
payload version is never read as an envelope. The full envelope must save at least 12.5% over
the original JSON; other payloads stay plain version-1 JSON.
References, digests, prospective reservations and disk totals measure the physical
envelope. The reader accepts both formats and enforces the decoded-record ceiling
before bounded decompression, then validates the original response ID and payload.
For each string value containing a code unit above U+00FF, resident accounting adds the excess, if any, of two bytes per UTF-16 unit over its UTF-8 size; property names and ASCII siblings keep their original charge. `src/responses/json-byte-length.ts` measures resident bytes and uncompressed (<128 KiB or >16 MiB) prospective spill bytes iteratively without full `JSON.stringify` allocations, and `writeResponseSpillDurablyAsync` prepares the directory before serializing and drops its buffer right after writing before awaiting Windows ACL hardening.
Snapshot and spill payload caps measure serialized bytes. Windows ACL publication also requires room for the decoded history in pinned memory. Even an empty queue refuses an oversized history before publication with `ECAPACITY` and a failure tombstone.
Connection-owned WebSocket histories are memory-only. Higher charges can cause earlier refusal or eviction under the shared resident cap even while a socket stays open. No spill or snapshot can restore these entries.
A history that exceeds the resident cap only through this charge takes the existing oversized path. On Windows, a candidate accepted into the ACL publication queue stays resident until publication ends, so pruning can drop connection-owned histories while it waits. Its disk reservation can reclaim older spills before acceptance, even when the candidate is then refused with a tombstone.
Response completion does not guarantee replay. On `previous_response_not_found`, resend the full history.
Records have no parent-file dependencies. Existing files are unchanged. Keep the envelope reader on rollback until these records expire.
Older binaries without that reader report `spill_corrupt` for envelopes and return `previous_response_not_found` for affected continuations. Plain records stay readable both ways.
tests/responses/responses-spill-compression.test.ts covers size savings, bounded
decoding, legacy records, a payload carrying its own `version`, snapshot reload and
thread-isolated replay.

`enforceSpilledResponseBudget` in `src/responses/state.ts` owns the durable spill ceiling
described in [Codex home](../codex-home.md). A queued publication, and the shutdown fallback, call it
with the headroom their write needs on top of what is already accounted; called with no argument it
only brings the store back under the ceiling. With headroom it evicts oldest-first, deferred
superseded generations before installed spills, down to the ceiling minus that headroom, and only
while the room is reachable: bytes eviction cannot touch — in-flight reservations, superseded
generations a job owns, and unreclaimable paths — plus the headroom must fit under the ceiling. That
is re-read after every eviction, and once the publication cannot fit nothing more is evicted; the
caller refuses it as a `spill-failed` tombstone. An impossible publication therefore never costs an
unrelated continuation, and neither does one whose envelope exceeds the replay ceiling: admission
skips reclaim for it because it would end in `EFBIG` anyway.

`deleteResponseSpill` in `src/responses/spill-store.ts` reports a failed unlink (anything but a
missing file) to the spill queue, which charges that path in its unreclaimable ledger until the path
is gone. Every later accounting read sees the file, so admission never counts space that was never
freed; a single no-argument pruning pass still works from its local total and may stop short, leaving
the remainder to the next pass. The orphan sweep settles such files once the unlink can succeed. `spillCapacityRefusals` and
`spillHeadroomEvictions` on the memory endpoint are the cumulative refusal and admission-eviction
counts. tests/responses/responses-spill-admission-headroom.test.ts covers headroom eviction,
exact fit, impossible and inherited publications, pinned reservations, the shutdown fallback,
deferred-first order, reload replay and failed unlinks.

## Unicode pattern normalization

`src/adapters/responses-tool-schema.ts` strips unsupported Unicode property patterns with an
iterative traversal and copies containers only when a descendant changes. Unchanged siblings
retain identity; a no-op returns the original input. Traversal frames follow the active path
instead of queueing an assignment closure and eagerly cloned container for each sibling.
Name bags, literal values and preserved constraint subtrees retain their existing semantics;
the separate encrypted-marker normalizer is unchanged. Inputs are not mutated.
This reduces avoidable allocations; it is not a hard heap cap or a guarantee of lower CPU cost.
Schema size still determines traversal work and the cost of copying a changed broad container.
tests/adapters/openai/openai-chat-hardening.test.ts covers wide, deep and mixed-array schemas;
tests/responses/openai-responses-passthrough.test.ts covers the existing wire contract.

Dashboard Fast-row persistence and client refresh follow the [Fast selector rows setting contract](../gui-and-management-api.md#fast-selector-rows-setting).

The [compaction routing override](responses-failover.md#compaction-routing-overrides) changes model and effort scalars on the already-read request body, before parsing, within the existing body-reader budget. `src/server/responses/compaction-retention.ts` charges locally retained v2 reasoning as retained collectors before dispatch and releases it on response completion, error, cancellation or abort; bridge output remains subject to the same response budget.

`src/lib/sse-fields.ts` owns dependency-free SSE field parsing; `src/lib/sse-decoder.ts` re-exports these helpers so retry observation does not import the translator budget. The decoder recognizes CR, LF and CRLF line endings, including CRLF split between fetch chunks. Delimiters are consumed before field retention; event/comment ordering, EOF dispatch and translator-budget release remain shared across all three forms. The delimiter search keeps native `indexOf` cursors for the next CR and LF in each decoded chunk, so scanning stays linear for every framing.

Native Chat's optional reasoning capture (`src/server/chat-native-reasoning.ts`) captures thinking from both `reasoning_content` and `reasoning` properties across SSE stream deltas and non-streaming choices. It charges retained reasoning and tool ids before concatenation and reserves the previous string during replacement. The SSE collector drops fallback capture above 256 KiB or 64 calls without interrupting the relay. Buffered JSON passes each complete choice directly to the replay cache. Terminal, error and cancellation paths release collector retention; the shared replay cache owns scope-deduplicated text (up to 512 call entries and 4 MiB of unique UTF-8 text, with a separate 4 KiB limit on each serialized scope and call ID combined, a 1-hour idle TTL and 6-hour hard ceiling) after insertion. During request building, `createReasoningReplayBudget()` in `src/adapters/openai-chat/reasoning-replay.ts` independently caps expanded cached-reasoning replay at 4 MiB of JSON-escaped UTF-8 bytes per request (memoized per unique cached text) across both translated `messagesToChatFormat` and native `planNativeChatReasoningReplay`, degrading excess cache hits to the configured placeholder (or omission when placeholders are disabled) while leaving caller-supplied reasoning exempt. In `src/adapters/openai-chat/passthrough.ts`, passthrough body sizing measures `baseBytes` unconditionally against `maxSerializedBytes - replayPlan.serializedBytes` via `jsonUtf8Bytes(transformedBody(), maxSerializedBytes - replayPlan.serializedBytes)` for both unchanged bodies and changed replays. Exceeding the remaining serialized byte budget immediately throws `TranslatorBudgetExceededError("request_copies", maxSerializedBytes)` (HTTP 413), enforcing `maxSerializedBytes` even on non-replay requests without eager string serialization. For a changed replay, native Chat measures the exact escaped-JSON net change, checks final request size (`baseBytes + serializedBytes`) against `maxSerializedBytes`, and reserves that full size as transient `request_copies` against the remaining translator budget before applying replay and serializing the request, releasing the reservation in `finally`. Exceeding either limit returns 413 without truncating caller-supplied history. The post-build request charge remains owned and released by the existing retry/key-rotation lifecycle. The [native continuation contract](../data-planes/inbound-compat.md#native-chat-thinking-continuation) defines replay scope and cache-miss behavior. Model-contract evidence and compatibility policy: Verification date: 2026-10-25. The Reflection/Stealth family default is a defensive compatibility fallback policy based on observed vendor behavior: live testing against Vercel AI Gateway (`reflection-beam`, 2026-10-23) observed rejection of tool-free multi-turn requests with HTTP 400. Because this destination-specific observation is not a vendor guarantee across all possible stealth or reflection hosts, OpenCodex applies this heuristic as a fallback policy while providing explicit operator overrides via `preserveReasoningContentModels` and `requiresReasoningPlaceholderModels`. Continuous CI verification exercises hermetic local fixtures in tests/responses/chat-native-reasoning-scope.test.ts (pinning multi-turn non-tool replay, `reasoning` delta capture, and passthrough size checks) without live network requests.

The Opus 5.5 progress normalizer in `src/adapters/anthropic-progress.ts` reserves its one-block
thinking/signature buffer before concatenation, replaces signatures rather than appending, and
releases reservations on completion, overflow and cancellation. Buffered response transformation
charges each replacement event while its source batch remains retained; the bridge then owns
the signed envelope and visible commentary pair through its existing output accounting.

Explicitly selected canonical Codex Lite ordinary unreferenced history notes reuse `src/adapters/openai-responses/compaction-search-history.ts` and its 65,536-byte projection cap, included in final passthrough serialization accounting; original raw history and all non-hosted input remain untouched. The budget counts only actually projected cells; same-input referenced hosted cells do not consume the ordinary notes budget. Top-level and action sources share the existing per-field/list allowlists and total bound.

The Zed OpenAI relay uses private per-call budget keys so client encoders cannot close its leases.
Each argument or full snapshot replacement reserves its complete new logical size before releasing
the old physical bytes; two retained copies spend the turn cap without doubling a call's logical limit.
Lexical JSON reconciliation and replay hashing reserve source, token, position and grammar-stack
workspace; rebuilt suffixes are admitted before retention. Authoritative tokens and the bounded
late scanner stack spend the turn budget until call release. Each late source unit is scanned once;
UTF-8 accounting measures only the new fragment. The delivery string keeps its existing lease.
Dedupe identities include an entry allowance, so even empty items remain bounded. Queued semantic
events and opaque usage are charged until emitted or replaced; cancellation, read failure and
identity/argument refusal release every relay-owned buffer. Failed terminals close outstanding calls
incomplete and replay queued semantics before the error; diagnostic usage keeps only numeric counters,
releasing any previously retained opaque usage. Ciphertext alone transfers with its done lease.

## Link traffic counters

`src/link/traffic.ts` counts what a Remote Link carried, per link, in one book per process
(the Child's and the Home's); the counters are plain additions with no lock, timer or disk, and
`structure/remote-link.md` owns their definition. Relayed HTTP counts body bytes. A link
WebSocket is one request in the same book on both sides, in the same units: message payload bytes
each way, without WebSocket framing, handshake or control frames. The Home counts it complete when
any close frame ended it; the Child also counts its own overload, binary and protocol closes as
incomplete. On the Home the
gate in `src/server/index/link-websocket.ts` opens the flow when it opens an admitted socket,
counts each message that reached it, and ends the flow on close; `sendTextFrame` in
`src/server/ws-bridge.ts` counts each message Bun took for a link socket (a dropped send is not
counted). A local socket has no flow, and link sockets exist only while the link WebSocket's
switch and release gate are on.
