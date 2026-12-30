import { randomUUID } from "node:crypto";
import { isCodexAccountGenerationLive, isForcedCodexRefreshRunning, type CodexRefreshProvenance } from "./account-store";
import { QUOTA_RECOVERY_LEASE_MS } from "./quota-recovery-timing";

// A bare 401 from `backend-api/wham/usage` is what a stale-but-refreshable bearer produces after a
// plan change, so quarantining on it tells the operator to re-authenticate an account that was fine.

/** Kept through a claim and a backoff: the last refresh of this lineage returned the token it was sent for. */
interface SameToken { sameToken?: true }
export type RecoveryRecord = SameToken & (
  /** `accepted`: an ordinary usage read succeeded with the token while its refresh was running. */
  | { state: "claimed"; lineage: number; claimId: string; expiresAt: number; accepted?: true }
  /**
   * `terminal` marks a lineage whose refresh proved the grant is dead. It is spent AND the
   * account must keep reporting needs-reauth: without it, the next bare 401 finds the
   * budget used, reports transient, and a dead credential looks healthy.
   */
  | { state: "spent"; lineage: number; terminal?: true }
  | { state: "backoff"; lineage: number; nextAttemptAt: number }
);

export type ClaimResult =
  | { granted: true; claimId: string }
  | { granted: false; reason: "spent" | "in-flight" | "backoff" };

const records = new Map<string, RecoveryRecord>();

function leaseExpired(accountId: string, record: RecoveryRecord, now: number): boolean {
  return record.state === "claimed" && record.expiresAt <= now && !isForcedCodexRefreshRunning(accountId);
}

/**
 * Claim the one refresh this lineage is entitled to.
 *
 * A live claim blocks EVERY lineage for the account, not just its own. The refresh it
 * fences commits `G -> G+1` before the claimant can settle, so during that window a
 * `G+1` claim would otherwise be granted and the late settlement would land on nothing.
 */
export function claimQuotaRecovery(
  accountId: string,
  lineage: number,
  now: number = Date.now(),
  roundCounts = false,
): ClaimResult {
  const existing = records.get(accountId);
  const sameToken = existing?.lineage === lineage && existing.sameToken === true;
  if (existing && !leaseExpired(accountId, existing, now)) {
    if (existing.state === "claimed") return { granted: false, reason: "in-flight" };
    if (existing.state === "spent") {
      // Only this lineage is fenced. A different one is a new grant with its own budget.
      if (existing.lineage === lineage && !(sameToken && roundCounts && !existing.terminal)) return { granted: false, reason: "spent" };
    } else if (existing.lineage === lineage && existing.nextAttemptAt > now) {
      return { granted: false, reason: "backoff" };
    }
  }
  if (sameToken && !roundCounts) return { granted: false, reason: "spent" };
  const claimId = randomUUID();
  records.set(accountId, { state: "claimed", lineage, claimId, expiresAt: now + QUOTA_RECOVERY_LEASE_MS, ...(sameToken ? { sameToken } : {}) });
  return { granted: true, claimId };
}

function heldClaim(accountId: string, claimId: string): Extract<RecoveryRecord, { state: "claimed" }> | null {
  const existing = records.get(accountId);
  if (!existing || existing.state !== "claimed" || existing.claimId !== claimId) return null;
  return existing;
}

export function settleQuotaRecovery(
  accountId: string,
  claimId: string,
  outcome: { provenance: CodexRefreshProvenance; generation: number; rotated?: boolean },
): void {
  const held = heldClaim(accountId, claimId);
  if (!held) return; // superseded or already settled: never disturb a newer claimant
  if (outcome.provenance === "external-replacement") records.set(accountId, { state: "spent", lineage: held.lineage });
  else if (held.accepted && outcome.rotated === false) records.delete(accountId);
  else records.set(accountId, spentBy(outcome.generation, outcome.rotated));
}

/** Fence a same-grant alias that adopted the credential produced by another account's refresh. */
export function fencePropagatedQuotaRecovery(accountId: string, lineage: number, rotated?: boolean): void {
  records.set(accountId, spentBy(lineage, rotated));
}

const spentBy = (lineage: number, rotated: boolean | undefined): RecoveryRecord =>
  ({ state: "spent", lineage, ...(rotated === false ? { sameToken: true } : {}) });

export function reopenQuotaRecovery(accountId: string, lineage: number): void {
  const existing = records.get(accountId);
  if (existing?.lineage !== lineage) return;
  if (existing.state === "spent") {
    if (!existing.terminal) records.delete(accountId);
    return;
  }
  const { sameToken: _refuted, ...rest } = existing;
  records.set(accountId, rest.state === "claimed" ? { ...rest, accepted: true } : rest);
}

/**
 * Record a refresh that failed with proof the grant itself is dead.
 *
 * Distinct from {@link releaseQuotaRecovery}: a revoked or expired grant will not become
 * valid on the next poll, so backing off would let a later 401 report the account healthy
 * while it is not. The lineage is fenced durably and the caller quarantines.
 */
export function settleQuotaRecoveryTerminal(accountId: string, claimId: string): void {
  const held = heldClaim(accountId, claimId);
  if (!held) return;
  records.set(accountId, { state: "spent", lineage: held.lineage, terminal: true });
}

/** Did this lineage's one refresh prove the grant dead? */
export function quotaRecoveryTerminalFor(accountId: string, lineage: number): boolean {
  const record = records.get(accountId);
  return record?.state === "spent" && record.lineage === lineage && record.terminal === true;
}

export function releaseQuotaRecovery(
  accountId: string,
  claimId: string,
  backoffMs: number,
  now: number = Date.now(),
): void {
  const held = heldClaim(accountId, claimId);
  if (!held) return;
  records.set(accountId, { state: "backoff", lineage: held.lineage, nextAttemptAt: now + backoffMs, ...(held.sameToken ? { sameToken: true } : {}) });
}

/**
 * Drop records for accounts that no longer exist, and fences whose credential has moved.
 *
 * A live claim is exempt. Its refresh commits the generation forward, so "the fenced
 * generation is no longer stored" is the EXPECTED state mid-flight, and removing it there
 * would let a second claim in before the first settles.
 */
export function reconcileQuotaRecovery(liveAccountIds: ReadonlySet<string>, now: number = Date.now()): number {
  let removed = 0;
  for (const [accountId, record] of [...records]) {
    if (!liveAccountIds.has(accountId)) {
      records.delete(accountId);
      removed += 1;
      continue;
    }
    if (record.state === "claimed" && !leaseExpired(accountId, record, now)) continue;
    if (!isCodexAccountGenerationLive(accountId, record.lineage)) {
      records.delete(accountId);
      removed += 1;
    }
  }
  return removed;
}

/** Drop expired backoff windows and abandoned leases. */
export function sweepExpiredQuotaRecovery(now: number = Date.now()): number {
  let removed = 0;
  for (const [accountId, record] of [...records]) {
    // A spent record is durable: expiring it would grant the same lineage another refresh.
    if (record.state === "spent") continue;
    const stale = record.state === "backoff" ? record.nextAttemptAt <= now : leaseExpired(accountId, record, now);
    if (stale) {
      if (record.sameToken) records.set(accountId, spentBy(record.lineage, false));
      else records.delete(accountId);
      removed += 1;
    }
  }
  return removed;
}

export function quotaRecoveryRecordForTests(accountId: string): RecoveryRecord | undefined {
  return records.get(accountId);
}

export function resetQuotaRecoveryForTests(): void {
  records.clear();
}
