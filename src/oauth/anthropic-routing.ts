/** Opt-in Anthropic OAuth account pool: sticky affinity, shared-quota failover, and strategy selection. */
import {
  subscribeAccountSelections, subscribeOAuthAccountPauseChanges, subscribeOAuthAccountRoutingPolicyChanges,
} from "../lib/account-selection-events";
import type { GenerationContext } from "../lib/state-store-sweeper";
import { configuredAnthropicInstance, isAnthropicInstanceId, type AnthropicInstanceId } from "../providers/anthropic-instance";
import { getCachedProviderAccountQuota } from "../providers/quota";
import { getAnthropicResetNearQuota } from "../providers/quota/account-cache";
import { anthropicCooldownRecoveryFor, clearAllAnthropicCooldownGenerations } from "../providers/quota/anthropic-cooldown-recovery";
import type { ProviderQuota } from "../providers/quota-types";
import type { OcxConfig } from "../types";
import {
  anthropicModelPercents, anthropicModelQuotaFor, anthropicModelRankPercent, anthropicModelWeeklyPercent,
  clearAllAnthropicFamilyQuota,
} from "./anthropic-model-quota";
import { resolveAnthropicModelRouteForInstance, type AnthropicRouteDecision } from "./anthropic-model-routes";
import { anthropicRatePolicyFor, clearAllAnthropicRatePauses } from "./anthropic-rate-limit-policy";
import {
  admitted, anthropicAccountAutoSwitchThresholdFor, anthropicAccountPoolConfigFor, anthropicAutoSwitchThresholdFor,
  buildPoolCooldownError, canRefreshPoolAccount, captureCooldownRecovery, clearAccountCooldown,
  clearAccountCooldownForReset, forgetFailoverQuorum, getAccountHealthSnapshot, getEligibleAccounts,
  getPoolAccessSnapshot, getPoolAccessToken, getPoolRetryAfterSeconds, hasFailoverQuorum, isAnthropicPoolEnabledFor,
  poolUsageLimitAfterRefusal, recordRefusalCooldown, settleCooldownRecovery, sweepExpiredRoutingHealth,
} from "./anthropic-routing-health";
import { pickAlternateAccount, pickLowestUsage } from "./anthropic-routing-picker";
import {
  anthropicQuotaWindow, formatAnthropicAccountOrdinal, formatAnthropicProviderForLog,
  normalizeAccountPoolQuotaWindow, parseAccountPoolQuotaWindow, type OAuthAccountSelection,
} from "./anthropic-routing-score";
import {
  bindSessionAffinity, clearAccountPoolState, clearSessionAffinityForAccount, commitSelectionRouting,
  flushAccountPause, flushManualSelectionReset, handlePauseEvent, handlePolicyEvent, handleSelectionEvent,
  promoteActiveAccount, reconcileInstanceState, resetRoutingForManualSelection, resetSessionAffinityConfirmed,
  resolveAccountForSession, resolveDispatchAccountId, takeRotationTurn,
} from "./anthropic-routing-session";
import {
  ANTHROPIC_POOL_MAX_FAILOVERS_PER_REQUEST, AnthropicAccountCooldownError, RoutingMap,
  type AccountHealth, type AnthropicAccountPoolConfig, type AnthropicAccountSelection,
  type AnthropicAccountSelectionReason, type AnthropicCooldownRecoveryClaim,
  type AnthropicCooldownRecoverySettlement, type AnthropicInstanceContext, type AnthropicQuotaBridge,
  type AnthropicQuotaWindow, type AnthropicRateLimitHeaders, type AnthropicSelectionRoutingOptions,
} from "./anthropic-routing-types";
import { AnthropicSessionAffinityStore } from "./anthropic-session-affinity-store";
import type { OAuthAccessSnapshot } from "./index";
import { anthropicPoolKey } from "./pool-kernel";
import { oauthSessionKeyFromParts as anthropicSessionKeyFromParts } from "./session-affinity-key";
import { getAccountCredentialWithStatus } from "./store";

