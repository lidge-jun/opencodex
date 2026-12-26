import {
  preserveLongQuotaCandidates,
  preserveLongQuotaShortUsage,
} from "./preserve-long-quota";
import { getEffectiveCodexAutoSwitchThreshold } from "../account-auto-switch";
import { codexAccountUsesCreditsAfterLimit, isCodexAccountHeldForCredits, isCodexUsageLimitReached } from "../account-credit-use";
import { isCodexAccountPaused } from "../account-pause";
import { codexAccountPriorityFailbackEnabled, CODEX_PRIORITY_FAILBACK_REFRESH_MS, pinnedCodexAccountId } from "../account-priority";
import { codexSelectionPriorityLookup } from "../account-preservation";
import { isSelectableCodexPoolAccount } from "../account-id";
import { codexAccountUnusableReason, isCodexAccountUsable, type CodexAccountUsabilityOptions, type CodexPoolCandidateExclusion } from "../account-usability";
import { isCodexPoolRefreshCooling } from "../pool-refresh-backoff";
import {
  normalizeAccountPoolStickyLimit,
  normalizeCodexAccountPoolStrategy,
  notePoolRotationSuccess,
  peekRoundRobinAccount,
  pickRoundRobinAccount,
  selectPriorityTier,
} from "../pool-rotation";
import { CODEX_UNKNOWN_USAGE_SCORE, getAccountQuota, resetAtToMs } from "../quota";
import { CODEX_EXHAUSTED_USAGE_PERCENT, TERMINAL_SHORT_WINDOW_FRESHNESS_MS, isTerminalShortWindow, type StoredAccountQuota } from "../quota-types";
import { codexPlanKey, isThirtyDayOnlyCodexPlan } from "../plan";
import { MAIN_CODEX_ACCOUNT_ID, getMainAccountPlan } from "../main-account";
import { getMainQuotaCredentialGeneration, peekMainDecisionRow } from "../main-account-cache";
import { readCodexAccountRecord } from "../account-store";
import type { OcxConfig } from "../../types";
import { classifyCodexUpstreamOutcome, CODEX_FAILURE_WINDOW_MS, computeCodexUsageScore } from "./cooldown-math";
import { failureWindowSteersNewThreads } from "./failure-window";
import {
  codexPoolKeyForScope,
  dropSpentCredentialFailure,
  getAccountHealth,
  getCodexQuotaHealthSnapshot,
  hasUnrecoveredCodexQuotaRefusal,
  isCodexAccountSoftAvoided,
  isCodexQuotaAvoided,
  isIndependentCodexQuotaScope,
  type CodexQuotaScope,
} from "./health-store";
import { bindThreadAffinity, type CodexAffinityReason } from "./thread-affinity";
import { resetNearWeightOf } from "../../routing/machine-weighted-routing";
import { codexQuotaHasFreshUsage, codexQuotaUsageObservedAt } from "../quota-observation-freshness";
import {
  getEffectiveActiveCodexAccountId,
  manualPreferenceBlocks,
  promoteActiveCodexAccount,
  rememberActiveCodexAccount,
  setActiveCodexAccount,
  unspentManualPreference,
} from "./active-account";

/**
 * Plan keys the operator excluded from automatic rotation. Absent or empty means no policy, so an
 * existing install rotates exactly as before. Compared with `codexPlanKey` because the stored plan
 * is an unrestricted provider string whose casing this repository does not control.
 */
function excludedCodexPoolPlanKeys(config: OcxConfig): ReadonlySet<string> | undefined {
  const configured = config.codexPool?.excludedPlans;
  if (!configured?.length) return undefined;
  const keys = configured
    .map(plan => codexPlanKey(plan))
    .filter((key): key is string => key !== undefined);
  return keys.length > 0 ? new Set(keys) : undefined;
}

/**
 * Whether the operator's plan policy removes this account from automatic selection.
 *
 * Modelled on pause rather than usability: an excluded account keeps its credential, quota history,
 * and affinity, stays visible on the account surface, and is still reachable by explicit account
 * selection. Only automatic rotation skips it, which is the distinction #4211 asked for.
 *
 * It is checked in the same two places pause is checked, and that is not redundancy. The eligible
 * list is consulted only when routing picks a NEW account; an already-active or already-affined
 * account is served straight from {@link isCodexAccountSelectable}. A lapsed subscription leaves
 * behind exactly that account, so a policy that filtered only the eligible list would miss the case
 * it exists for.
 *
 * `__main__` is exempt. {@link getPoolAccountPlanForSelection} withholds the main plan during a
 * selection-only drain so routing never reads the fenced native credential for it, so a rule that
 * covered main would disagree with itself between drain and ordinary routing.
 */
export function isCodexAccountPlanExcluded(
  config: OcxConfig,
  accountId: string,
  precomputed?: ReadonlySet<string>,
): boolean {
  if (accountId === MAIN_CODEX_ACCOUNT_ID) return false;
  // Callers that test a whole list pass the set once rather than rebuilding it per row.
  const excluded = precomputed ?? excludedCodexPoolPlanKeys(config);
  if (!excluded) return false;
  const plan = codexPlanKey(getPoolAccountPlan(config, accountId));
  return plan !== undefined && excluded.has(plan);
}

export function eligibleCodexPoolAccountIdsForModel(config: OcxConfig, options: {
  entitledAccountIds?: ReadonlySet<string>;
  excludeAccountIds?: ReadonlySet<string>;
  ultraFastModelId?: string;
  ultraFastModelsByAccount?: ReadonlyMap<string, ReadonlySet<string>>;
}): ReadonlySet<string> | undefined {
  const { entitledAccountIds, excludeAccountIds, ultraFastModelId, ultraFastModelsByAccount } = options;
  if (!ultraFastModelId) {
    return entitledAccountIds && new Set([...entitledAccountIds].filter(id => !excludeAccountIds?.has(id)));
  }
  const eligible = new Set<string>();
  for (const [id, models] of ultraFastModelsByAccount ?? []) {
    if (excludeAccountIds?.has(id) || !models.has(ultraFastModelId)
      || (entitledAccountIds && !entitledAccountIds.has(id))
      || (config.ultraFastAccountIds && !config.ultraFastAccountIds.includes(id))
      || isCodexUsageLimitReached(getAccountQuota(id), getPoolAccountPlan(config, id), Date.now())) continue;
    eligible.add(id);
  }
  return eligible;
}

/**
 * Whether the operator turned credits off for this account and one of its usage windows is full
 * now (#6334). Checked wherever plan exclusion is checked, for the reason given there: an account
 * that is already active or bound is served without passing through the eligible list.
 */
export function isCodexAccountHeldAtUsageLimit(
  config: OcxConfig,
  accountId: string,
  now: number,
  selectionOptions?: CodexAccountUsabilityOptions,
): boolean {
  return isCodexAccountHeldForCredits(
    config,
    accountId,
    getAccountQuota(accountId),
    getPoolAccountPlanForSelection(config, accountId, selectionOptions),
    now,
  );
}

function codexPoolApplicableAccountIds(config: OcxConfig): string[] {
  return [
    MAIN_CODEX_ACCOUNT_ID,
    ...(config.codexAccounts ?? []).filter(isSelectableCodexPoolAccount).map(account => account.id),
  ].filter(id => !isCodexAccountPaused(config, id) && !isCodexAccountPlanExcluded(config, id)
    && isCodexAccountUsable(config, id));
}

