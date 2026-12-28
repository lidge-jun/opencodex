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

A snapshot or delta journal in a [newer format](../state-formats.md#stores-in-a-newer-format) puts the store into this mode until the proxy restarts, whether it is found at the first load, before a save or before an orphan sweep.

## Incremental delta journal and bounded compaction

In default `"disk"` mode, `src/responses/state/persist-writer.ts` and `src/responses/state/delta-journal.ts` avoid rewriting a large `responses-state.json` (up to 24 MiB) on every active debounce tick (#10282):

- Once an intact, owner-only (`0600` on POSIX) version-2 `responses-state.json` at or above 1 MiB exists on disk and durable entries remain, background debounced persists append only mutated and deleted durable IDs as compact NDJSON records (`op: "put"` / `op: "del"`) to `<resolved-snapshot>.delta.jsonl`, using the same entry serializer as `src/responses/state/snapshot-select.ts`.
- A freshly created delta journal opens with a `"base"` header binding it to the base snapshot's exact SHA-256 digest and byte length (`0600` on POSIX, ACL-hardened on Windows, symlinks refused). Before each append, the writer verifies the base snapshot's device, inode, size, and mode via `statSync`; any mismatch or journal safety failure falls back to full atomic compaction.
- Startup loading (`src/responses/state/snapshot-codec.ts`) and read-only spill inspection (`src/responses/state/spill-inspect.ts`) replay a sibling delta journal only when its `"base"` header matches the loaded snapshot's digest and byte length, ignoring truncated or malformed trailing lines and mismatched stale journals left by a crash between atomic rename and journal unlink.
- Bounded compaction rewrites `responses-state.json` atomically and unlinks the delta journal when accumulated journal bytes exceed `min(4 MiB, max(2 MiB, baseBytes / 2), snapshotBudget)`, record count exceeds 256, journal age reaches 30 minutes, the store has zero remaining durable entries, or graceful shutdown (`flushResponseState`) runs.
- When the path of the snapshot leads to another file than at the last load or save, `src/responses/state/store-ownership.ts` decides whether a save may go there. An empty store and an exact copy of the known snapshot and journal are accepted. [Any other store is left unchanged](../state-formats.md#stores-in-a-newer-format), and only spill files written since the last save are deleted or evicted until the link leads back. `src/responses/spill-home.ts` keeps spill files with the directory the store was loaded from when the whole config directory is a link that moves, which `tests/responses/responses-spill-moved-home.test.ts` covers.

`tests/responses/responses-state-incremental-persist.test.ts` covers large-snapshot append amplification reduction, crash recovery, truncated/stale journal safety, compaction bounds, symlink/mode fallback, spill inspection coordination, and memory-only interaction.
