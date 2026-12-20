# 020 Passive lagging-index tail read and retained filtered aggregates (wp2)

## Problem

`readUsageFilterCandidatesPassive` (`src/usage/filter-index.ts:1734`) rejects any projection whose `indexedOffset` differs from the current ledger size. The ledger on a busy Home grows every few seconds, so a passive filtered read always falls back to `rebuildFilteredAggregateStreaming`. That retains the result with `indexGeneration: null`, and `refreshFilteredAggregate` (`src/server/management/usage-aggregate-cache.ts:653`) rebuilds any state whose generation is null. Each poll therefore reads the whole ledger.

## Change

### MODIFY `src/usage/filter-index.ts`: `readUsageFilterCandidatesPassive`

Accept a published projection that is a validated prefix of the current ledger:

```diff
-      if (usageLogIdentityKey(meta.revision) !== usageLogIdentityKey(revision)
-        || !revision
-        || meta.indexedOffset !== revision.size
-        || usageLogRevisionKey(meta.revision) !== usageLogRevisionKey(revision)) {
+      // A projection behind the ledger is still exact for its prefix. The empty offset read
+      // below verifies the boundary digest at indexedOffset whenever the revision moved, and
+      // the caller streams only the bytes after it.
+      if (!revision
+        || usageLogIdentityKey(meta.revision) !== usageLogIdentityKey(revision)
+        || revision.size < meta.indexedOffset) {
         throw new UsageLedgerRebuildRequiredError("content_changed");
       }
```

The existing `readUsageLedgerRowsAtOffsets({ offsets: [], expectedRevisionKey, expectedProcessedThroughBytes, expectedProcessedThroughDigest, expectedFileSize })` call already rejects a same-size rewrite, a shrink and a moved boundary digest (`src/usage/ledger-scanner.ts:587-607`). The handle stays `readonly`, and nothing else is written. Update the doc comment, which says "Returns null unless the projection is current for the exact ledger revision".

### MODIFY `src/server/management/usage-aggregate-cache.ts`

1. NEW helper `foldLedgerSuffix(accumulator, from: { bytes, digest, identityKey })`. It calls `scanUsageLedgerCooperatively({ startAtBytes: from.bytes, expectedIdentityKey, expectedProcessedThroughDigest, onEntry: entry => accumulator.add(entry) })`, omits the expectations when `bytes === 0`, and returns the scan.
2. NEW `suffixStateFrom(prefixState, scan)`. It returns the retained state with `processedThroughBytes`, `processedThroughDigest`, `revision`, `identityKey` and `revisionKey` taken from the scan, ORs the diagnostics (`usageIncomplete ||= scan.oversizedRows > 0`, `usageInvalidRows ||= scan.invalidRows > 0`), and keeps `indexGeneration`.
3. `rebuildFilteredAggregate` (candidate branch): after `accumulateCandidates`, run `foldLedgerSuffix(accumulator, snapshot boundary)` and publish `suffixStateFrom(filteredStateFrom(...), scan)`. For an active read the suffix is only what was appended since the index refresh, and for a passive read it is the unindexed lag. The candidate rows and the suffix rows are disjoint: candidates are all `< indexedOffset` (enforced by the reader at `ledger-scanner.ts:581`) and the suffix starts at `indexedOffset`.
4. `appendFilteredAggregate`: likewise fold the suffix after the candidates, starting from `read.snapshot.indexedOffset`.
5. NEW `appendFilteredAggregateStreaming(key, state, overlayVersion, timeZone)`. It clones the accumulator, calls `foldLedgerSuffix(clone, state boundary)` and publishes with `update: "append"`. On `UsageLedgerRebuildRequiredError` it drops the state and rebuilds, mirroring `appendAggregate`. The state is pinned while running.
6. `refreshFilteredAggregate` decision order:
   - no state, or overlay or time zone changed: rebuild (unchanged);
   - `read = readCandidates({ ...query, afterOffset: state.processedThroughBytes })`;
   - `!read`: `appendFilteredAggregateStreaming` (today this rebuilds);
   - identity differs: close and rebuild;
   - `read.snapshot.indexedOffset <= state.processedThroughBytes`, or `state.indexGeneration !== read.snapshot.generation`: close the reader and `appendFilteredAggregateStreaming` (covers a null generation, an index behind the state, and the unchanged case, where the scan reads zero bytes and still validates the boundary digest);
   - otherwise `appendFilteredAggregate` (index candidates, then the suffix).
   Remove the old `state.processedThroughBytes === read.snapshot.indexedOffset` "unchanged" branch: the streaming append covers it, including the boundary validation it performed. `filterIndex` stats are reported only when candidates were read.
