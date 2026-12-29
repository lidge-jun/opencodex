import { peekRoundRobinAccount } from "../codex/pool-rotation";
import { resetNearWeightOf } from "../routing/machine-weighted-routing";
import type { OcxConfig } from "../types";
import { effectiveAnthropicAccountThresholdForInstance } from "./anthropic-account-threshold";
import { routeCandidates, type AnthropicRouteDecision } from "./anthropic-model-routes";
import {
  admitted, anthropicAccountAutoSwitchThresholdFor, anthropicAccountPoolConfigFor, anthropicPoolStrategyFor,
  getEligibleAccounts, isAnthropicPoolEnabledFor, stickyLimitForPool,
} from "./anthropic-routing-health";
import {
  anthropicQuotaWindow, compareScoredAccounts, usesDeclaredRouteOrder, type ScoredAccount,
} from "./anthropic-routing-score";
import { UNKNOWN_USAGE_SCORE, type AnthropicInstanceContext, type AnthropicQuotaWindow } from "./anthropic-routing-types";
import { normalizeAccountPriority, selectPriorityTier } from "./pool-kernel";
import { getAccountSet } from "./store";

function windowPercent(ctx: AnthropicInstanceContext, accountId: string, window: AnthropicQuotaWindow): number | undefined {
  const quota = ctx.quota.getCachedProviderAccountQuota(ctx.instance, accountId);
  const percent = window === "five-hour" ? quota?.fiveHourPercent : quota?.weeklyPercent;
  return typeof percent === "number" && Number.isFinite(percent) ? percent : undefined;
}

function windowScore(ctx: AnthropicInstanceContext, accountId: string, window: AnthropicQuotaWindow): number {
  const percent = windowPercent(ctx, accountId, window);
  return percent === undefined ? UNKNOWN_USAGE_SCORE : Math.max(0, Math.min(100, percent));
}

export function exhausted5h(ctx: AnthropicInstanceContext, accountId: string): boolean {
  const percent = windowPercent(ctx, accountId, "five-hour");
  return percent !== undefined && Math.max(0, Math.min(100, percent)) >= 100;
}

export function hasKnownUsage(ctx: AnthropicInstanceContext, config: OcxConfig, accountId: string, model?: string): boolean {
  if (model) {
    return hasKnownUsage(ctx, config, accountId)
      || ctx.quota.anthropicModelWeeklyPercent(ctx.quota.getCachedProviderAccountQuota(ctx.instance, accountId), model) !== undefined;
  }
  const window = anthropicQuotaWindow(anthropicAccountPoolConfigFor(ctx, config));
  if (window === "five-hour") return windowPercent(ctx, accountId, "five-hour") !== undefined;
  if (window === "weekly") return windowPercent(ctx, accountId, "weekly") !== undefined;
  return windowPercent(ctx, accountId, "five-hour") !== undefined || windowPercent(ctx, accountId, "weekly") !== undefined;
}

export function usageScore(ctx: AnthropicInstanceContext, config: OcxConfig, accountId: string, model?: string, rank = false): number {
  if (model) {
    const quota = ctx.quota.getCachedProviderAccountQuota(ctx.instance, accountId);
    const weeklyScale = rank && anthropicQuotaWindow(anthropicAccountPoolConfigFor(ctx, config)) !== "five-hour";
    const family = weeklyScale ? ctx.quota.anthropicModelRankPercent(quota, model) : ctx.quota.anthropicModelWeeklyPercent(quota, model);
    if (family === undefined) return usageScore(ctx, config, accountId);
    return hasKnownUsage(ctx, config, accountId) ? Math.max(family, usageScore(ctx, config, accountId)) : family;
  }
  const window = anthropicQuotaWindow(anthropicAccountPoolConfigFor(ctx, config));
  if (window === "five-hour") return windowScore(ctx, accountId, "five-hour");
  if (window === "weekly") return windowScore(ctx, accountId, "weekly");
  const scores = [
    ...(windowPercent(ctx, accountId, "five-hour") !== undefined ? [windowScore(ctx, accountId, "five-hour")] : []),
    ...(windowPercent(ctx, accountId, "weekly") !== undefined ? [windowScore(ctx, accountId, "weekly")] : []),
  ];
  return scores.length > 0 ? Math.max(...scores) : UNKNOWN_USAGE_SCORE;
}

export function isActiveUnderFillFirstThreshold(
  ctx: AnthropicInstanceContext,
  config: OcxConfig,
  accountId: string,
  model?: string,
  resolvedThreshold?: number,
): boolean {
  const threshold = resolvedThreshold ?? anthropicAccountAutoSwitchThresholdFor(ctx, config, accountId);
  if (threshold <= 0) return true;
  if (anthropicQuotaWindow(anthropicAccountPoolConfigFor(ctx, config)) === "weekly" && exhausted5h(ctx, accountId)) return false;
  if (!hasKnownUsage(ctx, config, accountId, model)) return true;
  return usageScore(ctx, config, accountId, model) < threshold;
}

