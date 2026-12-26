# Responses Continuation Cache Persistence

The Responses continuation cache in `src/responses/state.ts` supports two process-wide persistence policies controlled by `responseStatePersistence` in `config.json` (`"disk"` or `"memory-only"`).

## Global memory-only mode

`src/responses/state/persistence-mode.ts` owns the process-wide mode resolved from `config.responseStatePersistence` (`"disk"` when omitted or `"disk"`, `"memory-only"` when explicitly opted in). `setLiveStateStoreConfig` in `src/lib/state-store-registrations.ts` binds the mode once at proxy startup; changing the persisted setting takes effect on restart, and `startupOnlyConfigNotes` in `src/cli/config-command.ts` reminds operators when updating it through `ocx config set`.

Config schema validation (`src/config/schema/config-schema.ts`) degrades a hand-edited invalid value to `"disk"` with a load/diagnostics warning (`src/config/load-degrade.ts`, `src/config/diagnostics.ts`) so unrelated provider configuration still loads, while `validateConfigCandidate` rejects invalid writes strictly. `GET /api/system/memory` (`src/server/management/system-routes.ts`) exposes the active policy as the scalar sibling field `responseStatePersistence`.

When `"memory-only"` is active:

- Cold access (`ensureLoaded` and connection-scoped cold admission in `src/responses/state.ts`) marks the store loaded without reading `responses-state.json`, without staging cold rows, and without running stale-temp or orphan-spill recovery. Pre-existing `responses-state.json`, `responses-state-spill/` records, and temp files remain unread and unmodified (bytes and timestamps unchanged), and their response IDs cannot restore history.
- Mutations, oversized entries (larger than the resident byte cap), RAM-cap pruning (`pruneResponses`), and app-owned memory-budget evictions (`evictOldestResponseContinuationForBudget`) never write snapshots, spill files, or temporary files. Under byte pressure, oldest residents are evicted directly from RAM; entries larger than the resident cap are dropped and counted under `oversizedDrops`. Spill-queue intake (`src/responses/state/spill-queue.ts`) refuses publications while memory-only is active.
- Periodic liveness sweeps (`sweepOrphanedResponseSpills` in `src/responses/state.ts` and `sweepAbandonedResponseStateTemps` in `src/responses/state/temp-recovery.ts`) and graceful shutdown (`flushResponseState`) are disk no-ops. Age-based expiry (`sweepExpiredResponseStates`) still removes expired in-RAM entries without touching disk.
- Authenticated HTTP and WebSocket multi-turn replay, tool-call/result pairs, and caller/thread isolation remain intact in RAM. After RAM eviction, TTL expiry, or process restart, missing IDs return `previous_response_not_found` so clients can resend full history cleanly.

`tests/responses/responses-state-memory-only.test.ts` covers config validation, startup binding, seeded-disk non-mutation, fresh-home zero-write verification, isolation/eviction/expiry/restart misses, and end-to-end authenticated HTTP and WebSocket replay.