/** A missing, unusable or throttled member is not evidence that the whole pool spent its allowance. */
export function codexPoolHasConfirmedUsageLimit(config: OcxConfig, now: number, refusedId?: string): boolean {
  const ids = codexPoolApplicableAccountIds(config);
  return ids.length > 0 && ids.every(id => id === refusedId || isCodexAccountHeldAtUsageLimit(config, id, now));
}

export interface CodexPoolAccountIdentity {
  id: string;
  generation: number;
}

/** The usable pool members and the credential generation each currently carries. */
export function codexPoolApplicableAccountIdentities(config: OcxConfig): CodexPoolAccountIdentity[] {
  return codexPoolApplicableAccountIds(config).map(id => ({
    id,
    generation: id === MAIN_CODEX_ACCOUNT_ID
      ? (peekMainDecisionRow()?.generation ?? getMainQuotaCredentialGeneration())
      : (readCodexAccountRecord(id)?.generation ?? -1),
  }));
}

/** One explicit Codex account and its current credential generation, when usable and unpaused. */
export function codexAccountIdentity(
  config: OcxConfig,
  accountId: string,
): CodexPoolAccountIdentity | undefined {
  if (isCodexAccountPaused(config, accountId)) return undefined;
  if (codexAccountUnusableReason(config, accountId, { explicitAccountSelector: true }) !== undefined) return undefined;
  return {
    id: accountId,
    generation: accountId === MAIN_CODEX_ACCOUNT_ID
      ? (peekMainDecisionRow()?.generation ?? getMainQuotaCredentialGeneration())
      : (readCodexAccountRecord(accountId)?.generation ?? -1),
  };
}

function freshFullCodexWindowDeadline(quota: StoredAccountQuota, plan: unknown, now: number, maxAgeMs: number): number | undefined {
  const fresh = (window: "shortPercent" | "weeklyPercent" | "monthlyPercent"): boolean => {
    const at = codexQuotaUsageObservedAt(quota, window);
    return typeof at === "number" && at >= 0 && at <= now && now - at <= maxAgeMs;
  };
  const deadlines: number[] = [];
  if (isTerminalShortWindow(quota, now) && fresh("shortPercent")) {
    deadlines.push(typeof quota.shortResetAt === "number" && quota.shortResetAt > 0
      ? resetAtToMs(quota.shortResetAt)
      : (quota.shortObservedAt ?? now) + TERMINAL_SHORT_WINDOW_FRESHNESS_MS);
  }
  const long: Array<["weeklyPercent" | "monthlyPercent", number | undefined]> = isThirtyDayOnlyCodexPlan(plan)
    ? [["monthlyPercent", quota.monthlyResetAt]]
    : [["weeklyPercent", quota.weeklyResetAt], ["monthlyPercent", quota.monthlyResetAt]];
  for (const [window, resetAt] of long) {
    const percent = quota[window];
    if (typeof percent !== "number" || percent < CODEX_EXHAUSTED_USAGE_PERCENT) continue;
    if (typeof resetAt !== "number" || !Number.isFinite(resetAt) || resetAt <= 0) continue;
    const resetMs = resetAtToMs(resetAt);
    if (resetMs > now && fresh(window)) deadlines.push(resetMs);
  }
  return deadlines.length > 0 ? Math.max(...deadlines) : undefined;
}

/** One account is held at a full usage window whose reading this process observed recently. */
export function codexAccountHasFreshConfirmedUsageLimit(
  config: OcxConfig, accountId: string, now: number, maxAgeMs: number,
): boolean {
  if (!isCodexAccountHeldAtUsageLimit(config, accountId, now)) return false;
  const quota = getAccountQuota(accountId);
  return !!quota && freshFullCodexWindowDeadline(quota, getPoolAccountPlan(config, accountId), now, maxAgeMs) !== undefined;
}

/** Fresh observed usage that no longer confirms exhaustion (for example after a reset). */
export function codexAccountHasFreshAvailableUsage(
  config: OcxConfig, accountId: string, now: number, maxAgeMs: number, notBefore?: number,
): boolean {
  if (codexAccountHasFreshConfirmedUsageLimit(config, accountId, now, maxAgeMs)) return false;
  const quota = getAccountQuota(accountId);
  if (!quota) return false;
  const plan = getPoolAccountPlan(config, accountId);
  const windows: Array<"weeklyPercent" | "monthlyPercent" | "shortPercent"> = isThirtyDayOnlyCodexPlan(plan)
    ? ["monthlyPercent"] : ["weeklyPercent", "monthlyPercent"];
  if (typeof quota.shortPercent === "number" && Number.isFinite(quota.shortPercent)) windows.push("shortPercent");
  return windows.some(window => {
    const percent = quota[window];
    if (typeof percent !== "number" || !Number.isFinite(percent)) return false;
    const at = codexQuotaUsageObservedAt(quota, window);
    return typeof at === "number" && at >= 0 && at <= now && now - at <= maxAgeMs
      && (notBefore === undefined || at >= notBefore);
  });
}

/** Every usable pool account has fresh, current exhaustion evidence; stale or hydrated readings never count. */
export function codexPoolHasFreshConfirmedUsageLimit(config: OcxConfig, now: number, maxAgeMs: number): boolean {
  const ids = codexPoolApplicableAccountIds(config);
  return ids.length > 0 && ids.every(id => codexAccountHasFreshConfirmedUsageLimit(config, id, now, maxAgeMs));
}

/** The automatic-rotation policies that also bind the legacy keep-the-active-account fallback. */
export function isCodexAccountRotationExcluded(
  config: OcxConfig,
  accountId: string,
  now: number,
  selectionOptions?: CodexAccountUsabilityOptions,
): boolean {
  return isCodexAccountPlanExcluded(config, accountId)
    || isCodexAccountHeldAtUsageLimit(config, accountId, now, selectionOptions);
}

export function isCodexAccountSelectable(
  config: OcxConfig,
  accountId: string,
  now: number,
  quotaScope?: CodexQuotaScope,
  selectionOptions?: CodexAccountUsabilityOptions,
): boolean {
  return codexAccountBlockReason(config, accountId, now, quotaScope, selectionOptions) === undefined;
}

/**
 * First refusal for an existing active or affined account. Cold placement additionally
 * considers the sliding failure window; it must not retire an existing binding by itself.
 *
 * The boolean selector above uses this function so the diagnostic reflects the same guard. An
 * earlier version of the release reason checked only a subset and let a paused, plan-excluded,
 * cooled-down or quota-avoided release fall through to a quota fallback, which named something
 * routing never used -- a diagnostic that is confidently wrong in exactly the cases an operator
 * would consult it for (#4598).
 */
export function codexAccountBlockReason(
  config: OcxConfig,
  accountId: string,
  now: number,
  quotaScope?: CodexQuotaScope,
  selectionOptions?: CodexAccountUsabilityOptions,
): CodexAffinityReason | undefined {
  const reason = codexPoolAccountExclusion(config, accountId, now, quotaScope, selectionOptions);
  switch (reason) {
    case undefined: case "paused": case "plan_excluded": case "cooldown": case "quota_avoided": return reason;
    case "usage_limit": return "credits_off";
    case "soft_avoid": case "refresh_cooldown": return "transient";
    default: return "unusable";
  }
}

/** Cold placement and retention report the guard they actually used. Retaining an
 * existing binding skips cold-only steering and keeps its historical release order. */