function filterQuotaAvailableCandidates(
  ctx: AnthropicInstanceContext,
  config: OcxConfig,
  candidates: string[],
  model: string | undefined,
  allowZeroThresholdOn5hExhausted: (id: string) => boolean,
): string[] {
  const window = anthropicQuotaWindow(anthropicAccountPoolConfigFor(ctx, config));
  const available = window === "weekly"
    ? candidates.filter(id => !exhausted5h(ctx, id) || allowZeroThresholdOn5hExhausted(id))
    : candidates;
  const modelAvailable = model ? available.filter(id => !ctx.quota.anthropicModelExhausted(id, model)) : available;
  return modelAvailable.length > 0 ? modelAvailable : available.length > 0 ? available : candidates;
}

export function preferredTier(
  ctx: AnthropicInstanceContext,
  config: OcxConfig,
  ids: string[],
  decision: AnthropicRouteDecision | null,
  model?: string,
  set: { accounts: readonly { id: string; priority?: number }[] } | null = null,
): string[] {
  if (ids.length <= 1 || !isAnthropicPoolEnabledFor(ctx, config) || usesDeclaredRouteOrder(ids, decision)) return ids;
  const priorities = new Map<string, number>();
  for (const account of (set ?? getAccountSet(ctx.instance))?.accounts ?? []) {
    if (account.priority !== undefined) priorities.set(account.id, normalizeAccountPriority(account.priority));
  }
  if (priorities.size === 0) return ids;
  const tier = selectPriorityTier(
    ids,
    id => priorities.get(id) ?? 0,
    id => (!model || !ctx.quota.anthropicModelExhausted(id, model)) && isActiveUnderFillFirstThreshold(ctx, config, id, model),
  );
  return tier === ids ? ids : [...tier];
}

export function anthropicResetNearWeightOf(ctx: AnthropicInstanceContext, eligible: readonly string[], now: number) {
  return resetNearWeightOf(eligible, id => ctx.quota.getAnthropicResetNearQuota(ctx.instance, id, now), now);
}

export function pickLowestUsage(
  ctx: AnthropicInstanceContext,
  config: OcxConfig,
  excludeId: string | undefined,
  now: number,
  decision: AnthropicRouteDecision | null = null,
  model?: string,
  excludedAccountIds?: ReadonlySet<string>,
): string | null {
  const window = anthropicQuotaWindow(anthropicAccountPoolConfigFor(ctx, config));
  const unfiltered = preferredTier(
    ctx, config,
    routeCandidates(getEligibleAccounts(ctx, now, model), decision).filter(id => id !== excludeId && !excludedAccountIds?.has(id)),
    decision, model,
  );
  const availableOrFallback = filterQuotaAvailableCandidates(
    ctx, config, unfiltered, model,
    id => isAnthropicPoolEnabledFor(ctx, config) && anthropicAccountAutoSwitchThresholdFor(ctx, config, id) === 0,
  );
  const hasKnownUnderThreshold = isAnthropicPoolEnabledFor(ctx, config)
    && availableOrFallback.some(id => hasKnownUsage(ctx, config, id, model) && isActiveUnderFillFirstThreshold(ctx, config, id, model));
  const eligible = hasKnownUnderThreshold
    ? availableOrFallback.filter(id => isActiveUnderFillFirstThreshold(ctx, config, id, model))
    : availableOrFallback;
  if (eligible.length === 0) return null;
  const scored: ScoredAccount[] = eligible.map(accountId => ({
    accountId,
    hasKnownUsage: hasKnownUsage(ctx, config, accountId, model),
    score: usageScore(ctx, config, accountId, model, true),
    fiveHourTieBreak: window === "five-hour" ? 0 : windowScore(ctx, accountId, "five-hour"),
    knownFirst: window !== "five-hour",
  }));
  let best = scored[0]!;
  for (let i = 1; i < scored.length; i++) {
    if (compareScoredAccounts(scored[i]!, best) < 0) best = scored[i]!;
  }
  return best.accountId;
}

function pickNextFillFirstAccount(
  ctx: AnthropicInstanceContext,
  config: OcxConfig,
  afterId: string,
  eligible: string[],
  decision: AnthropicRouteDecision | null,
  model?: string,
): string | null {
  const candidates = filterQuotaAvailableCandidates(
    ctx, config, eligible, model, id => anthropicAccountAutoSwitchThresholdFor(ctx, config, id) === 0,
  );
  if (candidates.length === 0) return null;
  const routeOrder = usesDeclaredRouteOrder(eligible, decision);
  const ordered = routeOrder ? candidates : [...candidates].sort((a, b) => a.localeCompare(b));
  const set = getAccountSet(ctx.instance);
  const stableAll = routeOrder ? [...decision!.accounts] : set ? [...set.accounts.map(a => a.id)].sort((a, b) => a.localeCompare(b)) : ordered;
  const startIdx = stableAll.indexOf(afterId);
  if (startIdx < 0) {
    return ordered.find(id => isActiveUnderFillFirstThreshold(ctx, config, id, model)) ?? ordered[0] ?? null;
  }
  let fallback: string | null = null;
  for (let step = 1; step <= stableAll.length; step++) {
    const candidate = stableAll[(startIdx + step) % stableAll.length]!;
    if (!candidates.includes(candidate)) continue;
    if (!fallback) fallback = candidate;
    if (isActiveUnderFillFirstThreshold(ctx, config, candidate, model)) return candidate;
  }
  return fallback ?? ordered[0] ?? null;
}

