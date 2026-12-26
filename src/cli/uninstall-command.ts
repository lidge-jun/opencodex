/**
 * `ocx uninstall`. The CLI entry only dispatches here so start and stop do not share this teardown.
 */
import { join } from "node:path";
import {
  restoreNativeCodexAsync,
} from "../codex/inject";
import { stripGrokConfig } from "../grok/inject";
import {
  getConfigDir,
  loadConfig,
} from "../config";
import {
  readPid,
  readRuntimePort,
  removePid,
  removeRuntimePort,
} from "../config/process-state";
import { stopUninstallProxy } from "./uninstall-stop";
import { captureUninstallEndpointProof, endpointsToProve, respawnWindowRequired, sharedTeardownAuthorized, uninstallServiceRemoval, type UninstallObservation } from "./uninstall-plan";
import {
  findLiveProxy,
  probeEndpointLiveness,
} from "../server/proxy-liveness";
import {
  reportRetainedCodexProviderTable,
} from "./stop-unlocked";
import {
  stopServiceForUninstall,
  verifyUninstallStopWindow,
  windowsPartAFailureMessage,
  windowsPartAReceiptRecord,
  windowsPartBOwnsPortWait,
} from "./stop-windows-checked";
import {
  stopProxy,
} from "../lib/process-control";
import {
  uninstallServiceDetailed,
} from "../service";
import { completeWindowsServiceStopReceipt } from "../service/cli-windows-stop";
import {
  revertSystemEnv,
  uninstallShellHook,
} from "../server/system-env";
import { removeOwnedConfigAfterDesktopCleanup } from "./uninstall-client-state";
import { uninstallPrivilegeRefusal } from "../lib/config-ownership";

