import { notePoolRotationSuccess, pickRoundRobinAccount, seedPoolRotationAccount } from "../codex/pool-rotation";
import type { subscribeAccountSelections, subscribeOAuthAccountRoutingPolicyChanges } from "../lib/account-selection-events";
import type { GenerationContext } from "../lib/state-store-sweeper";
import type { OcxConfig } from "../types";
import { routeCandidates, type AnthropicRouteDecision } from "./anthropic-model-routes";
import {
  admitted, anthropicAccountAutoSwitchThresholdFor, anthropicAccountPoolConfigFor, anthropicPoolStrategyFor,
  buildPoolCooldownError, getEligibleAccounts, isAnthropicPoolEnabledFor, isCooled, isPoolCredentialUsable,
  stickyLimitForPool,
} from "./anthropic-routing-health";
import {
  anthropicResetNearWeightOf, exhausted5h, hasKnownUsage, pickLowestUsage, pickUnboundStrategyAccount,
  preferredTier, roundRobinPlacementCandidates, usageScore,
} from "./anthropic-routing-picker";
import { anthropicQuotaWindow, normalizeAffinityComponent, type OAuthAccountSelection } from "./anthropic-routing-score";
import {
  MAX_PLACEMENTS, PLACEMENT_TTL_MS, type AnthropicAccountSelection, type AnthropicAccountSelectionReason,
  type AnthropicInstanceContext, type AnthropicSelectionRoutingOptions,
} from "./anthropic-routing-types";
import { AFFINITY_IDLE_TTL_MS, anthropicAffinityDigest } from "./anthropic-session-affinity-store";
import {
  captureOAuthAccountSelection, commitOAuthAccountSelection, getAccountCredentialWithStatus,
  getAccountSet, sameAutomaticSelectionLine,
} from "./store";
import type { ProviderAccountSet } from "./types";

const affinityKey = (ctx: AnthropicInstanceContext, key: string | null | undefined) =>
  anthropicAffinityDigest(ctx.instance, normalizeAffinityComponent(key));

const placementKey = (ctx: AnthropicInstanceContext, options: AnthropicSelectionRoutingOptions): string | null => {
  const key = affinityKey(ctx, options.sessionKey);
  return key ? JSON.stringify([key, options.routeDecision?.accounts ?? null]) : null;
};

export function bindSessionAffinity(
  ctx: AnthropicInstanceContext,
  sessionKey: string | null | undefined,
  accountId: string,
  now = Date.now(),
): void {
  const key = affinityKey(ctx, sessionKey);
  if (!key || !normalizeAffinityComponent(accountId)) return;
  ctx.sessionAffinity.set(key, { accountId, lastUsedAt: now });
}

export function clearSessionAffinityForAccount(ctx: AnthropicInstanceContext, accountId: string): void {
  ctx.sessionAffinity.invalidate(getAccountSet(ctx.instance), id => id !== accountId);
  ctx.quorumCache = null;
}

function tryManualSelection(
  ctx: AnthropicInstanceContext,
  sessionKey: string | null | undefined,
  set: ProviderAccountSet,
  eligible: string[],
  now: number,
  decision: AnthropicRouteDecision | null,
  model?: string,
): AnthropicAccountSelection | null {
  if (!ctx.manualPreference || ctx.sessionAffinity.get(affinityKey(ctx, sessionKey), set, now)) return null;
  if (ctx.manualPreference.accountId !== set.activeAccountId || ctx.manualPreference.revision !== set.selectionRevision) {
    ctx.manualPreference = null;
    return null;
  }
  const chosen = ctx.manualPreference.accountId;
  const quota = ctx.quota.getCachedProviderAccountQuota(ctx.instance, chosen);
  if (!ctx.quota.anthropicModelPercents(quota, model).some(percent => percent >= 100) && eligible.includes(chosen)) {
    return { accountId: chosen, reason: "manual", routePosition: decision?.position };
  }
  return null;
}

