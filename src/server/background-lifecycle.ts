import { existsSync } from "node:fs";
import type { OcxConfig, StorageCleanupPolicy } from "../types";
import { registerCodexLowQuotaProtection, type LowQuotaRegistration } from "../codex/low-quota-protection";
import { resolveLowQuotaDesktopSink } from "../codex/low-quota-desktop-notifier";
import type { LowQuotaEvent } from "../codex/low-quota-events";
import { startStateStoreSweeper } from "../lib/state-store-sweeper";
import { reportNativeSetAtStartup } from "../lib/native-set";
import {
  abortStorageCleanupPolicyJobAsync,
  setStorageCleanupPolicyJobLiveApply,
} from "../storage/policy-job";
import { setStorageCleanupPolicyLiveSink } from "../storage/policy";
import {
  scheduleStorageCleanupStartupRun,
  startStorageCleanupScheduler,
  stopStorageCleanupScheduler,
} from "../storage/policy-scheduler";
import { startQuotaResetPoller, stopQuotaResetPoller } from "../quota/reset-poller";
import {
  setCatalogAutoRefreshClientFanout,
  startCatalogAutoRefresh,
  stopCatalogAutoRefresh,
  syncCatalogAutoRefreshCadence,
} from "../codex/catalog-auto-refresh";
import {
  cancelQueuedStorageWorkerSpawns,
  drainStorageWorkers,
} from "../storage/worker-lifecycle";
import {
  acquireServerResourceOwner,
  type ServerResourceOwnerLease,
} from "../lib/server-resource-ownership";
import {
  startMemoryWatchdog,
  type MemoryWatchdog,
} from "./memory-watchdog";
import { getActiveTurnCount } from "./lifecycle";
import { createRequestHistoryMaintenance } from "./request-history-maintenance";
import { homeServesKeyedPassiveUsage, startUsageIndexMaintenance, type UsageIndexMaintenance } from "./usage-index-maintenance";
import { startConfiguredLedgerCompaction } from "./usage-ledger-retention";
import type { UsageLedgerCompaction } from "./usage-ledger-compaction";
import { ensureQuotaPoolIdentity } from "../quota-pool/identity";
import { warmOcxCoreBrain } from "../lib/ocx-core-brain";
import { installApiKeyCooldownPersistence, uninstallApiKeyCooldownPersistence } from "../providers/api-key-cooldown-store";
import { getConfigDir } from "../config/paths";
import { isTelemetryEnvOptOut } from "../telemetry/consent";
import {
  bindCodexAccountEgressConfig,
  restoreCodexAccountEgressBinding,
  unbindCodexAccountEgressConfig,
  type CodexAccountEgressBinding,
} from "../codex/account-egress-runtime";
// The state module alone: the scheduler and its aggregation stay behind the dynamic import below.
import { TELEMETRY_ENV_OPT_OUT_REFRESH_MS, endTelemetryEnvOptOut, recordTelemetryEnvOptOut } from "../telemetry/state";
import { telemetryProfilePath } from "../telemetry/profile/paths";
import { colabLedgerPath } from "../lib/colab-ledger-path";

type PolicyApply = (policy: StorageCleanupPolicy) => void;

type ProcessLoops = {
  memoryWatchdog: MemoryWatchdog;
  stateStoreSweeper: ReturnType<typeof startStateStoreSweeper>;
  usageIndexMaintenance: UsageIndexMaintenance;
};

type LeaseOwner = {
  token: symbol;
  fanoutRevoked: boolean;
  applyPolicy: PolicyApply;
  resources: ServerResourceOwnerLease;
  lowQuota: LowQuotaRegistration;
  /** This server's routing binding (config, its config home and load state) while it is the newest owner. */
  egressBinding: CodexAccountEgressBinding;
  /** This server's config and config dir, whose API-key cooldown file is bound while it is the newest owner. */
  cooldownHome: { config: OcxConfig; dir: string };
};

export type ServerBackgroundLifecycleLease = {
  scheduleStartupRun(): void;
  listLowQuotaEvents(limit?: number): LowQuotaEvent[];
  revokeClientFanout(): void;
  release(): Promise<void>;
  releaseAfterFailedStart(): void;
};

