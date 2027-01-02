#!/usr/bin/env bun
import "./agy-delegation-env";
import "../lib/process-holder-native";
import { serviceStayOutExitCode } from "../service/windows-wrapper-exit";
import { isSupervisedServiceChild, serviceChildOwnershipDecisionForClassifiedChild } from "../service/service-child-ownership";
import { withoutSupervisorMarkers } from "../lib/supervisor-markers";
import { raiseWindowsProxyPriority } from "../service/windows-process-priority";
import { spawn } from "node:child_process";
import { currentServingCommand, deferServiceChildToNewerRuntime } from "../config/serving-runtimes";
import { packageVersion } from "../lib/package-version";
import { startBackupConfirmation } from "../update/backup-confirmation";
import { codexHomeIsAbsent } from "../codex/codex-home-owner";
import { getCodexHome } from "../codex/paths";
import { automaticCodexWriteSkip } from "../codex/change-record";
import { startServiceHealthSentinel } from "../service/health-sentinel-launch";
import { releaseStaleServiceOwner } from "./stale-proxy-takeover";
import { currentExternalCodexModelProvider, restoreNativeCodex, restoreNativeCodexAsync, shouldInjectApiAuthHeader } from "../codex/inject";
import { stripGrokConfig } from "../grok/inject";
import { RESTART_EXIT_CODE, STOP_HISTORY_DEFERRED_EXIT_CODE, STOP_HISTORY_INCOMPLETE_EXIT_CODE, STOP_TEARDOWN_HANDED_OVER_EXIT_CODE } from "../update/stop-contract.mjs";
import { resolveShutdownTimeoutMs } from "../lib/shutdown-budget";
import { forgetUpdateTeardownHandover } from "../update/teardown-handover";
import { resolveCodexHistoryJobTarget, runCodexHistoryJob } from "../codex/history-job";
import { markCrossHomeSibling, markLiveHomeSibling } from "./cross-home-owner";
import { inspectClientRotationRecoveryGate, readClientConnectionState } from "../client/state";
import { codexAutoStartEnabled, getConfigDir, loadConfig } from "../config";
import { readPidFileValue, readRuntimePort, removePid, removePidIfValueIs, removeRuntimePort, removeRuntimePortIfPidIs, writePid, writeRuntimePort } from "../config/process-state";
import { pendingTeardownsAreExactly } from "../config/pending-teardown";
import { stopUninstallProxy } from "./uninstall-stop";
import { captureUninstallEndpointProof, endpointsToProve, respawnWindowRequired, sharedTeardownAuthorized, uninstallServiceRemoval, type UninstallObservation } from "./uninstall-plan";
import { discoverStableProxyForRestart } from "./tray-proxy";
import { duplicateRuntimeMessage } from "./desktop-runtime-guidance";
import { requestBoundSystemRestart } from "./system-restart-client";
import { enableCliHomeLease } from "../runtime/home-lease";
import { decideBusyPreferredPort, decideStartExitTeardown, decideStartWithLiveOwner, startupLeftCodexNativeLine } from "./dispatch";
import { probeOwnerPastRestartParent, takeRestartHandoffMarkers } from "./restart-handoff";
import { findLiveProxy, proveLiveProxyOwnedByHome, probeEndpointLiveness, probePortOwner, START_OWNERSHIP_LIVENESS } from "../server/proxy-liveness";
import { discoverRuntimeCapabilities } from "../server/runtime-discovery";
import { isApiAuthRequired } from "../server/auth-cors";
import { approvalChanged, guardFinalStopSummary, runGuardedManagerStep, type GuardedStopSnapshot } from "./stop-approval";
import { noServiceStop, observeGuardedStopped, orphanDiscoveryCap, stopGuardedManager, stopServiceForOcxStop, stopServiceForUninstall, verifyUninstallStopWindow, windowsPartAFailureMessage, windowsPartBOwnsPortWait } from "./stop-windows-checked";
import { runCli } from "./root";
import { stopProxy } from "../lib/process-control";
import { startupDataPlaneToken } from "../lib/service-secrets";
import { assertNotAdminToken, serviceEnvironmentOwnedHere, uninstallServiceDetailed } from "../service";
import { completeWindowsServiceStopReceipt } from "../service/cli-windows-stop";
import { acquireHomeMutationLease } from "../service/home-mutation-lease";
import { injectSystemEnv, reconcileShellHook, revertSystemEnv, systemEnvConfigured } from "../server/system-env";
import { startHistoryMigrationGuardian } from "../codex/history-migration-guardian";
import { maybeShowStarPrompt } from "./star-prompt";
import { maybeShowUpdatePrompt } from "../update/notify";
import { bindAndPublishStartOwnership } from "./start-ownership-publication";
import { syncModelsToCodex } from "../codex/sync";
import { localClientSkipReason } from "../codex/desired-state";
import { honorSiblingMarker, markSiblingStart, siblingOfLivePort, siblingRuntimeField, siblingStopFoundOwner, withoutSiblingMarker } from "../codex/sibling-start";
import { consumeSiblingHandoff } from "../codex/sibling-handoff";
import { syncClaudeAgentDefsAtProxyStartup } from "./claude-agent-startup-sync";
import { reconcileEnsureDesiredIntegrations } from "./ensure-desired-integrations";
import { refreshOwnedCatalogIntegrations } from "../integrations/catalog-refresh";
import { loadExportModels } from "../server/management/model-rows";
import { removeOwnedConfigAfterDesktopCleanup } from "./uninstall-client-state";
import { uninstallPrivilegeRefusal } from "../lib/config-ownership";
import { withProcessRuntimeProvenance } from "../lib/bun-runtime";
import { inheritedTeardownProbeCount, preserveConnectedClientRoutingOnExit, restoreSharedClientStateAfterStop } from "./stop-restore";
import { stopRestoreWriteGuard } from "./stop-restore-guard";
import { recoverStartJournalAfterOwnerRecheck, recoverStartStateUnderOwnershipLease } from "./start-owner-fence";
import { handledSignalExitCode } from "../lib/handled-signal-exit";
import { dispatchCli, parseStartOptionsForCli, prepareCliProcess, bootstrapCli, reportShellHookFailure, runInternalService, waitForProxy } from "./command-dispatch";
import { ensureDesktopProxy, refuseExistingProxy, restartCommand, PROXY_RESTART_OBSERVE_MS, startDetachedProxy, startFromTray, type EnsureOptions } from "./restart-command";
import { selectPort, startRuntimeRecord, startConnectedProxy, reportBusyPort, startListener, StartCommandExit, type BoundStart } from "./start-listener";
import { observeServingRuntime, reconcileStartupClients, finishStartup, holdForeground, reconcileStartupIntegrations, type Stoppable, type ServingContext, reportCatalogRefresh } from "./start-clients";
import { finishStopSummary, managerStop, reportMissingProxy, endpointOf, prepareStop, recordServiceStop, recordTeardown, refuseOrphan, resolveGuardedStop, runStopCommand, serviceStopError, stopDiscoveredProxy, stopRemainingProxy, stopWithReceipt, type StopHandler } from "./stop-command";
import { inspectStopReceipts, reportRetainedCodexProviderTable, settleStop } from "./stop-settlement";
import { confirmLegacyRecovery, recoverCompaction, reportRecovery } from "./recover-history-command";
import { finishUninstall, removeClaudeCommand, removeTray, reportRemoval, restoreGrok, revertUninstallEnvironment, uninstallProgress, uninstallProxyIo } from "./uninstall-steps";

