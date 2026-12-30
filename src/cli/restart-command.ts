import { spawn } from "node:child_process";
import { UpdateRestartRequired } from "./update-restart-candidate";
import { restartFromCurrentInstallation } from "./update-restart";
import { finishUpdateRestartFailure } from "./stale-proxy-takeover";
import { codexAutoStartEnabled, loadConfig } from "../config";
import { discoverStableProxyForRestart, recheckRestartFailedStart, reobserveRestartReplacement, restartStartOutcome, waitForProxyReplacement, runTrayProxyStart, type ProxyRestartIo, type ProxyRestartLive, type ProxyRestartStartOutcome } from "./tray-proxy";
import { runDesktopAwareProxyRestart } from "./desktop-runtime-guidance";
import { deferSupervisedRestart, reportRestartFailure } from "./restart-failure";
import { requestBoundSystemRestart } from "./system-restart-client";
import { findLiveProxy, type LiveProxy } from "../server/proxy-liveness";
import { discoverRuntimeCapabilities } from "../server/runtime-discovery";
import { diagnoseService, serviceCommand, serviceStartableFromTray } from "../service";
import { siblingOfLivePort } from "../codex/sibling-start";
import { syncClaudeAgentDefsAtProxyStartup } from "./claude-agent-startup-sync";
import { reconcileEnsureDesiredIntegrations } from "./ensure-desired-integrations";
import { ENSURE_READY_TIMEOUT_MS, ensureKeepWaiting } from "./ensure-readiness";
import { productionDesktopColdStartDeps, runDesktopColdStart } from "./ensure-desktop-cold-start";
import { startArgv } from "../lib/self-launch-argv";
import { MEMORY_DRAIN_RESTART_MS, REPLACEMENT_READY_TIMEOUT_MS, RESTART_REOBSERVE_RESERVE_MS } from "../lib/system-restart-contract";
import type { CliDispatchDeps } from "./dispatch";

export const PROXY_RESTART_OBSERVE_MS = MEMORY_DRAIN_RESTART_MS + REPLACEMENT_READY_TIMEOUT_MS + 15_000;

function restartObservers(deadlineAt: number): Pick<ProxyRestartIo, "waitForReplacement" | "reobserveAfterReplacement" | "recheckAfterFailedStart"> {
  return {
    waitForReplacement: (previous: ProxyRestartLive) => waitForProxyReplacement(previous, deadlineAt - RESTART_REOBSERVE_RESERVE_MS, end => findLiveProxy({ deadlineAt: end })),
    reobserveAfterReplacement: (previous: ProxyRestartLive) => reobserveRestartReplacement(previous, deadlineAt, end =>
      discoverStableProxyForRestart({
        findLive: () => findLiveProxy({ deadlineAt: end, attempts: 2, acceptPackageTreeFenced: true }),
        waitBetweenChecks: () => Bun.sleep(250),
        expired: () => Date.now() >= end,
      })),
    recheckAfterFailedStart: () => recheckRestartFailedStart(end => discoverStableProxyForRestart({
      findLive: () => findLiveProxy({ deadlineAt: end, attempts: 2, acceptPackageTreeFenced: true }), expired: () => Date.now() >= end,
    })),
  };
}

export type EnsureOptions = { existingIsSuccess?: boolean; forceStart?: boolean; onSpawn?: (child: ReturnType<typeof spawn>) => void };

export async function restartWhenStopped(handleEnsure: (options: EnsureOptions) => Promise<boolean>, recoveringLiveRestart = false): Promise<ProxyRestartStartOutcome> {
  if (!recoveringLiveRestart && !codexAutoStartEnabled(loadConfig())) {
    console.log("Codex autostart is disabled; no proxy was started.");
    return { status: "skipped" };
  }
  let child: ReturnType<typeof spawn> | null = null;
  try {
    const started = await handleEnsure({ existingIsSuccess: false, forceStart: recoveringLiveRestart, onSpawn: spawned => { child = spawned; } });
    return restartStartOutcome(started, child);
  } catch (error) {
    return restartStartOutcome(false, child, error);
  }
}

function spawnProxy(port: number | undefined, env: NodeJS.ProcessEnv) {
  return spawn(process.execPath, startArgv(port), { detached: true, stdio: "ignore", windowsHide: true, env });
}