7. `MAX_RETAINED_FILTERED_AGGREGATES`: 4 becomes 32. Memory stays bounded by `enforceAppOwnedMemoryBudget` through the `usage_snapshot` store, which is `passiveEvictable` (`src/lib/app-owned-memory-stores.ts:178-183`). 22 link keys fit without thrashing.

### Ledger span

`accumulateCandidates` calls `noteLedgerSpan(snapshot.minTimestamp, snapshot.maxTimestamp)` when there is no source filter. Suffix rows reach `accumulator.add`, and the implementer must confirm that `add` records the span for rows the filter rejects (`src/usage/summary.ts`). A regression compares `snapshotWindow` between the tail path and a full streaming rebuild.

## Regressions (fail on dev)

New file `tests/usage/usage-passive-tail.test.ts`, registered in `scripts/test-layout/layout.json` (or the usage shard) and in `tests/fixtures/test-layout-expected*.json`. Each case is driven by a scan-bytes probe: a test seam in `ledger-scanner.ts` (`setUsageLedgerScanObserverForTests(fn)`, called once per scan with `{ startAtBytes, bytesRead }`) or a spy on the module export.

- (a) Build the index with an active filtered read, append N rows, then run a passive read with `runPassiveRead(() => getFilteredUsageAggregate({ apiKeyId }))`. Expected: the only ledger scan starts at the old `indexedOffset` and `bytesRead` equals the appended bytes. The summary equals a fresh full streaming rebuild.
- (b) Repeat the passive read after another append. Expected: the scan starts at the previous `processedThroughBytes`, and the result equals a full rebuild.
- (b2) With no index file at all (a streaming-built state), a second passive read after an append scans only the appended bytes.
- (d) Across (a), (b) and (b2), the index file, `-wal` and `-shm` keep their existence, size and mtime (some of this extends the existing "a passive read never creates or writes index files" case at `tests/usage/usage-filter-index.test.ts:1355`).
- (e) A same-size in-place rewrite after the index was built: the passive read rebuilds and returns the rewritten totals (no stale prefix).
- (f) 32 distinct key filters stay retained: a second pass over all of them scans zero bytes when the ledger is unchanged.

## Verification

`bun test tests/usage/usage-passive-tail.test.ts tests/usage/usage-filter-index.test.ts tests/usage/usage-filter-paging.test.ts tests/usage/usage-aggregate-cache.test.ts tests/server/hub-usage.test.ts tests/server/link-management-relay.test.ts tests/test-layout.test.ts`, then `bun run typecheck`, `bun run test:changed`, `bun run structure:check` and `bun run privacy:scan`.

## Docs

`structure/dashboard-and-usage.md` (the usage aggregate cache and filter-index paragraphs): passive reads use a lagging projection plus a validated suffix, and retained filtered aggregates extend by append. No docs-site change, because nothing user-facing moves.

## Audit round 1 amendments (Terra audit FAIL, 5 blockers, all accepted)

**A1. Physical revision check before every streaming append (blocker 1).** `appendFilteredAggregateStreaming` and the candidate append first apply the same test as the base `requiresRebuild` (`usage-aggregate-cache.ts:225-235`) to `state.revision` against `currentUsageLogRevision()`. An identity change, a shrink, or the same size with a moved revision key drops the state and rebuilds. `state.revision` is the **physical** revision captured by the last scan, which includes a torn tail. Extract the predicate as `retainedStateRequiresRebuild(state, observed)` and use it for the base, filtered and JEV states, so the three cannot drift. Regressions rewrite a row earlier than the 64 KiB boundary window at the same size, in three setups: no index, a stale index, and a changed index generation. Each must rebuild and match the oracle.

**A2. Committed versus provisional diagnostics (blocker 2).** Retained filtered state stores `committedInvalidRows`, `committedOversizedRows` and `provisional: "none" | "invalid" | "oversized" | "unknown"` in place of sticky booleans. The fold rules:
- The candidate prefix starts from the snapshot counts minus the provisional row the index meta records. That requires adding `tornSuffix` to `UsageFilterIndexSnapshot` from `meta.tornSuffix`, which uses the same subtraction as `filter-index.ts:1079-1083`. With `"unknown"` meta, nothing is subtracted, so the flags may over-report but never under-report.
- A suffix or append scan adds `scan.invalidRows` and `scan.oversizedRows` minus the row named by `scan.tornSuffix` to the committed counts, and sets `provisional = scan.tornSuffix`. The previous provisional row is dropped because the scan re-reads it from `processedThroughBytes`.
- `usageIncomplete = committedOversized > 0 || provisional === "oversized"`, and `usageInvalidRows = committedInvalid > 0 || provisional === "invalid"`.

Regressions cover four cases: a torn tail later completed as a valid row (the flag clears), a torn tail completed as malformed (the flag stays), an oversized continuation, and no growth (no change). The base aggregate keeps its existing sticky booleans. That is pre-existing behavior and outside this unit, recorded here as a known difference.

