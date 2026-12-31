---
title: Inbound Body Admission
description: How raised request-body limits affect concurrent HTTP requests, retries, and memory accounting.
---

The [provider configuration reference](/reference/configuration/providers/) describes
`maxInboundBodyBytes`, the maximum decoded size of one inbound JSON body. Its default remains
256 MiB, and configured values remain bounded to 1 MiB through 512 MiB. Restart the proxy after
changing the limit so the listener and readers use the intended limit together.

The shared budget defaults to 1 GiB. A larger budget does not remove the queueing and
response-lifetime tradeoffs described below.

## Choose the shared budget explicitly

`maxConcurrentInboundBodyBytes` is an optional **top-level** `config.json` setting in bytes.
It defaults to **1 GiB (`1073741824`)**.
Omission, `0`, or an invalid value uses that default. A valid positive integer is clamped
to **512 MiB–2 GiB (`536870912`–`2147483648`)** when consumed. Restart the proxy after
changing this setting. All listeners in one process share one budget; this setting is
separate from `appOwnedMemoryBudgetMb`.

To choose a 512 MiB per-request limit and explicitly opt into a 2 GiB shared budget, merge
these fields into the top level of your `config.json`, then restart:

```json
{
  "maxInboundBodyBytes": 536870912,
  "maxConcurrentInboundBodyBytes": 2147483648
}
```

This is an operator choice that increases the potential memory peak. The proxy does not
automatically detect available RAM or choose a budget based on it.

## Raising the limit changes concurrency

When the resolved limit is greater than 256 MiB, each covered HTTP request must reserve its full
resolved per-request allowance **before any body is read**. These reservations share the
process-wide `maxConcurrentInboundBodyBytes` budget, whose default is **1 GiB**.

Before bounded JSON parsing completes, a small `Content-Length` or a small compressed wire body
does not reduce the reservation. Admission does not trust either as evidence of the decoded or
normalized JSON size.

After a successful bounded JSON parse, the reader reduces the reservation to the largest of
the observed wire bytes, decoded bytes, and the existing normalized-JSON measurement when a
translator supplies a budget for that measurement. The reservation only shrinks, accounting for
measured bytes up to the original allowance; a larger normalized measurement never increases it.
Input byte length does not replace the potentially larger normalized JSON size; the existing
UTF-8 and reserialized-JSON checks remain.

With the default **1 GiB shared budget** and a **512 MiB per-request limit**, **two unparsed
uploads** can reserve their full allowance. While earlier requests still hold a reservation, even
one of **one byte**, less than 1 GiB remains, so only one further full allowance fits at a time.
The default therefore still limits concurrency at a 512 MiB per-request limit.

Explicitly setting `maxConcurrentInboundBodyBytes` to `2147483648` chooses **2 GiB** and permits
up to **four full 512 MiB uploads** before parsing and measured reductions. That 2 GiB budget
is not a fixed four-request limit after parsing: for example, **eight tiny requests can stream
concurrently** once their reduced reservations leave room for subsequent admissions, subject
to the shared budget and other limits.

The reduced reservation stays held across asynchronous work and provider waits, through response
stream EOF, error, or settled cancellation. Parsing alone does not release it. On a client
disconnect, it remains held until producer cancellation settles. Release happens exactly once,
including when errors, aborts, and cancellation race.

The covered POST endpoints are `/v1/responses`, `/v1/responses/compact`,
`/v1/chat/completions`, `/v1/messages`, `/v1/messages/count_tokens`,
`/v1/images/generations`, `/v1/images/edits`, `/v1/embeddings`, and `/v1/alpha/search`.
Images, search, and token counting keep their existing configurable per-body limits. Edits routed through the xAI bridge also have a fixed 100 MiB request limit. The smaller limit applies.
Internal direct translation and combo calls do not reserve a second HTTP allowance.
Management, audio, context-history, and WebSocket limits are unchanged.

For uncompressed bodies this additional concurrency gate applies only when the resolved
`maxInboundBodyBytes` is greater than 256 MiB. Omitting that per-request setting or setting it to
`0` keeps its 256 MiB default and leaves the gate inactive for them. Omitting or zeroing
`maxConcurrentInboundBodyBytes` instead selects the 1 GiB shared default; it does not disable an
otherwise active gate. Existing request-count and other resource limits still apply.

## Compressed bodies

A body with a `Content-Encoding` such as zstd shares the budget at **every** per-request limit,
because a small upload can decode to a large body. Codex and Remote Link send such bodies. At a
limit of up to 256 MiB, the request reserves **four times its `Content-Length`**, at least 8 MiB
and never more than the per-request limit, before the body is read. Without a `Content-Length` it reserves the whole per-request limit. After
parsing, the reservation is set to the measured size. Numbers such as `1e20` are longer once they are
written out, so that size can be above the reservation, which then grows as described below.