const owners: LeaseOwner[] = [];
let processLoops: ProcessLoops | null = null;
let cleanupInProgress = false;
/** The stopped index maintenance unwinding; the final release waits for it. */
let usageIndexMaintenanceDrain: Promise<void> | null = null;
let ledgerCompaction: UsageLedgerCompaction | null = null;
let ledgerCompactionDrain: Promise<void> | null = null;
let telemetryLoopGeneration = 0;
/** Finished Codex CLI updates are cleaned up once, this long after the start, so that the start does not wait for it. */
const CODEX_UPDATE_RECORD_CLEANUP_DELAY_MS = 5_000;
let codexUpdateRecordCleanup: ReturnType<typeof setTimeout> | null = null;
let stopTelemetryLoop: (() => void) | null = null;
let stopProfileLoop: (() => void) | null = null;
// This process started under an env opt-out; its clean stop closes the opt-out period (D2).
let telemetryEnvOptOutObserved = false;
let telemetryEnvOptOutRefreshMsOverride: number | null = null;
let telemetryEnvOptOutRefresh: ReturnType<typeof setInterval> | null = null;

export function setTelemetryEnvOptOutRefreshMsForTests(ms: number | null): void {
  telemetryEnvOptOutRefreshMsOverride = ms;
}

function clearTelemetryEnvOptOutRefresh(): void {
  if (telemetryEnvOptOutRefresh) clearInterval(telemetryEnvOptOutRefresh);
  telemetryEnvOptOutRefresh = null;
}

function setLivePolicyOwner(applyPolicy: PolicyApply | null): void {
  setStorageCleanupPolicyLiveSink(applyPolicy);
  setStorageCleanupPolicyJobLiveApply(applyPolicy);
}

/** Resolve the current process owner at delivery time so lease hand-over cannot retain an old port. */
async function refreshConnectedClientsAfterCatalogChange(isCurrent: () => boolean) {
  const captured = owners.findLast(owner => !owner.fanoutRevoked);
  if (!captured) return [];
  const current = () => isCurrent() && !captured.fanoutRevoked && owners.includes(captured);
  const [{ readRuntimePort }, { loadConfig }, { localClientSyncAllowed }, { syncEnabledClientIntegrations }] =
    await Promise.all([
      import("../config/process-state"),
      import("../config"),
      import("../codex/desired-state"),
      import("./management/config-routes"),
    ]);
  const runtime = readRuntimePort(process.pid);
  const config = loadConfig();
  // An explicit catalog tick on a hub is not permission to enroll its local clients.
  if (!runtime || !current() || !localClientSyncAllowed(config)) return [];
  return syncEnabledClientIntegrations(runtime.port, config, {}, { unattended: { isCurrent: current } });
}

/** The opt-in compression of old usage rows. Its code loads only when there is something to do. */
function startLedgerCompaction(generation: number): void {
  void startConfiguredLedgerCompaction(() => getActiveTurnCount() === 0)
    .then(compaction => {
      if (generation === telemetryLoopGeneration) ledgerCompaction = compaction;
      else compaction?.stop();
    })
    .catch(error => { console.warn("[usage] compression of old request history did not start:", error instanceof Error ? error.message : error); });
}

