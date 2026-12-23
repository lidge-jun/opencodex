# 001 Caller map (evidence, dev ae4fc0612)

Which reads can re-scan the whole ledger, and who triggers them.

| Caller | Route / entry | Passive? | Today on a growing ledger |
| --- | --- | --- | --- |
| Child dashboard, tray and provider pages via the link relay | `/v1/link-management/api/usage` without a source filter (legacy) | yes | Base aggregate (`getUsageAggregate`), retained, extended by append. Cheap. |
| Child usage page with "this device" or a custom window | same route with `apiKeyId`/`client` pinned to the link key, or `since`/`until` | yes | `getFilteredUsageAggregate` then `readUsageFilterCandidatesPassive`, which returns null unless `meta.indexedOffset === revision.size` (`src/usage/filter-index.ts:1773`). That streams the whole ledger, and the result is retained with `indexGeneration: null`, so the next poll rebuilds fully (`usage-aggregate-cache.ts:653`). **O(ledger) per poll.** |
| Hub client `ocx observe` / `usage-compare` | `/v1/usage` (data plane, active) | no | Filtered per key, served from the index. With 22 keys and `MAX_RETAINED_FILTERED_AGGREGATES = 4` (`usage-aggregate-cache.ts:111`) the retained set thrashes, and each eviction re-reads every candidate row of that key. |
| Home dashboard API tab | `GET /api/keys`, then `readApiKeyUsageRollup` (`api-key-usage.ts:209`) | no | `expiresAt = now + 60 s` is stamped before a full scan that takes about 150 s on 8.6 GB, so the entry is already expired when it is written. The base aggregate seeds it only on rebuild, never on append. **O(ledger) on every poll.** |
| Home dashboard source picker | `/api/usage/source-facets` | session-only | Active reads use `readUsageSourceGroups` (index refresh is O(new)). Passive reads always stream, but the link relay cannot reach this route (`src/link/management-routes.ts:24`, `route-registry.ts:313`). |
| Telemetry | `aggregateTelemetryForDay` | n/a | A full scan once per 6 h tick, and only when telemetry is enabled. Out of scope. |

The hypothesis in the brief ("source-facets and devices via link authorization") is **refuted**. Neither path is in `LINK_MANAGEMENT_READ_PATHS`. The frozen index (`indexed_offset` from Dec 9) fits this map. No active filtered read has run since then, so both the Child filtered reads and `/api/keys` keep streaming.

What this map could not confirm: request logs from the live Home were not available on this machine (it is a Child whose ledger was last written Oct 5). The two O(ledger)-per-poll paths above are the candidates. Both are fixed here and covered by regressions.

## Audit round 1 additions

- `/api/usage` with a JEV combo (`logs-usage-routes.ts:321`) uses `getJevStatsAggregate`, which is retained and append-able, but only 4 entries are retained (`usage-aggregate-cache.ts:122-125`). More than 4 distinct JEV queries re-scan repeatedly, so 020 raises the cap to 32 under the memory budget.
- The failure projection (`logs-usage-routes.ts:351`) keeps one retained state that is extended by append. Cheap.
- Telemetry is also reachable through the profile preview and `/api/telemetry` routes (`telemetry/routes.ts:54`, `telemetry/profile/service.ts:93`), on demand and outside the link relay. Out of scope.
- Active source facets fall back to a full scan when the index is unusable or the window holds more than 65,536 groups (`usage-source-facets.ts:30-45`). This is session-only, and out of scope.
