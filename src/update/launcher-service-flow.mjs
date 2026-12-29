import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { statusProbeOptions } from "./bun-probe-policy.mjs";
import { guardedRun, guardedSpawn, guardedSpawnSync, probeSpawnSync } from "./mutation-guard.mjs";
import { probeProxyEndpoint, probeProxyLiveness } from "./proxy-liveness-probe.mjs";
import { inspectPackageRuntimeLiveness, planUpdateRuntimeHandling } from "./runtime-ownership.mjs";
import {
  freshServingPid, hasRestartableServiceManager, readParentPid, readServiceManagerPid, restartServiceManagerJob,
  supervisionVerdict, unsettledManagerWarning, unsupervisedRuntimeWarning,
} from "./supervised-recovery.mjs";

const UPDATE_RECOVERY_READY_MS = 30_000;
const UPDATE_RECOVERY_POLL_MS = 100;
// The updated launcher's `ocx status --json` is the full diagnostic (service, Codex, logins). A slow
// Windows host measured it at 19.6 s idle, and longer while a just-repaired proxy starts, so a 20 s
// cap called a serving service unverified (#9270). Still bounded: a read that hangs ends here.
export const UPDATED_STATUS_PROBE_MS = 60_000;
const UPDATE_RECOVERY_SLEEP = new Int32Array(new SharedArrayBuffer(4));