export function codexPoolAccountExclusion(
  config: OcxConfig,
  accountId: string,
  now: number,
  quotaScope?: CodexQuotaScope,
  selectionOptions?: CodexAccountUsabilityOptions,
  placement?: {
    excludedPlans?: ReadonlySet<string>;
    pinned?: string;
    accept?: (id: string) => boolean;
    excludeFailedCandidates: boolean;
  },
): CodexPoolCandidateExclusion | undefined {
  if (isCodexAccountPaused(config, accountId)) return "paused";
  if (isCodexAccountPlanExcluded(config, accountId, placement?.excludedPlans)) return "plan_excluded";
  if (isCodexAccountHeldAtUsageLimit(config, accountId, now, selectionOptions)) return "usage_limit";
  if (placement) {
    const unusable = codexAccountUnusableReason(config, accountId, selectionOptions);
    if (unusable) return unusable;
    if (placement.accept && !placement.accept(accountId)) return "candidate_scope";
    // A confirmed model refusal survives recovery. Do not recommend waiting for
    // a health window on an account that cannot serve this request.
    if (accountId !== placement.pinned && selectionOptions?.observedDeniedModelAccountIds?.has(accountId)) {
      return "observed_model_refusal";
    }
  }
  if (getCodexQuotaHealthSnapshot(accountId, quotaScope, now) !== null) return "cooldown";
  if (isCodexQuotaAvoided(accountId, quotaScope, now)) return "quota_avoided";
  if (isCodexAccountSoftAvoided(accountId, now)) return "soft_avoid";
  if (isCodexPoolRefreshCooling(accountId, now)) return "refresh_cooldown";
  if (!placement) return codexAccountUnusableReason(config, accountId, selectionOptions);
  if (placement.excludeFailedCandidates && shouldFailover(config, accountId, now)) {
    // The streak can outlast soft avoidance. Only transient outcomes justify
    // waiting. The outcome recorder stores zero for timeout and connect errors.
    const health = getAccountHealth(accountId);
    const status = health?.lastFailureStatus;
    if (health?.lastFailureAt && health.lastFailureAt <= now && status !== undefined
      && (status === 0 || classifyCodexUpstreamOutcome(status) === "transient")
      && !hasUnrecoveredCodexQuotaRefusal(accountId, quotaScope)) return "transient_streak";
    return "failure_streak";
  }
  if (failureWindowSteersNewThreads(config, accountId, now)) return "failure_window";
  return undefined;
}

/**
 * Drop accounts a confirmed roster says cannot serve this model, unless that leaves nothing.
 *
 * The restore-on-empty is the whole safety argument, not a defensive afterthought. Roster
 * evidence can be wrong in the direction that matters: a shard that has not caught up reports a
 * denial for a model the account genuinely owns, and #3022 is what happens when absence is
 * allowed to remove a model outright. Because this can only ever return a non-empty subset of a
 * list the caller already computed, no pool that would have found a working account can be left
 * without one — the worst case is the selection that ships today.
 *
 * It is an ordering rule rather than an eligibility one for the same reason. Nothing below
 * reports `model_not_entitled`, nothing refuses before dispatch, and the existing bounded
 * alternate-account retry on an exact unsupported-model 400 stays exactly where it is as the
 * safety net. This only stops the pool from CHOOSING an account that has already told us it
 * cannot serve the model (#4768).
 *
 * An operator's manual pin is never dropped. Roster evidence orders the pool's own discretion;
 * it does not overrule an explicit human choice, and removing the pinned account here would do
 * more than demote it -- `selectPriorityTier` reads the pin to lower the tier ceiling, so a pin
 * filtered out beforehand stops acting as a ceiling at all and silently re-enables tiers the
 * operator had excluded. An operator who pins an account upstream will refuse still gets the
 * alternate-account retry; what they do not get is the pool quietly deciding they were wrong.
 */
export function withoutModelDeniedAccounts(
  ids: readonly string[],
  denied: ReadonlySet<string> | undefined,
  pinned?: string,
): readonly string[] {
  if (denied === undefined || ids.length === 0) return ids;
  const remaining = ids.filter(id => !denied.has(id) || id === pinned);
  return remaining.length > 0 ? remaining : ids;
}

/** In an already eligible list, a confirmed full window means serving requires credits. */
export function codexPoolAccountNeedsCredits(
  config: OcxConfig,
  accountId: string,
  now: number,
  selectionOptions?: CodexAccountUsabilityOptions,
): boolean {
  return config.codexPool?.creditsLast === true && isCodexUsageLimitReached(
    getAccountQuota(accountId), getPoolAccountPlanForSelection(config, accountId, selectionOptions), now,
  );
}

export function getEligiblePoolAccounts(
  config: OcxConfig,
  excludeId?: string,
  now = Date.now(),
  quotaScope?: CodexQuotaScope,
  selectionOptions?: CodexAccountUsabilityOptions,
  skipFailoverReadyCandidates = false,
  candidateOptions?: { includedOnly?: boolean; accept?: (accountId: string) => boolean },
): readonly string[] {
  const excludedPlans = excludedCodexPoolPlanKeys(config);
  // Exact-refusal routing must exclude failed alternatives before strategy and priority selection.
  const excludeFailedCandidates = skipFailoverReadyCandidates
    || (selectionOptions?.observedDeniedModelAccountIds?.size ?? 0) > 0;
  const pinned = pinnedCodexAccountId(config);
  const placement = { excludedPlans, pinned, accept: candidateOptions?.accept, excludeFailedCandidates };
  const ids = [MAIN_CODEX_ACCOUNT_ID, ...(config.codexAccounts ?? [])
    .filter(isSelectableCodexPoolAccount).map(account => account.id)];
  const unrefused = ids.filter(id => {
    // The fallback also skips a blocked active account before any send. Only the
    // request's visited set can establish that a credential was attempted.
    if (id === excludeId) return false;
    const reason = codexPoolAccountExclusion(config, id, now, quotaScope, selectionOptions, placement);
    // Cold placement checks usage before credentials, but credentials before cooldown.
    if (reason === "usage_limit") selectionOptions?.quotaEvidenceAccountIds?.add(id);
    if (reason) selectionOptions?.onCandidateExcluded?.(reason);
    return !reason;
  });
  // Single choke point for selection order: every strategy, failover, and preview
  // reaches the pool through here, so tiering applies once rather than per picker.
  // Eligibility above is unchanged — this only narrows an already-eligible list.
  //
  // Model entitlement is applied BEFORE the priority tier, because a tier is a quota-ordering
  // question and an account that cannot serve the model at all should not be the reason a tier
  // is selected. An exact refusal can empty the set before this ordering runs.
  const ranks = selectionOptions?.daybreakAccountRanks;
  const rostered = withoutModelDeniedAccounts(unrefused, selectionOptions?.deniedModelAccountIds, pinned);
  let candidates = ranks && rostered.length > 1 ? newestDaybreakAccounts(rostered, ranks, pinned) : rostered;
  const includedOnly = candidateOptions?.includedOnly === true;
  if (config.codexPool?.creditsLast === true && (includedOnly || pinned === undefined
    || !candidates.includes(pinned) || !hasCodexQuotaHeadroom(config, pinned, selectionOptions, now))) {
    const included = candidates.filter(id => !codexPoolAccountNeedsCredits(config, id, now, selectionOptions));
    if (includedOnly || included.length > 0) candidates = included;
  }
  return selectPriorityTier(
    candidates,
    codexSelectionPriorityLookup(config),
    id => accountPoolStrategyForScope(config, quotaScope) === "preserve-long-quota"
      ? hasPreserveLongQuotaHeadroom(config, id, selectionOptions, now)
      : hasCodexQuotaHeadroom(config, id, selectionOptions, now),
    pinned,
  );
}