prepareCliProcess();
if (process.argv[2] === "__foreground-service-advisory") process.exit(await (await import("../service/foreground-advisory-process")).runForegroundAdvisoryEntrypoint());
if (process.argv[2] === "__update-orchestrated-identity") process.exit(await (await import("../update/orchestrated-identity-probe-entry")).runIdentityProbe(process.argv.slice(2)));
const updateRestartChild = bootstrapCli();
if (process.argv[2] === "__keyring-load-check") { console.log(JSON.stringify((await import("../lib/keyring-native")).inspectKeyringBinding())); process.exit(0); }
const internal = runInternalService();
if (internal) await internal;
enableCliHomeLease();
const head = await runCli(process.argv.slice(2));
const args = head.args;

const parseStartCliOptions = () => parseStartOptionsForCli(args);

async function chooseListenPort(requestedPort?: number, options: { sibling?: boolean } = {}): Promise<number> {
  return selectPort(requestedPort, options, hardPin => ({
    preferRetryMs: hardPin ? 5_000 : 750, allowEphemeralFallback: !hardPin,
  }), async (preferred, selected, hardPin, hostname) => {
    const holder = preferred > 0 && !hardPin ? await probePortOwner(preferred, { hostname }, START_OWNERSHIP_LIVENESS) : null;
    const decision = decideBusyPreferredPort({ preferredPort: preferred, selectedPort: selected, hardPin,
      holderIsOpencodex: holder !== null, ocxService: process.env.OCX_SERVICE });
    if (decision === "service-stay-out") {
      console.log(`Proxy already running (PID ${holder?.pid ?? "unknown"}, port ${preferred}); service wrapper staying out of the way.`);
      throw new StartCommandExit(serviceStayOutExitCode());
    }
    if (decision === "refuse-live-proxy") {
      console.error(duplicateRuntimeMessage(holder?.pid, preferred));
      throw new StartCommandExit(1);
    }
    if (decision === "refuse-unidentified-holder") { reportBusyPort(preferred); throw new StartCommandExit(1); }
    if (preferred > 0) console.log(`⚠️  Port ${preferred} is busy; starting opencodex on ${selected}.`);
  });
}