A body that decodes to more than it reserved first has to reserve everything it may decode to. One
such body at a time may go past the shared budget. The next one waits for room, ahead of the
uploads in the queue. If there is none within 120 seconds, it is refused with HTTP **503** and
`Retry-After: 5`. A body may decode to
at most 200 times its compressed size, or 8 MiB if that is more, and never past the per-request limit.
A larger one is refused with HTTP **413**, or **400** on `/v1/chat/completions`.

## Temporary refusal versus an oversized body

If the full allowance is temporarily unavailable, the request can enter a bounded **FIFO queue of
up to 32 waiting requests**, with a **120-second wait limit**. While queued, the application
does not read request bodies.
Capacity freed by a measured reduction or final release admits waiting requests in FIFO order.
An aborted waiter is removed and its unread body is cancelled without consuming it.

A full queue or an expired wait produces HTTP **503**, `Retry-After: 1`, and error code
`server_busy`, before body parsing or provider dispatch. Unread bodies are cancelled on refusal.
Messages and token-counting clients receive an Anthropic-shaped error with type
`overloaded_error`; OpenAI-compatible clients receive `server_error`. Authentication and origin
checks run before admission and queueing.

Honor the retry header and client backoff when retrying. Bounded waiting and measured reservations
reduce avoidable capacity refusals, but do not eliminate all 503 responses. Raising the
per-request limit further does not fix sustained capacity exhaustion.

A body larger than its per-request limit still follows the existing HTTP **413** handling.
A declared oversize keeps that path instead of becoming a busy refusal.

## A limit on objects and arrays

One JSON request body may contain at most **1,000,000 objects and arrays**. This limit is fixed and
separate from `maxInboundBodyBytes`. The proxy counts them before it parses the body. A body above the
limit is refused with HTTP **413**, and no provider is contacted. `/v1/chat/completions` answers **400**,
as it does for every body it cannot read. A WebSocket client gets an error frame with status 413.
Frames on a live voice connection that is already open are handled separately.

Brackets inside strings do not count, so long text and images are not affected. The largest real
session measured for this limit had about 11,000. If a request reaches it, send fewer or simpler tool
definitions, or start a shorter conversation.

## Several very large requests at once

Requests with more than **20,000 objects and arrays** also share a fixed limit of **4,000,000** across the
process. A request counts from the moment its body is read until its response ends. Smaller requests are
never counted, and a large request that is alone is always accepted.

A large request that does not fit beside the others is refused with HTTP **503** and `Retry-After: 5`. No
provider is contacted, and the refusal does not count as a provider failure. Repeat the request after the
given time. The error body follows the API of the client. Most clients get the error code `server_busy`. A
Gemini client gets `error.code` 503 with `error.status` `UNAVAILABLE`, and an Ollama client gets only a text
in `error`. A WebSocket client gets an error frame with status 503 and `server_busy`. If the refused frame
steers or continues a running turn, that turn keeps running.

Large frames that steer or continue the same running turn add up until that turn ends. A later one can
therefore be refused even when no other request is running. The proxy checks whether the frame would fit if
every other request released its charge. If it would, the refusal is the retryable 503 `server_busy` above;
only the frame is refused and the turn keeps running. If the running turn alone would still exceed the limit,
the proxy sends a WebSocket error frame with status **413** and code `inbound_body_too_large`.
Its `headers` omit `Retry-After`. The turn keeps running so the client can send a smaller frame or cancel it. Waiting does not help in that
case, because the turn's own space is freed only after the turn has ended.

`GET /api/system/memory` shows the current total, the highest total and the number of refusals under
`requestContainers`.

## What the budget measures

The configured budget counts admission units: full allowances before parsing, then measured
reservations. It does **not preallocate 2 GiB** or the configured amount, and it is **not a
bound on process RSS or parsed-object heap**. Decoding, strings, object graphs, request copies,
and other application state use additional memory, so actual memory use can exceed the budget.

Choosing 2 GiB instead of the 1 GiB shared default permits twice the total reservation.
With a 512 MiB per-request limit, this explicit opt-in admits up to four full uploads before
parsing instead of two, increasing potential peak memory use. Choose the budget based on
your deployment's memory headroom. A per-request limit at or below 256 MiB leaves this
additional gate inactive for uncompressed bodies, regardless of the shared-budget setting.

Keep the default per-request limit where possible. Raise it deliberately when a large-history
workflow needs it, accounting for the larger potential memory peak and bounded waiting.