function startProcessLoops(applyPolicy: PolicyApply): ProcessLoops {
  let memoryWatchdog: MemoryWatchdog | null = null;
  let stateStoreSweeper: ReturnType<typeof startStateStoreSweeper> | null = null;
  let usageIndexMaintenance: UsageIndexMaintenance | null = null;
  try {
    memoryWatchdog = startMemoryWatchdog({ getActiveTurnCount });
    stateStoreSweeper = startStateStoreSweeper();
    // The Home keeps the filtered-usage projection usable for passive Child reads, which cannot
    // rebuild it. Timers only: the projection loads inside the first tick.
    usageIndexMaintenance = startUsageIndexMaintenance({
      servesKeyedPassiveUsage: () => {
        const owner = owners.at(-1);
        return owner ? homeServesKeyedPassiveUsage(owner.cooldownHome.config, owner.cooldownHome.dir) : false;
      },
      afterInspection: createRequestHistoryMaintenance(),
    });
    setLivePolicyOwner(applyPolicy);
    startStorageCleanupScheduler();
    // Opt-in: the tick itself is a no-op unless config.quotaResetNotify is enabled with a
    // sink, and the interval is unref'd, so a default install pays one dormant timer.
    startQuotaResetPoller();
    // The configured cadence is resolved out of band: reading it here would put a static edge
    // to the config barrel on the load-time path the quota boundary guard pins.
    void import("../quota/reset-poller")
      .then(poller => poller.syncQuotaResetPollerCadence())
      .catch(() => {
        // The next tick adopts it.
      });
    // Default-on: explicit false or a zero cadence makes ticks dormant. Both startup
    // and interval timers are unref'd. The scheduler
    // module keeps every heavy import inside its tick, so naming it statically here
    // costs a module record and nothing else.
    setCatalogAutoRefreshClientFanout(refreshConnectedClientsAfterCatalogChange);
    startCatalogAutoRefresh();
    const configDir = getConfigDir();
    codexUpdateRecordCleanup = setTimeout(() => {
      void import("../codex/cli-update-recovery-cleanup").then(cleanup => cleanup.cleanUpCodexCliUpdateRecords(configDir))
        .catch(() => { /* The next start tries again. */ });
    }, CODEX_UPDATE_RECORD_CLEANUP_DELAY_MS);
    codexUpdateRecordCleanup.unref?.();
    // The scheduler starts at its default cadence because resolving the operator's value
    // reads the config barrel. Fire-and-forget: startup must not await an optional
    // subsystem, and the next tick adopts the cadence anyway.
    void syncCatalogAutoRefreshCadence().catch(() => {
      // The next tick adopts it.
    });
    // Install the delivery sink now rather than waiting out the first poll interval, which is 15
    // minutes by default. Without this, an enabled install would observe nothing for its first
    // quarter hour — including the live request path, which is gated on the sink existing.
    // Fire-and-forget: startup must not await an optional subsystem.
    void import("../quota/reset-activation")
      .then(activation => activation.syncQuotaResetActivation())
      .catch(() => {
        // The next poll tick retries.
      });
    const generation = ++telemetryLoopGeneration;
    if (isTelemetryEnvOptOut(process.env) === null) {
      void import("../telemetry/scheduler")
        .then(scheduler => {
          if (generation !== telemetryLoopGeneration) return;
          stopTelemetryLoop = scheduler.startTelemetryScheduler();
        })
        .catch(() => {
          // Optional background loop.
        });
    } else {
      telemetryEnvOptOutObserved = true;
      // Recorded under this pid, so a proxy sharing the home cannot end the period while this one runs.
      try { recordTelemetryEnvOptOut(undefined, undefined, process.pid); } catch { /* best-effort */ }
      telemetryEnvOptOutRefresh = setInterval(() => {
        try { recordTelemetryEnvOptOut(undefined, undefined, process.pid); } catch { /* best-effort */ }
      }, telemetryEnvOptOutRefreshMsOverride ?? TELEMETRY_ENV_OPT_OUT_REFRESH_MS);
      telemetryEnvOptOutRefresh.unref?.();
    }
    // The opt-in public profile loop runs only when a profile file exists, and independently of
    // the anonymous env gate above: a disconnect that could not reach the collector is retried
    // here even while anonymous telemetry is off. Sending stays gated on anonymous telemetry.
    if (existsSync(telemetryProfilePath())) {
      void import("../telemetry/profile/sync")
        .then(sync => {
          if (generation !== telemetryLoopGeneration) return;
          stopProfileLoop = sync.startProfileScheduler();
        })
        .catch(() => {
          // Optional background loop.
        });
    }
    // Google Colab runtimes an earlier process created and could not give back use the user's plan until
    // someone stops them. The file exists only while there are any.
    if (existsSync(colabLedgerPath())) {
      void import("../colab/service").then(colab => colab.cleanUpColabRuntimes()).catch(error => {
        console.warn("[colab] clean-up at start failed:", error instanceof Error ? error.name : typeof error);
      });
    }
    startLedgerCompaction(generation);
    return { memoryWatchdog, stateStoreSweeper, usageIndexMaintenance };
  } catch (error) {
    telemetryLoopGeneration += 1;
    stopTelemetryLoop?.();
    stopTelemetryLoop = null;
    stopProfileLoop?.();
    stopProfileLoop = null;
    clearTelemetryEnvOptOutRefresh();
    memoryWatchdog?.stop();
    stopCodexUpdateRecordCleanup();
    stateStoreSweeper?.stop();
    usageIndexMaintenance?.stop();
    stopStorageCleanupScheduler();
    stopQuotaResetPoller();
    stopCatalogAutoRefresh();
    setCatalogAutoRefreshClientFanout(null);
    setLivePolicyOwner(null);
    throw error;
  }
}

