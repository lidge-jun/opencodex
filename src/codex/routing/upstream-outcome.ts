/**
 * Record one Codex upstream outcome against account health and thread pins.
 *
 * Account selection stays in `src/codex/routing.ts`. This file owns what a
 * completed or failed upstream exchange does to cooldown, soft-avoid, and
 * an affinity hold that has already been spent.
 */
import { isCodexAccountGenerationLive } from "../account-store";
import { noteCodexBearerAccepted, noteCodexBearerRejected, rejectionStandsFor, verdictStandsFor } from "../refresh-grant-state";
import { markAccountNeedsReauth } from "../account-runtime-state";
import { POOL_KEY_CODEX, notePoolRotationFailure } from "../pool-rotation";
import { isRetiredCodexSparkModel } from "../quota";
import type { OcxConfig } from "../../types";
import { captureConfigGeneration } from "../../lib/state-store-sweeper";
import { recordUpstreamHostFailure } from "../upstream-host-health";
import { noteCodexFailureWindowOutcome, settleCodexSuccessStreak } from "./failure-window";
import {
  classifyCodexUpstreamOutcome,
  computeQuotaCooldown,
  quotaAvoidUntilFor,
  CODEX_FAILURE_WINDOW_MS,
  CODEX_TRANSIENT_SOFT_AVOID_ESCALATION_MS,
  type CodexUpstreamOutcome,
  type CodexUpstreamOutcomeMeta,
} from "./cooldown-math";
import {
  carriesQuotaRefusal,
  codexPoolKeyForScope,
  codexQuotaScopeForModel,
  deleteAccountHealth,
  deleteAllScopedHealth,
  deleteScopedHealth,
  dropSpentCredentialFailure,
  getAccountHealth,
  getCodexAccountCooldownUntil,
  getCodexAccountSoftAvoidUntil,
  isHealthAccountAdmissible,
  isIndependentCodexQuotaScope,
  preservedCooldownFields,
  scopedHealthFor,
  setAccountHealth,
  setScopedHealth,
} from "./health-store";
import { ownsProbeLease, probeMayClearCooldown, withProbeLeaseReleased } from "./probe-lease";
import { isTransientHoldExpired, settleTransientProbeForOutcome } from "./transient-hold-dispatch";
import {
  clearThreadAccountMapForAccount,
  deleteThreadAffinitiesForAccount,
  getThreadAffinityScopes,
} from "./thread-affinity";
import { applyFailureFailover, pickAlternateCodexAccount } from "./selection";
import {
  consumeManualPreference, currentManualSelectionRevision, getEffectiveActiveCodexAccountId, promoteActiveCodexAccount,
} from "./active-account";

/**
 * Is every pin this thread holds on the failing account past its hold window?
 *
 * A thread that has never detoured has no hold to spend, so it answers false: the resolve path
 * has not yet had the chance to route around the failure, and deleting the pin here would take
 * that chance away.
 */
function isTransientHoldSpentForAccount(threadId: string, accountId: string, now: number): boolean {
  const affinities = getThreadAffinityScopes(threadId);
  if (!affinities) return false;
  let matched = false;
  for (const entry of affinities.values()) {
    if (entry.accountId !== accountId) continue;
    matched = true;
    if (!isTransientHoldExpired(entry, now)) return false;
  }
  return matched;
}

