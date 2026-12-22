/**
 * The Home's own upkeep of the filtered-usage projection (L1).
 *
 * Only active reads refresh `usage-filter-index.sqlite`. A Remote Link Home serves its Children's
 * keyed usage through passive reads, which must not write (#6959), so after an upgrade that bumped
 * the projection schema nothing on the Home rebuilt it and every distinct Child key streamed the
 * whole ledger after each restart (measured on an 8.6 GB ledger: minutes of a full core per key).
 *
 * This loop is the Home acting for itself, on its own timer, never inside a request: shortly after
 * start and then every `USAGE_INDEX_MAINTENANCE_INTERVAL_MS` it inspects the projection read-only and
 * refreshes it when a passive read could not use it (another schema version, a replaced ledger,
 * nothing published, an unreadable file) or would stream more than
 * `USAGE_INDEX_MAINTENANCE_MAX_LAG_BYTES` of suffix per caller. A missing projection is created only
 * on a Home that serves keyed passive usage (a hub, or any Remote Link) and only once the ledger
 * itself exceeds that bound: elsewhere nothing passive needs it and the first filtered dashboard
 * read builds it on demand, and below the bound a passive caller's scan costs no more than the
 * suffix it already accepts. A file at the path that is not this projection is left alone.
 *
 * Until the first inspection finishes, the loop holds a startup gate in
 * `src/usage/filter-index-home-work.ts`, so a Child read that arrives right after a restart waits for
 * the rebuild instead of starting its own pass. Every timer is unref'd and the projection module
 * loads only inside a tick.
 */
import type { OcxConfig } from "../types";
import { trackHomeUsageFilterIndexWork } from "../usage/filter-index-home-work";
import type { UsageFilterIndexHealth } from "../usage/filter-index";

export const USAGE_INDEX_MAINTENANCE_INTERVAL_MS = 5 * 60_000;
/** A passive keyed read streams the unindexed suffix itself; beyond this the Home appends it once. */
export const USAGE_INDEX_MAINTENANCE_MAX_LAG_BYTES = 16 * 1024 * 1024;

export type UsageIndexMaintenanceOutcome = "skipped" | "refreshed" | "failed" | "stopped";

export interface UsageIndexMaintenanceOptions {
  /** Whether this Home serves keyed passive usage reads; only then is a missing projection created. */
  servesKeyedPassiveUsage: () => boolean | Promise<boolean>;
  startupDelayMs?: number;
  intervalMs?: number;
  maxLagBytes?: number;
  /** Other upkeep of derived usage files, run after each inspection on the same timer. */
  afterInspection?: (stopped: () => boolean) => Promise<void>;
}

export interface UsageIndexMaintenance {
  /** Settles with the outcome of the startup inspection (or `stopped`). */
  readonly firstRun: Promise<UsageIndexMaintenanceOutcome>;
  /**
   * Stops the timers and aborts a refresh this loop started, before it publishes. A refresh an
   * active read started and this loop only joined keeps running for that read.
   */
  stop(): void;
  /**
   * Settles once the loop's own work has unwound after `stop`: an aborted refresh has discarded
   * its staging and closed its handle. A joined refresh is not waited for.
   */
  drain(): Promise<void>;
}

export function usageIndexNeedsMaintenance(
  health: UsageFilterIndexHealth,
  options: { servesKeyedPassiveUsage: boolean; maxLagBytes: number },
): boolean {
  switch (health.state) {
    case "missing": return options.servesKeyedPassiveUsage && health.ledgerBytes > options.maxLagBytes;
    case "foreign":
    case "busy": return false;
    case "stale": return true;
    case "current": return health.lagBytes > options.maxLagBytes;
  }
}

/** A hub serves its clients' usage; any Remote Link record means Children read it through the Home. */
export async function homeServesKeyedPassiveUsage(config: OcxConfig, configDir: string): Promise<boolean> {
  if (config.runtimeRole === "hub") return true;
  const [{ readLinkStore }, { linkStorePath }] = await Promise.all([
    import("../link/store"),
    import("../link/paths"),
  ]);
  return readLinkStore(linkStorePath(configDir)).links.length > 0;
}

const warnedFailures = new Set<string>();

function warnOnce(error: unknown): void {
  const reason = error instanceof Error ? error.name : "unknown";
  if (warnedFailures.has(reason)) return;
  warnedFailures.add(reason);
  console.warn(`[usage] filter index maintenance failed (${reason}); filtered reads keep the ledger scan`);
}

export function startUsageIndexMaintenance(options: UsageIndexMaintenanceOptions): UsageIndexMaintenance {
  const maxLagBytes = options.maxLagBytes ?? USAGE_INDEX_MAINTENANCE_MAX_LAG_BYTES;
  let stopped = false;
  const abort = new AbortController();
  let running: Promise<UsageIndexMaintenanceOutcome> | null = null;
  let afterInspection: Promise<void> = Promise.resolve();

  const inspectAndRefresh = async (): Promise<UsageIndexMaintenanceOutcome> => {
    const { inspectUsageFilterIndexHealth, refreshUsageFilterIndexForHome } = await import("../usage/filter-index");
    if (stopped) return "stopped";
    const health = inspectUsageFilterIndexHealth();
    const servesKeyedPassiveUsage = health.state === "missing" && health.ledgerBytes > maxLagBytes
      && await options.servesKeyedPassiveUsage();
    if (stopped) return "stopped";
    if (!usageIndexNeedsMaintenance(health, { servesKeyedPassiveUsage, maxLagBytes })) return "skipped";
    await refreshUsageFilterIndexForHome({
      signal: abort.signal,
      // The cursor still matches the ledger, so only an explicit rebuild discards the rowless generation.
      rebuild: health.state === "stale" && health.reason === "rows_missing",
    });
    return "refreshed";
  };

  const runOnce = (): Promise<UsageIndexMaintenanceOutcome> => {
    if (stopped) return Promise.resolve("stopped");
    if (running) return running;
    const run = inspectAndRefresh()
      .catch((error: unknown): UsageIndexMaintenanceOutcome => {
        if (stopped) return "stopped";
        warnOnce(error);
        return "failed";
      })
      .finally(() => { if (running === run) running = null; });
    running = run;
    // Kept out of `run`: a Child read waiting for the first inspection does not wait for this.
    if (options.afterInspection) {
      const upkeep = Promise.all([afterInspection, run.then(() => stopped ? undefined : options.afterInspection!(() => stopped))])
        .then(() => undefined, warnOnce);
      afterInspection = upkeep;
    }
    return run;
  };

  let settleFirstRun!: (outcome: UsageIndexMaintenanceOutcome) => void;
  const firstRun = new Promise<UsageIndexMaintenanceOutcome>(resolve => { settleFirstRun = resolve; });
  // The first inspection acts on whichever home is current when it runs, so the gate does too.
  trackHomeUsageFilterIndexWork(null, firstRun);
  const startupTimer = setTimeout(() => { void runOnce().then(settleFirstRun); }, options.startupDelayMs ?? 0);
  startupTimer.unref?.();
  const interval = setInterval(() => { void runOnce(); }, options.intervalMs ?? USAGE_INDEX_MAINTENANCE_INTERVAL_MS);
  interval.unref?.();

  return {
    firstRun,
    stop() {
      stopped = true;
      abort.abort();
      clearTimeout(startupTimer);
      clearInterval(interval);
      // Releases the startup gate if the first inspection never ran; a settled promise ignores it.
      settleFirstRun("stopped");
    },
    async drain() {
      await running;
      await afterInspection;
    },
  };
}