function pickFillFirstAccount(
  ctx: AnthropicInstanceContext,
  config: OcxConfig,
  now: number,
  decision: AnthropicRouteDecision | null,
  model?: string,
): string | null {
  const eligible = preferredTier(ctx, config, routeCandidates(getEligibleAccounts(ctx, now, model), decision), decision, model);
  if (eligible.length === 0) return null;
  const set = getAccountSet(ctx.instance);
  const active = set?.activeAccountId;
  if (active && eligible.includes(active) && (!model || !ctx.quota.anthropicModelExhausted(active, model))
    && isActiveUnderFillFirstThreshold(ctx, config, active, model)) return active;
  if (!active || !set) {
    const ordered = usesDeclaredRouteOrder(eligible, decision) ? eligible : [...eligible].sort((a, b) => a.localeCompare(b));
    return ordered.find(id => isActiveUnderFillFirstThreshold(ctx, config, id, model)) ?? ordered[0] ?? null;
  }
  return pickNextFillFirstAccount(ctx, config, active, eligible, decision, model);
}

export function roundRobinPlacementCandidates(
  ctx: AnthropicInstanceContext,
  config: OcxConfig,
  eligible: string[],
  strategy: "round-robin" | "reset-near-weighted",
  model?: string,
): string[] {
  if (strategy !== "round-robin") {
    const modelAvailable = model ? eligible.filter(id => !ctx.quota.anthropicModelExhausted(id, model)) : eligible;
    return modelAvailable.length > 0 ? modelAvailable : eligible;
  }
  if (eligible.length === 0) return eligible;
  const accountsById = new Map((getAccountSet(ctx.instance)?.accounts ?? []).map(row => [row.id, row]));
  const thresholdOf = (id: string) => effectiveAnthropicAccountThresholdForInstance(ctx.instance, config, accountsById.get(id));
  const base = filterQuotaAvailableCandidates(ctx, config, eligible, model, id => thresholdOf(id) === 0);
  const withHeadroom = base.filter(id => isActiveUnderFillFirstThreshold(ctx, config, id, model, thresholdOf(id)));
  return withHeadroom.length > 0 ? withHeadroom : base;
}

export function pickUnboundStrategyAccount(
  ctx: AnthropicInstanceContext,
  config: OcxConfig,
  now: number,
  decision: AnthropicRouteDecision | null,
  model?: string,
): { accountId: string; reason: "round-robin" | "fill-first" } | null {
  const strategy = anthropicPoolStrategyFor(ctx, config);
  if (strategy === "quota") return null;
  if (strategy === "round-robin" || strategy === "reset-near-weighted") {
    const eligible = preferredTier(ctx, config, routeCandidates(getEligibleAccounts(ctx, now, model), decision), decision, model);
    const candidates = roundRobinPlacementCandidates(ctx, config, eligible, strategy, model);
    const weightOf = strategy === "reset-near-weighted" ? anthropicResetNearWeightOf(ctx, candidates, now) : undefined;
    const picked = peekRoundRobinAccount(ctx.poolKey, candidates, stickyLimitForPool(ctx, config), weightOf);
    return picked ? { accountId: picked, reason: "round-robin" } : null;
  }
  if (strategy === "fill-first") {
    const picked = pickFillFirstAccount(ctx, config, now, decision, model);
    return picked ? { accountId: picked, reason: "fill-first" } : null;
  }
  return null;
}

export function pickAlternateAccount(
  ctx: AnthropicInstanceContext,
  config: OcxConfig,
  excludeId: string,
  now: number,
  decision: AnthropicRouteDecision | null,
  model?: string,
  excludedAccountIds?: ReadonlySet<string>,
): string | null {
  if (!admitted(ctx, config)) return null;
  const strategy = isAnthropicPoolEnabledFor(ctx, config) ? anthropicPoolStrategyFor(ctx, config) : "quota";
  const eligible = preferredTier(
    ctx, config,
    routeCandidates(getEligibleAccounts(ctx, now, model), decision).filter(id => id !== excludeId && !excludedAccountIds?.has(id)),
    decision, model,
  );
  if (strategy === "round-robin" || strategy === "reset-near-weighted") {
    const weightOf = strategy === "reset-near-weighted" ? anthropicResetNearWeightOf(ctx, eligible, now) : undefined;
    return peekRoundRobinAccount(ctx.poolKey, eligible, stickyLimitForPool(ctx, config), weightOf);
  }
  if (strategy === "fill-first") return pickNextFillFirstAccount(ctx, config, excludeId, eligible, decision, model);
  return pickLowestUsage(ctx, config, excludeId, now, decision, model, excludedAccountIds);
}
