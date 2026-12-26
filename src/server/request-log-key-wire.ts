/**
 * Per-attempt wire usage owned by an API-key send.
 *
 * request-log.ts records the owner and the pre-send baseline. Response metadata
 * applies the wire snapshot. Keeping both here avoids a cycle through request-log.ts.
 */
import type { OcxUsage } from "../types";
import type { PersistedUsageAttempt } from "../usage/log";
import { aggregateAttemptUsage } from "./request-log-attempt-usage";
import { sealedCredentialRefusals } from "./request-log-attempt-recovery";
import type { RequestLogContext } from "./request-log";

const keyUsageOwners = new WeakSet<PersistedUsageAttempt>();
const keyWireUsageBaselines = new WeakMap<PersistedUsageAttempt, OcxUsage | undefined>();

function cloneKeyUsage(usage: OcxUsage | undefined): OcxUsage | undefined {
  return usage ? { ...usage } : undefined;
}

export function markKeyUsageOwner(attempt: PersistedUsageAttempt): void {
  keyUsageOwners.add(attempt);
}

export function ownsKeyWireUsage(attempt: PersistedUsageAttempt): boolean {
  return keyUsageOwners.has(attempt);
}

export function rememberKeyWireBaseline(attempt: PersistedUsageAttempt): void {
  if (!keyUsageOwners.has(attempt)) return;
  keyWireUsageBaselines.set(attempt, cloneKeyUsage(attempt.usage));
}

/** Replace this physical send's wire snapshot against the pre-send baseline; repeats do not sum. */
export function recordKeyWireAttemptUsage(logCtx: RequestLogContext, usage: OcxUsage | undefined): boolean {
  if (!usage) return false;
  const attempt = logCtx.activeAttempt;
  if (!attempt || sealedCredentialRefusals.has(attempt) || !keyUsageOwners.has(attempt) || !keyWireUsageBaselines.has(attempt)) return false;
  const baseline = keyWireUsageBaselines.get(attempt);
  const current = { ...usage };
  attempt.usage = baseline
    ? aggregateAttemptUsage([
      { ...attempt, usage: baseline, usageStatus: baseline.estimated ? "estimated" : "reported" },
      { ...attempt, usage: current, usageStatus: current.estimated ? "estimated" : "reported" },
    ]).usage
    : current;
  logCtx.usage = attempt.usage;
  return true;
}
