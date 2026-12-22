# 030 Incremental API-key rollup and hot path (wp3)

## Problem

`readApiKeyUsageRollup` (`src/server/management/api-key-usage.ts:209`) runs a full `scanUsageLedgerCooperatively` whenever its cache misses. The cache expires 60 s after the `now` captured *before* the scan, so on a large ledger it is expired on arrival. `cacheApiKeyUsageFromRollup` is seeded only by a base-aggregate rebuild, never by an append.

## Change

MODIFY `src/server/management/api-key-usage.ts`:

- Replace `rollupCache` with retained incremental state, keyed by `idsKey`: `{ identityKey, revision, revisionKey, processedThroughBytes, processedThroughDigest, totals, attributionSince, recent: Map<id, number[]>, usageIncomplete }`.
- NEW accumulator mode: `createApiKeyUsageAccumulator` keeps a per-key array of usable timestamps no older than seven days relative to the moment they are folded. `snapshot(now)` prunes entries older than `now - SEVEN_DAYS_MS` and reports `requests7d` as the remaining count. Totals, `lastUsedAt` and `attributionSince` are monotonic and fold directly. The pure `rollupApiKeyUsage` keeps its signature and output.
- `readApiKeyUsageRollup`: when no state exists, or the identity changed, the file shrank, or the size is unchanged but the revision moved, do a full rebuild. Otherwise append from `processedThroughBytes` with digest validation; `UsageLedgerRebuildRequiredError` triggers a rebuild. An unchanged revision reads zero bytes. Every call recomputes `requests7d` at the current `now`, so no TTL is needed and the "stale for at most 60 s" rule becomes exact.
- Remove the base-aggregate seeding (`cacheApiKeyUsageFromRollup` and its call in `usage-aggregate-cache.ts` `rebuildAggregate`) if no other consumer exists. This also removes per-row work from every base rebuild. Before removing it, search for consumers and tests (`tests/server/api-key-attribution.test.ts`).
- Memory: `recent` holds at most seven days of timestamps per configured key (8 bytes each), pruned on every snapshot.

## Hot path

Measure `normalizeUsageEntry` and `copyDataProperties` on the synthetic ledger after wp2/wp3. Only a change that is small and behavior-identical (same `tests/usage/request-log-normalization.test.ts` and `usage-summary` results) and saves at least 10% of scan CPU is in scope. Otherwise record the numbers and defer. #9631 also moves this code, so a large edit here would conflict with it.

## Regressions (fail on dev)

In `tests/server/api-key-attribution.test.ts` or a new sibling file (registered as in 020):

- (c) Call the rollup, append rows, call again. Expected: the second call scans only the appended bytes (scan observer) and the result equals `rollupApiKeyUsage` over all rows.
- (c2) Unchanged ledger, clock advanced eight days: `requests7d` drops to 0 with zero bytes scanned.
- (c3) A same-size rewrite triggers a rebuild with the correct totals.

## Audit round 1 amendments (blocker 3 accepted)

Per-request timestamp arrays are replaced by a bounded representation:

- Per configured key, `Map<minuteStart, count>` covers rows with `foldNow - SEVEN_DAYS_MS - 60_000 <= ts <= foldNow + 60_000`. Rows older than that are counted only in the total. At most 10,082 buckets per key exist, and pruning on every snapshot removes buckets older than the cutoff.
- `requests7d(now)` is the sum of buckets with `minuteStart >= floor(now - SEVEN_DAYS_MS to the minute)`. It can over-count requests up to 60 s past the seven-day line. That is the same error bound the current code documents and accepts through its 60 s TTL (`api-key-usage.ts:140-151`), and the new tests assert it explicitly at both edges.
- Future-dated rows (`ts > foldNow + 60_000`; `usableTimestamp` has no upper bound) go into an exact per-key list capped at 256 entries. Past the cap, the state is marked `rebuildOnNextRead`, which restores today's full scan for that pathological ledger. Today a future-dated row counts toward `requests7d` until `now > ts + 7d`, and the exact list keeps that.
- Clock rollback (`now` earlier than the last `foldNow` by more than 60 s) rebuilds.
- The memory per state is at most 22 keys × (10,082 buckets + 256 timestamps). There is one state per distinct `idsKey`, and only the latest is retained (as `rollupCache` is today).