function newestDaybreakAccounts(ids: readonly string[], ranks: ReadonlyMap<string, number>, pinned?: string | null): readonly string[] {
  const best = ids.reduce((rank, id) => Math.min(rank, ranks.get(id) ?? Infinity), Infinity);
  return best === Infinity ? ids : ids.filter(id => id === pinned || ranks.get(id) === best);
}

function listEligibleCodexAccountIds(
  config: OcxConfig,
  now: number,
  quotaScope?: CodexQuotaScope,
  selectionOptions?: CodexAccountUsabilityOptions,
): readonly string[] {
  return getEligiblePoolAccounts(config, undefined, now, quotaScope, selectionOptions);
}

/** Shared reset timestamps are not evidence for independent model-quota groups. */
export function accountPoolStrategyForScope(config: OcxConfig, quotaScope?: CodexQuotaScope) {
  const strategy = normalizeCodexAccountPoolStrategy(config.accountPoolStrategy);
  if (!isIndependentCodexQuotaScope(quotaScope)) return strategy;
  if (strategy === "reset-first" || strategy === "preserve-long-quota") return "quota";
  return strategy === "reset-near-weighted" ? "round-robin" : strategy;
}

function codexResetNearWeightOf(eligible: readonly string[], now: number) {
  return resetNearWeightOf(eligible, id => {
    const quota = getAccountQuota(id);
    if (quota?.shortWindowSeconds !== 5 * 60 * 60) return null;
    return {
      weeklyPercent: quota.weeklyPercent,
      weeklyResetAt: quota.weeklyResetAt,
      weeklyObservedAt: codexQuotaUsageObservedAt(quota, "weeklyPercent"),
      fiveHourPercent: quota.shortPercent,
      fiveHourResetAt: quota.shortResetAt,
      fiveHourObservedAt: codexQuotaUsageObservedAt(quota, "shortPercent"),
    };
  }, now);
}

function stickyLimitForConfig(config: OcxConfig): number {
  return normalizeAccountPoolStickyLimit(config.accountPoolStickyLimit);
}

/**
 * Whether an account still has quota to give under the auto-switch threshold.
 *
 * Fill-first and the priority tier filter share this predicate, and share both of
 * its escape hatches. A disabled threshold means only health, pause, and reauth
 * may drain an account; unknown usage is a guess, so it must neither force
 * fill-first off the active account nor drain a tier that was simply never
 * primed. A genuinely exhausted account 429s into cooldown and leaves
 * eligibility on its own.
 */
export function hasCodexQuotaHeadroom(
  config: OcxConfig,
  accountId: string,
  selectionOptions?: CodexAccountUsabilityOptions,
  now: number = Date.now(),
): boolean {
  const threshold = getEffectiveCodexAutoSwitchThreshold(config, accountId);
  if (threshold <= 0) return true;
  const usage = computeCodexUsageScore(
    getAccountQuota(accountId),
    getPoolAccountPlanForSelection(config, accountId, selectionOptions),
    now,
    codexAccountUsesCreditsAfterLimit(config, accountId),
  );
  if (isUnknownUsage(usage)) return true;
  return usage < threshold;
}

function hasPreserveLongQuotaHeadroom(
  config: OcxConfig,
  accountId: string,
  selectionOptions: CodexAccountUsabilityOptions | undefined,
  now: number,
): boolean {
  if (!hasCodexQuotaHeadroom(config, accountId, selectionOptions, now)) return false;
  const threshold = getEffectiveCodexAutoSwitchThreshold(config, accountId);
  if (threshold <= 0) return true;
  const usage = preserveLongQuotaShortUsage(getAccountQuota(accountId), now);
  return usage === undefined || usage < threshold;
}

/**
 * Where round-robin may place a NEW conversation: the eligible accounts that still have headroom
 * under their own threshold, or the whole eligible list when none does.
 *
 * Rotation by count alone put a fresh conversation on an account already at 95%. The conversation
 * binds there, and when the account runs out it has to move to another account with a cold prompt
 * cache. Preferring headroom at placement avoids that hop without touching anything already bound:
 * live bindings never reach this function, and failover ({@link pickAlternateCodexAccount}) keeps
 * plain ring order because leaving a failing account is not a placement.
 *
 * The score is {@link hasCodexQuotaHeadroom}, the one fill-first and the priority tier already use,
 * so a threshold of 0 or unknown usage counts as headroom. It is a preference, never eligibility:
 * when every account is at or over its threshold the ring sees the full list, exactly as before.
 *
 * An operator's unspent manual selection for this scope stays in the list whatever its usage.
 * Manual selection seeds the ring so the next placement lands on the chosen account, and a
 * preference must not overrule a person's explicit choice: dropping it here would clear that seed.
 * Once a dispatch on it succeeds the selection is spent and the account is treated like any other.
 */
function roundRobinPlacementCandidates(
  config: OcxConfig,
  eligible: readonly string[],
  now: number,
  quotaScope?: CodexQuotaScope,
  selectionOptions?: CodexAccountUsabilityOptions,
): readonly string[] {
  const operatorChoice = unspentManualPreference(codexPoolKeyForScope(quotaScope));
  const withHeadroom = eligible.filter(id =>
    id === operatorChoice || hasCodexQuotaHeadroom(config, id, selectionOptions, now));
  return withHeadroom.length > 0 ? withHeadroom : eligible;
}

/**
 * Is a live binding held for its prompt cache?
 *
 * Unset means yes. Cache affinity shipped as an opt-in flag (#4292) and then #4546 measured
 * what the default costs: a pool whose accounts all sit in the 80-99% band hands a bound
 * conversation from account to account, and because provider prompt caches are account-isolated
 * every hop re-sends the entire prefix. An install that has never heard of this flag is exactly
 * the install that gets hurt by it, so the protection cannot be something you have to find.
 *
 * `false` restores capacity-first routing byte-for-byte. It is a real choice -- a pinned thread
 * on a busy account pays latency -- and it stays available; it is just no longer the default.
 */
export function isCacheAffinityEnabled(config: OcxConfig): boolean {
  return config.pool?.cacheAffinity !== false;
}

/**
 * Whether quota may retire shared state while cache affinity is active.
 *
 * A threshold crossing is a hint that an account is getting busy, not evidence it cannot
 * serve — the same bar {@link mayRebindAffinityForQuota} applies to a live binding. Shared
 * state held across a model detour gets that exhaustion boundary for the same reason: the
 * detour is request-scoped, so retiring the binding over a hint pays a cold prefix for
 * nothing. New/unbound selection still reads {@link hasCodexQuotaHeadroom}; only
 * preservation of an existing shared selection or thread binding qualifies here. Like the
 * live-binding rule, the configured threshold plays no role once retention applies: a
 * genuinely exhausted (>=100%) account releases even with threshold switching disabled,
 * while the fallback above keeps a disabled threshold's "never drained on quota alone".
 */
export function hasCodexSharedStateQuotaHeadroom(
  config: OcxConfig,
  accountId: string,
  quotaScope: CodexQuotaScope | undefined,
  selectionOptions?: CodexAccountUsabilityOptions,
  now: number = Date.now(),
): boolean {
  if (
    !isCacheAffinityEnabled(config)
    || accountPoolStrategyForScope(config, quotaScope) !== "quota"
  ) {
    return hasCodexQuotaHeadroom(config, accountId, selectionOptions, now);
  }
  const usage = computeCodexUsageScore(
    getAccountQuota(accountId),
    getPoolAccountPlanForSelection(config, accountId, selectionOptions),
    now,
    codexAccountUsesCreditsAfterLimit(config, accountId),
  );
  return isUnknownUsage(usage) || usage < 100;
}