function trySessionAffinitySelection(
  ctx: AnthropicInstanceContext,
  key: string | null | undefined,
  set: ProviderAccountSet,
  eligible: string[],
  now: number,
  decision: AnthropicRouteDecision | null,
  model?: string,
): AnthropicAccountSelection | null {
  if (!key) return null;
  const affined = ctx.sessionAffinity.get(key, set, now);
  if (!affined || now - affined.lastUsedAt > AFFINITY_IDLE_TTL_MS) return null;
  const stillThere = set.accounts.some(a => a.id === affined.accountId && a.paused !== true && a.needsReauth !== true);
  const stillUsable = stillThere && !isCooled(ctx, affined.accountId, now) && isPoolCredentialUsable(ctx, affined.accountId, now);
  if (stillUsable && eligible.includes(affined.accountId) && (!model || !ctx.quota.anthropicModelExhausted(affined.accountId, model))) {
    ctx.sessionAffinity.set(key, { ...affined, lastUsedAt: now }, set);
    return { accountId: affined.accountId, reason: "affinity", routePosition: decision?.position };
  }
  if (!stillUsable) ctx.sessionAffinity.delete(key);
  return null;
}

function resolveQuotaStrategySelection(
  ctx: AnthropicInstanceContext,
  config: OcxConfig,
  set: ProviderAccountSet,
  eligible: string[],
  preferred: string[],
  now: number,
  decision: AnthropicRouteDecision | null,
  model?: string,
): AnthropicAccountSelection {
  const threshold = anthropicAccountAutoSwitchThresholdFor(ctx, config, set.activeAccountId);
  const activeUsable = set.accounts.some(a => a.id === set.activeAccountId && a.needsReauth !== true)
    && !isCooled(ctx, set.activeAccountId, now) && eligible.includes(set.activeAccountId)
    && (!model || !ctx.quota.anthropicModelExhausted(set.activeAccountId, model));
  const activeOk = activeUsable && preferred.includes(set.activeAccountId);
  let accountId: string | null = null;
  let reason: AnthropicAccountSelectionReason = "none";

  if (threshold > 0) {
    const window = anthropicQuotaWindow(anthropicAccountPoolConfigFor(ctx, config));
    if (activeOk && !(window === "weekly" && exhausted5h(ctx, set.activeAccountId))
      && (!hasKnownUsage(ctx, config, set.activeAccountId, model) || usageScore(ctx, config, set.activeAccountId, model) < threshold)) {
      accountId = set.activeAccountId;
      reason = "active";
    } else {
      const picked = pickLowestUsage(ctx, config, undefined, now, decision, model);
      if (picked) {
        accountId = picked;
        reason = activeOk && picked === set.activeAccountId ? "active" : "lowest-usage";
      } else if (activeOk) {
        accountId = set.activeAccountId;
        reason = "active";
      }
    }
  } else if (activeOk) {
    accountId = set.activeAccountId;
    reason = "active";
  } else {
    const picked = pickLowestUsage(ctx, config, set.activeAccountId, now, decision, model);
    if (picked) {
      accountId = picked;
      reason = activeUsable ? "lowest-usage" : "only-eligible";
    } else if (activeUsable) {
      accountId = set.activeAccountId;
      reason = "active";
    }
  }

  if (!accountId) {
    const anyCooled = set.accounts.some(a => !a.paused && (!decision || decision.accounts.includes(a.id)) && isCooled(ctx, a.id, now));
    return { accountId: null, reason: anyCooled ? "all-cooled" : "none", routePosition: decision?.position };
  }
  return { accountId, reason, routePosition: decision?.position };
}

function classifyEmptyEligibleSelection(
  ctx: AnthropicInstanceContext,
  set: ProviderAccountSet,
  now: number,
  decision: AnthropicRouteDecision | null,
  model?: string,
): AnthropicAccountSelection | null {
  const recoverable = set.accounts.filter(account => (!decision || decision.fallback || decision.accounts.includes(account.id))
    && account.paused !== true && account.needsReauth !== true && isPoolCredentialUsable(ctx, account.id, now));
  const cooled = recoverable.length > 0 && recoverable.every(account =>
    isCooled(ctx, account.id, now) || ctx.quota.anthropicRatePauseUntil(account.id, now) || ctx.quota.anthropicFamilyRejected(account.id, model, now));
  if (!cooled && !decision) return null;
  return { accountId: null, reason: cooled ? "all-cooled" : "none", routePosition: decision?.position };
}