export async function startFromTray(existingIsSuccess: boolean, detachedStartEnvironment: () => NodeJS.ProcessEnv,
  waitForProxy: () => Promise<LiveProxy | null>): Promise<boolean> {
  const ok = await runTrayProxyStart({
    findLive: findLiveProxy,
    existingIsSuccess,
    diagnoseService: () => {
      const service = diagnoseService();
      return { installed: service.installed, startable: serviceStartableFromTray(service), summary: service.summary };
    },
    startService: () => serviceCommand("start"),
    startDirect: () => {
      const port = loadConfig().port ?? 10100;
      spawnProxy(port > 0 ? port : 10100, detachedStartEnvironment()).unref();
    },
    waitForProxy,
    info: message => console.log(message),
    error: message => console.error(message),
  });
  process.exitCode = ok ? 0 : 1;
  return ok;
}

export async function startDetachedProxy(config: ReturnType<typeof loadConfig>, options: EnsureOptions,
  detachedStartEnvironment: () => NodeJS.ProcessEnv, waitForProxy: (ms: number, keepWaiting: () => boolean) => Promise<LiveProxy | null>,
  syncCatalog: (port: number) => Promise<void>) {
  const pinPort = config.port ?? 10100;
  const child = spawnProxy(pinPort > 0 ? pinPort : undefined, detachedStartEnvironment());
  options.onSpawn?.(child);
  const spawnedAt = Date.now();
  let childExited = false;
  child.once("exit", () => { childExited = true; });
  child.unref();

  const started = await waitForProxy(ENSURE_READY_TIMEOUT_MS, ensureKeepWaiting(spawnedAt, () => childExited));
  if (started) await discoverRuntimeCapabilities(started);
  const port = started?.port;
  if (!port) {
    console.error("❌ Proxy did not become healthy after starting.");
    process.exitCode = 1;
    return false;
  }
  if (siblingOfLivePort() === null) await reconcileEnsureDesiredIntegrations(port, { kind: "spawned" });
  await syncCatalog(port);
  await syncClaudeAgentDefsAtProxyStartup(config, port);
  console.log(`✅ Proxy running on port ${port}`);
  return true;
}

export async function ensureDesktopProxy(waitForProxy: (ms: number) => Promise<LiveProxy | null>) {
  const desktopStart = await runDesktopColdStart(productionDesktopColdStartDeps(waitForProxy));
  if (desktopStart.kind === "failed") {
    console.error(`❌ ${desktopStart.message}`);
    process.exitCode = 1;
    return false;
  }
  return desktopStart.kind === "live" ? desktopStart.live : null;
}

export function refuseExistingProxy() {
  console.error("Proxy appeared while restart was confirming absence; no start was attempted.");
  return false;
}

type RestartHandler = CliDispatchDeps["handleProxyRestart"];

export function restartCommand(io: {
  deadline: () => number;
  discover: typeof discoverStableProxyForRestart;
  request: typeof requestBoundSystemRestart;
  environment: () => NodeJS.ProcessEnv;
  report: (result: { ok: boolean }) => void;
}): RestartHandler {
  return async (startWhenStopped, onSupervised, bindIo = value => value) => {
    const deadlineAt = io.deadline();
    const result = await runDesktopAwareProxyRestart({ ...bindIo({
      findLive: () => io.discover({
        findLive: () => findLiveProxy({ deadlineAt, attempts: 2, acceptPackageTreeFenced: true }),
        expired: () => Date.now() >= deadlineAt,
      }),
      startWhenStopped,
      requestInPlaceRestart: previous => io.request(previous, deadlineAt),
      ...restartObservers(deadlineAt),
    }, deadlineAt) });
    if (!result.ok && result.phase === "request" && result.error instanceof UpdateRestartRequired) {
      const candidate = result.error.candidate();
      console.log(`🔄 Running proxy ${candidate.target.version} is older than this CLI (${candidate.cliVersion}); restarting it from the current installation...`);
      const update = await restartFromCurrentInstallation(candidate, deadlineAt, io.environment());
      if (update.ok) console.log(`✅ Proxy updated to ${update.live.version} (PID ${update.live.pid}).`);
      else return await finishUpdateRestartFailure(update, () => serviceCommand("restart"));
      process.exitCode = update.ok ? 0 : 1;
      return update.ok;
    }
    if (onSupervised && deferSupervisedRestart(result, onSupervised)) return false;
    if (!result.ok) reportRestartFailure(result);
    io.report(result);
    return result.ok;
  };
}