export function pickPreserveLongQuotaCodexAccount(
  config: OcxConfig, ids: readonly string[], now: number,
  selectionOptions?: CodexAccountUsabilityOptions,
  boundUsage?: number,
): string | null {
  const available = ids.filter(id => hasPreserveLongQuotaHeadroom(config, id, selectionOptions, now)
    && (boundUsage === undefined || codexSelectionUsage(config, id, selectionOptions, now, "preserve-long-quota") < boundUsage));
  // An unbound request needs a fallback; a live thread can stay on its current account.
  if (boundUsage !== undefined && !available.length) return null;
  const candidates = available.length === 0 ? ids : preserveLongQuotaCandidates(available, getAccountQuota, now);
  return pickLowestUsageAmong(config, candidates, selectionOptions, now, "preserve-long-quota");
}

/** Earliest future shared short/weekly reset; missing evidence and ties use usage order. */
export function pickResetFirstCodexAccount(
  config: OcxConfig,
  ids: readonly string[],
  now: number,
  selectionOptions?: CodexAccountUsabilityOptions,
): string | null {
  const available = ids.filter(id => hasCodexQuotaHeadroom(config, id, selectionOptions, now));
  if (available.length === 0) return pickLowestUsageAmong(config, ids, selectionOptions, now);
  let earliest = Number.POSITIVE_INFINITY;
  let candidates: string[] = [];
  for (const id of available) {
    const quota = getAccountQuota(id);
    const resets = [quota?.shortResetAt, quota?.weeklyResetAt]
      .filter((reset): reset is number => typeof reset === "number" && Number.isFinite(reset))
      .map(resetAtToMs)
      .filter(reset => reset > now);
    const next = Math.min(...resets);
    if (next < earliest) {
      earliest = next;
      candidates = [id];
    } else if (next === earliest) candidates.push(id);
  }
  return pickLowestUsageAmong(config, candidates, selectionOptions, now);
}

/**
 * Fill-first: keep selectable active under threshold; otherwise advance to the next
 * eligible id in stable sorted order after the current active (wrapping).
 */
function pickFillFirstCodexAccount(
  config: OcxConfig,
  now: number,
  quotaScope?: CodexQuotaScope,
  selectionOptions?: CodexAccountUsabilityOptions,
): string | null {
  const eligible = listEligibleCodexAccountIds(config, now, quotaScope, selectionOptions);
  if (eligible.length === 0) return null;

  const active = getEffectiveActiveCodexAccountId(config);
  if (active && eligible.includes(active) && hasCodexQuotaHeadroom(config, active, selectionOptions, now)) {
    return active;
  }

  return pickNextFillFirstCodexAccount(config, active ?? null, eligible, now, selectionOptions);
}

/** Next eligible account in stable order after `afterId` (wrapping). */
function pickNextFillFirstCodexAccount(
  config: OcxConfig,
  afterId: string | null,
  eligible: readonly string[] = listEligibleCodexAccountIds(config, Date.now()),
  now = Date.now(),
  selectionOptions?: CodexAccountUsabilityOptions,
): string | null {
  if (eligible.length === 0) return null;
  const ordered = [...eligible].sort((a, b) => a.localeCompare(b));
  if (!afterId) {
    // Prefer an under-threshold account when starting with no active cursor.
    for (const id of ordered) {
      if (hasCodexQuotaHeadroom(config, id, selectionOptions, now)) return id;
    }
    return ordered[0] ?? null;
  }

  const allConfigured = [
    ...(isCodexAccountUsable(config, MAIN_CODEX_ACCOUNT_ID, selectionOptions) || afterId === MAIN_CODEX_ACCOUNT_ID
      ? [MAIN_CODEX_ACCOUNT_ID]
      : []),
    ...(config.codexAccounts ?? []).filter(account => !account.isMain).map(account => account.id),
  ];
  const stableAll = [...new Set(allConfigured)].sort((a, b) => a.localeCompare(b));
  const startIdx = stableAll.indexOf(afterId);
  if (startIdx < 0) {
    for (const id of ordered) {
      if (hasCodexQuotaHeadroom(config, id, selectionOptions, now)) return id;
    }
    return ordered[0] ?? null;
  }

  // Skip successors that are also at/above threshold (known drained usage).
  let fallback: string | null = null;
  for (let step = 1; step <= stableAll.length; step++) {
    const candidate = stableAll[(startIdx + step) % stableAll.length]!;
    if (!eligible.includes(candidate)) continue;
    if (!fallback) fallback = candidate;
    if (hasCodexQuotaHeadroom(config, candidate, selectionOptions, now)) return candidate;
  }
  return fallback ?? ordered[0] ?? null;
}

/**
 * Unbound new-session pick for round-robin / fill-first. Returns null to fall through
 * to the legacy quota path (or when the strategy is quota).
 *
 * When `commit` is true (resolve path), advances RR state. `commitSharedActive`
 * and `commitAffinity` independently control the two cross-request side effects:
 * model-scoped entitlement selection can bind a new task without replacing an
 * existing task binding or global active choice. Preview remains a dry-run peek.
 *
 * Automatic strategy picks never sync-write config; only manual selection persists active.
 *
 * Known limitation (follow-up): when a subagent preview peeks an RR account and the request
 * then falls back to a non-Codex provider, the ring is not reserved/committed. Prefer seeding
 * the peeked account if that path becomes load-bearing.
 */
export function pickUnboundStrategyAccount(
  config: OcxConfig,
  threadId: string | null,
  now: number,
  commit: boolean,
  quotaScope?: CodexQuotaScope,
  selectionOptions?: CodexAccountUsabilityOptions,
  commitSharedActive = commit,
  commitAffinity = commit,
): string | null {
  const strategy = accountPoolStrategyForScope(config, quotaScope);
  if (strategy === "quota") return null;
  const poolKey = codexPoolKeyForScope(quotaScope);

  let picked: string | null = null;
  const resetNearWeighted = strategy === "reset-near-weighted";
  if (strategy === "round-robin" || resetNearWeighted) {
    const eligible = roundRobinPlacementCandidates(
      config,
      listEligibleCodexAccountIds(config, now, quotaScope, selectionOptions),
      now,
      quotaScope,
      selectionOptions,
    );
    const weightOf = resetNearWeighted ? codexResetNearWeightOf(eligible, now) : undefined;
    const limit = stickyLimitForConfig(config);
    if (!commit) {
      return peekRoundRobinAccount(poolKey, eligible, limit, weightOf);
    }
    picked = pickRoundRobinAccount(poolKey, eligible, limit, weightOf);
    if (!picked) return null;
    if (commitSharedActive && sharesActiveSelection(picked, selectionOptions)) {
      if (!isIndependentCodexQuotaScope(quotaScope)
        && !manualPreferenceBlocks(codexPoolKeyForScope(quotaScope), picked)) {
        rememberActiveCodexAccount(config, picked);
      }
    }
    if (commitAffinity && threadId) bindThreadAffinity(threadId, picked, now, quotaScope);
    notePoolRotationSuccess(poolKey, picked, limit);
    return picked;
  }

  if (strategy === "fill-first" || strategy === "reset-first" || strategy === "preserve-long-quota") {
    picked = strategy === "preserve-long-quota"
      ? pickPreserveLongQuotaCodexAccount(config, listEligibleCodexAccountIds(config, now, quotaScope, selectionOptions), now, selectionOptions)
      : strategy === "reset-first"
        ? pickResetFirstCodexAccount(config, listEligibleCodexAccountIds(config, now, quotaScope, selectionOptions), now, selectionOptions)
        : pickFillFirstCodexAccount(config, now, quotaScope, selectionOptions);
    if (!picked) return null;
    if (commitSharedActive && sharesActiveSelection(picked, selectionOptions)) {
      if (!isIndependentCodexQuotaScope(quotaScope)
        && !manualPreferenceBlocks(codexPoolKeyForScope(quotaScope), picked)) {
        rememberActiveCodexAccount(config, picked);
      }
    }
    if (commitAffinity && threadId) bindThreadAffinity(threadId, picked, now, quotaScope);
    return picked;
  }

  return null;
}

