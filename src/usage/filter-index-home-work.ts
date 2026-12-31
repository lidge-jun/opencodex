/** Home-owned filter-index work that a passive management read may wait for (L1, #6959). */
import { getConfigDir } from "../config/paths";
import { usageFilterIndexPath } from "./filter-index-contract";

/** Settled-to-undefined work, keyed by the projection path it targets. */
const CURRENT_HOME = Symbol("current-home");
const pending = new Map<Promise<void>, string | typeof CURRENT_HOME>();

/** Bound on successive rounds a passive read waits through. */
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

/** Wait for Home work on the current home's projection. */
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