function stopCodexUpdateRecordCleanup(): void {
  if (codexUpdateRecordCleanup) clearTimeout(codexUpdateRecordCleanup);
  codexUpdateRecordCleanup = null;
}

function stopProcessLoops(): void {
  telemetryLoopGeneration += 1;
  const stopTelemetry = stopTelemetryLoop;
  stopTelemetryLoop = null;
  stopTelemetry?.();
  const stopProfile = stopProfileLoop;
  stopProfileLoop = null;
  stopProfile?.();
  clearTelemetryEnvOptOutRefresh();
  if (telemetryEnvOptOutObserved) {
    telemetryEnvOptOutObserved = false;
    try { endTelemetryEnvOptOut(undefined, undefined, process.pid); } catch { /* best-effort; the next tick ends it once this pid has exited */ }
  }
  const loops = processLoops;
  processLoops = null;
  loops?.memoryWatchdog.stop();
  loops?.stateStoreSweeper.stop();
  loops?.usageIndexMaintenance.stop();
  if (loops) usageIndexMaintenanceDrain = loops.usageIndexMaintenance.drain();
  ledgerCompaction?.stop();
  ledgerCompactionDrain = ledgerCompaction?.drain() ?? null;
  ledgerCompaction = null;
  stopStorageCleanupScheduler();
  stopQuotaResetPoller();
  stopCatalogAutoRefresh();
  stopCodexUpdateRecordCleanup();
  setCatalogAutoRefreshClientFanout(null);
  setLivePolicyOwner(null);
  unbindCodexAccountEgressConfig();
  uninstallApiKeyCooldownPersistence({ dropLocalHolds: true });
}

async function stopStoragePolicyWorker(): Promise<void> {
  cancelQueuedStorageWorkerSpawns();
  const abortResult = await Promise.allSettled([abortStorageCleanupPolicyJobAsync()]);
  if (abortResult[0]?.status === "rejected") {
    console.warn(
      "[storage] policy worker abort during server stop failed:",
      abortResult[0].reason instanceof Error
        ? abortResult[0].reason.message
        : abortResult[0].reason,
    );
  }
  try {
    await drainStorageWorkers();
  } catch (error) {
    console.warn(
      "[storage] worker drain during server stop failed:",
      error instanceof Error ? error.message : error,
    );
  }
}

function removeOwner(owner: LeaseOwner): boolean {
  const index = owners.findIndex(candidate => candidate.token === owner.token);
  if (index === -1) return false;
  owners.splice(index, 1);
  return true;
}

function releaseOwnerSynchronously(owner: LeaseOwner): "inactive" | "shared" | "last" {
  if (!removeOwner(owner)) return "inactive";
  owner.lowQuota();
  owner.resources.release();
  const nextOwner = owners.at(-1);
  if (nextOwner) {
    setLivePolicyOwner(nextOwner.applyPolicy);
    restoreCodexAccountEgressBinding(nextOwner.egressBinding);
    installApiKeyCooldownPersistence(nextOwner.cooldownHome.config, Date.now(), nextOwner.cooldownHome.dir);
    return "shared";
  }
  stopProcessLoops();
  return "last";
}

/**
 * Acquire one server's lease on process-wide singleton loops.
 *
 * The first live server starts the loops. Later servers only add a reference and
 * become the current policy sink; out-of-order release restores the newest
 * remaining sink. The final release owns timer and Worker teardown. Resources
 * registered while this server starts are released with this exact lease.
 */
