import { updateTeardownHandoverRequested } from "../update/teardown-handover";
import { readClientConnectionState } from "../client/state";
import { loadConfig } from "../config";
import { isLikelyOcxProcess, readPid, readPidFileValue, readRuntimePort, removePid, removePidIfValueIs, removeRuntimePort, removeRuntimePortIfPidIs } from "../config/process-state";
import { describeTrackedRuntimeTarget } from "../config/tracked-runtime-inspection";
import { claimPendingTeardown, clearPendingTeardown, isPendingTeardownAbandoned, listPendingTeardowns, pendingTeardownOutstanding } from "../config/pending-teardown";
import { probeHostname, type LiveProxy } from "../server/proxy-liveness";
import { runResolve, type ResolveJson } from "./resolve";
import { approvalChanged, managerStillActive, runApprovedStop, runGuardedManagerStep, settleApprovedTarget, type GuardedStopSnapshot, type StopApproval } from "./stop-approval";
import { summarizeStopRun, type StopOutcome, type StopRunRecord } from "./stop-report";
import { confirmGuardedFreed, inspectGuardedTarget, observeGuardedStopped, stopGuardedManager, windowsChildStopHeld, windowsPartAHeldUnchanged, windowsPartAHolds, windowsPartAReceiptRecord, windowsPartBDue, windowsPartBOwnsPortWait, windowsStopRequiresReceipt } from "./stop-windows-checked";
import { isProcessAlive, ProxyOwnershipRefusedError, refusalNextStep, stopProxy } from "../lib/process-control";
import { isServiceOwnershipError, serviceStatePaths } from "../service";
import { acquireOwnershipMutationLease } from "../service/home-mutation-lease";
import { shouldSyncCodexOnStart } from "../codex/desired-state";
import { assertConnectedClientStopSupported, classifyStopRole, configuredStopEndpoint, connectedClientStopSkipLine, inheritedTeardownProbeCount, isRegisteredServiceStopTarget, notOwnedTeardownIsAcceptable, preflightConnectedClientStop, proveStandaloneStopRecord, stopOwnershipRefused, unclassifiedStopTarget, unsupportedConnectedStop, verifyConnectedStopTarget, type LinkStopPreflight, type StopTargetProof } from "./stop-restore";

export type StopHandler = (snapshot: GuardedStopSnapshot | undefined, onFence: (finish: () => Promise<void>) => void) => Promise<StopOutcome>;

export async function runStopCommand(handleStopUnlocked: StopHandler, approval?: StopApproval) {
  const lease = acquireOwnershipMutationLease(serviceStatePaths());
  let finishConnectedStop: (() => Promise<void>) | undefined;
  const stop = (snapshot?: GuardedStopSnapshot) => handleStopUnlocked(snapshot, finish => { finishConnectedStop = finish; });
  try {
    if (!approval) return await stop();
    return await runApprovedStop(
      approval,
      async () => {
        const lines: string[] = [];
        const code = await runResolve({ json: true }, {
          stdout: { log: line => { lines.push(line); } },
          stderr: { error: () => {} },
        });
        if (code !== 0 || lines.length !== 1) return null;
        try { return JSON.parse(lines[0]!) as ResolveJson; }
        catch { return null; }
      },
      describeTrackedRuntimeTarget,
      () => inspectGuardedTarget(approval.pid, approval.port),
      stop,
    );
  }
  finally { try { await finishConnectedStop?.(); } finally { lease.release(); } }
}

