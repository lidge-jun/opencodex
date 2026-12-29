/**
 * What comes before a rollback of an npm update whose new version did not start: wait until that start is really
 * over. The activation journal then reverses the swap (launcher-update-flow.mjs). Plain ESM without Bun APIs, and
 * imported statically by `bin/ocx.mjs`: a dynamic import after the swap would load the new version's copy.
 */
import { guardedKill, probeProcessAlive } from "./mutation-guard.mjs";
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