export function acquireServerBackgroundLifecycle(
  applyPolicy: PolicyApply,
  config: OcxConfig,
): ServerBackgroundLifecycleLease {
  if (cleanupInProgress) {
    throw new Error("server background lifecycle cleanup is still in progress");
  }
  // Refused native files are reported here, at startup, and not on the first request that needs one.
  reportNativeSetAtStartup();
  // The quota-pool identity (homeId and the accountRef key) is minted here, per server and off
  // the request path, so GET /api/quota-pool only ever reads it.
  try { ensureQuotaPoolIdentity(); } catch { /* the read reports quota_pool_identity_unavailable */ }
  // Opt-in pure-brain WASM bridge warmup (D14): zero-I/O no-op unless OCX_WASM_BRAIN=1 is set;
  // falls back deterministically to ts-fallback when `.wasm` is absent, and fails startup loud
  // when OCX_WASM_BRAIN_REQUIRE=1 is explicitly requested without a usable `.wasm` artifact.
  warmOcxCoreBrain();
  // Pool accounts' background calls (refresh, usage, warmup, reset credits) read this server's
  // account routes while it is the newest owner; a release restores the surviving owner's and the
  // final release (stopProcessLoops) detaches them.
  const egressBinding = bindCodexAccountEgressConfig(config);
  // Confirmed API-key cooldowns survive a restart only for a running server: the newest lease binds
  // its config dir's file, a release rebinds the surviving owner's, and the final release
  // (stopProcessLoops) detaches it.
  const cooldownHome = { config, dir: getConfigDir() };
  installApiKeyCooldownPersistence(config, Date.now(), cooldownHome.dir);

  const owner: LeaseOwner = {
    token: Symbol("server-background-lifecycle"),
    fanoutRevoked: false,
    applyPolicy,
    resources: acquireServerResourceOwner(),
    lowQuota: registerCodexLowQuotaProtection(config, { desktopSink: () => resolveLowQuotaDesktopSink() }),
    egressBinding,
    cooldownHome,
  };
  try {
    if (!processLoops) {
      processLoops = startProcessLoops(applyPolicy);
    } else {
      setLivePolicyOwner(applyPolicy);
    }
    owners.push(owner);
  } catch (error) {
    owner.lowQuota();
    owner.resources.release();
    const survivor = owners.at(-1);
    if (survivor) restoreCodexAccountEgressBinding(survivor.egressBinding);
    else unbindCodexAccountEgressConfig(config);
    if (survivor) installApiKeyCooldownPersistence(survivor.cooldownHome.config, Date.now(), survivor.cooldownHome.dir);
    else uninstallApiKeyCooldownPersistence({ dropLocalHolds: true });
    throw error;
  }

  let releaseFlight: Promise<void> | null = null;
  function finishRelease(): Promise<void> {
    const outcome = releaseOwnerSynchronously(owner);
    if (outcome !== "last") return Promise.resolve();
    cleanupInProgress = true;
    // An aborted index rebuild closes its SQLite handle within one ledger chunk; wait for it so the
    // config directory is free once shutdown reports complete.
    const drain = usageIndexMaintenanceDrain ?? Promise.resolve();
    usageIndexMaintenanceDrain = null;
    const compactionDrain = ledgerCompactionDrain ?? Promise.resolve();
    ledgerCompactionDrain = null;
    return Promise.all([stopStoragePolicyWorker(), drain, compactionDrain]).then(() => {}).finally(() => { cleanupInProgress = false; });
  }
  return {
    revokeClientFanout() { owner.fanoutRevoked = true; },
    listLowQuotaEvents(limit) { return owner.lowQuota.listEvents(limit); },
    scheduleStartupRun() {
      if (owners.some(candidate => candidate.token === owner.token)) {
        scheduleStorageCleanupStartupRun();
      }
    },
    release() {
      if (releaseFlight) return releaseFlight;
      // Default installs have no low-quota write. Preserve synchronous owner removal;
      // an unconditional await here extends process-global ownership into later starts.
      if (!owner.lowQuota.hasPendingSave()) releaseFlight = finishRelease();
      else releaseFlight = owner.lowQuota.flush().then(finishRelease, finishRelease);
      return releaseFlight;
    },
    releaseAfterFailedStart() {
      if (releaseFlight) return;
      owner.lowQuota();
      // Startup evaluation is scheduled only after both listeners bind, so a
      // failed start cannot have spawned a Worker for this lease. Keep rollback
      // synchronous so a caller may immediately retry a different port.
      releaseOwnerSynchronously(owner);
      releaseFlight = Promise.resolve();
    },
  };
}