async function findProxyOwnerBeforeJournalRecovery(options: { probeConfiguredPort?: boolean; deferPidCleanup?: boolean } = {}) {
  const pidSnapshot = readPidFileValue();
  const shouldProbe = readRuntimePort() !== null || pidSnapshot !== null || options.probeConfiguredPort === true;
  const live = shouldProbe ? await findLiveProxy(START_OWNERSHIP_LIVENESS) : null;
  if (live) return { live, pidSnapshot };
  if (!options.deferPidCleanup) removePidIfValueIs(pidSnapshot);
  return { live, pidSnapshot };
}

async function handleStart(options: { block?: boolean } = {}) {
  forgetUpdateTeardownHandover();
  updateRestartChild?.check();
  const supervisedServiceChild = isSupervisedServiceChild(process.env);
  const checkOwnership = () => serviceChildOwnershipDecisionForClassifiedChild(supervisedServiceChild);
  const childOwnership = checkOwnership();
  const stayOut = (reason: string): never => { console.error("❌ " + reason); process.exit(serviceStayOutExitCode()); };
  if (childOwnership.kind === "stay-out") stayOut(childOwnership.refusal);
  const serviceToken = startupDataPlaneToken(process.env, { authRequired: isApiAuthRequired(loadConfig()) });
  if (serviceToken) process.env.OPENCODEX_API_AUTH_TOKEN = serviceToken;
  const present = process.env.OPENCODEX_API_AUTH_TOKEN?.trim();
  if (present) assertNotAdminToken(present);
  const requestedPort = parseStartCliOptions().port;
  let siblingStart = honorSiblingMarker(process.env, consumeSiblingHandoff) !== null;
  const restartParent = { restartParentPid: takeRestartHandoffMarkers(process.env), requestedPort, ocxService: process.env.OCX_SERVICE };
  const owner = await probeOwnerPastRestartParent(() => findProxyOwnerBeforeJournalRecovery({ probeConfiguredPort: true, deferPidCleanup: true }), restartParent);
  owner.live = await releaseStaleServiceOwner(owner.live, { ...restartParent, supervised: supervisedServiceChild }); // stale-proxy-takeover.ts
  if (!owner.live) siblingStart = await recoverStartStateUnderOwnershipLease({
    supervised: supervisedServiceChild, acquireLease: acquireHomeMutationLease,
    decide: checkOwnership, stayOut,
    recover: () => recoverStartJournalAfterOwnerRecheck(owner, siblingStart),
  });
  if (owner.live) {
    const decision = decideStartWithLiveOwner({ livePort: owner.live.port, livePid: owner.live.pid, ...restartParent });
    if (decision === "service-stay-out") {
      console.log(`Proxy already running (PID ${owner.live.pid ?? owner.pidSnapshot ?? "unknown"}, port ${owner.live.port}); service wrapper staying out of the way.`);
      process.exit(serviceStayOutExitCode());
    }
    if (decision === "refuse" || decision === "await-parent") {
      console.error(duplicateRuntimeMessage(owner.live.pid ?? owner.pidSnapshot, owner.live.port));
      process.exit(1);
    }
    siblingStart = true;
    markSiblingStart(owner.live.port);
    console.warn(`Proxy already running on port ${owner.live.port}; requested a second instance on port ${requestedPort}. ` +
      "Startup continues only for an independent OPENCODEX_HOME; one state directory has one spend-ledger writer.");
  }

  updateRestartChild?.check();
  startBackupConfirmation(); // confirm this npm activation once this proxy serves
  const clientState = readClientConnectionState();
  if (clientState.kind === "invalid" || clientState.kind === "mismatched") throw new Error(`client startup refused: ${clientState.reason}`);
  const rotationGate = inspectClientRotationRecoveryGate(clientState);
  if (clientState.kind === "connected") {
    return startConnectedProxy(rotationGate, { connection: clientState.value, siblingStart, supervisedServiceChild, requestedPort, block: options.block });
  }

  const deferredExit = await deferServiceChildToNewerRuntime({ sibling: siblingStart, env: process.env, selfVersion: packageVersion(), selfCommand: currentServingCommand(), port: requestedPort });
  if (deferredExit !== null) process.exit(deferredExit);

  if (!siblingStart) await maybeShowUpdatePrompt();
  const { readClientStopProcessStart } = await import("../client/stop-teardown-owner");
  let boundStart: BoundStart;
  try {
    boundStart = await bindAndPublishStartOwnership({
      acquireLease: acquireHomeMutationLease,
      bind: async () => {
        const leasedChildOwnership = checkOwnership();
        if (leasedChildOwnership.kind === "stay-out") {
          console.error("❌ " + leasedChildOwnership.refusal);
          throw new StartCommandExit(serviceStayOutExitCode());
        }
        const fencedLive = await findLiveProxy(START_OWNERSHIP_LIVENESS);
        if (fencedLive) {
          const decision = decideStartWithLiveOwner({
            livePort: fencedLive.port, livePid: fencedLive.pid, restartParentPid: restartParent.restartParentPid,
            requestedPort, ocxService: process.env.OCX_SERVICE,
          });
          if (decision === "service-stay-out") {
            console.log(`Proxy already running (PID ${fencedLive.pid ?? "unknown"}, port ${fencedLive.port}); service wrapper staying out of the way.`);
            throw new StartCommandExit(serviceStayOutExitCode());
          }
          if (decision === "refuse" || decision === "await-parent") {
            console.error(`⚠️  Proxy appeared before bind (PID ${fencedLive.pid ?? "unknown"}, port ${fencedLive.port}). Use 'ocx stop' first.`);
            throw new StartCommandExit(1);
          }
          siblingStart = true;
          markSiblingStart(fencedLive.port);
        }
        if (!fencedLive && !siblingStart) siblingStart = await markCrossHomeSibling();

        const port = await chooseListenPort(requestedPort, { sibling: siblingStart });
        raiseWindowsProxyPriority();
        return startListener(port, requestedPort, siblingStart, updateRestartChild,
          (serverModule, port, options) => serverModule.startServer(port, options),
          async () => await chooseListenPort(requestedPort, { sibling: siblingStart }));
      },
      writePid: () => { updateRestartChild?.check(); writePid(process.pid); },
      writeRuntime: bound => {
        updateRestartChild?.check(bound.port, bound.config.hostname ?? "");
        writeRuntimePort({ ...startRuntimeRecord(bound, readClientStopProcessStart(process.pid)), ...siblingRuntimeField(), });
        updateRestartChild?.complete();
      },
      stopBound: bound => bound.server.stop(true),
      removeRuntime: () => removeRuntimePortIfPidIs(process.pid), removePid: () => removePidIfValueIs(process.pid),
    });
  } catch (error) {
    if (error instanceof StartCommandExit) { process.exitCode = error.exitCode; return; }
    throw error;
  }
  await serveProxy(boundStart, { siblingStart, ownerLive: Boolean(owner.live), supervisedServiceChild,
    restartParentPid: restartParent.restartParentPid, block: options.block });
}

