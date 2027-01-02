import { join } from "node:path";
import { drainQuotaPersistence } from "../../codex/quota-persistence";
import { drainAccountQuotaPersistence } from "../../providers/account-quota-disk";
import { flushConfigDirHardeningAndReaps } from "../../config/paths";
import { forgetRunningConfig } from "../../config/newer-version";
import type { OcxSpendConfig } from "../../types/config";
import {
  acquireSpendLedgerOwner,
  spendLedgerRestartHandoffPending,
  type SpendLedgerOwnerLease,
} from "../../lib/spend-ledger-owner";
import { beginOwnedProcesses } from "../../runtime/owned-processes";
import { acquireHomeLease } from "../../runtime/home-lease";
import {
  configureSharedSpendLedger,
  spendPolicyFromConfig,
  waitForSharedSpendReporterDrain,
} from "../../lib/spend-reservation-ledger";
import { warnIfSyncedStateDirectory } from "../../lib/synced-state-location";

const failedStartRollbacks = new WeakMap<object, Promise<void>>();

export function recordFailedStartRollback(error: unknown, rollback: Promise<void>): void {
  if ((typeof error === "object" && error !== null) || typeof error === "function") {
    failedStartRollbacks.set(error, rollback);
  }
}

/** Keep an outer ownership lease until a synchronous start failure has closed every listener. */
export function waitForFailedStartRollback(error: unknown): Promise<void> {
  if ((typeof error === "object" && error !== null) || typeof error === "function") {
    return failedStartRollbacks.get(error) ?? Promise.resolve();
  }
  return Promise.resolve();
}

export interface SpendLedgerServerLifecycle {
  configure(spend: OcxSpendConfig | undefined, poolAliases?: unknown, providerIds?: readonly string[]): void;
  track<T extends { stop(closeActiveConnections?: boolean): void | Promise<void> }>(server: T): T;
  release(): void;
  finishStop(listenersStopped: boolean): Promise<void>;
  releaseAfterFailedStart(): Promise<void>;
}

let handedOver: { release(): void } | null = null;

export function handOverServerOwnership(ownership: { release(): void }): void {
  handedOver = ownership;
  process.once("exit", releaseHandedOver);
}

function releaseHandedOver(): void {
  const ownership = handedOver;
  handedOver = null;
  ownership?.release();
}

function acquireServerOwnership(configDir: string): SpendLedgerOwnerLease {
  const home = acquireHomeLease({ configDir, role: "server", awaitServer: spendLedgerRestartHandoffPending() });
  let owner: SpendLedgerOwnerLease;
  let stopTracking: () => void;
  try {
    owner = acquireSpendLedgerOwner(configDir, { lockUnsupported: home.lockUnsupported });
    try { stopTracking = beginOwnedProcesses(configDir, home); }
    catch (error) { owner.release(); throw error; }
    releaseHandedOver();
  } catch (error) {
    try { home.release(); } catch { /* the refusal is the error that matters; exit drops the lock */ }
    throw error;
  }
  return {
    release(): void {
      stopTracking();
      try { owner.release(); }
      finally { home.release(); }
    },
  };
}

/** Acquire before config loading so every later startup failure has one rollback owner. */
export function acquireSpendLedgerServerLifecycle(configDir: string): SpendLedgerServerLifecycle {
  const owner = acquireServerOwnership(configDir);
  // Advisory: a synced state directory makes the journal's hard-link guard refuse intermittently
  // (#6314), including Google Drive syncing the native Desktop or Documents folder. Said once
  // at startup instead of being discovered from a 502. The nlink guard itself is unchanged.
  warnIfSyncedStateDirectory(configDir);
  // Startup reads the file itself. A stopped server keeps its config, because its teardown still reads it.
  const restoreRunningConfig = forgetRunningConfig(join(configDir, "config.json"));
  // Each entry returns whatever the listener's own stop returned. Typed as void-or-promise
  // because the rollback below has to WAIT on it: declaring it `() => void` let the call site
  // compile while statically erasing the promise it needs to await.
  const failedStartStops: Array<() => void | Promise<void>> = [];
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    owner.release();
  };
  return {
    configure(spend, poolAliases, providerIds): void {
      configureSharedSpendLedger(spendPolicyFromConfig(spend, poolAliases, providerIds));
    },
    track<T extends { stop(closeActiveConnections?: boolean): void | Promise<void> }>(server: T): T {
      // Capture the raw stop before startServer replaces the public method with full teardown.
      const stop = server.stop.bind(server);
      const drainedStop = async (closeActiveConnections?: boolean): Promise<void> => {
        await stop(closeActiveConnections);
        await waitForSharedSpendReporterDrain();
      };
      Object.defineProperty(server, "stop", { configurable: true, value: drainedStop });
      failedStartStops.push(() => drainedStop(true));
      return server;
    },
    release,
    async finishStop(listenersStopped) {
      // The startup home can differ from the current home. A failed listener stop still owns its lease.
      try {
        // A Codex save whose timer fires while a provider save is awaited still needs its own drain.
        do await drainQuotaPersistence(configDir);
        while (await drainAccountQuotaPersistence() && listenersStopped);
        if (listenersStopped) release();
      } finally {
        await flushConfigDirHardeningAndReaps(configDir);
      }
    },
    releaseAfterFailedStart(): Promise<void> {
      restoreRunningConfig();
      // Every listener that came up is stopped, newest first, and the lease is held until those
      // stops have actually SETTLED. Bun's Server.stop(true) returns a promise that resolves
      // once connections are closed, so discarding it handed the state directory back while a
      // listener could still be serving, which is the one thing single-writer ownership exists
      // to prevent.
      //
      // Listener shutdown starts synchronously, while the returned promise lets a caller that
      // owns a broader mutation lease keep it until every close has settled. startServer itself
      // remains synchronous. Rollback failures are reported beside the startup error by the
      // outer ownership transaction, without claiming the listener is gone.
      const settling: Promise<unknown>[] = [];
      const failures: unknown[] = [];
      for (const stop of failedStartStops.splice(0).reverse()) {
        try {
          const pending = stop();
          if (pending !== undefined) settling.push(Promise.resolve(pending));
        } catch (failure) { failures.push(failure); }
      }
      const finish = (): void => {
        try { release(); } catch { /* same: the startup error is the one that matters */ }
      };
      if (settling.length === 0) {
        if (failures.length > 0) return Promise.reject(new AggregateError(failures, "failed-start listener rollback was uncertain"));
        finish();
        return Promise.resolve();
      }
      return Promise.allSettled(settling).then(results => {
        for (const result of results) if (result.status === "rejected") failures.push(result.reason);
        if (failures.length > 0) throw new AggregateError(failures, "failed-start listener rollback was uncertain");
        finish();
      });
    },
  };
}