export function getPoolAccountPlan(config: OcxConfig, accountId: string): string | undefined {
  if (accountId === MAIN_CODEX_ACCOUNT_ID) return getMainAccountPlan();
  return (config.codexAccounts ?? [])
    .find(account => isSelectableCodexPoolAccount(account) && account.id === accountId)?.plan;
}

/**
 * Selection-only main routing must not lazily read the fenced native credential for its plan, and
 * neither may a request whose main candidacy comes from its own bearer (#5019): that request is
 * forbidden to read the physical main credential, so main is ranked without a plan.
 */
export function getPoolAccountPlanForSelection(
  config: OcxConfig,
  accountId: string,
  selectionOptions?: CodexAccountUsabilityOptions,
): string | undefined {
  if (
    accountId === MAIN_CODEX_ACCOUNT_ID
    && (selectionOptions?.nativeMainSelectionOnly === true
      || selectionOptions?.requestOwnedMainCredential === true)
  ) {
    return undefined;
  }
  return getPoolAccountPlan(config, accountId);
}

/** Shared routing state must ignore a request-scoped entitlement roster. */
export function sharedStateSelectionOptions(
  selectionOptions?: CodexAccountUsabilityOptions,
): Pick<
  CodexAccountUsabilityOptions,
  "nativeMainSelectionOnly" | "isMainAccountTokenLive" | "requestOwnedMainCredential"
> | undefined {
  if (!selectionOptions) return undefined;
  return {
    ...(selectionOptions.nativeMainSelectionOnly !== undefined
      ? { nativeMainSelectionOnly: selectionOptions.nativeMainSelectionOnly }
      : {}),
    ...(selectionOptions.isMainAccountTokenLive
      ? { isMainAccountTokenLive: selectionOptions.isMainAccountTokenLive }
      : {}),
    ...(selectionOptions.requestOwnedMainCredential !== undefined
      ? { requestOwnedMainCredential: selectionOptions.requestOwnedMainCredential }
      : {}),
  };
}

/**
 * A main that is live only through this request's own credential serves this request alone.
 * Recording it as the shared active account would route later requests through a credential
 * they do not carry (see CodexAccountUsabilityOptions.requestOwnedMainCredential).
 */
export function sharesActiveSelection(
  accountId: string,
  selectionOptions?: CodexAccountUsabilityOptions,
): boolean {
  return !(accountId === MAIN_CODEX_ACCOUNT_ID && selectionOptions?.requestOwnedMainCredential === true);
}

export function pickLowerUsageAccount(
  config: OcxConfig,
  active: string,
  activeUsage: number,
  now: number,
  quotaScope?: CodexQuotaScope,
  selectionOptions?: CodexAccountUsabilityOptions,
  skipFailoverReadyCandidates = false,
): string {
  let best = active;
  let bestUsage = activeUsage;
  for (const id of getEligiblePoolAccounts(
    config,
    active,
    now,
    quotaScope,
    selectionOptions,
    skipFailoverReadyCandidates,
    { includedOnly: !codexPoolAccountNeedsCredits(config, active, now, selectionOptions) },
  )) {
    const usage = computeCodexUsageScore(
      getAccountQuota(id),
      getPoolAccountPlanForSelection(config, id, selectionOptions),
      now,
      codexAccountUsesCreditsAfterLimit(config, id),
    );
    if (usage < bestUsage) {
      best = id;
      bestUsage = usage;
    }
  }
  return best;
}

export function codexSelectionUsage(
  config: OcxConfig, id: string, selectionOptions: CodexAccountUsabilityOptions | undefined,
  now: number, strategy?: OcxConfig["accountPoolStrategy"],
): number {
  const quota = getAccountQuota(id);
  const short = strategy === "preserve-long-quota" ? preserveLongQuotaShortUsage(quota, now) : undefined;
  // Keep the shared terminal-window and credit handling at exhaustion.
  return short !== undefined && short < 100 ? short : computeCodexUsageScore(
    quota, getPoolAccountPlanForSelection(config, id, selectionOptions), now, codexAccountUsesCreditsAfterLimit(config, id),
  );
}

/** Coolest account in an already-selected candidate list; first index wins ties. */
export function pickLowestUsageAmong(
  config: OcxConfig,
  ids: readonly string[],
  selectionOptions?: CodexAccountUsabilityOptions,
  now: number = Date.now(),
  strategy?: OcxConfig["accountPoolStrategy"],
): string | null {
  let best: string | null = null;
  let bestUsage = Number.POSITIVE_INFINITY;
  for (const id of ids) {
    const usage = codexSelectionUsage(config, id, selectionOptions, now, strategy);
    if (usage < bestUsage) {
      best = id;
      bestUsage = usage;
    }
  }
  return best;
}

export function pickLowestUsageCodexAccount(
  config: OcxConfig,
  excludeId?: string,
  now = Date.now(),
  quotaScope?: CodexQuotaScope,
  selectionOptions?: CodexAccountUsabilityOptions,
): string | null {
  return pickLowestUsageAmong(
    config,
    getEligiblePoolAccounts(config, excludeId, now, quotaScope, selectionOptions),
    selectionOptions,
    now,
  );
}

/**
 * Strategy-aware alternate after a cooled/excluded account (same-request 429 retry
 * and active promotion). Quota keeps lowest-usage; fill-first advances stable order;
 * round-robin takes the next ring pick (caller should have noted the failure).
 */
export function pickAlternateCodexAccount(
  config: OcxConfig,
  excludeId: string,
  now = Date.now(),
  quotaScope?: CodexQuotaScope,
  selectionOptions?: CodexAccountUsabilityOptions,
): string | null {
  const strategy = accountPoolStrategyForScope(config, quotaScope);
  // The exclusion is passed into eligibility rather than post-filtered off its
  // result: when the excluded account is the only healthy member of the top
  // tier, the tier walk must be free to descend instead of selecting that tier
  // and then handing back an empty list.
  if (strategy === "round-robin" || strategy === "reset-near-weighted") {
    const eligible = getEligiblePoolAccounts(config, excludeId, now, quotaScope, selectionOptions);
    const weightOf = strategy === "reset-near-weighted" ? codexResetNearWeightOf(eligible, now) : undefined;
    return pickRoundRobinAccount(codexPoolKeyForScope(quotaScope), eligible, stickyLimitForConfig(config), weightOf);
  }
  if (strategy === "fill-first") {
    const eligible = getEligiblePoolAccounts(config, excludeId, now, quotaScope, selectionOptions);
    return pickNextFillFirstCodexAccount(config, excludeId, eligible, now, selectionOptions);
  }
  if (strategy === "preserve-long-quota") {
    return pickPreserveLongQuotaCodexAccount(config, getEligiblePoolAccounts(config, excludeId, now, quotaScope, selectionOptions), now, selectionOptions);
  }
  if (strategy === "reset-first") {
    return pickResetFirstCodexAccount(config, getEligiblePoolAccounts(config, excludeId, now, quotaScope, selectionOptions), now, selectionOptions);
  }
  return pickLowestUsageCodexAccount(config, excludeId, now, quotaScope, selectionOptions);
}

