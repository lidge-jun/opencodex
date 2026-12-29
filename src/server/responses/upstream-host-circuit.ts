import { formatErrorResponse } from "../../bridge";
import { acquireUpstreamHostAdmission, disableUpstreamHostCircuitForKey, normalizeUpstreamHostCircuitThreshold, recordUpstreamHostFailure, releaseUpstreamHostAdmission, resetUpstreamHostHealth, upstreamHostHealthKey, type UpstreamHostAdmissionLease } from "../../codex/upstream-host-health";
import { transportErrorCode } from "../../lib/upstream-reachability";
import { upstreamHostCircuitOpenResponse } from "./core-codex-account";
import { safeOriginLabel } from "./fetch-helpers";

interface UpstreamHostCircuitState { lease: UpstreamHostAdmissionLease | null; }

export interface UpstreamHostCircuitGuard {
  readonly enabled: boolean; readonly hostKey: string | null;
  updateUrl(url: string): void; admit(onBlocked?: () => void): Response | null;
  settle(): void; recordFailure(outcome: string, err: unknown): void; release(): void;
}

export function createUpstreamHostCircuitGuard(args: {
  providerName: string; url: string; forwardAuth: boolean; threshold: number | undefined; state: UpstreamHostCircuitState;
}): UpstreamHostCircuitGuard {
  let actualHostKey = upstreamHostHealthKey(args.providerName, safeOriginLabel(args.url));
  const hostKey = args.forwardAuth ? actualHostKey : null;
  const enabled = hostKey !== null && normalizeUpstreamHostCircuitThreshold(args.threshold) > 0;
  if (hostKey !== null && !enabled) disableUpstreamHostCircuitForKey(actualHostKey);
  return {
    enabled, hostKey,
    updateUrl(url: string): void { actualHostKey = upstreamHostHealthKey(args.providerName, safeOriginLabel(url)); },
    admit(onBlocked?: () => void): Response | null {
      if (args.state.lease && args.state.lease.key !== hostKey) { onBlocked?.(); return formatErrorResponse(502, "upstream_error", "Provider host changed after circuit admission"); }
      if (!args.state.lease && enabled) {
        const admission = acquireUpstreamHostAdmission(hostKey!, args.threshold);
        if (admission.kind === "blocked") { onBlocked?.(); return upstreamHostCircuitOpenResponse(admission.retryAfterSeconds); }
        args.state.lease = admission.lease;
      }
      return null;
    },
    settle(): void {
      if (enabled) resetUpstreamHostHealth(actualHostKey, args.state.lease);
      else resetUpstreamHostHealth(actualHostKey);
      args.state.lease = null;
    },
    recordFailure(outcome: string, err: unknown): void {
      if (outcome === "connect_neutral") {
        if (enabled) recordUpstreamHostFailure(actualHostKey, { code: transportErrorCode(err), threshold: args.threshold, lease: args.state.lease });
        else recordUpstreamHostFailure(actualHostKey, { code: transportErrorCode(err) });
      } else {
        releaseUpstreamHostAdmission(args.state.lease);
      }
      args.state.lease = null;
    },
    release(): void { releaseUpstreamHostAdmission(args.state.lease); args.state.lease = null; },
  };
}