export {
  ANTHROPIC_POOL_MAX_FAILOVERS_PER_REQUEST, AnthropicAccountCooldownError, anthropicQuotaWindow,
  anthropicSessionKeyFromParts, formatAnthropicAccountOrdinal, formatAnthropicProviderForLog,
  normalizeAccountPoolQuotaWindow, parseAccountPoolQuotaWindow,
};
export type {
  AnthropicAccountPoolConfig, AnthropicAccountSelection, AnthropicAccountSelectionReason,
  AnthropicCooldownRecoveryClaim, AnthropicCooldownRecoverySettlement, AnthropicQuotaWindow,
  AnthropicRateLimitHeaders, AnthropicSelectionRoutingOptions,
};

type RoutingFacadeSymbol =
  | "captureAnthropicManualSelectionGeneration" | "anthropicAccountPoolConfig" | "isAnthropicAccountPoolEnabled"
  | "anthropicAutoSwitchThreshold" | "anthropicAccountAutoSwitchThreshold" | "captureAnthropicCooldownRecovery"
  | "settleAnthropicCooldownRecovery" | "getAnthropicAccountHealthSnapshot" | "clearAnthropicAccountCooldown"
  | "clearAnthropicAccountCooldownForReset" | "sweepExpiredAnthropicRoutingHealth" | "clearAnthropicAccountPoolState"
  | "anthropicSessionAffinitySizeForTests" | "getEligibleAnthropicAccounts" | "hasAnthropicFailoverQuorum"
  | "forgetAnthropicFailoverQuorum" | "getAnthropicPoolRetryAfterSeconds" | "anthropicPoolCooldownError"
  | "anthropicPoolUsageLimitAfterRefusal" | "pickAlternateAnthropicAccount" | "resolveAnthropicAccountForSession"
  | "resolveAnthropicDispatchAccountId" | "bindAnthropicSessionAffinity" | "clearAnthropicSessionAffinityForAccount"
  | "rotateAnthropicAccountOn429" | "rotateAnthropicAccountOnRefusal" | "recordAnthropicAccount429"
  | "recordAnthropicAccountRefusal" | "promoteAnthropicActiveAccount" | "takeAnthropicRotationTurn"
  | "commitAnthropicSelectionRouting" | "resetAnthropicRoutingForManualSelection" | "flushAnthropicManualSelectionReset"
  | "resetAnthropicSessionAffinityConfirmed" | "flushAnthropicAccountPause" | "getAnthropicPoolAccessToken"
  | "getAnthropicPoolAccessSnapshot" | "canRefreshAnthropicPoolAccount";

export type AnthropicRouting = Readonly<{ instance: AnthropicInstanceId } & Pick<typeof import("./anthropic-routing"), RoutingFacadeSymbol>>;

type RoutingHandlers = {
  onPause(): void;
  onPolicy: Parameters<typeof subscribeOAuthAccountRoutingPolicyChanges>[0];
  onSelection: Parameters<typeof subscribeAccountSelections>[0];
  reconcile(context: GenerationContext, config?: OcxConfig): number;
};

const instances = new Map<AnthropicInstanceId, AnthropicRouting>();
const handlers = new Map<AnthropicInstanceId, RoutingHandlers>();

function buildQuotaBridge(instance: AnthropicInstanceId): AnthropicQuotaBridge {
  const family = anthropicModelQuotaFor(instance);
  const rate = anthropicRatePolicyFor(instance);
  const recovery = anthropicCooldownRecoveryFor(instance);
  return {
    ...family,
    ...rate,
    ...recovery,
    anthropicModelPercents,
    anthropicModelRankPercent,
    anthropicModelWeeklyPercent,
    getCachedProviderAccountQuota,
    getAnthropicResetNearQuota,
  };
}