/**
 * The account {@link pickAlternateCodexAccount} WOULD return, without returning it.
 *
 * Only the round-robin branch has a side effect -- `pickRoundRobinAccount` commits the pick and
 * advances the ring -- so every other strategy delegates rather than growing a second copy of
 * the selection rule that could drift from it.
 *
 * This exists because preview and resolve have to agree on the FIRST transient detour, not just
 * on later ones. Preview feeds subagent model-availability scoring, so a preview that reported
 * the bound account while resolve was about to serve from a cool sibling could retire a model
 * over usage the request would never have touched.
 */
export function peekAlternateCodexAccount(
  config: OcxConfig,
  excludeId: string,
  now: number,
  quotaScope?: CodexQuotaScope,
  selectionOptions?: CodexAccountUsabilityOptions,
): string | null {
  const strategy = accountPoolStrategyForScope(config, quotaScope);
  if (strategy === "round-robin" || strategy === "reset-near-weighted") {
    const eligible = getEligiblePoolAccounts(config, excludeId, now, quotaScope, selectionOptions);
    const weightOf = strategy === "reset-near-weighted" ? codexResetNearWeightOf(eligible, now) : undefined;
    return peekRoundRobinAccount(codexPoolKeyForScope(quotaScope), eligible, stickyLimitForConfig(config), weightOf);
  }
  return pickAlternateCodexAccount(config, excludeId, now, quotaScope, selectionOptions);
}

export function isUnknownUsage(usage: number): boolean {
  return usage >= CODEX_UNKNOWN_USAGE_SCORE;
}

/**
 * Correct a shared cursor that names an account this model's own roster denies (#4768).
 *
 * {@link getEligiblePoolAccounts} is not the only door into selection. An account that is already
 * ACTIVE is served straight from {@link isCodexAccountSelectable} and never passes through the
 * eligible list, so ordering that list alone left the exact case the issue reports: once the Free
 * account becomes the cursor, every Sol/Astra request keeps going to it and keeps taking the
 * upstream unsupported-model 400. {@link pickPriorityPreemption} does not cover it either -- it
 * refuses to move toward a tier that does not strictly outrank the active one, which is the usual
 * shape here.
 *
 * Three properties keep this inside "order the already-eligible set" rather than widening it.
 * It admits nothing: the replacement comes from {@link getEligiblePoolAccounts}, so every
 * eligibility guard has already passed on it. It cannot fail: with no entitled alternative the
 * active account is returned unchanged, so this can never turn a served request into `none`.
 * And it changes nothing without evidence: absent `deniedModelAccountIds`, or an active account
 * nobody denied, it is the identity function.
 *
 * The caller must NOT persist the result. This is one request's correction for one model, in the
 * same spirit as a model detour; the operator's cursor is theirs. A pinned active account is
 * exempt outright, for the reason {@link withoutModelDeniedAccounts} gives.
 */
export function preferModelEntitledAccount(
  config: OcxConfig,
  active: string,
  now: number,
  quotaScope?: CodexQuotaScope,
  selectionOptions?: CodexAccountUsabilityOptions,
): string {
  const ranks = selectionOptions?.daybreakAccountRanks;
  if (ranks && pinnedCodexAccountId(config) !== active) {
    const available = getEligiblePoolAccounts(config, undefined, now, quotaScope, selectionOptions, true);
    const rank = ranks.get(active) ?? Infinity;
    const newer = available.filter(id => (ranks.get(id) ?? Infinity) < rank);
    if (newer.length) return pickLowestUsageAmong(config, newer, selectionOptions, now) ?? active;
  }
  const denied = selectionOptions?.deniedModelAccountIds;
  if (denied === undefined || !denied.has(active)) return active;
  if (pinnedCodexAccountId(config) === active) return active;
  // Roster omissions alone can survive eligibility filtering. Prefer a positively rostered
  // candidate before using one whose entitlement is unknown.
  const candidates = getEligiblePoolAccounts(config, active, now, quotaScope, selectionOptions);
  let entitled = candidates.filter(id => !denied.has(id));
  // Roster absence is weaker than an exact refusal. If every candidate has some negative
  // evidence, still try an otherwise eligible account that has not itself refused.
  if (entitled.length === 0 && selectionOptions?.observedDeniedModelAccountIds?.has(active)) {
    entitled = candidates.filter(id => !selectionOptions.observedDeniedModelAccountIds?.has(id));
  }
  return pickLowestUsageAmong(config, entitled, selectionOptions, now) ?? active;
}

/** A confirmed model refusal can release affinity, subject to explicit pins and upload scope. */
export function modelRefusalAffinityReplacement(
  config: OcxConfig,
  accountId: string,
  now: number,
  quotaScope?: CodexQuotaScope,
  selectionOptions?: CodexAccountUsabilityOptions,
): string | null {
  if (!selectionOptions?.observedDeniedModelAccountIds?.has(accountId)
    || selectionOptions.retainAccountForUploadedFiles === true) return null;
  const replacement = preferModelEntitledAccount(config, accountId, now, quotaScope, selectionOptions);
  return replacement === accountId ? null : replacement;
}

/**
 * Move an unbound request back up when a higher tier regains headroom — the
 * weekly-reset case. Returns null when nothing should change.
 *
 * Downward moves are deliberately left to {@link applyQuotaAutoSwitch}: this only
 * fires when the tier filter has already excluded `active`, and only toward a
 * tier that strictly outranks it. Bound threads reach it only through explicit priority failback.
 */
export function pickPriorityPreemption(
  config: OcxConfig,
  active: string,
  now: number,
  quotaScope?: CodexQuotaScope,
  selectionOptions?: CodexAccountUsabilityOptions,
  allowBillingPreemption = true,
): string | null {
  const eligible = getEligiblePoolAccounts(config, undefined, now, quotaScope, selectionOptions);
  if (eligible.length === 0 || eligible.includes(active)) return null;
  const pinned = pinnedCodexAccountId(config);
  // A live pin already lowered the tier ceiling; never preempt past an explicit
  // operator choice. Same liveness test the tier filter applies, so preview and
  // resolve agree even before the pin is garbage-collected.
  if (
    pinned !== undefined
    && eligible.includes(pinned)
    && hasCodexQuotaHeadroom(config, pinned, selectionOptions, now)
  ) return null;
  const activeNeedsCredits = codexPoolAccountNeedsCredits(config, active, now, selectionOptions);
  const tierNeedsCredits = codexPoolAccountNeedsCredits(config, eligible[0]!, now, selectionOptions);
  if (allowBillingPreemption && activeNeedsCredits && !tierNeedsCredits) {
    return pickLowestUsageAmong(config, eligible, selectionOptions, now);
  }
  if (!activeNeedsCredits && tierNeedsCredits) return null;
  const priorityOf = codexSelectionPriorityLookup(config);
  if (priorityOf(eligible[0]!) <= priorityOf(active)) return null;
  // Members without headroom are in the tier only because a sibling has some;
  // picking one would hand the request straight back to a drained account.
  return pickLowestUsageAmong(
    config,
    eligible.filter(id => hasCodexQuotaHeadroom(config, id, selectionOptions, now)),
    selectionOptions,
    now,
  );
}

