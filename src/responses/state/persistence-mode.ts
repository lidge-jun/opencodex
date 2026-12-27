/**
 * Process-wide persistence policy for the Responses continuation cache (#10241).
 *
 * `"disk"` (default): persists snapshots and spills under `$OPENCODEX_HOME`.
 * `"memory-only"`: keeps continuation state strictly in bounded RAM. Never reads
 * existing snapshots or spill files, never writes snapshots, journals, spills, or
 * temp files (including under memory pressure, eviction, periodic sweeps, and
 * graceful shutdown), and leaves pre-existing files on disk untouched.
 *
 * Captured once when the proxy starts (`setLiveStateStoreConfig`); changing the
 * persisted config setting takes effect on restart.
 */
export type ResponseStatePersistenceMode = "disk" | "memory-only";

let persistenceMode: ResponseStatePersistenceMode = "disk";

export function resolveResponseStatePersistence(value: unknown): ResponseStatePersistenceMode {
  return value === "memory-only" ? "memory-only" : "disk";
}

export function configureResponseStatePersistence(mode: ResponseStatePersistenceMode): void {
  persistenceMode = mode;
}

export function responseStatePersistenceMode(): ResponseStatePersistenceMode {
  return persistenceMode;
}

export function isResponseStateMemoryOnly(): boolean {
  return persistenceMode === "memory-only";
}
