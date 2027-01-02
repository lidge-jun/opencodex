# Usage client attribution

The [scoped Hub management relay](remote-link.md#hub-transport-relay) uses the same enrolled-key usage projection as `GET /v1/usage`, including post-read authorization and omission of account breakdowns and ledger-wide window metadata.

`src/usage/client.ts` defines the closed client-attribution roster and recognizes bounded
request-header signatures without retaining the header values. An `unknown` client may also carry a
bounded product name (`clientName`) taken from the first header token; a token the shared secret
redactor would mask, or one with a long mixed letters-and-digits run, is credential-shaped and is
never kept as a name. HTTP request contexts in
`src/server/index/` and the Responses WebSocket handshake carry that observational label through
`src/server/request-log.ts` projection and `src/usage/log-normalize.ts` normalization. Older rows without
the field remain absent, while invalid present values become `unknown`. Combo child adoption
cannot replace the inbound label. The label is caller-supplied evidence, not an authorization
decision. Exact OpenViking `originator` values identify VLM, planner and VikingBot requests.
New direct log writes without a valid client record `unknown`; reading an older row
without the field still preserves its absence. The live log detaches mutable caller rows so a
later caller mutation cannot replace a recorded client with raw text; frozen normalized rows with
only data properties can retain their identity. Client values and [bounded failure details](data-planes/error-detail.md#proxy-owned-error-detail) are
captured before error projection, and normalizing a new write also preserves any existing
attempt-loss marker.
Hermes exports set `extra_headers.originator` to `hermes` in the managed provider block.
The classifier also accepts the native versioned `HermesAgent/` user agent. The dashboard shows
the bounded `hermes` value as **Hermes Agent** in Usage and Logs.

Orca [initializes the Codex app server](https://github.com/stablyai/orca/blob/3321bbd02283b7a0c4f4bc6a950cce7b7edb9329/src/main/codex/app-server/codex-app-server-handshake.ts#L10)
with the name `orca_desktop`. That exact originator or a versioned `orca_desktop/` user agent
identifies `orca` in Logs, Usage and the app filter. Conflicting recognized signatures stay
`unknown`. Orca has its own app counter, separate from the three native Codex clients.
Where the picker can read facets, it waits for the proxy to advertise Orca, GOAT
and T3 Code individually before enabling their filters. The last valid response
for that proxy and session determines support during a refresh or a failed read.
Historical `clientName` hints alone cannot establish the original pair of headers and never
reclassify an old row.

T3 Code, and GOAT releases before `goat2`, launch Codex with `CODEX_INTERNAL_ORIGINATOR_OVERRIDE` set
to `T3 Code`, so their requests carry originator `T3 Code` and a `T3 Code/<version>` user agent.
Either one is `t3code`. Codex appends the
`initialize` clientInfo name and version to its user agent, and a `t3code` request whose user agent
ends in `(GOAT; <version>)` is `goat`. That refinement runs after the originator and user-agent
conflict check, so a `T3 Code` originator paired with another client's user agent stays `unknown`.
GOAT releases that send their own originator, `goat2`, and a `goat2/<version>` user agent are `goat`
from either header alone. The same conflict check applies, so `goat2` paired with another client's
user agent, `T3 Code` included, stays `unknown`. With codex-cli 0.179.0 on one ChatGPT Pro account, a
direct `/models` request returned the same 13 models for `T3 Code`, `goat2` and no originator; other
plans and model turns were not measured.
Plain `codex exec` sends originator `codex_exec` and a `codex_exec/<version>` user agent, which
classify as `codex_cli`. A Remote Link Child forwards both headers to the Home unchanged
(`src/client/link-relay.ts`, HTTP and WebSocket upgrade), so a relayed request is classified the
same way unless the caller nominated those headers in `Connection`.

The filter index stores the normalized client label, so a binary with a different roster indexes
labels it does not know as `unknown`. Every roster change bumps
`USAGE_FILTER_INDEX_SCHEMA_VERSION`, and because a version mismatch rebuilds the projection in either
direction, a downgrade and a later upgrade each start from the ledger.
tests/usage/usage-filter-index.test.ts pins the roster to the current version.

tests/usage/usage-client-attribution.test.ts and
tests/usage/request-log-normalization.test.ts cover those boundaries.

A completed JEV decision stays on the parent usage row when the post-decision consent and scope
recheck refuses, is cancelled or throws. Responses, translated Chat and translated Messages each finalize that row through
their HTTP request logger.

The recent request log, usage ledger and history retain two explicit `requestKind` values.
The admitted `POST /v1/alpha/search` route sets `alpha_search` for standalone searches.
`src/server/chat-completions.ts` sets `advisor` for an internal consultation only after the
[Advisor capability](advisor.md#recursion-fence-server-owned-authority), registered policy,
and any supplied scope and credential pass validation. Only the fixed label is recorded.
Direct chat to the same model, other sidecars and turns with a hosted search tool omit the
field. Unknown values are dropped and older rows remain unmarked.

Request-log rows and usage.jsonl rows carry `requestBody` (#3023): `wireBytes` as received, the `encoding` (`identity`, `zstd`, `gzip` or `deflate`), `decodedBytes`, and `receiveMs`, the reader's read, decode and parse time (#9434). `readBoundedJsonRequestBody` in `src/server/request-decompress.ts` records them in `src/server/request-body-facts.ts` once a body was read and decoded in full, into a holder keyed by the Request; `src/server/admitted-http-turn.ts` binds the holder of the request it hands to the handler to that turn's log context, so every admitted JSON data route records it and a route that reads no JSON body records nothing. `src/usage/request-body.ts` validates the field on every write and read; a row without it, or with a malformed one, keeps every other field, and a reader that predates the field drops it because `src/usage/log.ts` rebuilds rows from known fields. `/api/logs` and `ocx logs --json` show it as part of the row. Coverage: tests/usage/request-body-log.test.ts.

Request-log rows and usage.jsonl rows from the Claude Messages ingress carry `clientDelivery` (#9692): the client's `stream` field (`true`, `false`, `omitted` or `unknown`), the downstream `mode` (`sse`, collected `json`, or `buffered_sse` for a collected answer sent to an SSE client in one piece; absent when no answer response was produced and on native Anthropic passthrough, managed native Messages and the direct Antigravity lane, which do not measure delivery) and, on SSE, `textDeltas` with request-relative `firstTextMs` and `lastTextMs`. `src/server/claude-messages.ts` records the preference once the body is read. The translated SSE branch counts through the `onTextDelta` hook of `responsesSseToAnthropicSse` (`src/claude/outbound.ts`), which runs where each visible text delta is enqueued; pings, thinking, tool input and control frames never count. The shared Responses core writes the final row when it sees the upstream terminal, which can precede the last enqueued text, so `deferFinalRequestLogUntilTranslated` (`src/server/client-delivery.ts`) holds that write until the translator's `onSettled` hook reports that it finished, failed or was cancelled, then performs the ordinary write (client-close classification and link-turn release unchanged); it never waits on the client reading, and an outer owner that already intercepts keeps ownership. The same hold covers the collected-JSON branch until its body produces an answer: a buffered body whose non-SSE media type is finalized synchronously, or a successful answer parsed as JSON, records `buffered_sse` or `json` for the response the handler actually returns, while a failed or unparseable buffered body leaves `mode` absent instead of claiming `buffered_sse`. `src/usage/client-delivery.ts` validates the field on every write and read, and offsets appear only with a positive SSE count. No content, header or credential is recorded. The Logs detail dialog shows it as Client delivery; enqueued is not received or rendered. While a translated request is active, `src/server/client-delivery-live.ts` keeps a bounded (64-entry, seven-day) registry keyed by request id and derives read-time snapshots from the same live counters and timestamps, separating upstream generation (`deliverySummary.semanticBytes`, generation window) from downstream text enqueue; no message text, headers or credentials are stored or returned, and an absent counter stays unavailable while 0 is observed zero. `GET /api/logs` returns those snapshots as `active` for unfiltered and exact `requestId` reads (queries narrowed by provider, model, account, conversation, status or protocol mode omit live entries rather than widening past their row filter; authenticated admission and the cursor window are unchanged), `src/usage/client-delivery-live.ts` validates them on read, and the Logs page lists active requests while its live detail polls `GET /api/logs?requestId=...` until the final row replaces the snapshot. Coverage: tests/claude-integration/claude-client-delivery.test.ts, gui/tests/logs-client-delivery-live.test.tsx.

Usage reports with an app label beyond the original roster keep the optional `apps` breakdown
only for a reader that advertises support for each of those labels in the `ocx-apps` parameter
of its JSON Accept header. Wire projection happens after aggregation, including on cache hits,
so each reader receives the same scoped request and token totals. A link relay forwards only
known advertised labels for usage reads.

`src/usage/source-filter.ts` defines app and device filters. A Codex filter includes recognized
Codex clients and legacy Codex-surface rows; it reports the latter as a separate unclassified
count, without assigning a client subtype. A no-key filter means the stored key ID is absent,
including pre-attribution and environment-admitted rows; it does not prove physical origin.
`src/usage/summary.ts` applies filters before aggregation and retains range-aware unclassified
counts. When provider/model filtering removes combo attempts, it recomputes the retained request
status using the same status facts as model and provider counts, excluding usage-less attempts
that never sent or were answered locally. Model and provider attempt counts use the same eligibility
in unfiltered reports; unchanged attempt sets retain the recorded row status.
`src/server/management/usage-aggregate-cache.ts` keys retained aggregates by both source
dimensions, and `src/server/management/logs-usage-routes.ts` validates the complete query before
special projections. The device inventory requires a dashboard session and refuses child scope.
It lists exactly the configured keys the facets route can select, bounded like them, with
`configured` telling the picker it may list them before counts and `linked` whether a Remote Link
supplies the label. Link records only label keys, so a link whose key was removed adds nothing. A
key without a link (a hub's direct clients) is labelled with its configured key name, and an
ambiguous alias or an unnamed key stays unlabelled. The picker lists the configured keys as soon as the inventory arrives and fills in
counts when the facets read completes, so a slow first index build or a failed count never hides
a selectable key; two keys that share a label get the shortest distinguishing start of their ID.
The picker names keyless traffic after the browser's machine only on a loopback origin or the
desktop shell; a dashboard reached over the network shows it as "No key".
`src/usage/filter-index.ts` selects candidates for those dimensions and for provider, model,
API-key and window bounds; its client, surface and admission columns mirror `source-filter.ts`
exactly, so the index can over-select but never reject a row the accumulator would keep. The
accumulator re-applies the authoritative filter to every candidate, and whole-ledger invalid and
oversized diagnostics come from the index rather than from the selected rows.

The candidate index is a disposable SQLite projection (`usage-filter-index.sqlite`) that records each
complete row's byte offset, the fields above, and one attribution per provider/model the row can
match. `src/usage/ledger-scanner.ts` supplies both halves: `scanUsageLedgerCooperatively` reports the
row offset during ingest, and `readUsageLedgerRowsAtOffsets` re-reads only the selected rows under the
same identity, row-ceiling and torn-suffix rules. The first filtered query after the index is missing
or invalid pays one cooperative full ingest; appends ingest only new bytes, and every later filter
reuses the projection. Candidate offsets are selected and consumed in bounded keyset pages, with a
timer yield between pages; each page rechecks the published generation before it is read. Within a
page, decoding and accumulation share the scanner's 8 ms cooperative slice, with one row atomic and
cancellation checked after yielding. The accumulator consumes rows directly instead of retaining a
page of parsed entries. A replaced, truncated
or same-size rewritten ledger rebuilds it, a write
observed during a row read re-verifies the selected bytes before publishing them, and a recorded
offset that no longer frames a complete row drops the projection instead of serving a partial
answer. `usage.jsonl` stays authoritative and is never truncated or rewritten.
Row callbacks are provisional until validation completes; failed rebuilds discard their accumulator
and failed appends discard their clone. A verification pass clears the cached read window, yields
between rows, and rejects identity, size or revision changes during that pass before publication.

Each candidate page is one keyset statement per branch, and every branch index is ordered
`(generation, <equality prefix>, byte_offset, ...)` so its own `ORDER BY byte_offset LIMIT` is
served by the index walk. This is why the window filter uses `idx_usage_rows_window` rather than a
timestamp-ordered index, why a lone provider or model pages from
`idx_usage_attr_{provider,model}_offset`, and why the Codex roster is expanded one label per branch
instead of `client IN (...)`: each of those alternatives would otherwise force SQLite to sort the
whole match set on every page, which made a deep page cost seconds on a large ledger -- more than the
streaming scan the projection exists to replace. The pager keeps one fetch cursor and one surplus
buffer per branch, so merging the branch heads returns one ascending, de-duplicated page bounded by
`CANDIDATE_PAGE_SIZE` while each candidate is fetched about once; a branch that fetched past what
the merge needed carries that surplus into the next page instead of reading it again.
tests/usage/usage-filter-paging.test.ts asserts that no paged branch plan carries a temp B-tree,
and pins branch-cursor order, the page bound, and the corrupt-projection rebuild.

The index keeps its `-wal` and `-shm` sidecars after the last connection closes
(`SQLITE_FCNTL_PERSIST_WAL` on every connection that can write, set only once the file classified
as this projection). The writer runs `PRAGMA wal_checkpoint(TRUNCATE)` before it closes and a
`journal_size_limit` is set, so a clean close leaves the kept WAL empty; while a reader in another
process pins it, the WAL keeps its frames until a later writer's checkpoint. Creation registers the
sidecar names up front; an existing projection whose names were never recorded (a 0-byte file left
by a crash before the first open) registers them on the first open after they exist. SQLite's
default deletes them on the final close, which changed the config directory on
every filtered query. On Windows a changed
config directory re-runs its ACL harden, whose inherited-ACE rewrite moves `usage.jsonl`'s
ChangeTime, and both the usage aggregate and this index then rebuild from the whole ledger.
tests/usage/usage-filter-index.test.ts asserts that filtered queries after the first leave the
directory's entries and times unchanged.

The reader also receives the snapshot's revision, boundary offset and trailing digest. When the
revision moved since the snapshot it re-verifies that boundary before trusting any offset, so a
rewrite between the index refresh and the row read becomes a rebuild rather than a silently
different row set; a candidate that no longer normalizes is reported unreadable for the same reason.
At an unchanged size a moved revision is always a rebuild, because the file cannot have grown: the
trailing digest is only the append contract for a file that grew, and a rewrite earlier than that
window accompanied by growth remains the base aggregate's documented limit. An empty selection still
performs this validation, so a query with no candidates cannot skip it, and a retained projection
that reports "unchanged" validates the ledger the same way before returning. On macOS/APFS, where
volume `st_dev` can change across reboots while `path`, `st_ino`, and `birthtimeMs` persist
(#7041), persisted projection checks (`refreshOnce`, `readUsageFilterCandidatesPassive`, and
`inspectUsageFilterIndexHealth` via `persistedUsageLogIdentityMatches` and
`reconcilePersistedUsageLogRevision`) tolerate a drifted `source_dev` on `darwin` only after
verifying the persisted 64 KiB `boundary_digest` (`usageLedgerBoundaryMatchesSync`); active
refreshes update `source_dev` to the live device number so same-boot scanner and cache checks keep
strict `dev + ino` equality, while Linux and Windows keep strict persisted `dev` matching
(tests/usage/usage-filter-index-home-maintenance.test.ts).

Growth is measured against the physical file size the snapshot recorded, not the processed byte
boundary. A torn final row leaves the file larger than the boundary without being new content, so a
snapshot taken with a torn suffix has a physical size above its cursor; a later same-size rewrite is
therefore a rebuild rather than an append, while an unchanged torn suffix settles as "unchanged"
without re-reading the ledger. The scanner reports which diagnostic counted the torn suffix
(`tornSuffix`) and the projection records it, so the next append, which re-reads that suffix,
replaces its count instead of adding to it: a line the writer finished later stops counting as
invalid. A projection written before this was recorded rebuilds once on its next refresh when it
holds any diagnostic, so an idle ledger does not keep a stale warning.

Rows belong to a generation; a small registry lists every generation and meta names the one
published. A rebuild stages a fresh generation under a writer lease and publishes it in one short
transaction fenced on the generation and cursor it started from. A successful publish prunes every
retired generation by equality; a generation whose writer is still alive is left alone, so that
writer's own publish fails the fence and retries, and a reader only ever sees one complete
generation. A
crash before publish leaves the previously published generation complete. An append writes into the
published generation and publishes its cursor, digest, counts and span in the same transaction,
fenced on the cursor so a stale append cannot regress it. Each candidate page re-reads meta and
selects inside its own short read transaction, and a generation or schema change aborts the read --
the per-page recheck described with the paging contract above. A published
generation that claims rows it no longer holds is rebuilt rather than served as a complete zero, in
both the active and the passive read.

A staging generation registers itself and its writer pid before its first row. A failed attempt
discards its own generation in a finally; a process that dies without running it leaves a lease
whose pid is no longer alive, and the next refresh reclaims that generation. A generation whose
writer is alive is never reclaimed. The registry is the complete set of generations, so reclamation
and pruning delete by equality instead of scanning the row table under the write lock. The registry
row and the lease commit together, and reclamation re-reads the published generation and the lease
inside its own write transaction before deleting, so a generation that registered while the
pre-check was running is never treated as abandoned. A retired generation's dead writer record is
removed with it; a live writer keeps its registry row and lease, so another writer's prune leaves
its staging alone and its own publish fails the fence and retries. A lease whose generation is no
longer registered cannot belong to a live writer and is pruned.

Opening the projection is safe against a concurrent first open. The busy timeout is set before the
first read, and a classification that meets another writer's lock rethrows the busy error into the
caller's retry; it never reads as a foreign file. A fresh file gets its whole schema in one
`BEGIN IMMEDIATE` transaction that re-classifies under the lock, so no process can observe the meta
table without the data tables, and a schema another process committed first is adopted and
verified. An outdated schema is recreated only after re-checking it under the same lock, so two
processes that both saw it stale cannot drop each other's fresh tables.

The projection is created 0600 through the shared private-SQLite path. It and its WAL and
shared-memory sidecars are registered for uninstall when this module creates them, or, beside an
existing file that classified as this projection, once they appear; a file at that path that is
not this projection is never registered or modified. A passive management read opens an existing
projection read-only, requires this projection's full table set rather than a coincidental meta
table, and uses it when its schema is current and its published boundary still frames the ledger,
folding any appended suffix itself; otherwise it streams, and it never creates, writes or registers
anything. Before choosing, it waits for Home-owned refresh work on the projection
(`src/usage/filter-index-home-work.ts`): an active refresh in flight, or the maintenance loop in
`src/server/usage-index-maintenance.ts`, which `inspectUsageFilterIndexHealth` and
`refreshUsageFilterIndexForHome` let the Home run on its own timer after start and every five
minutes. When all four filtered aggregate slots are occupied, readers that waited for Home
can queue up to 32 callers, including duplicates, for up to two seconds each. Cancellation
removes only that caller. The oldest remaining caller starts a passive read shared by all
waiting callers with the same key. Admission uses each caller's monotonic deadline, even
when a slot opens before an overdue timer runs. Overflow and expiry return the usual concurrency error.
The Hub's key-scoped projection forwards the reader's signal to the queue. A disconnect
withdraws only that wait and cannot cancel a scan already serving other callers.
Concurrent folds of the same ledger range (full streaming fallbacks, or the suffix past one
projection snapshot) join one shared pass (`src/usage/shared-ledger-scan.ts`). The passive read makes a single attempt and
degrades to the streaming scan on any error; it does not retry. Only the active index read
(`readUsageFilterCandidates`) retries contention on three short delays (85 ms, plus SQLite's
250 ms busy timeout per attempt) before streaming, and runs a
foreign or unsafe open and a rebuild-required read through three short delays before degrading.
Any other
index-side failure -- unwritable home,
full disk, a corrupt file -- falls back to the authoritative streaming scan
instead of failing a request the scan can answer; a failure to read `usage.jsonl` itself is
propagated. A `UsageFilterIndexPageError` from a `src/usage/filter-index.ts` page read clears the
retained filtered aggregate, then retries the authoritative streaming scan under
`withFilterIndexRetry` (`MAX_FILTER_INDEX_ATTEMPTS` attempts) in
`src/server/management/usage-aggregate-cache.ts`: only a concurrent ledger replacement or an
aggregation-input change is retried, the unusable index is never re-entered, and unrelated ledger
I/O failures still propagate. A nonselective filter (`client=all`, `device=all`, no provider/model/key) still reads
every row in its window; `candidateRows` counts the rows selected and normalized for that call and
`scope` says whether that is the whole candidate set or only the appended suffix, not how many SQL
index entries were examined. tests/usage/usage-filter-index.test.ts asserts candidate counts against the whole
ledger, the append cursor, crash and two-writer generation handling, passive and fallback behavior,
row tolerance, query plans, and parity with a full-scan oracle.

`src/usage/app-breakdown.ts` maps only the closed recorded-client roster to report app categories:
the three Codex variants share one category, absent client fields are unclassified, and invalid
present values are unknown. `src/usage/summary.ts` accumulates per-app request, token and price
coverage within each date/surface partition after source and model projection. Clone and retained
memory accounting include these counters; filtered snapshot projection replaces them with the
filtered totals. `src/remote/hub-usage.ts` accepts the optional bounded app list while stripping
undeclared fields, and the hub computes it only for the authenticated key. Tests in
tests/usage/usage-client-attribution.test.ts, tests/usage/usage-aggregate-cache.test.ts and
tests/server/hub-usage.test.ts cover classification, projection, append and hub scope. The GUI
validates app categories against the backend roster, and gui/tests/usage-app-breakdown.test.tsx
checks that the source picker exposes the same categories apart from its all-app option.

The unconfigured-key filter compares configured-admission rows to a captured snapshot of all
currently configured key IDs; it does not prove historical deletion or device identity. Its
snapshot is included in filtered-cache identity. `src/usage/source-facets.ts` folds the bounded
30-day app/device counts in one pass, retaining individual counters only for configured IDs.
The pass reads `readUsageSourceGroups` from `src/usage/filter-index.ts`: row counts per
client, surface, key and admission inside the window, folded in byte-offset slices with a yield
and a generation check per slice, so a 2 GB ledger answers in seconds instead of a full scan.
Those four columns are all `matchesUsageSource` reads, so a group counts exactly as its rows
would. Before returning, the read validates the ledger against the snapshot as the candidate reader does
(identity, revision and boundary digest), so a ledger replaced or rewritten during the slices
retries against its new projection. A passive read, an unusable projection or more than
65,536 groups keeps the streaming scan;
tests/usage/usage-filter-index.test.ts checks both paths agree. The legacy count is the unclassified subset of the Codex app option for the selected device.
Unselectable padded IDs remain in the configured membership set but are omitted from individual
rows and counted separately, so they neither hide valid choices nor become unconfigured traffic.
`src/server/management/usage-source-facets.ts` bounds concurrent scans. The session-only facets
route rechecks session and inventory after scanning, fails closed on changes and sets no-store.
Expiration after an authorized scan starts returns 401 so the dashboard clears session-scoped
results; an initial credential lacking the required dashboard scope still receives 403.
Snapshots exceeding 1,024 configured keys, 256 characters per ID or 65,536 total ID characters
are refused rather than truncated; retained accumulator estimates include the snapshot and cache
identity. Invalid ledger rows mark unconfigured reports incomplete without claiming they were
oversized. tests/usage/usage-aggregate-cache.test.ts covers append and snapshot identity.

`src/server/index/link-management.ts` binds new source-filtered relay reads to the admitted link
key. Source-filtered snapshot bounds cover only matching rows. `src/client/link-management-relay.ts`
requires JSON, a byte-limited body with a deadline, and the Home's matching source echo; it refuses
filtered HEAD reads, whose empty body cannot confirm the scope. Requests without these dimensions retain the previous relay behavior and are not
newly scoped by that rule. `src/server/hub-usage.ts` binds a client-filtered data-plane read to its authenticated
key and emits a safe scope echo; `src/remote/hub-usage.ts` projects it without key IDs, and
`src/client/hub-client.ts` rejects a missing or mismatched echo.

## Classifier stage attribution

The Messages ingress copies `classifierDecision.stage` into the optional `classifierStage` request-log field before dispatch. The only persisted stage labels are `stage1` and `stage2`; an absent or invalid label is unattributed, not evidence of ordinary traffic. This carries the existing detector decision without recording classifier content or inferring a stage from a model. The same attribution survives request-log normalization and ledger hydration.

The Usage stage selector is available on local and direct Hub management connections, not on the Hub relay or Remote Link. The dashboard omits the selector and query parameter on relay connections. Connected CLI usage stays key-scoped and does not accept a stage selector.

`src/server/management/logs-usage-routes.ts` keeps the legacy passive Usage response compatible by omitting the five new duration, breakdown and non-read input totals at serialization. Direct management and source-filtered reads bound to the admitted Link key retain those fields. The projection leaves shared cached totals intact (tests/server/link-management-relay.test.ts).

The shared stage selector accepts `all`, `stage1` and `stage2`: omitted means all traffic, while explicit `all` means both marked stages only. Invalid or repeated API selectors return 400. Successful `/api/logs` and `/api/request-history` list responses echo an explicitly supplied selector as top-level `classifierStage`, and omit it when no selector was supplied; CLI consumers can verify that the server applied the requested filter. Stage filtering composes with existing filters without widening authorization.

The usage accumulator applies the stage predicate to every candidate across all pages before attempt projection, including the streaming fallback. The existing usage filter index remains a superset and needs no stage-column migration. Retained aggregate and in-flight cache identities include the stage selector, so different stage scopes cannot share totals.

## Saved totals

The unfiltered totals survive a restart. `src/usage/saved-totals.ts` writes them to
`usage-totals-cache.json` in the OpenCodex home after a cold rebuild and again after 4 MiB of new rows, in
the background, with yields, as a private temporary file and a rename. The first unfiltered read of a process
restores them and folds only newer rows; `usage.jsonl` stays the only authority. The file is ignored
unless its checksum holds and its explicit cache identity matches: format (`FORMAT_VERSION`), summary shape
(`USAGE_SUMMARY_SHAPE_VERSION`), and calculation version (`USAGE_TOTALS_CALC_VERSION`), independent of
package or Bun version upgrades. Then the rules for totals in memory apply: ledger identity, size, times
and the 64 KiB digest, time zone, and prices. A change to normalization, pricing, or folding semantics bumps
`USAGE_TOTALS_CALC_VERSION` (or `USAGE_SUMMARY_SHAPE_VERSION` for shape changes). Totals are not
saved by a passive read, while the last row is unfinished, when a number is not finite (a row without a valid time),
or while a provider pricing callback is registered. A failed write changes nothing: the next process scans.

A full scan with up to 1,024 configured API keys also saves their counts in configuration order,
with a digest of the ID list and read limit instead of the IDs. An unchanged restore can seed the
60-second Keys cache. Each hit requires the same ledger revision, matching configuration and a clock
between the scan time and the first seven-day expiration, inclusive. Otherwise Keys uses its usual
projection or scan. Append saves omit the counts.

On the first active read, a background sweep checks up to 4,096 home entries for abandoned totals
files. Each temporary name includes the writer's PID space and a random suffix so a reused PID cannot
reuse a name. Only a single-link regular file in the same PID space with a confirmed dead writer is
removed. Older names without a scope stay put.

Prices are compared by content (`src/usage/price-answers.ts`). The accumulator records what each price lookup
answered, and the totals are kept while the operator's price configuration and every recorded answer are
unchanged. So a catalog refresh rescans the ledger only when it changes a price that recorded rows use.
tests/usage/usage-saved-totals.test.ts covers both.

## Credential recovery attempts

`noteProviderAttemptSend` in `src/server/request-log.ts` closes a sent attempt before a
credential recovery even when the provider and opaque account label are unchanged, such as a
same-account OAuth refresh after 401. `credentialRecoveryStatus` in
`src/server/request-log-attempt-recovery.ts` maps the closed credential-recovery roster to its
401, 402, 403 or 429 refusal status; an already recorded upstream status takes precedence.
The existing in-place split preserves the active object, keeps the refused send's usage on its
sealed row and records the replacement send on a fresh row. The sealed tier outcome is a snapshot;
the replacement retains the live adapter observer's outcome so response-tier confirmation updates
only the replacement. `src/server/credential-recovery-attempt.ts` seals the observed refusal
before a credential replay. If pacing or final admission refuses the replacement, finalization
keeps the physical status and separately records the logical request outcome. Responses
recovery publishes the rebuilt tier, reasoning, account and input estimate at physical dispatch.
A combo preserves a sealed child refusal through success, failure and cancellation finalization.
`src/server/responses/run-turn-execution.ts` uses a guarded receipt from the provider executor,
the Cursor transport or the CLI spawn to bind the replacement and count its dispatch.
CodeBuddy, Claude CLI and Qoder report sends through the shared runner after the spawn
permit is consumed. The import-free `src/lib/executor-physical-send-receipt.ts` shares the
final-admission receipt between the HTTP executor and adapter dispatch. Copilot continuation
recovery checks the attempt identity and send count on the inference response, and pacing
preserves that receipt when it wraps the body.
Native compact and native Gemini create a shared attempt at the first physical dispatch and
seal a 401 before starting credential refresh. See `src/server/responses/compact.ts` and
`src/server/gemini-native.ts`.
A Responses-to-Chat handoff carries this pending replay into translated dispatch and hosted
sidecars. At replacement dispatch, `src/server/passive-route-linker.ts` resolves the passive Lab
subject from the routed provider configuration, inbound wire and effective adapter. Matching
policy and production adapters retain the resolved service-tier flags. A change to the request URL
alone can keep the same subject.
A recovery before the first send creates no extra row. Same-account waits and transport resends remain on the existing attempt.
tests/usage/key-attribution.test.ts covers the split and non-split kinds; the loopback server
case in tests/server/server-google-antigravity-oauth-401-replay.test.ts records separate 401
and 200 rows for a same-account refresh.

## Anthropic pool account tag

Anthropic pool attempts carry no `accountLogLabel`; the pool folds the account into the logged
provider (`anthropic-p<hex6>`, `formatAnthropicProviderForLog`). `anthropicAccountTag` in
`src/providers/label.ts` exposes that same suffix as a separate `accountTag` field and mints no
new identifier. `sealRequestAttemptIdentity` (`src/server/request-log-account-rotation.ts`)
derives it from the attempt's frozen provider, so a failover split carries the next account's
tag; the row's tag comes from the row's provider in `src/server/request-log.ts`. `src/usage/log.ts`
and the request-log hydration keep only `p` plus six lowercase hex digits and drop anything else.
Per-account summaries still key on `accountLogLabel` and ignore the tag
(tests/usage/request-log-anthropic-account-tag.test.ts).
Remote Link rows may carry an optional `link` object (transport, continuation, hashed thread and turn refs) while the link WebSocket feature is on; it is validated in `src/usage/link-log-fields.ts` and spread into the row, the persisted entry and hydration, and described in `structure/remote-link.md`.

Opted-in native Gemini delivery uses `src/server/gemini-native-log.ts` for client and admission attribution,
status and latency. It does not inspect source payloads or report token usage; see
[Native Gemini Inbound](data-planes/gemini-native.md).

`src/server/management/logs-usage-routes.ts` also surfaces the opt-in Cursor client-tool metadata
trace (`cursorClientToolTrace`) through `GET/PUT /api/debug`; see
[Cursor Provider](providers/cursor.md#single-turn-client-tool-metadata-trace-8866).
