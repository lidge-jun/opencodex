---
title: Diagnose a missing Cursor client-tool event
description: Trace a single local Responses request routed to Cursor without capturing its contents.
---

The Cursor bridge can classify one deliberately selected **local HTTP Responses request**, without
recording its prompt, arguments, schemas, tool names, results, headers or identifiers. This is for
a directly routed Cursor provider on a loopback-bound standalone listener, not WebSockets, combos,
compaction, hosted-search loops or a reverse proxy. There is no Desktop toggle. Use a client that
can set a header on exactly one request (for example, when using a controlled fixture). Do not
configure the header globally or attach it to a production request automatically.

1. As the local management admin, send an empty `POST /api/diagnostics/cursor-tool-trace`. A
   `201` returns a secret one-use `ticket` and an expiry of two minutes.
2. Send the selected `POST /v1/responses` with `X-OpenCodex-Cursor-Tool-Trace: <ticket>` and the
   usual **data-plane** authentication. Do not use the management credential for inference.
   The ticket is removed before forwarding. Read the response to completion or cancel it normally.
3. As the local management admin, send a bodyless `GET /api/diagnostics/cursor-tool-trace` with
   the same header. `202` reports `armed` or `running`. `200` returns the report and consumes it.
   An expired, used or unknown ticket returns `404`. Up to four unexpired entries may coexist.
   Keep the ticket out of shell history, logs and shared diagnostics.

`declared` describes a current direct declaration or a freeform execution entry point.
`cursor_wire` describes the encoded client MCP catalog queued by the transport, not proof the
remote server received it. `cursor_return` observes structured calls for those paths, typed text,
and explicit provider protocol/HTTP errors. A regular function named `exec` is not a freeform
execution entry point; returned freeform aliases must match the encoded catalog. Connection
failures are not assumed to be provider errors. `relay` describes whether the bridge emitted a relevant client call, text, or a failure.
It is not a client receipt or proof of any tool execution. The last three fields are sets (as arrays)
so mixed output remains distinguishable; multiple transport attempts within the selected request
are aggregated, not attributed one by one. No declaration, no wire observation, and an observed
empty wire catalog are different results. A deferred entry point alone reports
`nested_tool: "unknown"`; the trace never opens the tool or examines its description or arguments.

The diagnostic does not retry, change approval or validation, or run a tool. It does not arm
another request in the same session, even if that is a continuation. Entries are process-local,
removed on collection or expiry, and never written to disk.