function resolvePoolDisabledSelection(
  ctx: AnthropicInstanceContext,
  set: ProviderAccountSet,
  eligible: string[],
  now: number,
  model?: string,
): AnthropicAccountSelection {
  const active = set.accounts.find(account => account.id === set.activeAccountId);
  if (active?.paused || isCooled(ctx, set.activeAccountId, now) || ctx.quota.anthropicRatePauseUntil(set.activeAccountId, now)
    || ctx.quota.anthropicFamilyRejected(set.activeAccountId, model, now)) {
    return { accountId: eligible[0] ?? null, reason: eligible.length > 0 ? "only-eligible" : "none" };
  }
  return { accountId: set.activeAccountId, reason: "pool-disabled" };
}

export function resolveAccountForSession(
  ctx: AnthropicInstanceContext,
  sessionKey: string | null | undefined,
  config: OcxConfig,
  now = Date.now(),
  decision: AnthropicRouteDecision | null = null,
  model?: string,
): AnthropicAccountSelection {
  if (!admitted(ctx, config)) return { accountId: null, reason: "none", routePosition: decision?.position };
  const set = getAccountSet(ctx.instance);
  if (!set || set.accounts.length === 0) return { accountId: null, reason: "none", ...(decision ? { routePosition: decision.position } : {}) };
  const scoped = decision && !decision.fallback ? set.accounts.filter(account => decision.accounts.includes(account.id)) : set.accounts;
  if (scoped.length > 0 && scoped.every(account => account.paused === true)) {
    return { accountId: null, reason: "paused", routePosition: decision?.position };
  }
  if (ctx.manualPreference === undefined) {
    ctx.manualPreference = set.selectionRevision !== undefined && set.priorityRevision !== set.selectionRevision
      ? { accountId: set.activeAccountId, revision: set.selectionRevision } : null;
  }
  const eligible = routeCandidates(getEligibleAccounts(ctx, now, model), decision);
  if (eligible.length === 0) {
    const empty = classifyEmptyEligibleSelection(ctx, set, now, decision, model);
    if (empty) return empty;
  }
  if (!isAnthropicPoolEnabledFor(ctx, config)) return resolvePoolDisabledSelection(ctx, set, eligible, now, model);
  const manual = tryManualSelection(ctx, sessionKey, set, eligible, now, decision, model);
  if (manual) return manual;
  const key = affinityKey(ctx, sessionKey);
  const affined = trySessionAffinitySelection(ctx, key, set, eligible, now, decision, model);
  if (affined) return affined;
  const strategy = anthropicPoolStrategyFor(ctx, config);
  const preferred = preferredTier(ctx, config, eligible, decision, model, set);
  if (!key && (strategy === "round-robin" || strategy === "fill-first" || strategy === "reset-near-weighted")) {
    const activeOk = set.accounts.some(a => a.id === set.activeAccountId && a.needsReauth !== true)
      && !isCooled(ctx, set.activeAccountId, now) && preferred.includes(set.activeAccountId)
      && (!model || !ctx.quota.anthropicModelExhausted(set.activeAccountId, model));
    if (activeOk) return { accountId: set.activeAccountId, reason: "active", routePosition: decision?.position };
  }
  const strategyPick = pickUnboundStrategyAccount(ctx, config, now, decision, model);
  if (strategyPick) return { accountId: strategyPick.accountId, reason: strategyPick.reason, routePosition: decision?.position };
  return resolveQuotaStrategySelection(ctx, config, set, eligible, preferred, now, decision, model);
}

