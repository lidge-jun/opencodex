import type { ServiceChildOwnershipDecision } from "../service/service-child-ownership";
import { getPidPath, getRuntimePortPath, removePidIfValueIs } from "../config/process-state";
import { observeProxyLiveness, START_OWNERSHIP_LIVENESS, type LiveProxy, type ProxyLivenessUnknownReason } from "../server/proxy-liveness";
import { hasLiveStartupJournalOwner, markCrossHomeSibling, reconcileStartupJournal } from "./cross-home-owner";

const REFUSAL_DETAIL = {
  "endpoint-unverified": "A listener on the proxy's port did not answer clearly; startup can proceed once it answers as OpenCodex or the port is free.",
  "address-unavailable": "The address the proxy is configured for, or last used, is not on this computer; startup can proceed once it is.",
  "pid-probe-failed": "The PID in the runtime record belongs to a process this user cannot inspect.",
  "pid-identity-unverified": "The PID in the runtime record is running and could not be shown to be another program.",
  "probe-budget-exhausted": "The ownership checks ran out of time.",
} satisfies Record<ProxyLivenessUnknownReason, string>;

/**
 * One line, because the service log is read line by line (src/service/health.ts). A PID that cannot be
 * shown to be foreign does not change by itself, so those reasons name the files to remove (#9230).
 */
export function startupOwnershipRefusal(reason?: ProxyLivenessUnknownReason): string {
  const refused = "Proxy ownership is unverified; startup refused. PID record and recovery journal were preserved.";
  if (!reason) return `${refused} Retry when the owner can be verified.`;
  const removeRecords = `If no OpenCodex proxy is running for this home, delete ${getRuntimePortPath()} and ${getPidPath()}, then start again.`;
  const recovery = reason === "pid-probe-failed" || reason === "pid-identity-unverified" ? removeRecords
    : reason === "address-unavailable" ? `If the address will not return, change \`hostname\` in the configuration. ${removeRecords}`
    : "Retry when the owner can be verified.";
  return `${refused} ${REFUSAL_DETAIL[reason]} ${recovery} (Check: ${reason})`;
}

/** Called only under the ownership lease; a negative early probe grants no mutation authority. */
export async function recoverStartJournalAfterOwnerRecheck(
  owner: { live: LiveProxy | null; pidSnapshot: number | null },
  sibling = false,
): Promise<boolean> {
  let reason: ProxyLivenessUnknownReason | undefined;
  const observation = await observeProxyLiveness(START_OWNERSHIP_LIVENESS, value => { reason = value; });
  owner.live = observation.live;
  if (owner.live) return sibling;
  if (observation.kind !== "absent") {
    throw new Error(startupOwnershipRefusal(reason));
  }
  if (!sibling) sibling = await markCrossHomeSibling();
  if (!sibling && observation.loopbackBindProven && hasLiveStartupJournalOwner()) {
    throw new Error("Proxy ownership is unverified; startup refused. A live process still owns the recovery journal.");
  }
  removePidIfValueIs(owner.pidSnapshot);
  if (!sibling) reconcileStartupJournal();
  return sibling;
}

/** Hold ownership stable through the final liveness check and shared-state recovery. */
export async function recoverStartStateUnderOwnershipLease(deps: {
  supervised: boolean;
  acquireLease: () => { release(): void };
  decide: () => ServiceChildOwnershipDecision;
  stayOut: (refusal: string) => never;
  recover: () => Promise<boolean>;
}): Promise<boolean> {
  const lease = deps.acquireLease();
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    lease.release();
  };
  try {
    const decision = deps.supervised ? deps.decide() : { kind: "proceed" as const };
    if (decision.kind === "stay-out") {
      // stayOut exits the process, so a finally block would never release the lease.
      release();
      deps.stayOut(decision.refusal);
    }
    return await deps.recover();
  } finally {
    release();
  }
}
