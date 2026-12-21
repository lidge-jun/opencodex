import { claimPendingTeardown, clearPendingTeardown, type PendingTeardownPartA } from "../config/pending-teardown";
import { readRuntimePort, verifyPidIdentity } from "../config/process-state";
import { gracefulStopHost, ProxyOwnershipRefusedError, stopProxy } from "../lib/process-control";
import { proveLiveProxyOwnedByHome, SERVICE_STOP_LIVENESS } from "../server/proxy-liveness";
import type { WindowsCheckedStopResult } from "./windows-checked-stop";
import type { WindowsPartARequest } from "./windows-service-stop";
import { resolveStopDeadlineMs } from "./windows-stop-deadline";

export type RestartStopEndpoint = { hostname: string; port: number };

/** A deferred-teardown receipt a restart keeps until a replacement serves its endpoint. */
export type HeldRestartReceipt = { nonce: string; pid: number; endpoint: RestartStopEndpoint };

/**
 * The checked Windows service stop (Part A) a Task Scheduler restart runs itself before its stop
 * request (#9270). `recheck` repeats the restart's desktop-supervision, service-ownership and
 * registration proof at checked-stop boundaries and before the receipt claim. Test runners
 * replace Part A and must call the supplied authorizer before making changes.
 */
export interface RestartWindowsPartA {
  recheck: () => void;
  run?: (request: WindowsPartARequest) => Promise<WindowsCheckedStopResult>;
}

export interface RestartProxyStopDeps {
  readRuntime?: (pid: number) => { port: number; hostname?: string } | null;
  /** Fresh proof that `pid` serves `endpoint` with this home's runtime attestation secret. */
  prove?: (pid: number, endpoint: RestartStopEndpoint) => Promise<boolean>;
  /** Writes the pending-teardown receipt, with the Part A record when one ran, and returns its nonce. */
  claim?: (endpoint: RestartStopEndpoint, partA: PendingTeardownPartA | null) => string;
  clear?: (nonce: string) => boolean;
  stop?: typeof stopProxy;
  /** Identity check rechecked before any forced stop (verifyPidIdentity). */
  verify?: (pid: number) => number | null;
  /** Present only for the Task Scheduler restart on Windows; every other caller runs no Part A here. */
  windowsPartA?: RestartWindowsPartA;
}

/** Errors thrown after this restart's own Part A had already changed the service (#9270). */
const stopsAfterServiceChange = new WeakSet<object>();

/**
 * Whether `error` came from a restart stop whose Part A had already ended part of this home's
 * scheduler task or wrappers, so the proxy it names may no longer be supervised.
 */
export function restartStopChangedService(error: unknown): boolean {
  return typeof error === "object" && error !== null && stopsAfterServiceChange.has(error);
}

function afterServiceChange<T>(error: T): T {
  if (typeof error === "object" && error !== null) stopsAfterServiceChange.add(error);
  return error;
}

/**
 * Part A for the Task Scheduler restart (#9270), under a stop deadline of its own.
 *
 * Without a Part A record on the receipt, /api/stop runs Part A inside the proxy capped at 6 s, which a
 * slow host's process enumeration alone can nearly use up. `ocx service stop` runs Part A here in the
 * CLI under the full stop deadline and records it, and the route then skips its own. The restart does
 * the same. The checked stop revalidates restart ownership at entry and at each mutation.
 *
 * Each call gets the whole configured deadline (OCX_STOP_DEADLINE_MS or 60 s) from now: a restart stops
 * up to three times, and the process-wide stop phase clock would leave a later stop too little budget,
 * sending it back to the route's capped Part A. The restart verifies the respawn window itself, so the
 * budget carries no Part B, and the PID is already known, so no orphan discovery.
 *
 * Returns the receipt record, or null when Part A failed having changed nothing: the restart then keeps
 * its record-less receipt and the route's own capped Part A decides, exactly as before (a caller beneath
 * this home's wrapper is refused here with nothing changed, and the route may still end that wrapper).
 * A failure that already changed the service throws, and nothing is claimed or sent.
 */