async function serveProxy(bound: BoundStart, context: ServingContext) {
  const { siblingStart } = context;
  const { server, port, config, serverModule: { drainAndShutdown, isRecyclingForExit, noteExplicitShutdownRequested } } = bound;
  const guardian = observeServingRuntime();
  let healthSentinel: ReturnType<typeof startServiceHealthSentinel> = null;
  let historyGuardian: Stoppable | undefined, routingHealer: Stoppable | undefined, catalogHealer: Stoppable | undefined;
  let stopForegroundAdvisory: ((sync?: boolean) => void) | undefined;
  let cleaned = false, cleanupSucceeded = true;
  const syncCleanup = () => {
    if (cleaned) return cleanupSucceeded;
    cleaned = true;
    stopForegroundAdvisory?.(true);
    for (const worker of [catalogHealer, routingHealer, guardian, historyGuardian, healthSentinel]) {
      try { worker?.stop(); } catch { /* best-effort */ }
    }
    const teardown = preserveConnectedClientRoutingOnExit(decideStartExitTeardown({ sibling: siblingStart, recycling: isRecyclingForExit(), ocxService: process.env.OCX_SERVICE }));
    const restoreGuard = stopRestoreWriteGuard();
    if (teardown.revertSystemEnv) { try { revertSystemEnv(); } catch { /* best-effort */ } }
    removePid(process.pid);
    removeRuntimePort(process.pid);
    if (teardown.restoreNativeCodex) {
      const interrupted = automaticCodexWriteSkip();
      if (interrupted) console.error(`⚠️  ${interrupted.message}`);
      else try {
        if (!codexHomeIsAbsent(getCodexHome())) {
          const restored = restoreNativeCodex({ stopping: true, withWriteGuard: restoreGuard.run });
          if (!restored.success) restoreFailed(restored.message);
        }
      } catch (error) {
        if (restoreGuard.boundary() !== "hub-owned") restoreFailed(error instanceof Error ? error.message : String(error));
      }
    }
    function restoreFailed(message = "") {
      cleanupSucceeded = false;
      console.error(`⚠️  Native Codex restore failed during shutdown: ${message}`);
    }
    if (teardown.stripGrokConfig && serviceEnvironmentOwnedHere()) {
      try { restoreGuard.run(() => stripGrokConfig()); }
      catch { if (restoreGuard.boundary() !== "hub-owned") cleanupSucceeded = false; }
    }
    return cleanupSucceeded;
  };

  let shuttingDown = false;
  let shutdownStartedAt = 0;
  const shutdown = (signal?: NodeJS.Signals) => {
    const now = Date.now();
    if (shuttingDown) {
      if (now - shutdownStartedAt < 500) return; // near-simultaneous duplicate — ignore
      console.log("\n⏹  Force shutdown (second signal).");
      try { syncCleanup(); } catch { /* best-effort */ }
      process.exit(130);
    }
    shuttingDown = true; stopForegroundAdvisory?.();
    shutdownStartedAt = now;
    noteExplicitShutdownRequested(); // an automatic package restart must not hand off after this
    console.log("\n🛑 Shutting down opencodex proxy...");
    void drain();
    async function drain() {
      let shutdownSucceeded = false;
      try {
        shutdownSucceeded = await drainAndShutdown(server, resolveShutdownTimeoutMs(config.shutdownTimeoutMs), () => { syncCleanup(); return undefined; });
      } finally {
        const restored = syncCleanup(); // idempotent (cleaned-guard); also re-run by process.on("exit")
        process.exit(restored && shutdownSucceeded ? handledSignalExitCode(signal) : RESTART_EXIT_CODE);
      }
    }
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGHUP", shutdown);
  process.on("exit", syncCleanup);

  const systemEnv = await injectSystemEnv(port, config).catch(() => ({ injected: false }));
  if (!siblingStart) reportShellHookFailure(reconcileShellHook(systemEnv.injected, !systemEnvConfigured(config)));
  await maybeShowStarPrompt(); // once-only Yes/No GitHub-star prompt on first interactive start
  const startupSync = await reconcileStartupClients(bound, siblingStart, systemEnv.injected, start => { if (!cleaned) catalogHealer = start(); });
  if (!startupSync.ran) console.log(startupLeftCodexNativeLine(localClientSkipReason(config), server.port ?? port));
  await reconcileStartupIntegrations(!siblingStart && startupSync.published);
  await refreshOwnedRaycastCatalog(config, port);
  if (!cleaned && !shuttingDown) healthSentinel = startServiceHealthSentinel(config); // after startup reconciliation; never mid-boot or mid-drain
  const { consumeStartupCacheInvalidationWrite } = await import("../server");
  if (consumeStartupCacheInvalidationWrite() || startupSync.catalogWritten || startupSync.cacheSynced) {
    const { warnIfStaleCodexAppServersAfterStartupWriteAsync } = await import("../codex/app-server-processes");
    await warnIfStaleCodexAppServersAfterStartupWriteAsync({ log: console });
  }
  if (!siblingStart && !currentExternalCodexModelProvider() && !shouldInjectApiAuthHeader(config) && config.syncResumeHistory !== false) {
    historyGuardian = startHistoryMigrationGuardian();
  }
  stopForegroundAdvisory = await finishStartup(bound, context, () => ({ cleaned, shuttingDown }), start => { if (!cleaned) routingHealer = start(); });
  if (context.block ?? true) await holdForeground();
}

function refreshOwnedRaycastCatalog(config: BoundStart["config"], port: number) {
  return reportCatalogRefresh(() => {
    return refreshOwnedCatalogIntegrations({ models: () => loadExportModels(config), config, port }, ["raycast"]);
  });
}

function detachedStartEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = withoutSupervisorMarkers(withoutSiblingMarker(process.env));
  delete env.OCX_SERVICE;
  return withProcessRuntimeProvenance(env);
}