export async function handleUninstall() {
  // Before every teardown step: an elevated run must not act on a home another account can change.
  const privilegeRefusal = uninstallPrivilegeRefusal(getConfigDir());
  if (privilegeRefusal) { console.error(`❌ ${privilegeRefusal}`); process.exit(1); }
  /** Definitive "nothing is answering" on every endpoint this home could serve, captured before the stop. */
  const proxyEndpointProvenDown = captureUninstallEndpointProof(() => endpointsToProve(readRuntimePort(), loadConfig()), probeEndpointLiveness);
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

  // Consume the DETAILED outcome. The boolean helper returns false for "not installed",
  // "refused to stop" and "state could not be read" alike, so this step used to print
  // "not installed" for a manager that might still be running and then tear down shared
  // config underneath it (#3008).
  // The authorization rule lives in `uninstall-plan` so it can be exercised for every
  // failure permutation by calling it, rather than by reading this function's source.
  const observed: UninstallObservation = {
    serviceStop: null,
    proxyProvenDown: false,
    serviceRemoval: null,
    respawnWindowVerified: false,
  };
  // The receipt an uninstall's Windows proxy stop claimed; discharged only after Part B
  // and the shared restore succeeded, kept for recovery otherwise (#7771, #3008).
  let uninstallStopNonce: string | undefined;
  await runStep("service stopped", async () => {
    const outcome = await stopServiceForUninstall();
    observed.serviceStop = outcome;
    if (outcome === "absent") return false;
    if (outcome === "failed") {
      throw new Error(windowsPartAFailureMessage() ?? "the installed service manager did not stop; it may respawn the proxy");
    }
    if (outcome === "state-unknown") {
      throw new Error(windowsPartAFailureMessage() ?? "the service state could not be verified. Check 'ocx service status' for details");
    }
    return true;
  });

  await runStep("proxy stopped", async () => {
    // #7771 / #3008: on Windows this claims the teardown receipt before the child stop and
    // forbids the forced fallback when Part A did not prove the manager stopped, so shared
    // client config is never restored under a wrapper that can relaunch the proxy.
    const result = await stopUninstallProxy({
      platform: process.platform,
      serviceStop: observed.serviceStop,
      readPid,
      findLiveProxy,
      endpointProvenDown: proxyEndpointProvenDown,
      partARecord: windowsPartAReceiptRecord,
      stop: (target, io) => stopProxy(target, io),
      removeTracked: pid => {
        removePid(pid);
        removeRuntimePort(pid);
      },
      portWaitOwned: windowsPartBOwnsPortWait,
    });
    uninstallStopNonce = result.nonce;
    observed.proxyProvenDown = result.provenDown;
    return result.changed;
  });

  await runStep("service removed", () => {
    // Windows only: a Part A that failed (or could not read the state, or left a wrapper
    // that can still respawn) leaves a manager this uninstall cannot account for. Deleting
    // its registration would remove the evidence without stopping the wrapper, and
    // `ocx service uninstall` refuses in the same states. The failure stays recorded so the
    // shared teardown below stays blocked.
    const outcome = uninstallServiceRemoval(observed, uninstallServiceDetailed);
    observed.serviceRemoval = outcome;
    // "absent" and "removed" are both fine; a failure is not, and it used to look like
    // absence on darwin and linux.
    if (outcome === "failed") throw new Error("the installed service could not be removed");
    return outcome === "removed";
  });

  // Only Task Scheduler can respawn through a surviving wrapper, and removing the
  // registration does not prove the running one died. Poll the same window `ocx stop` does
  // before shared config is allowed down (#764, #3008).
  if (respawnWindowRequired(observed)) {
    await runStep("respawn window verified", async () => {
      await verifyUninstallStopWindow(); // Windows: Part B (#7771); otherwise the legacy re-poll.
      // A null from that poll is not proof either: its identity probe returns null on a
      // timeout, so a respawned-but-unresponsive proxy looks the same as none. Require the
      // tri-state probe to say dead on every candidate before calling the window verified.
      if (!await proxyEndpointProvenDown()) {
        throw new Error("no survivor answered after the service was removed, but the endpoint could not be confirmed down either; confirm nothing is serving, then rerun");
      }
      observed.respawnWindowVerified = true;
      return true;
    });
  }

  if (process.platform === "win32") {
    await runStep("Windows tray removed", async () => {
      const { getWindowsTrayStatus, uninstallWindowsTray } = await import("../tray/windows");
      const tray = getWindowsTrayStatus();
      if (!tray.installed && !tray.stale && !tray.running) return false;
      uninstallWindowsTray();
    });
  }

  // Shared client config comes down only once nothing that could still be serving is
  // unaccounted for. Restoring it under a live, still-managed proxy leaves both pointing
  // at each other — the same failure `ocx stop` refuses (#3008).
  if (sharedTeardownAuthorized(observed)) {
    await runStep("native Codex restored", async () => {
      const r = await restoreNativeCodexAsync();
      if (!r.success) throw new Error(r.message);
      if (r.retainedCodexProviderTable) {
        reportRetainedCodexProviderTable(r.retainedCodexProviderTable);
      }
    });

    await runStep("Grok Build config restored", () => {
      const r = stripGrokConfig();
      if (!r.ok) throw new Error(r.message);
      return r.changed;
    });
  } else {
    failures.push("native Codex restored", "Grok Build config restored");
    console.error("⚠️  Skipping shared teardown (native Codex restore, Grok config): a service or proxy could not be proven stopped.");
    console.error("   Resolve the failures above and rerun 'ocx uninstall' — service removal and local state cleanup are also unfinished.");
    console.error("   'ocx restore' is an interim step if you need native routing back before then.");
  }

  // The obligation the proxy stop deferred is discharged only now: Part B and the shared
  // restore both succeeded. Otherwise the receipt stays for the next stop to finish.
  if (uninstallStopNonce && failures.length === 0) {
    completeWindowsServiceStopReceipt(uninstallStopNonce);
  }

  await runStep("system env vars reverted", () => {
    const r = revertSystemEnv();
    if (!r.reverted && r.reason !== "no tracking file" && r.reason !== "not macOS") throw new Error(r.reason ?? "revert failed");
  });

  await runStep("shell hook removed", () => {
    const r = uninstallShellHook();
    if (!r.removed && r.reason !== "not installed" && r.reason !== "not macOS") throw new Error(r.reason ?? "remove failed");
  });

  try {
    const { uninstallCodexShimAsync } = await import("../codex/shim");
    const r = await uninstallCodexShimAsync();
    if (r.refused) { failures.push("Codex autostart shim removed"); console.error(`⚠️  Codex autostart shim removed failed: ${r.message}`); }
    else console.log(r.removed ? "✅ Codex autostart shim removed" : "- Codex autostart shim removed: not installed");
  } catch (err) {
    failures.push("Codex autostart shim removed");
    console.error(`⚠️  Codex autostart shim removed failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (failures.length === 0) {
    await runStep("opencodex config removed", async () => {
      const result = await removeOwnedConfigAfterDesktopCleanup(observed);
      if (result.status === "absent") return false;
      if (result.status === "removed") return true;
      const residual = result.residualPaths.length > 0
        ? ` Residual path(s): ${result.residualPaths.join(", ")}`
        : "";
      throw new Error(`${result.status} uninstall: ${result.reason ?? "config state was not removed"}.${residual}`);
    });
  } else {
    console.error("Leaving opencodex config/backups in place so the failed restore step can be retried.");
  }

  if (failures.length > 0) {
    console.error(`\nUninstall finished with ${failures.length} failed step(s): ${failures.join(", ")}`);
    process.exit(1);
  }
  console.log("\n✅ opencodex local state removed. Remove the package with: npm uninstall -g @bitkyc08/opencodex");
}
