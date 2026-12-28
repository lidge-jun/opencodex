import { randomUUID } from "node:crypto";
import { isCodexAccountGenerationLive, isForcedCodexRefreshRunning, type CodexRefreshProvenance } from "./account-store";
import { QUOTA_RECOVERY_LEASE_MS } from "./quota-recovery-timing";

/**
 * One refresh-and-replay per credential lineage, for a WHAM 401 (#3019).
 *
 * A bare 401 from `backend-api/wham/usage` is what a stale-but-refreshable bearer produces
 * after a plan change, so quarantining on it tells the operator to re-authenticate an
 * account that was fine. The fix is to refresh and replay once — and `once` is the whole
 * problem, because an unbounded retry against an upstream 401 is a self-inflicted
 * credential-stuffing loop.
 *
 * ## Why a claim id rather than the lineage
 *
 * Keying the budget on the lineage cannot separate an old claimant from a later retry on
 * the same lineage: claim L, a transient failure releases L, another poll claims L, and
 * the first caller's late settlement spends the second caller's claim. The claim id makes
 * every mutation a compare-and-set on `(accountId, lineage, claimId)`, so a stale
 * completion is a no-op instead of somebody else's budget.
 *
 * ## Why `spent` never expires and `claimed` does
 *
 * Expiring a spent record would hand the same lineage another refresh, which is exactly
 * the property this module exists to hold. But a caller can be cancelled or die between
 * claim and settle, so `claimed` carries a bounded lease: an expired lease is reclaimable,
 * and is never promoted to `spent` because the refresh may not have happened.
 *
 * A claim whose forced refresh is still running is not abandoned, whatever its age. A commit can
 * wait on a busy config lock past the lease, and a claim released then would let the new
 * generation be refreshed again before this one settles.
 *
 * ## When a spent lineage may refresh again
 *
 * - The refresh returned the rejected token. The account store counts such rounds for every caller and
 *   ends the login after the second, so `sameToken` admits a later 401 as long as a round counts. Once a
 *   model request has cleared the count, the token works there and another refresh would not change what
 *   the usage endpoint says: the lineage stays spent.
 * - The usage endpoint itself has accepted the token since ({@link reopenQuotaRecovery}).
 */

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
  /** Whether a round of the account's token counts now. */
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

/**
 * Record the outcome of a claimed refresh.
 *
 * Which lineage gets fenced depends on the outcome, and getting this backwards is how a
 * fresh credential loses the recovery it is entitled to:
 *
 * - `self-refresh` and `joined-lineage` are this lineage's own attempt, so the RETURNED
 *   generation is spent. The returned one, never the rejected one: a successful token
 *   response can rotate only the refresh grant, leaving the access token byte-identical,
 *   and the credential has already moved by then.
 * - `external-replacement` means somebody else's credential is now stored. The claimed
 *   OLD lineage is spent — this caller did use its attempt — and the returned generation
 *   is left untouched so it can claim on its own next 401.
 */
export function settleQuotaRecovery(
  accountId: string,
  claimId: string,
  outcome: { provenance: CodexRefreshProvenance; generation: number; rotated?: boolean },
): void {
  const held = heldClaim(accountId, claimId);
  if (!held) return; // superseded or already settled: never disturb a newer claimant
  if (outcome.provenance === "external-replacement") records.set(accountId, { state: "spent", lineage: held.lineage });
  // The token is the accepted one still, so its next 401 is news.
  else if (held.accepted && outcome.rotated === false) records.delete(accountId);
  else records.set(accountId, spentBy(outcome.generation, outcome.rotated));
}

/**
 * Fence a same-grant alias that adopted the credential produced by another account's refresh.
 *
 * Propagation advances the alias without making it a separate credential lineage. Leaving its
 * committed generation unspent would let a later quota poll rotate the same refresh grant again.
 * This deliberately supersedes an old live claim for the alias: that claim targets the
 * pre-propagation generation, and its eventual settlement must not erase this newer fence.
 */
export function fencePropagatedQuotaRecovery(accountId: string, lineage: number, rotated?: boolean): void {
  records.set(accountId, spentBy(lineage, rotated));
}

const spentBy = (lineage: number, rotated: boolean | undefined): RecoveryRecord =>
  ({ state: "spent", lineage, ...(rotated === false ? { sameToken: true } : {}) });

/**
 * The usage endpoint accepted this lineage's token on an ordinary read, so its next 401 is news. The replay
 * right after a refresh does not count: an endpoint that refuses every first read would refresh on each poll.
 */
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

/**
 * Release a claim whose refresh failed without proving anything about the credential.
 *
 * Into BACKOFF, not into eligibility: a failed quota request does not refresh the quota
 * timestamp, so successive dashboard and background polls would each issue another token
 * refresh — the loop, reopened from the other side.
 */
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
