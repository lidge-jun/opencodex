import { stripGrokConfig } from "../grok/inject";
import { readPid, removePid, removeRuntimePort } from "../config/process-state";
import { type UninstallObservation } from "./uninstall-plan";
import { findLiveProxy } from "../server/proxy-liveness";
import { windowsPartAReceiptRecord } from "./stop-windows-checked";
import { stopProxy } from "../lib/process-control";
import { revertSystemEnv, uninstallShellHook } from "../server/system-env";
import { removeOwnedConfigAfterDesktopCleanup } from "./uninstall-client-state";

export function uninstallProgress() {
  const failures: string[] = [];

  const runStep = async (label: string, step: () => void | boolean | Promise<void | boolean>) => {
    try {
      const changed = await step();
      if (changed === false) console.log(`- ${label}: not installed`);
      else console.log(`✅ ${label}`);
    } catch (err) {
      failures.push(label);
      console.error(`⚠️  ${label} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  return { failures, runStep };
}

type RunStep = ReturnType<typeof uninstallProgress>["runStep"];

export async function removeTray(runStep: RunStep) {
  if (process.platform === "win32") {
    await runStep("Windows tray removed", async () => {
      const { getWindowsTrayStatus, uninstallWindowsTray } = await import("../tray/windows");
      const tray = getWindowsTrayStatus();
      if (!tray.installed && !tray.stale && !tray.running) return false;
      uninstallWindowsTray();
    });
  }
}

export function restoreGrok() {
  const r = stripGrokConfig();
  if (!r.ok) throw new Error(r.message);
  return r.changed;
}

export async function revertUninstallEnvironment(runStep: RunStep, revert: typeof revertSystemEnv) {
  await runStep("system env vars reverted", () => {
    const r = revert();
    if (!r.reverted && r.reason !== "no tracking file" && r.reason !== "not macOS") throw new Error(r.reason ?? "revert failed");
  });

  await runStep("shell hook removed", () => {
    const r = uninstallShellHook();
    if (!r.removed && r.reason !== "not installed" && r.reason !== "not macOS") throw new Error(r.reason ?? "remove failed");
  });
}

export async function removeClaudeCommand(runStep: RunStep) {
  if (process.platform === "linux" || process.platform === "darwin") {
    await runStep("Claude command shim removed", async () => {
      const { manageClaudeShim } = await import("../claude/command-shim");
      if (manageClaudeShim(["uninstall"]) !== 0) throw new Error("Claude shim was not removed safely");
    });
  }
}

export function reportRemoval(result: Awaited<ReturnType<typeof removeOwnedConfigAfterDesktopCleanup>>) {
  if (result.status === "absent") return false;
  if (result.status === "removed") return true;
  const residual = result.residualPaths.length > 0
    ? ` Residual path(s): ${result.residualPaths.join(", ")}`
    : "";
  throw new Error(`${result.status} uninstall: ${result.reason ?? "config state was not removed"}.${residual}`);
}

export function finishUninstall(failures: string[]) {
  if (failures.length > 0) {
    console.error(`\nUninstall finished with ${failures.length} failed step(s): ${failures.join(", ")}`);
    process.exit(1);
  }
  console.log("\n✅ opencodex local state removed. Remove the package with: npm uninstall -g @bitkyc08/opencodex");
}

export function uninstallProxyIo(observed: UninstallObservation, endpointProvenDown: () => Promise<boolean>) {
  return {
    platform: process.platform, serviceStop: observed.serviceStop, readPid, findLiveProxy, endpointProvenDown,
    partARecord: windowsPartAReceiptRecord, stop: stopProxy,
    removeTracked: (pid: number) => { removePid(pid); removeRuntimePort(pid); },
  };
}
