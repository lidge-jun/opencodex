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
 *
 * A snapshot or delta journal in a newer data format than this build supports has the same effect as
 * `"memory-only"` until the proxy restarts: that snapshot names spill files this build cannot see, so
 * saving, compacting or sweeping here would destroy continuations the newer build still needs.
 */
import type { StateStoreForwardFormatError } from "../../state/format-guard";

export type ResponseStatePersistenceMode = "disk" | "memory-only";

let persistenceMode: ResponseStatePersistenceMode = "disk";
let formatRefusal: StateStoreForwardFormatError | undefined;
let onRefusal: (() => void) | undefined;

/** The state store drops its scheduled save and its spill jobs here, wherever the refusal comes from. */
export function setResponseStateRefusalHandler(handler: () => void): void {
  onRefusal = handler;
}

export function resolveResponseStatePersistence(value: unknown): ResponseStatePersistenceMode {
  return value === "memory-only" ? "memory-only" : "disk";
}

export function configureResponseStatePersistence(mode: ResponseStatePersistenceMode): void {
  persistenceMode = mode;
  formatRefusal = undefined;
}

/** Leave the files on disk alone from now on because a newer build wrote them. */
export function refuseResponseStatePersistence(error: StateStoreForwardFormatError): void {
  if (formatRefusal) return;
  formatRefusal = error;
  onRefusal?.();
  console.warn(`[responses-state] ${error.message} Continuations stay in memory until restart.`);
}

/** Why the files on disk are left alone, if a newer build wrote them. */
export function responseStateFormatRefusal(): StateStoreForwardFormatError | undefined {
  return formatRefusal;
}

export function clearResponseStateFormatRefusalForTests(): void {
  formatRefusal = undefined;
}

/** The mode in effect, which a refusal turns into "memory-only". */
export function responseStatePersistenceMode(): ResponseStatePersistenceMode {
  return isResponseStateMemoryOnly() ? "memory-only" : "disk";
}

export function isResponseStateMemoryOnly(): boolean {
  return persistenceMode === "memory-only" || formatRefusal !== undefined;
}