export function recordCodexUpstreamOutcome(
  config: OcxConfig,
  accountId: string | null,
  outcome: CodexUpstreamOutcome,
  meta: CodexUpstreamOutcomeMeta = {},
): void {
  // Host-level evidence is account-independent (#914): a pre-connection
  // reachability failure is recorded in the (provider, host) ledger even when
  // there is no account to attribute, or the account's writer generation is
  // stale — the early returns below must not gate it.
  if (outcome === "connect_neutral" && meta.hostKey) {
    recordUpstreamHostFailure(meta.hostKey, { code: meta.lastFailureCode, now: meta.now ?? Date.now() });
  }
  if (!accountId) return;
  // Conclude the half-open recovery trial BEFORE the admissibility gate below (#4701): an
  // outcome that gate drops still ended this request, and a lease nobody hands back leaves the
  // next trial waiting out its deadline. The settle carries its own fences, so this is safe here.
  settleTransientProbeForOutcome(accountId, meta, classifyCodexUpstreamOutcome(outcome, meta.denial));
  const writerGeneration = meta.writerGeneration ?? captureConfigGeneration();
  if (!isHealthAccountAdmissible(accountId, writerGeneration)) return;
  const now = meta.now ?? Date.now();
  const outcomeClass = classifyCodexUpstreamOutcome(outcome, meta.denial);
  // Reject retired quota evidence before stale-credential cleanup or any shared mutation.
  if (outcomeClass === "quota" && isRetiredCodexSparkModel(meta.modelId)
      && computeQuotaCooldown(meta).source === "reset-derived") return;
  const quotaScope = codexQuotaScopeForModel(meta.modelId);
  /*
   * Spend a stale credential failure BEFORE any branch reads health (#2892 gap 4 review).
   *
   * Reader-side spending alone is not enough: the transient and workspace branches derive their new
   * entry from the current one, so a spent G1 401 would donate its `consecutiveFailures` to G2's
   * first genuine 503 and drop the tag while doing it. The account then reaches the failover
   * threshold one failure early, and no later read can tell. Clearing it here means every branch
   * starts from evidence that still describes a live credential.
   */
  dropSpentCredentialFailure(accountId);
  // Every stored-account caller names the credential it sent, under one of these two fields.
  const credentialGeneration = meta.credentialGeneration ?? meta.failureWindowCredentialGeneration;
  if (outcomeClass === "success") {
    if (credentialGeneration !== undefined) noteCodexBearerAccepted(accountId, credentialGeneration);
    noteCodexFailureWindowOutcome(config, accountId, false, now, meta);
    // The operator's one-shot is spent by a dispatch that actually worked, and only by that.
    // A failed lookup leaves it unspent so the intent survives the failure.
    if (meta.manualSelectionRevision === undefined || meta.manualSelectionRevision === currentManualSelectionRevision()) {
      consumeManualPreference(accountId, codexPoolKeyForScope(quotaScope));
    }
    const scopedProbe = meta.probeQuotaScope
      ? scopedHealthFor(accountId, meta.probeQuotaScope)
      : undefined;
    if (scopedProbe && meta.probeQuotaScope) {
      if (scopedProbe.cooldownUntil && probeMayClearCooldown(scopedProbe, meta)) {
        deleteScopedHealth(accountId, meta.probeQuotaScope);
      } else if (ownsProbeLease(scopedProbe, meta)) {
        setScopedHealth(accountId, meta.probeQuotaScope, withProbeLeaseReleased(scopedProbe, now));
      }
    }
    // A served request is what ends the refusal marker the quota branch left on this lane.
    // The probe contract above owns the scoped COOLDOWN; this owns only the field
    // {@link hasUnrecoveredCodexQuotaRefusal} reads, which would otherwise keep threads away
    // from an account that is demonstrably serving them again. The account-wide marker needs
    // no equivalent: every recovery write below runs it through preservedCooldownFields.
    const refusedScope = quotaScope ? scopedHealthFor(accountId, quotaScope) : undefined;
    if (quotaScope && refusedScope && carriesQuotaRefusal(refusedScope)) {
      const {
        lastFailureStatus: _refusal, lastFailureAt: _refusedAt, quotaAvoidUntil: _avoid, ...retained
      } = refusedScope;
      // A live cooldown and its probe bookkeeping survive; an entry that held nothing else goes.
      if (Object.keys(retained).length > 1) setScopedHealth(accountId, quotaScope, retained);
      else deleteScopedHealth(accountId, quotaScope);
    }
    const current = getAccountHealth(accountId);
    const cooldownUntil = getCodexAccountCooldownUntil(accountId, now);
    // A leased probe that is still on its own cooldown generation proves the
    // account recovered: clear the hard cooldown outright (#433).
    if (cooldownUntil && probeMayClearCooldown(current, meta)) {
      deleteAccountHealth(accountId);
      return;
    }
    // Owning probe on a stale generation: the lease is done, but a newer 429
    // replaced the cooldown in the meantime, so only give the lease back.
    // Non-owners keep every hard-cooldown field, including someone else's live lease.
    const base = ownsProbeLease(current, meta) ? withProbeLeaseReleased(current!, now) : current;
    const preserved = preservedCooldownFields(base);
    settleCodexSuccessStreak(config, accountId, current, base, preserved, cooldownUntil);
    return;
  }
  if (outcomeClass === "caller") {
    // A 4xx does not change account health, but it does conclude an in-flight
    // probe — otherwise the lease would never be handed back.
    const current = getAccountHealth(accountId);
    const scopedProbe = meta.probeQuotaScope
      ? scopedHealthFor(accountId, meta.probeQuotaScope)
      : undefined;
    if (scopedProbe && meta.probeQuotaScope && ownsProbeLease(scopedProbe, meta)) {
      setScopedHealth(accountId, meta.probeQuotaScope, withProbeLeaseReleased(scopedProbe, now));
    }
    if (ownsProbeLease(current, meta)) {
      setAccountHealth(accountId, withProbeLeaseReleased(current!, now));
    }
    return;
  }

  if (outcomeClass === "neutral") {
    // A proven pre-connection reachability failure (DNS / TCP refusal) or a
    // relayed 3xx is host-level, not account evidence: rotation cannot repair
    // it and must not happen (#914). Conclude any owned probe lease, record the
    // failure under the (provider, host) ledger when one is named, and leave
    // account health, thread affinity, and the active account untouched.
    const current = getAccountHealth(accountId);
    const scopedProbe = meta.probeQuotaScope
      ? scopedHealthFor(accountId, meta.probeQuotaScope)
      : undefined;
    if (scopedProbe && meta.probeQuotaScope && ownsProbeLease(scopedProbe, meta)) {
      setScopedHealth(accountId, meta.probeQuotaScope, withProbeLeaseReleased(scopedProbe, now));
    }
    if (ownsProbeLease(current, meta)) {
      setAccountHealth(accountId, withProbeLeaseReleased(current!, now));
    }
    return;
  }

  const lastFailureStatus = typeof outcome === "number" ? outcome : 0;
  if (outcomeClass === "workspace") {
    // The credential is valid; this account just cannot reach this workspace (#1789).
    // Record the failure so routing stops preferring it, but do not mark it for
    // reauthentication and do not sweep its thread affinities: telling the user to
    // re-login is wrong advice that cannot fix a workspace grant.
    setAccountHealth(accountId, {
      consecutiveFailures: (getAccountHealth(accountId)?.consecutiveFailures ?? 0) + 1,
      lastFailureStatus,
      lastFailureAt: now,
    });
    return;
  }
  if (outcomeClass === "credential") {
    const rejection = outcome === 401 ? meta.rejection : undefined;
    if (rejection && !rejectionStandsFor(accountId, rejection)) return;
    if (meta.refusal && !verdictStandsFor(accountId, meta.refusal)) return;
    // The mark below ends with this process, and an account whose grant was rotated meanwhile gets none.
    // That upstream rejected the token must survive both, so it goes to the store first.
    if (outcome === 401 && credentialGeneration !== undefined) noteCodexBearerRejected(accountId, credentialGeneration, rejection);
    // 401/403 quarantines the account for reauth. That supersedes quota state
    // entirely: a cooldown (and any probe lease) on an unusable account is moot.
    // Unless the rejected credential is already gone: a stale 401 racing a
    // replacement would otherwise take the fresh credential out of rotation and
    // sweep affinities that belong to it (#2887).
    if (
      credentialGeneration !== undefined
      && !isCodexAccountGenerationLive(accountId, credentialGeneration)
    ) {
      return;
    }
    /*
     * The pre-check above closes the same-process race, but not a cross-process one (#2892 gap 4).
     * `isCodexAccountGenerationLive` is an unlocked read while credential writers coordinate under
     * the mutation lock, and OS preemption needs no `await` — so another process can replace the
     * credential after this check, or at any point after this whole function returns. No re-read here
     * can close that: a replacement is always free to land one instruction later.
     *
     * Taking the credential lock is not an option either: it runs with `busy_timeout=0`, so acquiring
     * it per outcome would turn ordinary contention into thrown request-path errors.
     *
     * So the evidence is TAGGED with the credential it describes and judged when it is READ. The
     * health entry carries `credentialFailureGeneration` and the reauth map carries the same
     * generation; `dropSpentCredentialFailure` and `isAccountNeedsReauth` discard an entry whose
     * credential is gone. A later transient or quota write replaces the entry along with its tag, and
     * `preservedCooldownFields` drops the tag explicitly, so this provenance can never be spent
     * against a failure it did not describe.
     *
     * Affinity sweeping needs no tag: an affinity entry already carries a credential generation and
     * self-invalidates on the next check, and re-adding swept entries would be a worse bug.
     */
    setAccountHealth(accountId, {
      consecutiveFailures: 1,
      lastFailureStatus,
      lastFailureAt: now,
      // Provenance rides on the entry: only this failure can be spent when its credential dies.
      ...(credentialGeneration !== undefined
        ? { credentialFailureGeneration: credentialGeneration }
        : {}),
    });
    deleteAllScopedHealth(accountId);
    // The reauth flag carries the same provenance, so a replacement landing after this call cannot
    // inherit a quarantine that was never about it.
    markAccountNeedsReauth(accountId, writerGeneration, credentialGeneration, meta.refusal ?? rejection);
    clearThreadAccountMapForAccount(accountId, "quota_refusal");
    return;
  }

  if (outcomeClass === "quota") {
    const { until, source } = computeQuotaCooldown(meta);
    // A reset timestamp is an advisory quota-window announcement. When the
    // selected native model belongs to a confirmed independent group, preserve
    // it there so a different group (Reserve versus the shared native quota) can
    // still reach upstream. Explicit Retry-After/default 429s remain account-wide.
    if (source === "reset-derived" && quotaScope) {
      const prior = scopedHealthFor(accountId, quotaScope);
      const cooldownGeneration = (prior?.cooldownGeneration ?? 0) + 1;
      const ownsLease = meta.probeQuotaScope === quotaScope && ownsProbeLease(prior, meta);
      setScopedHealth(accountId, quotaScope, {
        consecutiveFailures: 0,
        lastFailureStatus,
        lastFailureAt: now,
        cooldownUntil: until,
        quotaAvoidUntil: quotaAvoidUntilFor(meta, now, until),
        cooldownSince: now,
        cooldownSource: source,
        cooldownGeneration,
        ...(ownsLease
          ? { lastProbeAt: now }
          : {
            ...(prior?.probeLeaseId !== undefined ? { probeLeaseId: prior.probeLeaseId } : {}),
            ...(prior?.probeLeaseGeneration !== undefined ? { probeLeaseGeneration: prior.probeLeaseGeneration } : {}),
            ...(prior?.lastProbeAt !== undefined ? { lastProbeAt: prior.lastProbeAt } : {}),
        }),
      });
      // The shared native scope is the existing account-wide native behavior:
      // threads must leave it and new requests should prefer an eligible account.
      // Reserve remains isolated so a same-account Terra/Luna combo fallback can run.
      if (quotaScope === "shared" && !meta.fixedAccount) {
        clearThreadAccountMapForAccount(accountId, "quota_refusal");
        notePoolRotationFailure(POOL_KEY_CODEX, accountId);
        if (getEffectiveActiveCodexAccountId(config) === accountId) {
          // Same-request 429 retry already picked via excludeAccountId — reuse it so
          // round-robin does not advance the ring a second time.
          const reused = meta.promoteAccountId && meta.promoteAccountId !== accountId
            ? meta.promoteAccountId
            : null;
          const fallback = reused ?? pickAlternateCodexAccount(config, accountId, now, quotaScope);
          if (fallback) promoteActiveCodexAccount(config, fallback);
        }
      }
      return;
    }

    // A scoped probe that received an account-wide throttle is no longer live.
    const scopedProbe = meta.probeQuotaScope
      ? scopedHealthFor(accountId, meta.probeQuotaScope)
      : undefined;
    if (scopedProbe && meta.probeQuotaScope && ownsProbeLease(scopedProbe, meta)) {
      setScopedHealth(accountId, meta.probeQuotaScope, withProbeLeaseReleased(scopedProbe, now));
    }
    const prior = getAccountHealth(accountId);
    // Every cooldown write bumps the generation so a probe issued against the
    // previous cooldown can no longer clear this one (#433).
    const cooldownGeneration = (prior?.cooldownGeneration ?? 0) + 1;
    // A failed probe concludes its lease; an unrelated 429 leaves the live probe alone.
    const ownsLease = ownsProbeLease(prior, meta);
    setAccountHealth(accountId, {
      consecutiveFailures: 0,
      lastFailureStatus,
      lastFailureAt: now,
      cooldownUntil: until,
      quotaAvoidUntil: quotaAvoidUntilFor(meta, now, until),
      cooldownSince: now,
      cooldownSource: source,
      cooldownGeneration,
      ...(ownsLease
        ? { lastProbeAt: now }
        : {
          ...(prior?.probeLeaseId !== undefined ? { probeLeaseId: prior.probeLeaseId } : {}),
          ...(prior?.probeLeaseGeneration !== undefined ? { probeLeaseGeneration: prior.probeLeaseGeneration } : {}),
          ...(prior?.lastProbeAt !== undefined ? { lastProbeAt: prior.lastProbeAt } : {}),
        }),
    });
    if (!meta.fixedAccount) {
      clearThreadAccountMapForAccount(accountId, "quota_refusal");
      // An independent native quota request may discover an account-wide throttle,
      // but it still must not advance the shared RR ring or active cursor. The next
      // shared request observes the cooldown and chooses its own fallback.
      if (!isIndependentCodexQuotaScope(quotaScope)) {
        notePoolRotationFailure(POOL_KEY_CODEX, accountId);
        const effectiveActive = getEffectiveActiveCodexAccountId(config);
        if (effectiveActive === accountId) {
          // Same-request 429 retry already picked via excludeAccountId — reuse it so
          // round-robin does not advance the ring a second time.
          const reused = meta.promoteAccountId && meta.promoteAccountId !== accountId
            ? meta.promoteAccountId
            : null;
          const fallback = reused ?? pickAlternateCodexAccount(config, accountId, now, quotaScope);
          if (fallback) promoteActiveCodexAccount(config, fallback);
        }
      }
    }
    return;
  }

  // transient (connect_error / timeout / 5xx)
  const current = getAccountHealth(accountId);
  const scopedProbe = meta.probeQuotaScope
    ? scopedHealthFor(accountId, meta.probeQuotaScope)
    : undefined;
  if (scopedProbe && meta.probeQuotaScope && ownsProbeLease(scopedProbe, meta)) {
    setScopedHealth(accountId, meta.probeQuotaScope, withProbeLeaseReleased(scopedProbe, now));
  }
  // A transient failure concludes an owning probe; an unrelated 5xx must not
  // consume someone else's live lease or drop hard-cooldown bookkeeping (#433).
  const transientBase = ownsProbeLease(current, meta) ? withProbeLeaseReleased(current!, now) : current;
  noteCodexFailureWindowOutcome(config, accountId, true, now, meta);
  const stale = current?.lastFailureAt ? now - current.lastFailureAt > CODEX_FAILURE_WINDOW_MS : false;
  const hardCooldownUntil = getCodexAccountCooldownUntil(accountId, now) ?? undefined;
  // Soft avoid + affinity clears are part of failover. When threshold is 0, leave
  // sticky sessions alone (same as shouldFailover / applyFailureFailover no-ops).
  const failoverThreshold = config.upstreamFailoverThreshold ?? 3;
  const consecutiveFailures = stale ? 1 : (current?.consecutiveFailures ?? 0) + 1;
  const failoverReady = failoverThreshold > 0 && consecutiveFailures >= failoverThreshold;
  const escalationMs = CODEX_TRANSIENT_SOFT_AVOID_ESCALATION_MS[
    Math.min(Math.max(consecutiveFailures - failoverThreshold, 0), CODEX_TRANSIENT_SOFT_AVOID_ESCALATION_MS.length - 1)
  ]!;
  const softAvoidUntil = failoverReady
    ? Math.max(
      getCodexAccountSoftAvoidUntil(accountId, now) ?? 0,
      now + escalationMs,
    )
    : undefined;
  setAccountHealth(accountId, {
    ...preservedCooldownFields(transientBase),
    consecutiveFailures,
    lastFailureStatus,
    lastFailureAt: now,
    ...(hardCooldownUntil ? { cooldownUntil: hardCooldownUntil } : {}),
    ...(softAvoidUntil !== undefined ? { softAvoidUntil } : {}),
  });
  // Drop this thread's pin immediately so the next continue can rebind without
  // waiting for the soft-avoid selectable check. Guard: only delete when the
  // thread is still pinned to the FAILING account — a late failure from account A
  // must not delete a newer healthy binding to account B (race: T→A, A fails,
  // T→B, late A failure must not delete B's mapping).
  // A transient streak no longer surrenders the conversation: the resolve path detours this
  // thread onto a remembered alternate and KEEPS the binding, so recovering costs nothing
  // (#4546). The pin is dropped only once the hold has outlived what a transient failure can
  // explain, the same bound the resolve path applies -- recorded here so a thread that simply
  // stops sending cannot leave a dead pin behind.
  if (
    !meta.fixedAccount
    && failoverReady
    && meta.threadId
    && isTransientHoldSpentForAccount(meta.threadId, accountId, now)
  ) {
    deleteThreadAffinitiesForAccount(meta.threadId, accountId);
  }
  // No account-wide clear for a transient streak. Every pinned thread reaches the same detour
  // on its own next request, and wiping the map would retire bindings for quota scopes the
  // failure never described -- a spent Terra window must not evict the same thread's Spark pin.
  if (
    !meta.fixedAccount
    && !isIndependentCodexQuotaScope(quotaScope)
    && getEffectiveActiveCodexAccountId(config) === accountId
  ) {
    applyFailureFailover(config, accountId, now, quotaScope);
  }
}