export async function prepareStop(initialRuntime: ReturnType<typeof readRuntimePort>, snapshot: GuardedStopSnapshot | undefined,
  onFence: Parameters<StopHandler>[1], receipt: { readonly nonce?: string; clear(): void }) {
  const siblingOfPort = initialRuntime?.siblingOfPort;
  const stoppingSibling = siblingOfPort !== undefined;
  const connectedClientState = readClientConnectionState();
  let connectedClientSkip = stoppingSibling ? null : connectedClientStopSkipLine(connectedClientState);
  const teardownOwnerCache = new Map<number, boolean>();
  const teardownOwnerStillRunning = (ownerPid: number): boolean => {
    const cached = teardownOwnerCache.get(ownerPid);
    if (cached !== undefined) return cached;
    const running = isProcessAlive(ownerPid) && isLikelyOcxProcess(ownerPid);
    teardownOwnerCache.set(ownerPid, running);
    return running;
  };
  const savedLink = connectedClientState.kind === "connected" && connectedClientState.value.transport === "link";
  const pendingTeardowns = savedLink ? [] : listPendingTeardowns();
  const inheritedTeardownSnapshot = savedLink
    ? (await import("../client/stop-native-handoff")).readLinkInheritedTeardowns()
    : pendingTeardowns.filter(read => isPendingTeardownAbandoned(read, teardownOwnerStillRunning));
  let linkStop: LinkStopPreflight | undefined;
  let stopTarget: StopTargetProof | undefined;
  const stopRole = await classifyStopRole(connectedClientState, initialRuntime, pendingTeardowns);
  const connectedStop = stopRole === "connected";
  const trackedStopPid = connectedStop ? null : snapshot?.approval.pid ?? readPid();
  const verifyStandaloneRecord = stopRole === "unknown" && connectedClientState.kind === "disconnected" && trackedStopPid !== null
    ? await proveStandaloneStopRecord(initialRuntime, trackedStopPid, pendingTeardowns) : undefined;
  if (trackedStopPid !== null) {
    const standaloneRuntime = (stopRole === "standalone" || stoppingSibling || verifyStandaloneRecord) && initialRuntime?.pid === trackedStopPid
      && Bun.deepEquals(readRuntimePort(trackedStopPid), initialRuntime, true);
    if (!standaloneRuntime && !(connectedClientState.kind === "disconnected" && isRegisteredServiceStopTarget(trackedStopPid))) {
      return { refusal: stopOwnershipRefused(unclassifiedStopTarget(trackedStopPid)) };
    }
  }
  const preflight = connectedStop ? await preflightConnectedClientStop(snapshot?.approval, onFence, inheritedTeardownSnapshot,
    proof => { linkStop = proof; connectedClientSkip = null; }, proof => { stopTarget = proof; }, siblingOfPort) : null;
  const connectedClientAlreadyStopped = preflight === "already-stopped";
  if (preflight && preflight !== "already-stopped") return { refusal: preflight };
  const inheritedTeardowns = stopTarget?.terminateSibling ? [] : inheritedTeardownSnapshot;
  const record: StopRunRecord = {
    service: "absent",
    proxy: "unknown",
    sharedTeardown: "skipped",
    inheritedTeardownBlocks: false,
    receiptClearFailed: false,
  };
  const handoverRequested = updateTeardownHandoverRequested(process.env, () => shouldSyncCodexOnStart(loadConfig()))
    && !stoppingSibling && readClientConnectionState().kind !== "connected";
  const verifyStopTarget = (pid?: number) => {
    if (connectedStop) return verifyConnectedStopTarget(stopTarget, linkStop, pid);
    const current = readClientConnectionState();
    if (!stoppingSibling && current.kind === "connected" && current.value.transport === "link") throw unsupportedConnectedStop();
    const trackedPid = readPid();
    if (trackedPid !== null && trackedPid !== trackedStopPid) throw unclassifiedStopTarget(trackedPid);
    verifyStandaloneRecord?.();
  };
  return { record, snapshot, siblingOfPort, stoppingSibling, connectedClientSkip, connectedClientAlreadyStopped, connectedStop,
    linkStop, stopTarget, inheritedTeardowns, verifyStopTarget, handoverRequested,
    receipt, stopFailed: false, ownershipBlocked: false, schedulerCanRespawn: false,
    stoppedService: false, nativeRestoreHandledByProxy: false, deferralHonoredByProxy: false };
}

export type StopRun = Extract<Awaited<ReturnType<typeof prepareStop>>, { record: StopRunRecord }>;
type Endpoint = { hostname: string; port: number };
export const endpointOf = (runtime: { port: number; hostname?: string } | null): { hostname: string; port: number } | null =>
  runtime?.port ? { hostname: runtime.hostname ?? "127.0.0.1", port: runtime.port } : null;

