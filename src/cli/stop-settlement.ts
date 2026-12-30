import { describeRetainedCodexProviderTable, type RetainedCodexProviderTable } from "../codex/inject/restore";
import { announceStopHandover, stopHandsTeardownOver } from "../update/teardown-handover";
import { pendingTeardownPathFor, quarantinePendingTeardown } from "../config/pending-teardown";
import { stopWindowFailed } from "./stop-windows-checked";
import { abandonedTeardownProbeOncePerEndpoint, clearRestoredStopReceipts, pruneRedundantStopReceipts, restoreBoundaryOwnership, restoreSharedClientStateAfterStop, settleUnrestoredStopBoundary } from "./stop-restore";
import type { StopRun } from "./stop-command";

export function reportRetainedCodexProviderTable(retained: RetainedCodexProviderTable): void {
  console.log(`   ${describeRetainedCodexProviderTable(retained)}`);
  console.log("   Retained config lines:");
  for (const line of retained.lines) console.log(`      ${line}`);
}

export async function inspectStopReceipts(run: StopRun) {
  const { record, inheritedTeardowns } = run;
  if (run.schedulerCanRespawn && !run.ownershipBlocked) {
    if (await stopWindowFailed(record)) { run.stopFailed = true; run.ownershipBlocked = true; }
  }
  const recoveredNonces: string[] = [];
  const unreadable: { nonce: string }[] = [];

  if (inheritedTeardowns.length > 0 && !run.ownershipBlocked) {
    const abandonedTeardownIsSafeToFinish = abandonedTeardownProbeOncePerEndpoint();
    for (const read of inheritedTeardowns) {
      if (read.state === "unscannable") {
        record.inheritedTeardownBlocks = run.stopFailed = true;
        console.error(`❌ ${read.detail}, so this stop cannot tell whether a shared teardown is still owed.`);
        console.error("   Skipping shared teardown. Fix access to the opencodex home, then rerun 'ocx stop'.");
        continue;
      }
      if (read.state === "invalid") {
        unreadable.push(read);
        record.inheritedTeardownBlocks = run.stopFailed = true;
        console.error(`❌ A pending-teardown receipt could not be read (${read.detail}).`);
        console.error("   It names no endpoint, so this stop cannot prove the proxy it belonged to is down.");
        console.error("   Confirm no proxy is running, then rerun 'ocx stop' to complete the teardown.");
        continue;
      }
      if (read.receipt.endpointSource === "guessed") {
        record.inheritedTeardownBlocks = run.stopFailed = true;
        console.error("❌ A shared teardown from an earlier stop is outstanding, but that stop could not record the address it was stopping.");
        console.error(`   Only the configured address (${read.receipt.endpoint.hostname}:${read.receipt.endpoint.port}) was recorded, which cannot prove the right proxy is down.`);
        console.error(`   Confirm no proxy is running, then run 'ocx restore' and remove ${pendingTeardownPathFor(read.receipt.nonce)}.`);
        continue;
      }
      if (await abandonedTeardownIsSafeToFinish(read.receipt.endpoint)) {
        recoveredNonces.push(read.receipt.nonce);
        continue;
      }
      record.inheritedTeardownBlocks = run.stopFailed = true;
      console.error(`❌ A shared teardown from an earlier stop is still outstanding, and the proxy on ${read.receipt.endpoint.hostname}:${read.receipt.endpoint.port} could not be confirmed down.`);
      console.error("   Skipping shared teardown: restoring client config under a proxy that may still be running is what the deferral exists to prevent.");
      console.error("   The obligation is preserved; retry once the proxy is confirmed stopped.");
    }
  }
  return { recoveredNonces, unreadable, inheritedBlocks: record.inheritedTeardownBlocks, ownershipBlocked: run.ownershipBlocked, nativeRestoreHandledByProxy: run.nativeRestoreHandledByProxy };
}

export async function settleStop(run: StopRun, restoreBlocked: boolean, receipts: Awaited<ReturnType<typeof inspectStopReceipts>>,
  restoreShared: () => ReturnType<typeof restoreSharedClientStateAfterStop>) {
  const { recoveredNonces, unreadable } = receipts;
  const { record, handoverRequested, connectedStop, inheritedTeardowns, ownershipBlocked, deferralHonoredByProxy } = run;
  const teardownNonce = run.receipt.nonce;
  const nonces = teardownNonce ? [teardownNonce, ...recoveredNonces] : recoveredNonces;
  let { stopFailed } = run;
  let historyOnlyFailure = false;
  let historyDeferredNonces: string[] | null = null;
  const handedOver = stopHandsTeardownOver({ requested: handoverRequested, restoreBlocked, nonce: teardownNonce,
    stopFailed, recoveredCount: recoveredNonces.length, proxy: record.proxy, service: record.service, deferralHonored: deferralHonoredByProxy });
  const boundary = restoreBlocked || handedOver ? "restore" : restoreBoundaryOwnership();
  if (boundary !== "restore") stopFailed = settleUnrestoredStopBoundary(boundary, record, nonces) || stopFailed;
  if (handedOver) announceStopHandover();
  else if (!restoreBlocked && boundary === "restore") {
    if (recoveredNonces.length > 0) {
      console.log("↩️  Finishing a shared teardown left unfinished by an earlier stop.");
    }
    const restore = await restoreShared();
    if (restore.boundary) stopFailed = settleUnrestoredStopBoundary(restore.boundary, record, nonces) || stopFailed;
    else {
      record.sharedTeardown = restore.historyDeferred ? "refused" : restore.other ? "failed" : "restored";
      if (restore.other) stopFailed = true;
      else if (restore.historyDeferred) historyDeferredNonces = nonces;
      else if (restore.historyOnly) historyOnlyFailure = true;
      if (restore.other && restore.failures?.length) record.sharedTeardownFailures = restore.failures;
      if (restore.historyDeferred) {
        console.error("   The shared teardown was refused before it changed anything, so it is still owed.");
        console.error("   Its receipt is preserved; run 'ocx stop' again once Codex is closed to retry the restore.");
      }
      if ((restore.other || restore.historyDeferred) && !connectedStop && recoveredNonces.length > 0) {
        const pruned = pruneRedundantStopReceipts(inheritedTeardowns, recoveredNonces, teardownNonce);
        if (historyDeferredNonces && pruned.size > 0) {
          historyDeferredNonces = historyDeferredNonces.filter(nonce => !pruned.has(nonce));
        }
      }
      if (!restore.other && !restore.historyDeferred) {
        stopFailed = clearRestoredStopReceipts(record, nonces) || stopFailed;
      }
    }
  }
  if (unreadable.length > 0 && !ownershipBlocked) {
    for (const read of unreadable) {
      const moved = quarantinePendingTeardown(read.nonce);
      if (moved) {
        console.error(`⚠️  That unreadable receipt was set aside at ${moved}. It still blocks 'ocx update', and 'ocx stop' has NOT restored on its behalf.`);
        console.error("   To clear it: confirm no proxy is running, run 'ocx restore', then delete that file.");
      } else {
        console.error(`❌ It could not be set aside either: ${pendingTeardownPathFor(read.nonce)}. Remove it manually after running 'ocx restore'.`);
      }
    }
  }
  return { stopFailed, historyOnlyFailure, historyDeferredNonces, handedOver };
}