**A3. Supported mutation model (blocker 4).** It is the one the scanner already documents. `usage.jsonl` is append-only. Identity change, shrink, a same-size rewrite and any rewrite inside the 64 KiB boundary window are detected and fail closed to a rebuild. A same-inode rewrite earlier than that window *combined with growth* is not detected by any append path today (`appendAggregate`, failure projection, JEV), and this unit does not claim to detect it. The tail path holds to the same model and revalidates at every boundary it crosses: each candidate page against the snapshot (`readUsageLedgerRowsAtOffsets`), the suffix scan against `indexedOffset` and its digest with `expectedIdentityKey`, and then A1 against the revision the suffix scan opened. A deterministic regression replaces the ledger (new inode) between the candidate pages and the suffix scan, using a spy on `readUsageLedgerRowsAtOffsets` that swaps the file after the last page. The result must be a rebuild that matches the new file.

**A4. Regressions that cannot pass vacuously (blocker 5).** Every case asserts (i) the summary equals an independent full streaming oracle, built with the probe restored, (ii) the expected number of scans is nonzero where a scan is expected, and (iii) `startAtBytes` plus the returned `bytesRead` for each probed scan. The probe is the existing Bun spy pattern (`tests/server/api-key-attribution.test.ts:453-455`): wrap the original, capture `options.startAtBytes` and `result.bytesRead`, and restore per test. `bytesRead` excludes digest and row-offset re-reads, so the claims are about scanned ledger bytes, not total I/O. Case (a) clears only the retained aggregates (`resetUsageAggregateCacheForTests` resets process state, not the index file) before the passive read. Each red result is recorded against exact dev `ae4fc06129` before the fix commit.

**A5. Retention is bounded, not promised.** Raise `MAX_RETAINED_FILTERED_AGGREGATES` and `MAX_RETAINED_JEV_STATS_AGGREGATES` to 32. The memory budget can still evict any of them. Case (f) is restated: under an explicit budget that fits 32 states, a second pass over 22 key filters scans zero bytes. `MAX_CONCURRENT_FILTERED_AGGREGATES = 4` is unchanged, and a regression asserts that a fifth concurrent cold request still fails as it does today, which records that limit.

**Claim scope.** Repeated reads of a retained filtered, JEV, failure-projection or base state cost the appended bytes. The first read of a filter after a restart or an eviction costs its candidates plus the unindexed suffix, or the whole ledger when no index exists. Active source facets still fall back to a full scan when the index is unusable or the window holds more than 65,536 groups, and telemetry still scans fully. Both are recorded in 001 as out of scope.

## Audit round 2 amendments (main disposition; round limit reached)

**R2-3. Diagnostic accounting is rebased at every checkpoint.** The candidate branch runs only when `read.snapshot.indexedOffset > state.processedThroughBytes`, so the snapshot counters describe the whole prefix `[0, indexedOffset)`, which contains every byte the state already folded. After a candidate append plus a suffix scan, the state therefore **replaces** its counts: `committed = snapshot counts - snapshot provisional + suffix-scan counts - suffix provisional` and `provisional = suffix scan tornSuffix`. Only a streaming append **adds**: `committed = state.committed + scan counts - scan provisional` and `provisional = scan.tornSuffix`. A passive projection whose `tornSuffix` is `"unknown"` while its invalid or oversized counters are nonzero is treated as unusable (null, so the caller streams). That matches the active refresh, which rebuilds in that case (`filter-index.ts:1126-1130`). Regressions put invalid and oversized rows on both sides of `indexedOffset`, let the index catch up between reads, and compare the flags with a fresh streaming rebuild after each step.

**R2-4. Identity is bound at every boundary, including zero.** `foldLedgerSuffix` always passes `expectedIdentityKey` and `expectedProcessedThroughDigest`, even when `bytes === 0`; the empty digest is `sha256("")`, which the scanner accepts (`ledger-scanner.ts:255-260,310-333`). Regressions replace the ledger with a new inode between the candidate read and the suffix scan, at boundary 0 (an index holding only a torn first line) and at a nonzero boundary. Both must rebuild.

**A3 clarified.** Two different cases. *Between* operations, an earlier-than-window same-inode rewrite combined with growth goes undetected by every existing append path (`usage-aggregate-cache.ts:225-235` plus the scanner's boundary digest), and the tail path inherits exactly that. *During* one scan, the scanner re-hashes its captured suffix when the revision moves (`ledger-scanner.ts:450-467`). The candidate pager validates the boundary on every page but does not prove the earlier prefix unchanged while paging. That is the same as today's active candidate path, and it is documented here and in `structure/dashboard-and-usage.md` as a known limit.