async function restartPartA(partA: RestartWindowsPartA): Promise<{ record: PendingTeardownPartA | null; changed: boolean }> {
  const stop = await import("./windows-service-stop");
  const { WindowsCheckedStopRefusedError } = await import("./windows-checked-stop");
  let result: WindowsCheckedStopResult;
  try {
    result = await (partA.run ?? stop.runWindowsServiceStopPartA)({
      authorize: () => partA.recheck(),
      admission: {
        ...stop.windowsStopAdmission({
          orphanDiscovery: false, partB: false, deadlineAt: performance.now() + resolveStopDeadlineMs(null),
        }),
        schedulerRestart: true,
      },
    });
  } catch (error) {
    if (!(error instanceof WindowsCheckedStopRefusedError)) throw error;
    // A refusal never falls back to a record-less stop, even before the first mutation.
    const refusal = error.cause instanceof Error ? error.cause : error;
    throw error.partial.changed ? afterServiceChange(refusal) : refusal;
  }
  const record = stop.windowsPartARecord(result);
  if (!record && result.changed) {
    throw afterServiceChange(new Error(`The Windows service stop changed this home's scheduler task or wrappers but could not prove it stopped (${result.outcome}${result.reason ? `, ${result.reason}` : ""}); this proxy was not sent a stop.`));
  }
  return { record, changed: result.changed };
}

/**
 * Stop a home-verified proxy for `ocx service restart` (#8416).
 *
 * A restart keeps its Task Scheduler task registered, so a bare POST /api/stop is answered with
 * 409 respawnable_service: the proxy cannot verify, after it has exited, that no wrapper brings it
 * back. The restart does verify that window itself (proxyStillLiveAfterStop), which is the contract
 * a pending-teardown receipt carries for `ocx stop` (#3008). With a valid receipt for its own port
 * named in the request, the route skips that refusal, defers its shared teardown, and the proxy
 * exits keeping client routing for the replacement, as a service-managed crash and respawn does.
 *
 * The request carries this home's admin token, so it goes only to the endpoint this home's runtime
 * record names for `pid`, and only after that listener proves possession of the record's
 * attestation secret for a fresh challenge. A process that merely claims the pid in an unattested
 * /healthz is never sent the token or stopped. Without a record or a proof, nothing is claimed or
 * sent and the stop refuses; the caller then keeps whatever supervises that process.
 *
 * The receipt is written before the request and is an obligation: client routing still points at
 * the stopped proxy's endpoint. Only a refusal proves nothing was deferred, so only a refusal
 * releases it here (and is never forced; stopProxy throws it). Every other outcome, an accepted
 * stop, an unanswered request that fell back to the kill ladder, or a failure on the way, hands
 * the receipt to `hold`. The caller releases it once a replacement serves that endpoint; until
 * then, a restart that fails or dies leaves it for the next `ocx stop` to finish.
 */
export async function stopProxyForServiceRestart(
  pid: number,
  hold: (receipt: HeldRestartReceipt) => void,
  deps: RestartProxyStopDeps = {},
): Promise<boolean> {
  const runtime = (deps.readRuntime ?? readRuntimePort)(pid);
  if (!runtime?.port) {
    throw new Error(`No runtime record of this home names proxy ${pid}, so its endpoint could not be proven; it was not stopped.`);
  }
  // The host the stop request will use (gracefulStopHost), so the proof is made against the very
  // destination the admin token is then sent to, not a name that could resolve elsewhere.
  const endpoint = { hostname: gracefulStopHost(runtime.hostname), port: runtime.port };
  const proven = await (deps.prove ?? (async (target: number, at: RestartStopEndpoint) =>
    await proveLiveProxyOwnedByHome({ pid: target, port: at.port, hostname: at.hostname, probeHostname: at.hostname, source: "runtime" }, SERVICE_STOP_LIVENESS) === "proven"))(pid, endpoint);
  if (!proven) {
    throw new Error(`Proxy ${pid} could not prove it serves this home's endpoint ${endpoint.hostname}:${endpoint.port}; this home's admin token was not sent to it and it was not stopped.`);
  }
  const partA = deps.windowsPartA ? await restartPartA(deps.windowsPartA) : { record: null, changed: false };
  let nonce: string;
  try {
    deps.windowsPartA?.recheck();
    nonce = (deps.claim ?? ((target, record) => claimPendingTeardown(target, "exact", process.pid, undefined, record).nonce))(endpoint, partA.record);
  } catch (error) {
    throw partA.changed ? afterServiceChange(error) : error;
  }
  try {
    const verify = deps.verify ?? verifyPidIdentity;
    const stopped = await (deps.stop ?? stopProxy)(pid, {
      deferSharedTeardownNonce: nonce, runtimeEndpoint: endpoint, runtimeEndpointOnly: true,
      // The kill fallback only after the graceful request went unanswered, and only while pid is
      // still the ocx start process this restart verified.
      mayTerminate: () => verify(pid) === pid,
    });
    hold({ nonce, pid, endpoint });
    return stopped;
  } catch (error) {
    if (error instanceof ProxyOwnershipRefusedError) (deps.clear ?? clearPendingTeardown)(nonce);
    else hold({ nonce, pid, endpoint });
    throw partA.changed ? afterServiceChange(error) : error;
  }
}