export async function resolveDispatchAccountId(
  ctx: AnthropicInstanceContext,
  config: OcxConfig,
  sessionKey: string | null = null,
  decision: AnthropicRouteDecision | null = null,
  model?: string,
): Promise<string> {
  const now = Date.now();
  const selection = resolveAccountForSession(ctx, sessionKey, config, now, decision, model);
  if (selection.reason === "all-cooled") throw buildPoolCooldownError(ctx, now, decision, model);
  if (selection.reason === "paused" || !selection.accountId || !getEligibleAccounts(ctx, now, model).includes(selection.accountId)) {
    const { OAuthAccountPausedError, OAuthLoginRequiredError } = await import("./index");
    const active = getAccountSet(ctx.instance)?.activeAccountId;
    if (selection.reason === "paused" || (!isAnthropicPoolEnabledFor(ctx, config) && active
      && getAccountCredentialWithStatus(ctx.instance, active)?.paused)) throw new OAuthAccountPausedError();
    throw new OAuthLoginRequiredError(ctx.instance);
  }
  return selection.accountId;
}

function advanceRotation(ctx: AnthropicInstanceContext, accountId: string, options: AnthropicSelectionRoutingOptions): void {
  const rotationStrategy = anthropicPoolStrategyFor(ctx, options.config);
  const weighted = rotationStrategy === "reset-near-weighted";
  if (options.reason === "affinity" || !(rotationStrategy === "round-robin" || (weighted && options.reason !== "active"))) return;
  const limit = stickyLimitForPool(ctx, options.config);
  const now = Date.now();
  const eligible = preferredTier(ctx, options.config, routeCandidates(getEligibleAccounts(ctx, now, options.model), options.routeDecision ?? null), options.routeDecision ?? null, options.model);
  const candidates = options.reason === "round-robin" || weighted
    ? roundRobinPlacementCandidates(ctx, options.config, eligible, rotationStrategy, options.model)
    : eligible;
  const weightOf = weighted ? anthropicResetNearWeightOf(ctx, candidates, now) : undefined;
  const picked = pickRoundRobinAccount(ctx.poolKey, candidates, limit, weightOf);
  if (picked !== accountId) seedPoolRotationAccount(ctx.poolKey, accountId);
  notePoolRotationSuccess(ctx.poolKey, accountId, limit);
}

export function takeRotationTurn(
  ctx: AnthropicInstanceContext,
  selection: AnthropicAccountSelection,
  options: AnthropicSelectionRoutingOptions,
): AnthropicAccountSelection {
  if (!selection.accountId || selection.reason === "affinity" || !isAnthropicPoolEnabledFor(ctx, options.config)) return selection;
  const key = placementKey(ctx, options);
  const current = captureOAuthAccountSelection(ctx.instance);
  const now = Date.now();
  const placed = key ? ctx.placements.get(key) : undefined;
  if (placed && selection.reason !== "manual" && current && now - placed.at <= PLACEMENT_TTL_MS
    && sameAutomaticSelectionLine(ctx.instance, placed.selection, current)
    && routeCandidates(getEligibleAccounts(ctx, now, options.model), options.routeDecision ?? null).includes(placed.accountId)
    && !(options.model && ctx.quota.anthropicModelExhausted(placed.accountId, options.model))) {
    return { ...selection, accountId: placed.accountId, reason: "affinity" };
  }
  advanceRotation(ctx, selection.accountId, { ...options, reason: selection.reason });
  if (key && current) {
    for (const [id, entry] of ctx.placements) {
      if (now - entry.at > PLACEMENT_TTL_MS || ctx.placements.size >= MAX_PLACEMENTS) ctx.placements.delete(id);
    }
    ctx.placements.set(key, { accountId: selection.accountId, selection: current, at: now });
  }
  return selection;
}