export function recordTeardown(run: StopRun, endpoint: Endpoint, endpointSource: "exact" | "guessed") {
  const { linkStop, handoverRequested } = run;
  try {
    return claimPendingTeardown(endpoint, endpointSource, process.pid, handoverRequested ? "update-restart" : undefined, windowsPartAReceiptRecord(), linkStop?.owner, linkStop?.inheritedTeardownDigest).nonce;
  } catch (err) {
    if (linkStop) throw new ProxyOwnershipRefusedError(`Link Child stop refused: could not record the deferred-teardown receipt (${err instanceof Error ? err.message : String(err)}). Repair the OpenCodex home's storage and retry ocx stop.`, "link_teardown_receipt_failed");
    if (windowsStopRequiresReceipt()) { run.ownershipBlocked = true; run.stopFailed = true; throw err; }
    console.warn(`⚠️  Could not record the deferred-teardown receipt: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function stopWithReceipt(run: StopRun, claimTeardown: (endpoint: Endpoint, source: "exact" | "guessed") => void,
  stop: typeof stopProxy) {
  const { verifyStopTarget, stopTarget, connectedStop, connectedClientSkip, stoppingSibling, linkStop } = run;
  const stopWithDeferral = async (pid: number, discovered?: { hostname: string; port: number } | null): Promise<boolean> => {
    verifyStopTarget(pid);
    if (stopTarget?.terminateSibling) {
      stopTarget.terminateSibling();
      return false;
    }
    const verifiedLink = linkStop;
    const exact = connectedStop ? endpointOf(stopTarget?.target ?? null) : discovered ?? endpointOf(readRuntimePort(pid));
    if (connectedStop && !exact) throw unsupportedConnectedStop();
    if (connectedClientSkip) await assertConnectedClientStopSupported(exact ? { ...exact, pid } : null);
    claimTeardown(exact ?? configuredStopEndpoint(), exact ? "exact" : "guessed");
    verifyStopTarget(pid);
    const graceful = await stop(pid, {
      deferSharedTeardownNonce: run.receipt.nonce,
      acceptNotOwnedTeardown: notOwnedTeardownIsAcceptable(readClientConnectionState(), stoppingSibling),
      runtimeEndpoint: exact ?? undefined,
      runtimeEndpointOnly: true,
      ...(verifiedLink ? { forceKill: verifiedLink.forceKill } : { mayTerminate: () => { verifyStopTarget(pid); return true; } }),
      skipPortWait: windowsPartBOwnsPortWait(),
    });
    if (graceful && run.receipt.nonce) run.deferralHonoredByProxy = true;
    return graceful && !run.receipt.nonce;
  };
  return stopWithDeferral;
}

export function recordServiceStop(run: StopRun) {
  const { record } = run;
  const serviceStop = record.service;
  run.stoppedService = serviceStop === "stopped" || serviceStop === "stopped-respawnable";
  run.schedulerCanRespawn = serviceStop === "stopped-respawnable" || windowsPartBDue();
  if (run.stoppedService) console.log("🛑 Service manager stopped.");
  const heldByWindows = windowsPartAHolds(record);
  run.ownershipBlocked = heldByWindows || run.ownershipBlocked;
  if (serviceStop === "failed") {
    run.stopFailed = true;
    if (!heldByWindows) console.error("❌ The installed service manager did not stop; it may respawn the proxy.");
  }
  if (serviceStop === "state-unknown") {
    run.stopFailed = true;
    if (!heldByWindows) console.error("❌ The service state could not be verified. Check 'ocx service status' for details.");
  }
  if (run.receipt.nonce && windowsPartAHeldUnchanged() && clearPendingTeardown(run.receipt.nonce)) run.receipt.clear();
}

export function serviceStopError(run: StopRun, err: unknown) {
  const { record } = run;
  record.service = "error";
  if (err instanceof ProxyOwnershipRefusedError || isServiceOwnershipError(err) || windowsChildStopHeld()) {
    run.ownershipBlocked = true;
    run.stopFailed = true;
    console.error(`❌ ${err instanceof Error ? err.message : String(err)}`);
    console.error(err instanceof ProxyOwnershipRefusedError
      ? "   Skipping shared teardown (native Codex restore, Grok config) because the stop could not be verified."
      : "   Skipping shared teardown (native Codex restore, Grok config): the installed service is still running.");
  } else {
    console.error(`⚠️  Service manager stop failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

type GuardedStep = Awaited<ReturnType<typeof runGuardedManagerStep>>;
export function resolveGuardedStop(run: StopRun, snapshot: GuardedStopSnapshot, guardedStep: GuardedStep | null, removeTracked: (pid: number) => void) {
  const { record } = run;
  if (guardedStep?.effect === "approval-changed") {
    return approvalChanged(guardedStep.detail, guardedStep.stopReason);
  }
  if (guardedStep?.effect === "manager-still-active") {
    return managerStillActive(record.service, record);
  }
  if (guardedStep?.effect === "stopped") {
    record.proxy = guardedStep.proxy;
    run.nativeRestoreHandledByProxy = guardedStep.handledByProxy;
    removeTracked(snapshot.approval.pid);
  } else {
    run.stopFailed = true;
    run.ownershipBlocked = true;
    record.proxy = "unknown";
    console.error("The approved runtime could not be verified after the guarded stop step.");
  }
}

type StopWithDeferral = ReturnType<typeof stopWithReceipt>;
export async function stopDiscoveredProxy(run: StopRun, stopWithDeferral: StopWithDeferral, pid: number, live?: LiveProxy) {
  const { record } = run;
  try {
    const endpoint = live ? { hostname: live.hostname ?? "127.0.0.1", port: live.port } : undefined;
    run.nativeRestoreHandledByProxy = await stopWithDeferral(pid, endpoint);
    console.log(`✅ Proxy (PID ${pid}) stopped.`);
    if (!live) {
      removePid(pid);
      removeRuntimePort(pid);
    }
    record.proxy = live ? "stopped-orphan" : "stopped";
  } catch (err) {
    run.stopFailed = true;
    record.proxy = err instanceof ProxyOwnershipRefusedError ? "ownership-refused" : "stop-failed";
    console.error(`❌ Failed to stop proxy (PID ${pid}).`);
    const detail = err instanceof Error ? err.message : String(err);
    if (detail) console.error(`   ${detail}`);
    if (err instanceof ProxyOwnershipRefusedError) {
      run.ownershipBlocked = true;
      console.error(`   ${refusalNextStep(err.code)}`);
      console.error("   Skipping shared teardown (native Codex restore, Grok config): the refusing proxy is still running.");
    }
  }
}

export function refuseOrphan(run: StopRun, live: LiveProxy, reason: "ownership" | "pid") {
  const { record } = run;
  run.stopFailed = run.ownershipBlocked = true;
  if (reason === "ownership") {
    record.proxy = "ownership-refused";
    console.error(`❌ A proxy answers on port ${live.port}, but it has not proved it belongs to this home; refusing to stop it.`);
    console.error("   Skipping shared teardown (native Codex restore, Grok config) while that proxy is running.");
  } else {
    record.proxy = "unresolvable-pid";
    console.error(`❌ A proxy is answering on port ${live.port}, but no process id could be resolved for it, so it cannot be stopped from here.`);
    console.error("   Skipping shared teardown: restoring client config while it serves would leave both pointing at each other.");
    console.error("   Stop it from the home that started it, or end the process manually, then rerun 'ocx stop'.");
  }
}

export async function stopRemainingProxy(run: StopRun, stopWithDeferral: StopWithDeferral, discover: () => Promise<void>) {
  const { linkStop, stopTarget } = run;
  if (windowsChildStopHeld() || (run.connectedStop && run.ownershipBlocked)) return;
  const attestedPid = linkStop?.target.pid ?? (stopTarget?.terminateSibling ? stopTarget.target.pid : undefined);
  const pid = readPid() ?? (attestedPid !== undefined && isProcessAlive(attestedPid) ? attestedPid : null);
  if (pid) return stopDiscoveredProxy(run, stopWithDeferral, pid);
  const stalePidValue = readPidFileValue();
  const staleRuntimePid = readRuntimePort()?.pid ?? null;
  await discover();
  if (!run.stopFailed) {
    removePidIfValueIs(stalePidValue);
    removeRuntimePortIfPidIs(staleRuntimePid);
  }
}

type Claim = Parameters<typeof stopWithReceipt>[1];
export function managerStop(run: StopRun, claimTeardown: Claim, stopWithDeferral: StopWithDeferral) {
  const { snapshot, verifyStopTarget, record } = run;
  const approvedEndpoint = snapshot
    ? { hostname: probeHostname(snapshot.approval.hostname || undefined), port: snapshot.approval.port }
    : null;
  const claimHandoverBeforeManager = () => {
    if (run.handoverRequested) {
      const handover = endpointOf(run.connectedStop ? run.stopTarget?.target ?? null : readRuntimePort());
      if (handover) claimTeardown(handover, "exact");
    }
  };
  const guardedIo = (approved: GuardedStopSnapshot, stop: typeof stopGuardedManager) => ({
    revalidateManager: () => inspectGuardedTarget(approved.approval.pid, approved.approval.port),
    stopManager: () => {
      verifyStopTarget();
      if (approvedEndpoint) claimTeardown(approvedEndpoint, "exact");
      return stop({ approvedPort: approved.approval.port, receiptNonce: () => run.receipt.nonce, inheritedReceipts: inheritedTeardownProbeCount(run.inheritedTeardowns) });
    },
    signalApproved: () => stopWithDeferral(approved.approval.pid, approvedEndpoint),
    settle: () => settleApprovedTarget(approved.approval),
    confirmFreed: () => confirmGuardedFreed(record),
    managerState: () => observeGuardedStopped(approved.manager),
  });
  return { guardedIo, claimHandoverBeforeManager };
}

export function finishStopSummary(run: StopRun, stopFailed: boolean, historyOnlyFailure: boolean, historyDeferredNonces: string[] | null) {
  const { record } = run;
  const signals = {
    failed: stopFailed,
    historyOnly: historyOnlyFailure,
    historyDeferred: historyDeferredNonces !== null,
    exitCode: Number(process.exitCode ?? 0),
  };
  if (record.settlementEvidence || historyOnlyFailure) record.teardownObligationsRemain = pendingTeardownOutstanding();
  const summary = summarizeStopRun(record, signals);
  return summary;
}

export function reportMissingProxy(run: StopRun, live: LiveProxy | null) {
  if (live) return refuseOrphan(run, live, "pid");
  run.record.proxy = "not-running";
  if (!run.stoppedService) console.log("No running proxy found.");
}