async function handleEnsure(options: EnsureOptions = {}): Promise<boolean> {
  const owner = await findProxyOwnerBeforeJournalRecovery({ probeConfiguredPort: true, deferPidCleanup: true });
  if (!owner.live) await recoverStartStateUnderOwnershipLease({
    supervised: false, acquireLease: acquireHomeMutationLease, decide: () => ({ kind: "proceed" }),
    stayOut: () => { throw new Error("ordinary ensure has no service stay-out decision"); },
    recover: () => recoverStartJournalAfterOwnerRecheck(owner),
  });
  if (owner.live) await markLiveHomeSibling(owner.live);
  const config = loadConfig();
  if (!options.forceStart && !codexAutoStartEnabled(config)) { console.log("Codex autostart is disabled."); return false; }
  const live = owner.live ?? await ensureDesktopProxy(waitForProxy);
  if (live === false) return false;
  if (live) {
    if (options.existingIsSuccess === false && live === owner.live) return refuseExistingProxy();
    await discoverRuntimeCapabilities(live);
    await syncCatalog(live.port);
    const systemEnv = await injectSystemEnv(live.port, config).catch(() => ({ injected: false }));
    if (siblingOfLivePort() === null) reportShellHookFailure(reconcileShellHook(systemEnv.injected, !systemEnvConfigured(config)));
    if (!systemEnv.injected) await syncClaudeAgentDefsAtProxyStartup(config, live.port);
    if (siblingOfLivePort() === null) await reconcileEnsureDesiredIntegrations(live.port, { kind: "live", hostname: live.hostname, probeHostname: live.probeHostname });
    console.log(`✅ Proxy running on port ${live.port}`);
    return true;
  }
  return startDetachedProxy(config, options, detachedStartEnvironment, waitForProxy, syncCatalog);

  async function syncCatalog(port: number) {
    const synced = await syncModelsToCodex(port).catch(e => console.error(`⚠️  Model sync skipped: ${e instanceof Error ? e.message : String(e)}`));
    if (synced?.status === "skipped") console.log(startupLeftCodexNativeLine(synced.skippedReason ?? "desired_disabled"));
  }
}