function shouldPreserveBoundAffinity(
  ctx: AnthropicInstanceContext,
  bound: { accountId: string; lastUsedAt: number },
  accountId: string,
  options: AnthropicSelectionRoutingOptions,
): boolean {
  if (bound.accountId === accountId) return false;
  const eligibleAtCommit = options.routeDecision ? getEligibleAccounts(ctx) : [];
  const preserveExcluded = Boolean(options.routeDecision) && Date.now() - bound.lastUsedAt <= AFFINITY_IDLE_TTL_MS
    && eligibleAtCommit.includes(bound.accountId)
    && !routeCandidates(eligibleAtCommit, options.routeDecision ?? null).includes(bound.accountId);
  if (preserveExcluded) return true;
  if (options.model && ctx.quota.anthropicModelExhausted(bound.accountId, options.model)) return false;
  const preservePaused = ctx.quota.anthropicRatePauseUntil(bound.accountId) !== undefined
    || ctx.quota.anthropicRatePausedRecently(bound.accountId) || ctx.quota.anthropicFamilyRejected(bound.accountId, options.model);
  if (preservePaused) return true;
  return options.preserveSessionAffinity === true && getEligibleAccounts(ctx, Date.now(), options.model).includes(bound.accountId);
}

export function commitSelectionRouting(
  ctx: AnthropicInstanceContext,
  accountId: string,
  expectedSelection: OAuthAccountSelection,
  committed: OAuthAccountSelection,
  options: AnthropicSelectionRoutingOptions,
): boolean {
  if (!admitted(ctx, options.config)) return false;
  if (getAccountCredentialWithStatus(ctx.instance, accountId)?.paused || committed.accountId !== accountId
    || (options.routeDecision && !routeCandidates(getEligibleAccounts(ctx, Date.now(), options.model), options.routeDecision).includes(accountId))) {
    return false;
  }
  const current = captureOAuthAccountSelection(ctx.instance);
  if (!current || !(current.accountId === committed.accountId && current.revision === committed.revision
    || isAnthropicPoolEnabledFor(ctx, options.config) && sameAutomaticSelectionLine(ctx.instance, committed, current))) return false;
  if (isAnthropicPoolEnabledFor(ctx, options.config)) {
    if (!options.rotationTurnTaken) advanceRotation(ctx, accountId, options);
    const key = affinityKey(ctx, options.sessionKey);
    const placement = placementKey(ctx, options);
    if (placement && ctx.placements.get(placement)?.accountId === accountId) ctx.placements.delete(placement);
    const bound = key ? ctx.sessionAffinity.get(key) : undefined;
    if (key && bound && shouldPreserveBoundAffinity(ctx, bound, accountId, options)) {
      ctx.sessionAffinity.set(key, { ...bound, lastUsedAt: Date.now() });
    } else {
      bindSessionAffinity(ctx, options.sessionKey, accountId);
    }
  }
  if (ctx.manualPreference === undefined || (ctx.manualPreference?.accountId === expectedSelection.accountId
    && ctx.manualPreference.revision === expectedSelection.revision)) ctx.manualPreference = null;
  return true;
}

export async function promoteActiveAccount(
  ctx: AnthropicInstanceContext,
  accountId: string,
  expectedSelection: OAuthAccountSelection | null,
  options: AnthropicSelectionRoutingOptions,
): Promise<OAuthAccountSelection | null> {
  if (!admitted(ctx, options.config)) return null;
  if (!expectedSelection || !routeCandidates(getEligibleAccounts(ctx, Date.now(), options.model), options.routeDecision ?? null).includes(accountId)) return null;
  const committed = await commitOAuthAccountSelection(ctx.instance, accountId, {
    expectedSelection, expectedCredentialGeneration: options.expectedCredentialGeneration, requireUsableAccount: true,
  });
  if (!committed) return null;
  return commitSelectionRouting(ctx, accountId, expectedSelection, committed, options) ? committed : null;
}

function requestSessionAffinityReset(ctx: AnthropicInstanceContext): void {
  ctx.sessionAffinity.clear();
  ctx.placements.clear();
  ctx.manualSelectionGeneration++;
  ctx.manualResetPending = true;
}