`cacheApiKeyUsageFromRollup` has only the `rebuildAggregate` caller plus its self-call (`api-key-usage.ts:229`), so it is removed along with the base-rebuild seeding. `cacheApiKeyUsageFromSnapshot` and the single-flight tests (`tests/server/api-key-attribution.test.ts:671-688`) stay.

The regressions are rewritten so they cannot pass vacuously on dev:
- (c) After an append, the second call returns totals that include the appended rows (dev returns the cached stale rollup within the TTL, so this fails on dev), and its only scan starts at the previous boundary.
- (c2) Unchanged ledger, `Date.now` advanced 8 days and 61 s: `requests7d` is 0 with no scan (dev rescans the whole ledger).
- (c3) A same-size rewrite rebuilds with correct totals.
- (c4) A future-dated row is counted until `ts + 7d`, and more than 256 future rows per key fall back to a rebuild.
- (c5) Both 60 s edges of the seven-day line.

## Audit round 2 amendments: rollup redesigned (supersedes the bucket design)

Round 2 showed the in-memory bucket design needs its own byte budget, rollback rules and overflow streaming. All of that goes away if the rollup is read from the projection that already holds the needed columns (`usage_rows.timestamp`, `api_key_id`, `admission_kind`; `filter-index.ts:136-145,699-721`).

- NEW `readUsageApiKeyRollupGroups(configuredIds, cutoff)` in `src/usage/filter-index.ts`, built like `readUsageSourceGroups`: `withActiveProjection`, 32 MiB byte-offset slices, a generation re-check per slice, a yield between slices, and the final empty-offset boundary validation. Per configured id it computes `COUNT(*)`, the count with a usable `timestamp >= cutoff`, and `MAX` of the usable timestamp, over `admission_kind = 'configured' AND api_key_id IN (...)`. Globally it computes `MIN` of the usable timestamp where `admission_kind` is non-empty. "Usable" mirrors `usableTimestamp`: the projection already stores only finite values (`filter-index.ts:709`), and SQL adds `BETWEEN -8.64e15 AND 8.64e15` (the Date range). It returns null when the projection is unusable or more than 900 ids are configured (below the SQLite parameter limit), in which case the caller streams.
- `readApiKeyUsageRollup`: when not passive, use the grouped read with `cutoff = now - SEVEN_DAYS_MS` and build the same `ApiKeyUsageSnapshot` (duplicated ids stay `{ ambiguous: true }`; `usageIncomplete` comes from the snapshot's oversized counter, as the scan path does). Cache it with `expiresAt` stamped **after** the read. When passive, or when the grouped read returns null, keep today's full scan, with `expiresAt` likewise stamped after the scan. That fixes the expired-on-arrival bug for the fallback too.
- Cost: an index refresh over the appended bytes plus one indexed SQL pass, at most once per 60 s. No retained per-key arrays, no clock-rollback state, and the projection's own validation covers same-size rewrites and identity changes. `cacheApiKeyUsageFromRollup` and the base-rebuild seeding stay (no removal needed).
- The minute-bucket approximation is gone. `requests7d` keeps today's exact semantics at read time, with the documented 60 s cache staleness.

Regressions (each fails on dev):
- (c) Build the rollup, append rows, advance `Date.now` 61 s: the second call runs **no** scan from byte 0 (the index ingest scans only the appended bytes) and equals `rollupApiKeyUsage` over all rows.
- (c2) Parity with the oracle for future-dated rows, rows with an out-of-range timestamp (`1e20`), rows with no admission kind, duplicated configured ids and an unconfigured id.
- (c3) Fallback when a foreign file sits at the index path: the result equals the oracle, and a scan spy that advances `Date.now` by 90 s while the scan runs leaves the entry fresh for the next call, so there is no second scan.
- (c4) A passive read keeps the scan path and writes no index file.