async function handleTrayProxyStart(existingIsSuccess = true) {
  return startFromTray(existingIsSuccess, detachedStartEnvironment, () => waitForProxy(40_000));
}

const handleProxyRestart = restartCommand({
  deadline: () => Date.now() + PROXY_RESTART_OBSERVE_MS, discover: discoverStableProxyForRestart,
  request: (previous, deadlineAt) => requestBoundSystemRestart(previous, deadlineAt),
  environment: detachedStartEnvironment, report: result => { process.exitCode = result.ok ? 0 : 1; },
});
async function handleTrayProxyRestart(): Promise<void> {
  await handleProxyRestart(async () => (await handleTrayProxyStart(false))
    ? { status: "started" } : { status: "failed", launch: "unknown" });
}

async function handleStopUnlocked(snapshot: GuardedStopSnapshot | undefined, onFence: Parameters<StopHandler>[1]) {
  const initialRuntime = readRuntimePort();
  const siblingOfPort = initialRuntime?.siblingOfPort;
  const stoppingSibling = siblingOfPort !== undefined;
  if (stoppingSibling && snapshot && snapshot.manager.kind !== "absent") {
    return approvalChanged("the sibling runtime record conflicts with the approved service manager");
  }
  let teardownNonce: string | undefined;
  const run = await prepareStop(initialRuntime, snapshot, onFence, {
    get nonce() { return teardownNonce; }, clear() { teardownNonce = undefined; },
  });
  if (run.refusal) return run.refusal;
  const { record, connectedClientAlreadyStopped, connectedClientSkip, linkStop, inheritedTeardowns, verifyStopTarget } = run;
  const claimTeardown: Parameters<typeof stopWithReceipt>[1] = (endpoint, source) => {
    if (teardownNonce || stoppingSibling || (!linkStop && connectedClientSkip)) return;
    teardownNonce = recordTeardown(run, endpoint, source);
  };
  const stopWithDeferral = stopWithReceipt(run, claimTeardown, (pid, io) => stopProxy(pid, io));
  const { guardedIo, claimHandoverBeforeManager } = managerStop(run, claimTeardown, stopWithDeferral);
  let guardedStep: Awaited<ReturnType<typeof runGuardedManagerStep>> | null = null;
  try {
    const serviceStop = snapshot
      ? (guardedStep = await runGuardedManagerStep(snapshot, guardedIo(snapshot, io => stopGuardedManager(io)))).service
      : stoppingSibling || connectedClientAlreadyStopped ? noServiceStop() : await (async () => {
        verifyStopTarget();
        const linkEndpoint = linkStop && endpointOf(linkStop.target);
        if (linkEndpoint) claimTeardown(linkEndpoint, "exact");
        else claimHandoverBeforeManager();
        return stopServiceForOcxStop({ receiptNonce: () => teardownNonce, inheritedReceipts: inheritedTeardownProbeCount(inheritedTeardowns) });
      })();
    record.service = serviceStop;
    recordServiceStop(run);
  } catch (err) { serviceStopError(run, err); }
  if (snapshot) {
    const refusal = resolveGuardedStop(run, snapshot, guardedStep, pid => { removePid(pid); removeRuntimePort(pid); });
    if (refusal) return refusal;
  } else await stopRemainingProxy(run, stopWithDeferral, async () => {
    const live = await findLiveProxy({ acceptPackageTreeFenced: true, ...orphanDiscoveryCap() });
    if (siblingStopFoundOwner(siblingOfPort, live)) {
      record.proxy = "not-running";
      console.log(`The sibling instance is already gone; the proxy on port ${siblingOfPort} was left running.`);
    } else if (live?.pid && (await proveLiveProxyOwnedByHome(live)) !== "proven") {
      refuseOrphan(run, live, "ownership");
    } else if (live?.pid) {
      await stopDiscoveredProxy(run, stopWithDeferral, live.pid, live);
    } else reportMissingProxy(run, live);
  });
  if (!stoppingSibling) { try { revertSystemEnv(); } catch { /* best-effort */ } }
  const receipts = await inspectStopReceipts(run);
  const { ownershipBlocked, nativeRestoreHandledByProxy, inheritedBlocks } = receipts;
  if (nativeRestoreHandledByProxy && !stoppingSibling && !connectedClientSkip) record.sharedTeardown = "performed-by-proxy";
  if (stoppingSibling) console.log(`↩️  Client routing stays on the proxy at port ${siblingOfPort}; this sibling had no shared teardown to run.`);
  if (connectedClientSkip) console.log(connectedClientSkip);
  const restoreBlocked = ownershipBlocked || inheritedBlocks || nativeRestoreHandledByProxy || stoppingSibling || connectedClientSkip !== null;
  const { stopFailed, historyOnlyFailure, historyDeferredNonces, handedOver } =
    await settleStop(run, restoreBlocked, receipts, () => restoreSharedClientStateAfterStop(reportRetainedCodexProviderTable));
  if (stopFailed) process.exitCode = 1;
  else if (historyOnlyFailure) process.exitCode = STOP_HISTORY_INCOMPLETE_EXIT_CODE;
  else if (historyDeferredNonces) {
    process.exitCode = pendingTeardownsAreExactly(historyDeferredNonces) ? STOP_HISTORY_DEFERRED_EXIT_CODE : 1;
  } else if (handedOver) process.exitCode = STOP_TEARDOWN_HANDED_OVER_EXIT_CODE;
  const summary = finishStopSummary(run, stopFailed, historyOnlyFailure, historyDeferredNonces);
  if (snapshot && !stopFailed) return guardFinalStopSummary(record, () => observeGuardedStopped(snapshot.manager), () => ({ ok: true, summary }));
  return { ok: !stopFailed, summary };
}