export function resetRoutingForManualSelection(ctx: AnthropicInstanceContext, accountId: string): void {
  requestSessionAffinityReset(ctx);
  ctx.manualPreference = captureOAuthAccountSelection(ctx.instance);
  seedPoolRotationAccount(ctx.poolKey, accountId);
  ctx.quorumCache = null;
}

export async function flushManualSelectionReset(ctx: AnthropicInstanceContext): Promise<boolean> {
  if (!ctx.manualResetPending) return true;
  const generation = ctx.manualSelectionGeneration;
  const persisted = await ctx.sessionAffinity.flushConfirmed();
  if (persisted && generation === ctx.manualSelectionGeneration) ctx.manualResetPending = false;
  return persisted && generation === ctx.manualSelectionGeneration;
}

export async function resetSessionAffinityConfirmed(ctx: AnthropicInstanceContext): Promise<boolean> {
  requestSessionAffinityReset(ctx);
  return flushManualSelectionReset(ctx);
}

export async function flushAccountPause(ctx: AnthropicInstanceContext): Promise<boolean> {
  ctx.sessionAffinity.invalidate();
  if (ctx.manualResetPending) return flushManualSelectionReset(ctx);
  return ctx.sessionAffinity.flushConfirmed();
}

export function clearAccountPoolState(ctx: AnthropicInstanceContext): void {
  for (const [id] of ctx.upstreamHealth) ctx.quota.noteAnthropicCooldownMutation(id);
  ctx.upstreamHealth.clear();
  ctx.quota.clearAnthropicRatePauses();
  ctx.quota.clearAnthropicFamilyQuota();
  ctx.quota.clearAnthropicCooldownGenerations();
  ctx.sessionAffinity.resetMemory();
  ctx.placements.clear();
  ctx.manualPreference = undefined;
  ctx.manualSelectionGeneration++;
  ctx.manualResetPending = false;
  ctx.quorumCache = null;
}

export function handlePauseEvent(ctx: AnthropicInstanceContext): void {
  ctx.quorumCache = null;
  ctx.sessionAffinity.invalidate();
}

export function handlePolicyEvent(
  ctx: AnthropicInstanceContext,
  event: Parameters<Parameters<typeof subscribeOAuthAccountRoutingPolicyChanges>[0]>[0],
): void {
  if (event.provider !== ctx.instance || !ctx.manualPreference) return;
  if (ctx.manualPreference.accountId !== event.before.accountId || ctx.manualPreference.revision !== event.before.revision) return;
  ctx.manualPreference = event.after.accountId === ctx.manualPreference.accountId ? { ...event.after } : null;
}

export function handleSelectionEvent(
  ctx: AnthropicInstanceContext,
  event: Parameters<Parameters<typeof subscribeAccountSelections>[0]>[0],
): void {
  if (event.provider !== ctx.instance || event.kind !== "oauth") return;
  const snapshot = getAccountSet(ctx.instance);
  ctx.sessionAffinity.invalidate(snapshot);
  if (!ctx.manualPreference) return;
  if (snapshot?.activeAccountId !== ctx.manualPreference.accountId || snapshot.selectionRevision !== ctx.manualPreference.revision) {
    ctx.manualPreference = null;
  }
}

export function reconcileInstanceState(ctx: AnthropicInstanceContext, context: GenerationContext, config?: OcxConfig): number {
  let removed = 0;
  const valid = (id: string) => context.oauthAccountKeys.has(`${ctx.instance}\0${id}`) && (!config || admitted(ctx, config));
  for (const [id] of ctx.upstreamHealth) {
    if (valid(id)) continue;
    ctx.quota.noteAnthropicCooldownMutation(id);
    ctx.upstreamHealth.delete(id);
    removed++;
  }
  removed += ctx.sessionAffinity.invalidate(getAccountSet(ctx.instance), valid);
  if (ctx.manualPreference && !valid(ctx.manualPreference.accountId)) { ctx.manualPreference = null; removed++; }
  if (removed > 0) ctx.manualSelectionGeneration++;
  ctx.quorumCache = null;
  return removed;
}
