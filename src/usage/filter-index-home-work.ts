/**
 * Home-owned filter-index work that a passive management read may wait for (L1, #6959).
 *
 * A passive read (`src/lib/passive-read.ts`) cannot create or rebuild the filter projection, so
 * while the projection is stale or missing every keyed passive read used to stream the whole
 * ledger on its own. The Home can rebuild it: its dashboard reads refresh the projection and its
 * maintenance loop (`src/server/usage-index-maintenance.ts`) rebuilds it after an upgrade. Both
 * register that work here, and a passive read waits for it before choosing between the projection
 * and the streaming fallback. Waiting joins work the Home already started; it writes nothing and
 * starts nothing.
 *
 * This module imports no SQLite so the maintenance loop can register its startup gate from the
 * server's background lifecycle without loading the projection.
 */
import { getConfigDir } from "../config/paths";
import { usageFilterIndexPath } from "./filter-index-contract";

/**
 * Settled-to-undefined work, keyed by the projection path it targets. `CURRENT_HOME` marks work that
 * acts on whichever home is current when it runs (the maintenance startup gate), so it gates the
 * current home's reads rather than the home that was current when it was scheduled.
 */
const CURRENT_HOME = Symbol("current-home");
const pending = new Map<Promise<void>, string | typeof CURRENT_HOME>();

/**
 * Bound on successive rounds a passive read waits through. A dashboard that keeps appending
 * starts a new short refresh each poll; the read stops waiting after this many and reads what the
 * last one published.
 */
const MAX_WAIT_ROUNDS = 3;

function currentIndexPath(): string {
  return usageFilterIndexPath(getConfigDir());
}

/**
 * Register Home work against the projection at `path`, or against whichever home is current when
 * `path` is null; it is forgotten once it settles.
 */
export function trackHomeUsageFilterIndexWork(path: string | null, work: Promise<unknown>): void {
  const settled = work.then(() => undefined, () => undefined);
  pending.set(settled, path ?? CURRENT_HOME);
  // Registered before any waiter's continuation, so a woken waiter never sees settled work.
  void settled.then(() => { pending.delete(settled); });
}

/** Whether Home work on the current home's projection is in flight or scheduled. */
export function homeUsageFilterIndexWorkPending(): boolean {
  const path = currentIndexPath();
  for (const target of pending.values()) if (target === path || target === CURRENT_HOME) return true;
  return false;
}

/**
 * Wait for Home work on the current home's projection. Resolves true when it waited, false when
 * nothing was pending. Never rejects: a failed rebuild leaves the caller on its usual fallback.
 */
export async function awaitHomeUsageFilterIndexWork(): Promise<boolean> {
  const path = currentIndexPath();
  let waited = false;
  for (let round = 0; round < MAX_WAIT_ROUNDS; round += 1) {
    const work = [...pending]
      .filter(([, target]) => target === path || target === CURRENT_HOME)
      .map(([settled]) => settled);
    if (work.length === 0) return waited;
    waited = true;
    await Promise.all(work);
  }
  return waited;
}

/** Test-only reset. */
export function resetHomeUsageFilterIndexWorkForTests(): void {
  pending.clear();
}
