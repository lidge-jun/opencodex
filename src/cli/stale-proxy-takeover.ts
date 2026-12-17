import { isOcxStartCommandLine, readProcessCommandLine } from "../config/process-state";
import { startIdentityOf } from "../lib/process-holder.mjs";
import { isProcessAlive, ProxyOwnershipRefusedError, stopProxy, type GracefulStopIo } from "../lib/process-control";
import { packageVersion } from "../lib/package-version";
import { canBindAddress, probeEndpointLiveness, probeHostname, proveLiveProxyOwnedByHome, proxyIdentityAt, type HomeOwnershipProof, type LiveProxy } from "../server/proxy-liveness";
import { inspectDesktopSupervision, type SupervisionEvidence } from "../service/desktop-supervision.mjs";
import { probeServiceInstallation } from "../service/cli";
import { resolveServiceOwnership } from "../service/state";
import { decideStartWithLiveOwner } from "./dispatch";
import { serviceChildOwnershipDecisionForClassifiedChild } from "../service/service-child-ownership";
import { computeVersionSkew } from "./version-skew";
import { reportUpdateRestartFailure, type UpdateRestartResult } from "./update-restart";

interface TakeoverIo {
  selfVersion: string; selfPid: number; parentPid: number; restartParentPid: number | null;
  supervised: boolean; ocxService: string | undefined;
  commandLine: (pid: number) => string | undefined;
  desktop: (pid: number) => SupervisionEvidence;
  proveHome: (live: LiveProxy) => Promise<HomeOwnershipProof>;
  identity: (live: LiveProxy) => ReturnType<typeof proxyIdentityAt>;
  startIdentity: (pid: number) => string | undefined;
  /** Re-read durable service ownership: a Desktop claim committed during the checks vetoes the stop. */
  ownershipAllows: () => boolean;
  stop: (pid: number, io: GracefulStopIo) => Promise<boolean>;
  alive: (pid: number) => boolean;
  endpointDead: (live: LiveProxy) => Promise<boolean>;
  log: (message: string) => void;
  /** Clock and pause for the post-exit endpoint confirmation; real time by default. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The older proxy has exited but its endpoint did not free inside the deadline (a Windows ghost LISTEN row
 * can outlive a forced kill). Reporting it as a live owner would take the stay-out exit, which the Windows
 * wrapper reads as "do not respawn"; the caller must instead fail in a way the supervisor retries.
 */
export class StaleProxyStoppedUnconfirmedError extends Error {
  constructor(readonly pid: number, readonly port: number) {
    super(`Stopped the older OpenCodex proxy (PID ${pid}) but port ${port} did not free in time; exiting so the service manager retries the start.`);
    this.name = "StaleProxyStoppedUnconfirmedError";
  }
}

export async function takeOverStaleProxy(live: LiveProxy, io: TakeoverIo): Promise<boolean> {
  const refuse = (reason: string) => { io.log(`Stale proxy takeover refused: ${reason}.`); return false; };
  const now = io.now ?? Date.now;
  const sleep = io.sleep ?? ((ms: number) => Bun.sleep(ms));
  const deadline = now() + 30_000;
  const pid = live.pid;
  if (!io.supervised || io.ocxService !== "1") return refuse("not a supervised service child");
  if (pid === null || !Number.isSafeInteger(pid) || pid <= 0 || [io.selfPid, io.parentPid, io.restartParentPid].includes(pid)) return refuse("unsafe pid");
  if (live.role === "client" || live.packageTreeFenced) return refuse("client or fenced proxy");
  if (computeVersionSkew(io.selfVersion, live.version).relation !== "cli-newer") return refuse("version is not older");
  const command = io.commandLine(pid);
  if (!command || !isOcxStartCommandLine(command)) return refuse("command line is not an OpenCodex start");
  let desktop: SupervisionEvidence;
  try { desktop = io.desktop(pid); } catch { return refuse("desktop supervision unknown"); }
  // Only positive evidence that no Desktop app supervises this PID permits a stop; an inspection
  // that failed or is unsupported here proves nothing about the parent.
  if (desktop.kind !== "none") return refuse(desktop.kind === "desktop" ? "desktop supervision" : "desktop supervision unverified");
  if (await io.proveHome(live).catch(() => "indeterminate" as const) !== "proven") return refuse("home ownership unproven");
  const instance = io.startIdentity(pid);
  // The stop below is signal-only, so an instance that cannot be re-verified before each signal is never stopped.
  if (instance === undefined) return refuse("process instance unverifiable");
  const identity = await io.identity(live).catch(() => null);
  if (!identity || identity.pid !== pid || identity.version !== live.version || identity.role !== live.role || identity.packageTreeFenced || io.commandLine(pid) !== command || io.startIdentity(pid) !== instance) return refuse("identity changed");
  if (now() >= deadline) return refuse("deadline expired");
  if (!io.ownershipAllows()) return refuse("service ownership changed");
  io.log(`Stopping older OpenCodex ${live.version} (PID ${pid}, port ${live.port}).`);
  try {
    // Signals only (SIGTERM, then SIGKILL after 5 s; taskkill on Windows), never POST /api/stop: an
    // unmanaged proxy's stop route stops the INSTALLED service manager (routeServiceStop), which is the
    // unit running this replacement, and on Windows it answers 409 respawnable_service. runtimeEndpointOnly
    // without an endpoint sends no request; every signal re-verifies the same process instance first.
    await io.stop(pid, { runtimeEndpointOnly: true, exitTimeoutMs: 10000, skipPortWait: true, allowForcedFallback: true,
      mayTerminate: () => io.startIdentity(pid) === instance && io.commandLine(pid) === command && isOcxStartCommandLine(command)
        && io.ownershipAllows(),
    });
  } catch (error) {
    if (error instanceof ProxyOwnershipRefusedError) return refuse("proxy refused stop");
    return refuse("stop failed or identity changed");
  }
  if (io.alive(pid)) return refuse("stop not confirmed");
  // The process is gone, so this PID is never signalled again; only the endpoint is still awaited, within
  // the same deadline, because a listener row can outlive the process (Windows ghost LISTEN).
  for (;;) {
    if (await io.endpointDead(live).catch(() => false)) break;
    if (now() >= deadline) throw new StaleProxyStoppedUnconfirmedError(pid, live.port);
    await sleep(Math.max(0, Math.min(250, deadline - now())));
  }
  // Startup reapplies enabled Codex routing in index.ts (syncCodexOnStartIfEnabled), governed by codex/desired-state.ts.
  io.log(`Stopped older OpenCodex ${live.version} (PID ${pid}, port ${live.port}); starting the service.`);
  return true;
}

export async function releaseStaleServiceOwner(live: LiveProxy | null, context: { supervised: boolean; restartParentPid: number | null; requestedPort: number | undefined; ocxService: string | undefined },
  exit: (code: number) => never = code => process.exit(code)): Promise<LiveProxy | null> {
  if (!live || decideStartWithLiveOwner({ livePort: live.port, livePid: live.pid, ...context }) !== "service-stay-out") return live;
  const io: TakeoverIo = {
    ...context, selfVersion: packageVersion(), selfPid: process.pid, parentPid: process.ppid,
    commandLine: readProcessCommandLine, desktop: pid => inspectDesktopSupervision({ targetPid: pid }),
    proveHome: proveLiveProxyOwnedByHome,
    identity: target => proxyIdentityAt(target.port, { hostname: target.probeHostname ?? target.hostname, expectedPid: target.pid! }),
    startIdentity: startIdentityOf, stop: stopProxy, alive: isProcessAlive,
    ownershipAllows: () => serviceChildOwnershipDecisionForClassifiedChild(true).kind === "proceed",
    endpointDead: async target => {
      const host = target.probeHostname ?? target.hostname;
      // The liveness probe calls a foreign HTTP listener "dead"; require a vacant socket too.
      return await probeEndpointLiveness({ port: target.port, hostname: host }, { timeoutMs: 1500 }) === "dead"
        && await canBindAddress(probeHostname(host).replace(/^\[|\]$/g, ""), target.port);
    },
    log: message => console.log(message),
  };
  try {
    return await takeOverStaleProxy(live, io) ? null : live;
  } catch (error) {
    if (!(error instanceof StaleProxyStoppedUnconfirmedError)) throw error;
    // Exit 1, never the stay-out code: every supervisor restarts a failed child, and the next start no
    // longer finds the exited proxy as a live owner.
    console.error(`❌ ${error.message}`);
    return exit(1);
  }
}

export async function finishUpdateRestartFailure(result: Extract<UpdateRestartResult, { ok: false }>, restart: () => Promise<void>, deps = { ownership: resolveServiceOwnership, installation: probeServiceInstallation, report: reportUpdateRestartFailure }): Promise<boolean> {
  const owner = result.reason === "service" ? deps.ownership() : null;
  // A plain `ocx service install` records no owner ("none"), like repair accepts; unknown or a foreign
  // (Desktop) owner still refuses.
  const cliMayRestart = owner?.kind === "none" || (owner?.kind === "owned" && owner.ownership.owner === "cli");
  if (cliMayRestart && deps.installation().state === "installed") {
    process.exitCode = 0;
    try { await restart(); } catch { deps.report(result); process.exitCode = 1; return false; }
    const ok = !process.exitCode;
    process.exitCode = ok ? 0 : 1;
    return ok;
  }
  deps.report(result);
  process.exitCode = 1;
  return false;
}