// Capture the endpoint once before stop. The verified launcher and the lease can change
// during replacement and rollback, so resolve those through the caller on every attempt.
export function createLauncherServiceFlow(launcherState) {
  const {
    configDir, homePolicy, mayStart, readServiceState, readOwnership, ownershipIdentity, initialOwnership,
    observeSupervision, mutationChildEnvironment, releaseUpdateLease, reacquireUpdateLease,
  } = launcherState;

  /**
   * Refresh the existing service in place. `service repair` discovers the installed backend;
   * healthy Windows scheduler registrations avoid `schtasks /create`, while stale definitions
   * may be re-registered and require elevation.
   */
  function serviceRefreshArgs() {
    return [launcherState.postUpdateLauncher, "service", "repair"];
  }
  /** Register from scratch, preserving the recorded backend. Only for a genuinely absent service. */
  function serviceInstallArgs() {
    const { postUpdateLauncher } = launcherState;
    const selected = readServiceState();
    if (selected.kind === "unknown") throw new Error(`service backend is unknown: ${selected.reason}`);
    if (selected.kind === "state" && selected.state.backend === "native") {
      return [postUpdateLauncher, "service", "install", "--native"];
    }
    return [postUpdateLauncher, "service", "install"];
  }
  /**
   * Structured "is a service actually registered?" answer.
   *
   * This file is plain Node ESM and cannot import `diagnoseService()` from the
   * TypeScript runtime, so it asks the freshly-installed launcher — which runs that
   * diagnostic under Bun — and reads `startup.serviceInstalled`.
   *
   * Returns `null` when the probe itself could not answer, which callers must treat as
   * "unknown" rather than "absent": failing closed here means NOT re-registering.
   */
  function readServiceInstalledFromStatus(launcherPath) {
    try {
      const st = probeSpawnSync(process.execPath, [launcherPath, "status", "--json"], {
        encoding: "utf8",
        ...statusProbeOptions(launcherPath), timeout: UPDATED_STATUS_PROBE_MS,
        windowsHide: true,
      });
      if (st.status !== 0 || typeof st.stdout !== "string" || !st.stdout.trim()) return null;
      const installed = JSON.parse(st.stdout)?.startup?.serviceInstalled;
      return typeof installed === "boolean" ? installed : null;
    } catch {
      return null;
    }
  }

  function readCurrentRuntimeTarget() {
    let raw;
    try {
      raw = readFileSync(join(configDir(), "runtime-port.json"), "utf8");
    } catch (error) {
      return error && typeof error === "object" && "code" in error && error.code === "ENOENT"
        ? { kind: "absent" }
        : { kind: "unknown" };
    }
    try {
      const rt = JSON.parse(raw);
      const pid = Number(rt?.pid);
      if (!Number.isFinite(rt?.port) || rt.port <= 0 || rt.port > 65535
        || !Number.isSafeInteger(pid) || pid <= 0) return { kind: "unknown" };
      return { kind: "target", target: {
        pid,
        port: Math.trunc(rt.port),
        hostname: typeof rt.hostname === "string" && rt.hostname.trim() !== ""
          ? rt.hostname.trim()
          : null,
      } };
    } catch { return { kind: "unknown" }; }
  }

  // Capture the recovery target before stop clears runtime-port.json. Replacement safety
  // re-reads this record under the mutation lease instead of trusting this snapshot.
  let bakePort = 10100;
  // The hostname travels with the port: a proxy bound to ::1 or a specific interface is
  // invisible to a probe that assumes 127.0.0.1, and "no answer" would then read as
  // "stopped" for exactly the proxy the probe exists to find.
  let bakeHostname = "127.0.0.1";
  const initialRuntimeObservation = readCurrentRuntimeTarget();
  const initialRuntimeTarget = initialRuntimeObservation.kind === "target" ? initialRuntimeObservation.target : null;
  let sawRuntimePort = initialRuntimeTarget !== null;
  let sawRuntimeHostname = initialRuntimeTarget?.hostname !== null && initialRuntimeTarget?.hostname !== undefined;
  if (initialRuntimeTarget) {
    bakePort = initialRuntimeTarget.port;
    if (initialRuntimeTarget.hostname) bakeHostname = initialRuntimeTarget.hostname;
  }
  // Port and hostname resolve INDEPENDENTLY: a legacy runtime record carries a port and no
  // hostname, and skipping config in that case probed 127.0.0.1 for a proxy bound to ::1.
  if (!sawRuntimePort || bakeHostname === "127.0.0.1") {
    try {
      const cfg = JSON.parse(readFileSync(join(configDir(), "config.json"), "utf8"));
      if (!sawRuntimePort && Number.isFinite(cfg?.port) && cfg.port > 0 && cfg.port <= 65535) {
        bakePort = Math.trunc(cfg.port);
      }
      if (!sawRuntimeHostname && typeof cfg?.hostname === "string" && cfg.hostname.trim() !== "") {
        bakeHostname = cfg.hostname.trim();
      }
    } catch { /* keep default */ }
  }
  // Wildcard and bracketed-IPv6 normalization lives in probeProxyLiveness, so both lanes
  // get it from one place.
  function currentPackageRuntimeLiveness() {
    return inspectPackageRuntimeLiveness({
      capturedTarget: { port: bakePort, hostname: bakeHostname },
      readCurrentTarget: () => {
        const current = readCurrentRuntimeTarget();
        return current.kind === "target"
          ? { kind: "target", target: { port: current.target.port, hostname: current.target.hostname ?? bakeHostname } }
          : current;
      },
      probe: target => probeProxyLiveness(target.port, target.hostname),
    }).overall;
  }

  /** Returns true, false, or "vetoed" when another owner holds the runtime (not a failure). */
  function startProxyDirectly() {
    try { reacquireUpdateLease(); } catch {
      console.warn("opencodex: recovery could not acquire runtime ownership; run 'ocx service repair' or 'ocx start' manually after the other operation finishes.");
      return false;
    }
    if (!homePolicy.authorizeMutation("runtime")) return "refused";
    const currentOwnership = readOwnership();
    const supervision = observeSupervision();
    const plan = planUpdateRuntimeHandling({ ...currentOwnership, serviceInstalled: false, supervision });
    if (!homePolicy.authorizeMutation("runtime")) return "refused";
    if (ownershipIdentity(currentOwnership) !== ownershipIdentity(initialOwnership) || !plan.mayStopRuntime) {
      console.warn(supervision
        ? "OpenCodex Desktop supervises the proxy; no CLI runtime was restored."
        : plan.notice);
      return homePolicy.authorizeMutation("publish") ? "vetoed" : "refused";
    }
    const { postUpdateLauncher, postUpdateLauncherUsable } = launcherState;
    if (!postUpdateLauncherUsable || !existsSync(postUpdateLauncher)) {
      console.error("opencodex: cannot restart the proxy because the launcher is missing; reinstall opencodex manually.");
      return false;
    }
    const env = mutationChildEnvironment();
    env.OCX_UPDATE_RECOVERY_CHILD = "1";
    env.OCX_UPDATE_RECOVERY_PARENT_PID = String(process.pid);
    delete env.OCX_SERVICE;
    // Not launched by a supervisor: none of its markers (src/lib/supervisor-markers.ts) may ride along.
    for (const name of ["OCX_DESKTOP_SUPERVISED", "OCX_SERVICE_MANAGED", "OCX_WINDOWS_WRAPPER_PROTOCOL"]) delete env[name];
    // The restarted proxy is an ordinary owner; only a sibling's own replacement carries this.
    delete env.OCX_SIBLING_OF_PORT;
    delete env.OCX_SIBLING_HANDOFF_NONCE;
    console.log(`Attempting to restart the proxy on port ${bakePort}.`);
    if (!mayStart("runtime")) return "refused";
    const child = guardedSpawn(mayStart, "runtime", process.execPath, [postUpdateLauncher, "start", "--port", String(bakePort)], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env,
    });
    launcherState.startedPid = child.pid ?? null;
    child.on("error", error => {
      console.error(`opencodex: direct proxy restart failed: ${error.message}`);
    });
    child.unref();
    const deadline = Date.now() + UPDATE_RECOVERY_READY_MS;
    let differentRecordedHost = false;
    while (Date.now() < deadline) {
      const current = readCurrentRuntimeTarget();
      const target = current.kind === "target" && current.target.port === bakePort ? current.target : null;
      differentRecordedHost = Boolean(target?.hostname && target.hostname.toLowerCase() !== bakeHostname.toLowerCase());
      if (target && probeProxyLiveness(bakePort, bakeHostname) === "live") return homePolicy.authorizeMutation("publish") ? true : "refused";
      Atomics.wait(UPDATE_RECOVERY_SLEEP, 0, 0, UPDATE_RECOVERY_POLL_MS);
    }
    console.error(differentRecordedHost
      ? "opencodex: the runtime record names a different hostname for the requested port. The original endpoint did not confirm recovery. Check 'ocx status --json' before retrying."
      : "opencodex: the recovery proxy did not publish a healthy runtime before the recovery deadline.");
    launcherState.failedStart = child;
    return false;
  }
  // #7043: before any detached start, ask launchd/systemd to restart the job it already holds,
  // and count it only when the serving proxy is that job (or its launcher's child). Returns
  // "supervised", "failed", or "unsettled" when the manager may still finish the restart.
  function restartThroughServiceManager() {
    if (!hasRestartableServiceManager()) return "failed";
    releaseUpdateLease();
    if (!homePolicy.authorizeMutation("runtime")) return "refused";
    if (!homePolicy.serviceAllowed) return "failed";
    const owner = readOwnership();
    if (!homePolicy.authorizeMutation("runtime")) return "refused";
    if (ownershipIdentity(owner) !== ownershipIdentity(initialOwnership)
      || !planUpdateRuntimeHandling({ ...owner, serviceInstalled: true, supervision: observeSupervision() }).mayRestoreService) return homePolicy.authorizeMutation("publish") ? "vetoed" : "refused";
    console.log("opencodex: asking the service manager to restart the background service.");
    const before = readCurrentRuntimeTarget();
    const staleRecordPid = before.kind === "target" ? before.target.pid : null;
    if (!mayStart("service")) return homePolicy.authorizeMutation("service") || !homePolicy.authorizeMutation("runtime") ? "refused" : "failed";
    const restarted = restartServiceManagerJob({}, mayStart);
    if (!restarted.ok && restarted.refused) return "refused";
    const unsettled = !restarted.ok && restarted.unsettled === true;
    let verdict;
    if (!restarted.ok && !unsettled) {
      verdict = { kind: "failed", reason: restarted.reason };
    } else {
      let servingPid = null;
      const deadline = Date.now() + UPDATE_RECOVERY_READY_MS;
      while (servingPid === null && Date.now() < deadline) {
        const current = readCurrentRuntimeTarget();
        if (current.kind === "target" && current.target.port === bakePort
          && freshServingPid(current.target.pid, staleRecordPid) !== null
          && probeProxyLiveness(current.target.port, current.target.hostname ?? bakeHostname) === "live") {
          servingPid = current.target.pid;
        } else {
          Atomics.wait(UPDATE_RECOVERY_SLEEP, 0, 0, UPDATE_RECOVERY_POLL_MS);
        }
      }
      verdict = supervisionVerdict({ servingPid, managerPid: readServiceManagerPid(), parentPid: pid => readParentPid(pid) });
    }
    if (verdict.kind === "supervised") {
      if (!homePolicy.authorizeMutation("publish")) return "refused";
      guardedRun(homePolicy.authorizeMutation, "publish", console.log, [`opencodex: the proxy is healthy on port ${bakePort} under the service manager (pid ${verdict.managerPid}).`]);
      return "supervised";
    }
    if (unsettled) {
      console.warn(unsettledManagerWarning(bakePort));
      return "unsettled";
    }
    console.warn(`opencodex: the service manager did not recover a supervised proxy: ${verdict.reason}.`);
    return "failed";
  }

  /**
   * Returns "unsupervised" when only a detached fallback was attempted, or "unsettled" when the
   * manager may still finish its restart; callers exit non-zero for both.
   */
  function refreshBackgroundServiceOrStartDirect() {
    const { postUpdateLauncher } = launcherState;
    launcherState.authorityLauncher = postUpdateLauncher;
    if (!homePolicy.authorizeMutation("runtime")) return "refused";
    if (!homePolicy.serviceAllowed) return [true, "vetoed"].includes(startProxyDirectly()) ? undefined : "refused";
    let homeRefused = false;
    const mayRefresh = () => {
      if (!homePolicy.authorizeMutation("runtime")) { homeRefused = true; return false; }
      const supervision = observeSupervision();
      const plan = planUpdateRuntimeHandling({ ...readOwnership(), serviceInstalled: true, supervision });
      if (!homePolicy.authorizeMutation("runtime")) { homeRefused = true; return false; }
      if (!plan.mayRestoreService) console.warn(supervision
        ? "OpenCodex Desktop supervises the proxy; CLI recovery was skipped. Use the app's updater (tray → Check for Updates)."
        : plan.notice);
      return plan.mayRestoreService && homePolicy.serviceAllowed;
    };
    if (!mayRefresh()) {
      if (homeRefused) return "refused";
      if (!homePolicy.serviceAllowed) return [true, "vetoed"].includes(startProxyDirectly()) ? undefined : "refused";
      return;
    }
    const prevBake = process.env.OCX_BAKE_PORT;
    process.env.OCX_BAKE_PORT = String(bakePort);
    const refreshStdio = process.stdin?.isTTY && process.env?.OCX_SERVICE !== "1" ? "inherit" : ["ignore", "inherit", "inherit"];
    const refreshBaseEnv = mutationChildEnvironment();
    const refreshEnv = refreshBaseEnv;
    try {
      if (!mayStart("service")) return !homePolicy.authorizeMutation("service") && homePolicy.authorizeMutation("runtime") && [true, "vetoed"].includes(startProxyDirectly()) ? undefined : "refused";
      let svc = guardedSpawnSync(mayStart, "service", process.execPath, serviceRefreshArgs(), {
        stdio: refreshStdio, windowsHide: true, env: refreshEnv,
      });
      if (!homePolicy.authorizeMutation("runtime")) return "refused";
      if (!homePolicy.serviceAllowed) return [true, "vetoed"].includes(startProxyDirectly()) ? undefined : "refused";
      // `serviceWasInstalled` is inferred from service-state.json alone, which can be
      // STALE — present while the registration is gone. Repair refuses that case by
      // design, and its thrown Error is indistinguishable from any other failure at
      // this layer (plain Error, inherited stdio, generic exit status). So ask for
      // structured state instead of parsing the failure: install only when the
      // diagnostic says the service is genuinely absent. Installing after ANY repair
      // failure would resurrect the elevation prompt this change exists to avoid, and
      // could re-register a service the user just uninstalled.
      if (svc.status !== 0 && readServiceInstalledFromStatus(postUpdateLauncher) === false) {
        if (!mayRefresh()) {
          if (homeRefused) return "refused";
          if (!homePolicy.serviceAllowed) return [true, "vetoed"].includes(startProxyDirectly()) ? undefined : "refused";
          return;
        }
        console.log("No registered service found — installing it instead.");
        const serviceInstallArgsForSpawn = serviceInstallArgs();
        if (!mayStart("service")) return !homePolicy.authorizeMutation("service") && homePolicy.authorizeMutation("runtime") && [true, "vetoed"].includes(startProxyDirectly()) ? undefined : "refused";
        svc = guardedSpawnSync(mayStart, "service", process.execPath, serviceInstallArgsForSpawn, {
          stdio: refreshStdio, windowsHide: true, env: refreshEnv,
        });
        if (!homePolicy.authorizeMutation("runtime")) return "refused";
      }
      if (svc.status !== 0 && process.platform === "win32" && (process.env.OCX_UPDATE_NO_UAC === "1" || process.env.CI || process.env.SSH_CONNECTION !== undefined || process.env.SSH_CLIENT !== undefined || process.env.SSH_TTY !== undefined)) {
        console.warn("Service refresh failed without UAC. Run 'ocx service repair' from an elevated terminal (Run as administrator).");
      }
      let fallbackReason = "service refresh failed";
      if (svc.status === 0) {
        // Exit 0 can still leave stale/missing assets that never bring the proxy
        // back — match the GUI/CLI fallthrough so /healthz is not left dead.
        fallbackReason = "status after service refresh could not be verified";
        try {
          const st = probeSpawnSync(process.execPath, [postUpdateLauncher, "status", "--json"], {
            encoding: "utf8",
            ...statusProbeOptions(postUpdateLauncher), timeout: UPDATED_STATUS_PROBE_MS,
            windowsHide: true,
          });
          if (st.status === 0 && typeof st.stdout === "string" && st.stdout.trim()) {
            const parsed = JSON.parse(st.stdout);
            const proxyUp = parsed?.proxy?.running === true || parsed?.proxy?.health?.ok === true;
            const viable = parsed?.startup?.serviceViable === true;
            if (proxyUp || viable) fallbackReason = null;
            else if (parsed?.proxy?.running === false && parsed?.proxy?.health?.ok === false
              && parsed?.startup?.serviceViable === false) {
              fallbackReason = "service refresh left a non-viable manager";
            }
          }
        } catch { /* Continue recovery with an unverified status. */ }
      }
      if (fallbackReason) {
        // Re-read rather than reuse the plan from before the package install: the app can
        // claim the runtime during an update that takes minutes, and the refusal that repair
        // just returned is indistinguishable from any other failure at this layer.
        const supervision = observeSupervision();
        const nowOwned = planUpdateRuntimeHandling({ ...readOwnership(), serviceInstalled: true, supervision });
        if (!homePolicy.authorizeMutation("runtime")) return "refused";
        if (!nowOwned.mayStopRuntime) {
          console.warn(supervision
            ? "OpenCodex Desktop supervises the proxy; CLI recovery was skipped. Use the app's updater (tray → Check for Updates)."
            : nowOwned.notice ?? "opencodex: the background runtime is owned elsewhere; not starting a second proxy.");
          return;
        }
        // #7043: the manager first. Only a proxy it owns counts as recovered.
        if (!homePolicy.authorizeMutation("runtime")) return "refused";
        const managed = restartThroughServiceManager();
        if (managed === "supervised" || managed === "vetoed") return;
        if (managed === "unsettled") return "unsettled";
        if (managed === "refused") return "refused";
        if (process.platform === "win32") {
          // A repaired Windows service can already be serving while the broader status read fails.
          const liveness = probeProxyEndpoint(bakePort, bakeHostname);
          if (!homePolicy.authorizeMutation("runtime")) return "refused";
          if (liveness !== "dead") {
            const detail = {
              foreign: `another HTTP service is using port ${bakePort}`,
              live: `a proxy already answers on port ${bakePort}; service supervision is unverified`,
              unknown: `proxy liveness on port ${bakePort} could not be verified`,
            }[liveness];
            console.warn(`opencodex: ${detail}. No second proxy was started.`);
            console.warn("  Check 'ocx service status --json' for the current registration and serving state.");
            return "unsettled";
          }
        }
        // Repair normally avoids elevation for a healthy registration, but a stale Windows
        // scheduler definition can require it. It can also fail — or exit 0 while leaving
        // a non-viable manager. Fall back to a direct detached proxy start so the
        // update never leaves the user without a running proxy.
        console.warn(`opencodex: ${fallbackReason} — starting the proxy directly instead.`);
        console.warn("  Run 'ocx service repair' to see why the background service could not restart.");
        const started = startProxyDirectly();
        // An ownership veto is the correct outcome, not a degraded one.
        if (started === "vetoed") return;
        if (started === "refused") return "refused";
        if (started) console.warn(unsupervisedRuntimeWarning(bakePort));
        return "unsupervised";
      }
    } finally {
      if (prevBake === undefined) delete process.env.OCX_BAKE_PORT;
      else process.env.OCX_BAKE_PORT = prevBake;
    }
  }

  return {
    bakePort, bakeHostname, currentPackageRuntimeLiveness, serviceRefreshArgs,
    startProxyDirectly, refreshBackgroundServiceOrStartDirect,
  };
}