/** The opt-in may preempt priority, never eligibility, a quota refusal or a manual pin. */
export function pickAffinityPriorityFailback(
  config: OcxConfig,
  accountId: string,
  now: number,
  quotaScope?: CodexQuotaScope,
  selectionOptions?: CodexAccountUsabilityOptions,
): string | null {
  if (!codexAccountPriorityFailbackEnabled(config, accountId)
    || accountPoolStrategyForScope(config, quotaScope) !== "quota") return null;
  // Billing-only moves go through pickIncludedUsageReplacement, which respects file ownership.
  if (!pickPriorityPreemption(config, accountId, now, quotaScope, selectionOptions, false)) return null;
  // The selected tier can contain a stale cooler account beside a fresh one.
  // Check every member before the lowest-usage picker sees it.
  const candidates = getEligiblePoolAccounts(config, undefined, now, quotaScope, selectionOptions).filter(id => {
    if (!hasCodexQuotaHeadroom(config, id, selectionOptions, now)
      || hasUnrecoveredCodexQuotaRefusal(id, quotaScope)
      || shouldFailover(config, id, now)) return false;
    const quota = getAccountQuota(id);
    const plan = getPoolAccountPlanForSelection(config, id, selectionOptions);
    // Retained bars alone are not a reason to discard a healthy conversation's cache.
    if (!quota || !codexQuotaHasFreshUsage(quota, plan, now, CODEX_PRIORITY_FAILBACK_REFRESH_MS)
      || !Number.isFinite(quota.updatedAt)
      || now - quota.updatedAt >= CODEX_PRIORITY_FAILBACK_REFRESH_MS
      || (quota.shortObservedAt !== undefined
        && now - quota.shortObservedAt >= CODEX_PRIORITY_FAILBACK_REFRESH_MS)) return false;
    const usage = computeCodexUsageScore(quota, plan, now, codexAccountUsesCreditsAfterLimit(config, id));
    const threshold = getEffectiveCodexAutoSwitchThreshold(config, id);
    return !isUnknownUsage(usage) && usage < 100 && (threshold <= 0 || usage < threshold);
  });
  return pickLowestUsageAmong(config, candidates, selectionOptions, now);
}

/** Billing preference outranks cache affinity, but not an explicit selection or file ownership. */
export function pickIncludedUsageReplacement(
  config: OcxConfig,
  accountId: string,
  now: number,
  quotaScope?: CodexQuotaScope,
  selectionOptions?: CodexAccountUsabilityOptions,
): string | null {
  if (!codexPoolAccountNeedsCredits(config, accountId, now, selectionOptions)
    || selectionOptions?.retainAccountForUploadedFiles
    || selectionOptions?.explicitAccountSelector
    || (pinnedCodexAccountId(config) === accountId
      && hasCodexQuotaHeadroom(config, accountId, selectionOptions, now))) return null;
  const ranks = selectionOptions?.daybreakAccountRanks;
  const activeRank = ranks?.get(accountId) ?? Infinity;
  // A refused account may still get an unbound recovery probe after cooldown, but must not pick
  // the priority tier for an existing thread's optional move.
  const candidates = getEligiblePoolAccounts(config, accountId, now, quotaScope, selectionOptions, true, {
    includedOnly: true,
    accept: id => !selectionOptions?.deniedModelAccountIds?.has(id)
      && !hasUnrecoveredCodexQuotaRefusal(id, quotaScope)
      && (ranks?.get(id) ?? Infinity) <= activeRank,
  });
  return pickLowestUsageAmong(config, candidates, selectionOptions, now);
}

export function applyQuotaAutoSwitch(
  config: OcxConfig,
  active: string,
  now: number,
  quotaScope?: CodexQuotaScope,
  selectionOptions?: CodexAccountUsabilityOptions,
  commitSharedSelection = true,
): string {
  const threshold = getEffectiveCodexAutoSwitchThreshold(config, active);
  if (threshold <= 0) return active;
  const quota = getAccountQuota(active);
  const activeUsage = computeCodexUsageScore(
    quota,
    getPoolAccountPlanForSelection(config, active, selectionOptions),
    now,
    codexAccountUsesCreditsAfterLimit(config, active),
  );
  // Unknown usage is not evidence that a user's explicit selection crossed the
  // threshold. Wait for quota priming instead of rotating among guesses.
  if (isUnknownUsage(activeUsage)) return active;
  if (activeUsage < threshold) return active;
  const best = pickLowerUsageAccount(config, active, activeUsage, now, quotaScope, selectionOptions);
  if (best !== active) {
    if (commitSharedSelection && !isIndependentCodexQuotaScope(quotaScope)
      && sharesActiveSelection(best, selectionOptions)) {
      setActiveCodexAccount(config, best);
    }
    return best;
  }

  return active;
}

export function shouldFailover(config: OcxConfig, accountId: string, now: number): boolean {
  const threshold = config.upstreamFailoverThreshold ?? 3;
  if (threshold <= 0) return false;
  dropSpentCredentialFailure(accountId);
  const health = getAccountHealth(accountId);
  if (health?.lastFailureAt && now - health.lastFailureAt > CODEX_FAILURE_WINDOW_MS) return false;
  return !!health && health.consecutiveFailures >= threshold;
}

export function isHealthySharedCodexSelection(
  config: OcxConfig,
  accountId: string,
  now: number,
  quotaScope: CodexQuotaScope | undefined,
  selectionOptions: CodexAccountUsabilityOptions | undefined,
): boolean {
  return isCodexAccountSelectable(config, accountId, now, quotaScope, selectionOptions)
    && hasCodexSharedStateQuotaHeadroom(config, accountId, quotaScope, selectionOptions, now)
    && !hasUnrecoveredCodexQuotaRefusal(accountId, quotaScope)
    && !shouldFailover(config, accountId, now);
}

export function strategySelectionOptionsForModelDetour(
  config: OcxConfig,
  now: number,
  quotaScope: CodexQuotaScope | undefined,
  selectionOptions: CodexAccountUsabilityOptions | undefined,
): CodexAccountUsabilityOptions | undefined {
  if (selectionOptions?.modelEligibleAccountIds === undefined) return selectionOptions;
  const sharedSelectionOptions = sharedStateSelectionOptions(selectionOptions) ?? {};
  return {
    ...selectionOptions,
    modelEligibleAccountIds: new Set(
      [...selectionOptions.modelEligibleAccountIds].filter(accountId =>
        isHealthySharedCodexSelection(
          config,
          accountId,
          now,
          quotaScope,
          sharedSelectionOptions,
        )
      ),
    ),
  };
}

export function applyFailureFailover(
  config: OcxConfig,
  active: string,
  now: number,
  quotaScope?: CodexQuotaScope,
  selectionOptions?: CodexAccountUsabilityOptions,
  commitSharedSelection = true,
): string {
  if (!shouldFailover(config, active, now) && !failureWindowSteersNewThreads(config, active, now)) return active;
  const best = pickAlternateCodexAccount(config, active, now, quotaScope, selectionOptions);
  if (best) {
    // The scope still routes away from the failing account — that is this request's
    // own decision — but an independent one must not persist a new shared active
    // account. recordCodexUpstreamOutcome only suppresses the promotion it makes at
    // the moment of the failure; the streak outlives the soft avoid, so a later
    // scoped resolve reaches here with the streak still tripped and would otherwise
    // move the shared cursor after all.
    if (commitSharedSelection && !isIndependentCodexQuotaScope(quotaScope)
      && sharesActiveSelection(best, selectionOptions)) {
      promoteActiveCodexAccount(config, best);
    }
    return best;
  }
  return active;
}