async function handleUninstall() {
  const privilegeRefusal = uninstallPrivilegeRefusal(getConfigDir());
  if (privilegeRefusal) { console.error(`❌ ${privilegeRefusal}`); process.exit(1); }
  /** Definitive "nothing is answering" on every endpoint this home could serve, captured before the stop. */
  const proxyEndpointProvenDown = captureUninstallEndpointProof(() => endpointsToProve(readRuntimePort(), loadConfig()), probeEndpointLiveness);
  const { failures, runStep } = uninstallProgress();
  const observed: UninstallObservation = { serviceStop: null, proxyProvenDown: false, serviceRemoval: null, respawnWindowVerified: false, };
  let uninstallStopNonce: string | undefined;
  await runStep("service stopped", async () => {
    const outcome = await stopServiceForUninstall();
    observed.serviceStop = outcome;
    if (outcome === "absent") return false;
    if (outcome === "failed") throw new Error(windowsPartAFailureMessage() ?? "the installed service manager did not stop; it may respawn the proxy");
    if (outcome === "state-unknown") throw new Error(windowsPartAFailureMessage() ?? "the service state could not be verified. Check 'ocx service status' for details");
    return true;
  });

  await runStep("proxy stopped", async () => {
    const result = await stopUninstallProxy({ ...uninstallProxyIo(observed, proxyEndpointProvenDown), portWaitOwned: windowsPartBOwnsPortWait, });
    uninstallStopNonce = result.nonce;
    observed.proxyProvenDown = result.provenDown;
    return result.changed;
  });

  await runStep("service removed", function uninstallServiceIfInstalled() {
    const outcome = uninstallServiceRemoval(observed, uninstallServiceDetailed);
    observed.serviceRemoval = outcome;
    if (outcome === "failed") throw new Error("the installed service could not be removed");
    return outcome === "removed";
  });

  if (respawnWindowRequired(observed)) {
    await runStep("respawn window verified", async () => {
      await verifyUninstallStopWindow();
      if (!await proxyEndpointProvenDown()) throw new Error(
        "no survivor answered after the service was removed, but the endpoint could not be confirmed down either; confirm nothing is serving, then rerun");
      observed.respawnWindowVerified = true;
    });
  }
  await removeTray(runStep);
  if (sharedTeardownAuthorized(observed)) {
    await runStep("native Codex restored", async () => {
      const r = await restoreNativeCodexAsync();
      if (!r.success) throw new Error(r.message);
      if (r.retainedCodexProviderTable) reportRetainedCodexProviderTable(r.retainedCodexProviderTable);
    });

    await runStep("Grok Build config restored", restoreGrok);
  } else {
    failures.push("native Codex restored", "Grok Build config restored");
    console.error("⚠️  Skipping shared teardown (native Codex restore, Grok config): a service or proxy could not be proven stopped.");
    console.error("   Resolve the failures above and rerun 'ocx uninstall' — service removal and local state cleanup are also unfinished.");
    console.error("   'ocx restore' is an interim step if you need native routing back before then.");
  }

  if (uninstallStopNonce && !failures.length) completeWindowsServiceStopReceipt(uninstallStopNonce);
  await revertUninstallEnvironment(runStep, revertSystemEnv);
  try {
    const { uninstallCodexShimAsync } = await import("../codex/shim");
    const r = await uninstallCodexShimAsync();
    if (r.refused) { failures.push("Codex autostart shim removed"); console.error(`⚠️  Codex autostart shim removed failed: ${r.message}`); }
    else console.log(r.removed ? "✅ Codex autostart shim removed" : "- Codex autostart shim removed: not installed");
  } catch (err) {
    failures.push("Codex autostart shim removed");
    console.error(`⚠️  Codex autostart shim removed failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  await removeClaudeCommand(runStep);
  if (failures.length === 0) {
    await runStep("opencodex config removed", async () => reportRemoval(await removeOwnedConfigAfterDesktopCleanup(observed)));
  } else console.error("Leaving opencodex config/backups in place so the failed restore step can be retried.");
  finishUninstall(failures);
}

async function handleRecoverHistory() {
  if (args[1] === "--ocx-compaction") return recoverCompaction(args);
  confirmLegacyRecovery(args, "Re-run with explicit confirmation: ocx recover-history --legacy-openai --yes");
  reportRecovery(await runCodexHistoryJob({ ...resolveCodexHistoryJobTarget(), operation: "recover-legacy-openai" }));
}

process.exit(await dispatchCli(head, {
  handleStart, handleEnsure, handleTrayProxyStart, handleTrayProxyRestart, handleProxyRestart, handleRecoverHistory, handleUninstall,
  handleStop: approval => runStopCommand(handleStopUnlocked, approval),
  spawnDetached: argv => {
    spawn(process.execPath, argv, {
      detached: true, stdio: "ignore", windowsHide: true,
      env: withProcessRuntimeProvenance(withoutSupervisorMarkers(withoutSiblingMarker(process.env))),
    }).unref();
  },
}));