function bindAnthropicRoutingFacade(
  ctx: AnthropicInstanceContext,
  refusals: Pick<
    AnthropicRouting,
    | "isAnthropicAccountPoolEnabled"
    | "hasAnthropicFailoverQuorum"
    | "rotateAnthropicAccountOnRefusal"
    | "recordAnthropicAccountRefusal"
  >,
): AnthropicRouting {
  const { instance } = ctx;
  return Object.freeze({
    instance,
    captureAnthropicManualSelectionGeneration: () => ctx.manualSelectionGeneration,
    anthropicAccountPoolConfig: (config: OcxConfig) => anthropicAccountPoolConfigFor(ctx, config),
    isAnthropicAccountPoolEnabled: refusals.isAnthropicAccountPoolEnabled,
    anthropicAutoSwitchThreshold: (config: OcxConfig) => anthropicAutoSwitchThresholdFor(ctx, config),
    anthropicAccountAutoSwitchThreshold: (config: OcxConfig, accountId: string) => anthropicAccountAutoSwitchThresholdFor(ctx, config, accountId),
    captureAnthropicCooldownRecovery: (accountId: string, now = Date.now()) => captureCooldownRecovery(ctx, accountId, now),
    settleAnthropicCooldownRecovery: (claim: AnthropicCooldownRecoveryClaim, quota: ProviderQuota) => settleCooldownRecovery(ctx, claim, quota),
    getAnthropicAccountHealthSnapshot: (accountId: string, now = Date.now()) => getAccountHealthSnapshot(ctx, accountId, now),
    clearAnthropicAccountCooldown: (accountId: string) => clearAccountCooldown(ctx, accountId),
    clearAnthropicAccountCooldownForReset: (accountId: string, claimedAt: number, clearedWindows: ReadonlySet<AnthropicQuotaWindow>) =>
      clearAccountCooldownForReset(ctx, accountId, claimedAt, clearedWindows),
    sweepExpiredAnthropicRoutingHealth: (now = Date.now()) => sweepExpiredRoutingHealth(ctx, now),
    clearAnthropicAccountPoolState: () => clearAccountPoolState(ctx),
    anthropicSessionAffinitySizeForTests: () => ctx.sessionAffinity.size,
    getEligibleAnthropicAccounts: (now = Date.now(), model?: string) => getEligibleAccounts(ctx, now, model),
    hasAnthropicFailoverQuorum: refusals.hasAnthropicFailoverQuorum,
    forgetAnthropicFailoverQuorum: () => forgetFailoverQuorum(ctx),
    getAnthropicPoolRetryAfterSeconds: (now = Date.now(), decision: AnthropicRouteDecision | null = null, model?: string) =>
      getPoolRetryAfterSeconds(ctx, now, decision, model),
    anthropicPoolCooldownError: (now = Date.now(), decision: AnthropicRouteDecision | null = null, model?: string) =>
      buildPoolCooldownError(ctx, now, decision, model),
    anthropicPoolUsageLimitAfterRefusal: (now = Date.now(), decision: AnthropicRouteDecision | null = null, model?: string) =>
      poolUsageLimitAfterRefusal(ctx, now, decision, model),
    pickAlternateAnthropicAccount: (config: OcxConfig, excludeId: string, now: number, decision: AnthropicRouteDecision | null, model?: string, excludedAccountIds?: ReadonlySet<string>) =>
      pickAlternateAccount(ctx, config, excludeId, now, decision, model, excludedAccountIds),
    resolveAnthropicAccountForSession: (sessionKey: string | null | undefined, config: OcxConfig, now = Date.now(), decision: AnthropicRouteDecision | null = null, model?: string) =>
      resolveAccountForSession(ctx, sessionKey, config, now, decision, model),
    resolveAnthropicDispatchAccountId: (config: OcxConfig, sessionKey: string | null = null, decision: AnthropicRouteDecision | null = null, model?: string) =>
      resolveDispatchAccountId(ctx, config, sessionKey, decision, model),
    bindAnthropicSessionAffinity: (sessionKey: string | null | undefined, accountId: string, now = Date.now()) =>
      bindSessionAffinity(ctx, sessionKey, accountId, now),
    clearAnthropicSessionAffinityForAccount: (accountId: string) => clearSessionAffinityForAccount(ctx, accountId),
    rotateAnthropicAccountOn429: (config: OcxConfig, failedAccountId: string, retryAfterHeader: string | null | undefined, sessionKey?: string | null, now = Date.now(), rateLimitHeaders?: AnthropicRateLimitHeaders | null, decision: AnthropicRouteDecision | null = null, model?: string) =>
      refusals.rotateAnthropicAccountOnRefusal(config, failedAccountId, 429, retryAfterHeader, sessionKey, now, rateLimitHeaders, decision, model),
    rotateAnthropicAccountOnRefusal: refusals.rotateAnthropicAccountOnRefusal,
    recordAnthropicAccount429: (config: OcxConfig, failedAccountId: string, retryAfterHeader: string | null | undefined, now = Date.now(), rateLimitHeaders?: AnthropicRateLimitHeaders | null) =>
      refusals.recordAnthropicAccountRefusal(config, failedAccountId, 429, retryAfterHeader, now, rateLimitHeaders),
    recordAnthropicAccountRefusal: refusals.recordAnthropicAccountRefusal,
    promoteAnthropicActiveAccount: (accountId: string, expectedSelection: OAuthAccountSelection | null, options: AnthropicSelectionRoutingOptions) =>
      promoteActiveAccount(ctx, accountId, expectedSelection, options),
    takeAnthropicRotationTurn: (selection: AnthropicAccountSelection, options: AnthropicSelectionRoutingOptions) =>
      takeRotationTurn(ctx, selection, options),
    commitAnthropicSelectionRouting: (accountId: string, expectedSelection: OAuthAccountSelection, committed: OAuthAccountSelection, options: AnthropicSelectionRoutingOptions) =>
      commitSelectionRouting(ctx, accountId, expectedSelection, committed, options),
    resetAnthropicRoutingForManualSelection: (accountId: string) => resetRoutingForManualSelection(ctx, accountId),
    flushAnthropicManualSelectionReset: () => flushManualSelectionReset(ctx),
    resetAnthropicSessionAffinityConfirmed: () => resetSessionAffinityConfirmed(ctx),
    flushAnthropicAccountPause: () => flushAccountPause(ctx),
    getAnthropicPoolAccessToken: (accountId: string) => getPoolAccessToken(ctx, accountId),
    getAnthropicPoolAccessSnapshot: (accountId: string) => getPoolAccessSnapshot(ctx, accountId),
    canRefreshAnthropicPoolAccount: (accountId: string) => canRefreshPoolAccount(ctx, accountId),
  });
}

