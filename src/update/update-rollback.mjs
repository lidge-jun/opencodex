/**
 * Put the previous version back after an npm update whose new version did not start.
 *
 * The swap in `transactional-install.mjs` can only judge files. Whether the new version runs is
 * known after the updater restarted it, so this module holds the two steps that follow a failed
 * start: wait until that start is really over, then reverse the swap. Plain ESM without Bun APIs,
 * and imported statically by `bin/ocx.mjs`: a dynamic import after the swap would load the new
 * version's copy.
 */
import { guardedKill, ownedArtifactRm, probeProcessAlive } from "./mutation-guard.mjs";
import { installedPackageVersion, readSwapState, renameWithRetry, writeRecoveryMarker } from "./transactional-install.mjs";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const FAILED_START_GRACE_MS = 30_000;
const FAILED_START_KILL_MS = 10_000;
const FAILED_START_POLL_MS = 250;

/** The detached start leads its own process group on POSIX, so the group covers the Bun child too. */
function groupAlive(pid) {
  try {
    probeProcessAlive(-pid);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

/**
 * Wait for a start that missed its deadline: "live" once it answers, "exited" once nothing of it
 * runs, "running" when that cannot be shown. The caller polled synchronously, so the child's exit
 * only becomes visible here, after the event loop runs again.
 *
 * A start that neither answers nor exits is terminated on POSIX, where the process group is this
 * updater's own. On Windows ending the launcher would orphan its Bun child, so it is left alone.
 */
export async function settleFailedStart(child, {
  isLive, platform = process.platform, graceMs = FAILED_START_GRACE_MS, killMs = FAILED_START_KILL_MS,
}) {
  const exited = () => {
    if (!Number.isSafeInteger(child.pid)) return true; // never spawned
    const launcherExited = child.exitCode !== null || child.signalCode !== null;
    return platform === "win32" ? launcherExited : launcherExited && !groupAlive(child.pid);
  };
  const waitFor = async (ms, live) => {
    const deadline = Date.now() + ms;
    for (;;) {
      await delay(FAILED_START_POLL_MS);
      if (exited()) return "exited";
      if (live && isLive()) return "live";
      if (Date.now() >= deadline) return "running";
    }
  };
  const settled = await waitFor(graceMs, true);
  if (settled !== "running" || platform === "win32") return settled;
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    try { guardedKill(() => true, "own-child", -child.pid, signal); } catch { /* gone, or not ours to signal: the wait decides */ }
    if (await waitFor(killMs, false) === "exited") return "exited";
  }
  return "running";
}

function isPreviousTree(packageDir, version) {
  return existsSync(join(packageDir, "bin", "ocx.mjs"))
    && installedPackageVersion(packageDir) !== undefined
    && (version === undefined || installedPackageVersion(packageDir) === version);
}

/**
 * Reverse a completed swap: live -> container/rejected, backup -> live. `mayReplacePackage` is
 * asked for the first rename only, because the authority probe itself runs from the live path.
 * The rejected tree is deleted only after the previous one is in place and identified.
 */
export function rollbackUnhealthyUpdate({ packageDir, backup, previousVersion, mayReplacePackage, deps = {} }) {
  const { rename, sleep } = deps;
  const container = dirname(backup);
  const rejected = join(container, "rejected-" + randomBytes(4).toString("hex"));
  // The live tree must still be the one this swap installed: the wait for the failed start is long
  // enough for someone to install another version by hand.
  const restorable = () => {
    const swap = readSwapState(container);
    return swap.kind === "open" && installedPackageVersion(packageDir) === swap.installed && isPreviousTree(backup, previousVersion);
  };
  if (!restorable()) return { ok: false, phase: "backup", error: "the backup is incomplete or settled, or another version was installed meanwhile" };
  if (mayReplacePackage() !== true || !restorable()) return { ok: false, phase: "authorize", error: "the package may not be replaced right now" };
  try {
    // Identified again after the authority probes, which take seconds: a healthy proxy of another home
    // that shares this package may have started to remove the backup meanwhile.
    renameWithRetry(rename, packageDir, rejected, () => mayReplacePackage() === true && restorable(), sleep);
  } catch (error) {
    return error?.code === "EUPDATEAUTHORITY"
      ? { ok: false, phase: "authorize", error: "the package may not be replaced right now" }
      : { ok: false, phase: "swap", error: "could not move the new version aside: " + (error?.message ?? String(error)) };
  }
  try {
    renameWithRetry(rename, backup, packageDir, undefined, sleep);
    if (!isPreviousTree(packageDir, previousVersion)) {
      renameWithRetry(rename, packageDir, backup, undefined, sleep);
      throw new Error("the backup was removed meanwhile");
    }
  } catch (error) {
    try {
      renameWithRetry(rename, rejected, packageDir, undefined, sleep);
      return { ok: false, phase: "swap", error: "could not move the previous version back: " + (error?.message ?? String(error)) };
    } catch (secondError) {
      // A complete package in the way was installed by hand after the first rename. It stays, and no
      // restore command may point over it.
      if (installedPackageVersion(packageDir) !== undefined) {
        return { ok: false, phase: "swap", error: "another version was installed meanwhile and stays" };
      }
      let marker;
      try { marker = writeRecoveryMarker({ packageDir, backup, error: String(error?.message ?? error), rollbackError: secondError }); }
      catch { /* the message below still names the way back */ }
      return { ok: false, phase: "double-fault", error: "both renames failed, so the package folder is missing or incomplete; "
        + (marker ? "recovery marker written at " + marker : "the recovery marker could not be written, so move the backup back by hand") };
    }
  }
  if (mayReplacePackage() !== true || !isPreviousTree(packageDir, previousVersion)) {
    return { ok: false, phase: "state-restore", rejected, stateRestore: { ok: false, error: "package authority changed after rollback; state restore was refused" }, error: "package authority changed after rollback; state restore was refused" };
  }
  let afterPackageRollback;
  try { afterPackageRollback = deps.afterPackageRollback?.({ rejected, packageDir, backup }); }
  catch (error) {
    return { ok: false, phase: "state-restore", rejected, error: "state restore callback failed: " + (error?.message ?? String(error)) };
  }
  if (afterPackageRollback?.keepRejected === true) {
    return { ok: false, phase: "state-restore", rejected, ...(afterPackageRollback.result ? { stateRestore: afterPackageRollback.result } : {}) };
  }
  try { ownedArtifactRm(container, { recursive: true, force: true }); } catch { /* holds no restorable tree; a healthy proxy removes it */ }
  return { ok: true, phase: "done", ...(afterPackageRollback?.result ? { stateRestore: afterPackageRollback.result } : {}) };
}