function createAnthropicRouting(instance: AnthropicInstanceId): AnthropicRouting {
  const ctx: AnthropicInstanceContext = {
    instance,
    poolKey: anthropicPoolKey(instance),
    quota: buildQuotaBridge(instance),
    upstreamHealth: new RoutingMap<string, AccountHealth>(),
    sessionAffinity: new AnthropicSessionAffinityStore(instance),
    placements: new RoutingMap(),
    quorumCache: null,
    manualPreference: undefined,
    manualSelectionGeneration: 0,
    manualResetPending: false,
  };
  const isAnthropicAccountPoolEnabled = (config: OcxConfig) => isAnthropicPoolEnabledFor(ctx, config);
  const hasAnthropicFailoverQuorum = (now = Date.now()) => hasFailoverQuorum(ctx, now);

  function rotateAnthropicAccountOnRefusal(
    config: OcxConfig,
    failedAccountId: string,
    status: 429 | 403,
    retryAfterHeader: string | null | undefined,
    _sessionKey?: string | null,
    now = Date.now(),
    rateLimitHeaders?: AnthropicRateLimitHeaders | null,
    decision: AnthropicRouteDecision | null = null,
    model?: string,
    excludedAccountIds?: ReadonlySet<string>,
  ): string | null {
    if (!recordAnthropicAccountRefusal(config, failedAccountId, status, retryAfterHeader, now, rateLimitHeaders)) return null;
    const next = isAnthropicAccountPoolEnabled(config)
      ? pickAlternateAccount(ctx, config, failedAccountId, now, decision, model, excludedAccountIds)
      : pickLowestUsage(ctx, config, failedAccountId, now, null, model, excludedAccountIds);
    if (!next) {
      console.warn(`[${instance}-pool] ${decision ? `route:#${decision.position} ` : ""}no eligible replacement; returning ${status}`);
      return null;
    }
    console.warn(status === 403
      ? `[${instance}-pool] ${decision ? `route:#${decision.position} ` : ""}account unavailable (403); failing over`
      : `[${instance}-pool] ${decision ? `route:#${decision.position} ` : ""}429 on ${formatAnthropicAccountOrdinal(failedAccountId)}; failing over to ${formatAnthropicAccountOrdinal(next)}`);
    return next;
  }

  function recordAnthropicAccountRefusal(
    config: OcxConfig,
    failedAccountId: string,
    status: 429 | 403,
    retryAfterHeader: string | null | undefined,
    now = Date.now(),
    rateLimitHeaders?: AnthropicRateLimitHeaders | null,
  ): boolean {
    if (!admitted(ctx, config)) return false;
    if (!isAnthropicAccountPoolEnabled(config) && !hasAnthropicFailoverQuorum(now) && !getAccountCredentialWithStatus(instance, failedAccountId)?.paused) return false;
    return recordRefusalCooldown(ctx, failedAccountId, status, retryAfterHeader, now, rateLimitHeaders, id => clearSessionAffinityForAccount(ctx, id));
  }

  handlers.set(instance, {
    onPause: () => handlePauseEvent(ctx),
    onPolicy: event => handlePolicyEvent(ctx, event),
    onSelection: event => handleSelectionEvent(ctx, event),
    reconcile: (context, config) => reconcileInstanceState(ctx, context, config),
  });

  return bindAnthropicRoutingFacade(ctx, {
    isAnthropicAccountPoolEnabled,
    hasAnthropicFailoverQuorum,
    rotateAnthropicAccountOnRefusal,
    recordAnthropicAccountRefusal,
  });
}

export function anthropicRoutingFor(instance: AnthropicInstanceId): AnthropicRouting {
  let routing = instances.get(instance);
  if (!routing) { routing = createAnthropicRouting(instance); instances.set(instance, routing); }
  return routing;
}

export function sweepAllAnthropicRoutingHealth(now = Date.now()): number {
  let removed = 0;
  for (const routing of instances.values()) removed += routing.sweepExpiredAnthropicRoutingHealth(now);
  return removed;
}

export function reconcileAnthropicRoutingState(context: GenerationContext, config?: OcxConfig): number {
  let removed = 0;
  for (const handler of handlers.values()) removed += handler.reconcile(context, config);
  return removed;
}

export function clearAllAnthropicAccountPoolState(): void {
  for (const routing of instances.values()) routing.clearAnthropicAccountPoolState();
  clearAllAnthropicFamilyQuota();
  clearAllAnthropicRatePauses();
  clearAllAnthropicCooldownGenerations();
}

subscribeOAuthAccountPauseChanges(provider => { if (isAnthropicInstanceId(provider)) handlers.get(provider)?.onPause(); });
subscribeOAuthAccountRoutingPolicyChanges(event => { if (isAnthropicInstanceId(event.provider)) handlers.get(event.provider)?.onPolicy(event); });
subscribeAccountSelections(event => { if (isAnthropicInstanceId(event.provider)) handlers.get(event.provider)?.onSelection(event); });

const primary = () => anthropicRoutingFor("anthropic");
export const captureAnthropicManualSelectionGeneration = (): number => primary().captureAnthropicManualSelectionGeneration();
export const anthropicAccountPoolConfig = (config: OcxConfig): AnthropicAccountPoolConfig => primary().anthropicAccountPoolConfig(config);
export const isAnthropicAccountPoolEnabled = (config: OcxConfig): boolean => primary().isAnthropicAccountPoolEnabled(config);
export const anthropicAutoSwitchThreshold = (config: OcxConfig): number => primary().anthropicAutoSwitchThreshold(config);
export const anthropicAccountAutoSwitchThreshold = (config: OcxConfig, accountId: string): number => primary().anthropicAccountAutoSwitchThreshold(config, accountId);
export const captureAnthropicCooldownRecovery = (accountId: string, now = Date.now()): AnthropicCooldownRecoveryClaim | null => primary().captureAnthropicCooldownRecovery(accountId, now);
export const settleAnthropicCooldownRecovery = (claim: AnthropicCooldownRecoveryClaim, quota: ProviderQuota): AnthropicCooldownRecoverySettlement => primary().settleAnthropicCooldownRecovery(claim, quota);
export const getAnthropicAccountHealthSnapshot = (accountId: string, now = Date.now()): { cooldownUntil?: number; cooldownSource?: AccountHealth["cooldownSource"] } | null => primary().getAnthropicAccountHealthSnapshot(accountId, now);
export const clearAnthropicAccountCooldown = (accountId: string): boolean => primary().clearAnthropicAccountCooldown(accountId);
export const clearAnthropicAccountCooldownForReset = (accountId: string, claimedAt: number, clearedWindows: ReadonlySet<AnthropicQuotaWindow>): "cleared" | "absent" | "newer" | "uncovered" => primary().clearAnthropicAccountCooldownForReset(accountId, claimedAt, clearedWindows);
export const sweepExpiredAnthropicRoutingHealth = (now = Date.now()): number => primary().sweepExpiredAnthropicRoutingHealth(now);
export const clearAnthropicAccountPoolState = (): void => primary().clearAnthropicAccountPoolState();
export const anthropicSessionAffinitySizeForTests = (): number => primary().anthropicSessionAffinitySizeForTests();
export const getEligibleAnthropicAccounts = (now = Date.now(), model?: string): string[] => primary().getEligibleAnthropicAccounts(now, model);
export const hasAnthropicFailoverQuorum = (now = Date.now()): boolean => primary().hasAnthropicFailoverQuorum(now);
export const forgetAnthropicFailoverQuorum = (): void => primary().forgetAnthropicFailoverQuorum();
export const getAnthropicPoolRetryAfterSeconds = (now = Date.now(), decision: AnthropicRouteDecision | null = null, model?: string): number | null => primary().getAnthropicPoolRetryAfterSeconds(now, decision, model);
export const anthropicPoolCooldownError = (now = Date.now(), decision: AnthropicRouteDecision | null = null, model?: string): AnthropicAccountCooldownError => primary().anthropicPoolCooldownError(now, decision, model);
export const anthropicPoolUsageLimitAfterRefusal = (now = Date.now(), decision: AnthropicRouteDecision | null = null, model?: string): AnthropicAccountCooldownError | null => primary().anthropicPoolUsageLimitAfterRefusal(now, decision, model);
export const pickAlternateAnthropicAccount = (config: OcxConfig, excludeId: string, now: number, decision: AnthropicRouteDecision | null, model?: string, excludedAccountIds?: ReadonlySet<string>): string | null => primary().pickAlternateAnthropicAccount(config, excludeId, now, decision, model, excludedAccountIds);
export const resolveAnthropicAccountForSession = (sessionKey: string | null | undefined, config: OcxConfig, now = Date.now(), decision: AnthropicRouteDecision | null = null, model?: string): AnthropicAccountSelection => primary().resolveAnthropicAccountForSession(sessionKey, config, now, decision, model);
export const resolveAnthropicDispatchAccountId = (config: OcxConfig, sessionKey: string | null = null, decision: AnthropicRouteDecision | null = null, model?: string): Promise<string> => primary().resolveAnthropicDispatchAccountId(config, sessionKey, decision, model);
export const bindAnthropicSessionAffinity = (sessionKey: string | null | undefined, accountId: string, now = Date.now()): void => primary().bindAnthropicSessionAffinity(sessionKey, accountId, now);
export const clearAnthropicSessionAffinityForAccount = (accountId: string): void => primary().clearAnthropicSessionAffinityForAccount(accountId);
export const rotateAnthropicAccountOn429 = (config: OcxConfig, failedAccountId: string, retryAfterHeader: string | null | undefined, sessionKey?: string | null, now = Date.now(), rateLimitHeaders?: AnthropicRateLimitHeaders | null, decision: AnthropicRouteDecision | null = null, model?: string): string | null => primary().rotateAnthropicAccountOn429(config, failedAccountId, retryAfterHeader, sessionKey, now, rateLimitHeaders, decision, model);
export const rotateAnthropicAccountOnRefusal = (config: OcxConfig, failedAccountId: string, status: 429 | 403, retryAfterHeader: string | null | undefined, sessionKey?: string | null, now = Date.now(), rateLimitHeaders?: AnthropicRateLimitHeaders | null, decision: AnthropicRouteDecision | null = null, model?: string, excludedAccountIds?: ReadonlySet<string>): string | null => primary().rotateAnthropicAccountOnRefusal(config, failedAccountId, status, retryAfterHeader, sessionKey, now, rateLimitHeaders, decision, model, excludedAccountIds);
export const recordAnthropicAccount429 = (config: OcxConfig, failedAccountId: string, retryAfterHeader: string | null | undefined, now = Date.now(), rateLimitHeaders?: AnthropicRateLimitHeaders | null): boolean => primary().recordAnthropicAccount429(config, failedAccountId, retryAfterHeader, now, rateLimitHeaders);
export const recordAnthropicAccountRefusal = (config: OcxConfig, failedAccountId: string, status: 429 | 403, retryAfterHeader: string | null | undefined, now = Date.now(), rateLimitHeaders?: AnthropicRateLimitHeaders | null): boolean => primary().recordAnthropicAccountRefusal(config, failedAccountId, status, retryAfterHeader, now, rateLimitHeaders);
export const promoteAnthropicActiveAccount = (accountId: string, expectedSelection: OAuthAccountSelection | null, options: AnthropicSelectionRoutingOptions): Promise<OAuthAccountSelection | null> => primary().promoteAnthropicActiveAccount(accountId, expectedSelection, options);
export const takeAnthropicRotationTurn = (selection: AnthropicAccountSelection, options: AnthropicSelectionRoutingOptions): AnthropicAccountSelection => primary().takeAnthropicRotationTurn(selection, options);
export const commitAnthropicSelectionRouting = (accountId: string, expectedSelection: OAuthAccountSelection, committed: OAuthAccountSelection, options: AnthropicSelectionRoutingOptions): boolean => primary().commitAnthropicSelectionRouting(accountId, expectedSelection, committed, options);
export const resetAnthropicRoutingForManualSelection = (accountId: string): void => primary().resetAnthropicRoutingForManualSelection(accountId);
export const flushAnthropicManualSelectionReset = (): Promise<boolean> => primary().flushAnthropicManualSelectionReset();
export const resetAnthropicSessionAffinityConfirmed = (): Promise<boolean> => primary().resetAnthropicSessionAffinityConfirmed();
export const flushAnthropicAccountPause = (): Promise<boolean> => primary().flushAnthropicAccountPause();
export const getAnthropicPoolAccessToken = (accountId: string): Promise<string> => primary().getAnthropicPoolAccessToken(accountId);
export const getAnthropicPoolAccessSnapshot = (accountId: string): Promise<OAuthAccessSnapshot> => primary().getAnthropicPoolAccessSnapshot(accountId);
export const canRefreshAnthropicPoolAccount = (accountId: string): boolean => primary().canRefreshAnthropicPoolAccount(accountId);

export async function getAnthropicSidecarAccessTokenForInstance(instance: AnthropicInstanceId, model: string, config: OcxConfig): Promise<string> {
  if (configuredAnthropicInstance(config, instance) !== instance) {
    const { OAuthLoginRequiredError } = await import("./index");
    throw new OAuthLoginRequiredError(instance);
  }
  const routing = anthropicRoutingFor(instance);
  const route = resolveAnthropicModelRouteForInstance(instance, config, model);
  if (route.error) throw new Error("Invalid Anthropic model route configuration");
  const selection = routing.resolveAnthropicAccountForSession(null, config, Date.now(), route.decision, model);
  if (!selection.accountId) throw new Error("No permitted Anthropic account is available for this model");
  return (await routing.getAnthropicPoolAccessSnapshot(selection.accountId)).accessToken;
}

export async function getAnthropicSidecarAccessToken(providerName: string, model: string, config?: OcxConfig): Promise<string> {
  if (providerName === "anthropic2") {
    if (!config) { const { OAuthLoginRequiredError } = await import("./index"); throw new OAuthLoginRequiredError(providerName); }
    return getAnthropicSidecarAccessTokenForInstance("anthropic2", model, config);
  }
  if (providerName !== "anthropic" || !config || !isAnthropicAccountPoolEnabled(config)) {
    const { getValidAccessToken } = await import("./index");
    return getValidAccessToken(providerName);
  }
  return getAnthropicSidecarAccessTokenForInstance("anthropic", model, config);
}
