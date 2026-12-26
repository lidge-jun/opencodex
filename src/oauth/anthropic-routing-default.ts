/**
 * Default-instance wrappers for Anthropic account routing.
 *
 * Callers that do not name an instance still reach the "anthropic" pool.
 * anthropic-routing.ts re-exports these and keeps the per-instance implementation.
 */
import type { OcxConfig } from "../types";
import type { AnthropicAccountPoolConfig } from "../types/anthropic-account-pool";
import type { ProviderQuota } from "../providers/quota-types";
import type { OAuthAccessSnapshot } from "./index";
import type { OAuthAccountSelection } from "./anthropic-routing-score";
import { resolveAnthropicModelRouteForInstance, type AnthropicRouteDecision } from "./anthropic-model-routes";
import { configuredAnthropicInstance, type AnthropicInstanceId } from "../providers/anthropic-instance";
import type {
  AnthropicAccountCooldownError,
  AnthropicAccountSelection,
  AnthropicCooldownRecoveryClaim,
  AnthropicCooldownRecoverySettlement,
  AnthropicQuotaWindow,
  AnthropicRateLimitHeaders,
  AnthropicRouting,
  AnthropicSelectionRoutingOptions,
} from "./anthropic-routing";

let boundDefaultRouting: ((instance: AnthropicInstanceId) => AnthropicRouting) | undefined;

/** Installed by anthropic-routing.ts once the per-instance router exists. */
export function bindDefaultAnthropicRouting(fn: (instance: AnthropicInstanceId) => AnthropicRouting): void {
  boundDefaultRouting = fn;
}

function anthropicRoutingFor(instance: AnthropicInstanceId): AnthropicRouting {
  if (!boundDefaultRouting) throw new Error("default Anthropic routing is not bound");
  return boundDefaultRouting(instance);
}

export function captureAnthropicManualSelectionGeneration(): number {
  return anthropicRoutingFor("anthropic").captureAnthropicManualSelectionGeneration();
}

export function anthropicAccountPoolConfig(config: OcxConfig): AnthropicAccountPoolConfig {
  return anthropicRoutingFor("anthropic").anthropicAccountPoolConfig(config);
}

export function isAnthropicAccountPoolEnabled(config: OcxConfig): boolean {
  return anthropicRoutingFor("anthropic").isAnthropicAccountPoolEnabled(config);
}

export function anthropicAutoSwitchThreshold(config: OcxConfig): number {
  return anthropicRoutingFor("anthropic").anthropicAutoSwitchThreshold(config);
}

export function anthropicAccountAutoSwitchThreshold(config: OcxConfig, accountId: string): number {
  return anthropicRoutingFor("anthropic").anthropicAccountAutoSwitchThreshold(config, accountId);
}

export function captureAnthropicCooldownRecovery(
  accountId: string,
  now = Date.now(),
): AnthropicCooldownRecoveryClaim | null {
  return anthropicRoutingFor("anthropic").captureAnthropicCooldownRecovery(accountId, now);
}

export function settleAnthropicCooldownRecovery(
  claim: AnthropicCooldownRecoveryClaim,
  quota: ProviderQuota,
): AnthropicCooldownRecoverySettlement {
  return anthropicRoutingFor("anthropic").settleAnthropicCooldownRecovery(claim, quota);
}

export function getAnthropicAccountHealthSnapshot(
  accountId: string,
  now = Date.now(),
): { cooldownUntil?: number; cooldownSource?: "retry-after" | "reset-derived" | "default" } | null {
  return anthropicRoutingFor("anthropic").getAnthropicAccountHealthSnapshot(accountId, now);
}

export function clearAnthropicAccountCooldown(accountId: string): boolean {
  return anthropicRoutingFor("anthropic").clearAnthropicAccountCooldown(accountId);
}

export function clearAnthropicAccountCooldownForReset(
  accountId: string,
  claimedAt: number,
  clearedWindows: ReadonlySet<AnthropicQuotaWindow>,
): "cleared" | "absent" | "newer" | "uncovered" {
  return anthropicRoutingFor("anthropic").clearAnthropicAccountCooldownForReset(accountId, claimedAt, clearedWindows);
}

export function sweepExpiredAnthropicRoutingHealth(now = Date.now()): number {
  return anthropicRoutingFor("anthropic").sweepExpiredAnthropicRoutingHealth(now);
}

export function clearAnthropicAccountPoolState(): void {
  return anthropicRoutingFor("anthropic").clearAnthropicAccountPoolState();
}

export function anthropicSessionAffinitySizeForTests(): number {
  return anthropicRoutingFor("anthropic").anthropicSessionAffinitySizeForTests();
}

export function getEligibleAnthropicAccounts(now = Date.now(), model?: string): string[] {
  return anthropicRoutingFor("anthropic").getEligibleAnthropicAccounts(now, model);
}

export function hasAnthropicFailoverQuorum(now = Date.now()): boolean {
  return anthropicRoutingFor("anthropic").hasAnthropicFailoverQuorum(now);
}

export function forgetAnthropicFailoverQuorum(): void {
  return anthropicRoutingFor("anthropic").forgetAnthropicFailoverQuorum();
}

export function getAnthropicPoolRetryAfterSeconds(now = Date.now(), decision: AnthropicRouteDecision | null = null, model?: string): number | null {
  return anthropicRoutingFor("anthropic").getAnthropicPoolRetryAfterSeconds(now, decision, model);
}

export function anthropicPoolCooldownError(now = Date.now(), decision: AnthropicRouteDecision | null = null, model?: string): AnthropicAccountCooldownError {
  return anthropicRoutingFor("anthropic").anthropicPoolCooldownError(now, decision, model);
}

export function anthropicPoolUsageLimitAfterRefusal(now = Date.now(), decision: AnthropicRouteDecision | null = null, model?: string): AnthropicAccountCooldownError | null {
  return anthropicRoutingFor("anthropic").anthropicPoolUsageLimitAfterRefusal(now, decision, model);
}

export function pickAlternateAnthropicAccount(
  config: OcxConfig,
  excludeId: string,
  now: number,
  decision: AnthropicRouteDecision | null,
  model?: string,
  excludedAccountIds?: ReadonlySet<string>,
): string | null {
  return anthropicRoutingFor("anthropic").pickAlternateAnthropicAccount(config, excludeId, now, decision, model, excludedAccountIds);
}

export function resolveAnthropicAccountForSession(
  sessionKey: string | null | undefined,
  config: OcxConfig,
  now = Date.now(),
  decision: AnthropicRouteDecision | null = null,
  model?: string,
): AnthropicAccountSelection {
  return anthropicRoutingFor("anthropic").resolveAnthropicAccountForSession(sessionKey, config, now, decision, model);
}

export function resolveAnthropicDispatchAccountId(
  config: OcxConfig,
  sessionKey: string | null = null,
  decision: AnthropicRouteDecision | null = null,
  model?: string,
): Promise<string> {
  return anthropicRoutingFor("anthropic").resolveAnthropicDispatchAccountId(config, sessionKey, decision, model);
}

export function bindAnthropicSessionAffinity(
  sessionKey: string | null | undefined,
  accountId: string,
  now = Date.now(),
): void {
  return anthropicRoutingFor("anthropic").bindAnthropicSessionAffinity(sessionKey, accountId, now);
}

export function clearAnthropicSessionAffinityForAccount(accountId: string): void {
  return anthropicRoutingFor("anthropic").clearAnthropicSessionAffinityForAccount(accountId);
}

export function rotateAnthropicAccountOn429(
  config: OcxConfig,
  failedAccountId: string,
  retryAfterHeader: string | null | undefined,
  sessionKey?: string | null,
  now = Date.now(),
  rateLimitHeaders?: AnthropicRateLimitHeaders | null,
  decision: AnthropicRouteDecision | null = null,
  model?: string,
): string | null {
  return anthropicRoutingFor("anthropic").rotateAnthropicAccountOn429(config, failedAccountId, retryAfterHeader, sessionKey, now, rateLimitHeaders, decision, model);
}

export function rotateAnthropicAccountOnRefusal(
  config: OcxConfig,
  failedAccountId: string,
  status: 429 | 403,
  retryAfterHeader: string | null | undefined,
  sessionKey?: string | null,
  now = Date.now(),
  rateLimitHeaders?: AnthropicRateLimitHeaders | null,
  decision: AnthropicRouteDecision | null = null,
  model?: string,
  excludedAccountIds?: ReadonlySet<string>,
): string | null {
  return anthropicRoutingFor("anthropic").rotateAnthropicAccountOnRefusal(config, failedAccountId, status, retryAfterHeader, sessionKey, now, rateLimitHeaders, decision, model, excludedAccountIds);
}

export function recordAnthropicAccount429(
  config: OcxConfig,
  failedAccountId: string,
  retryAfterHeader: string | null | undefined,
  now = Date.now(),
  rateLimitHeaders?: AnthropicRateLimitHeaders | null,
): boolean {
  return anthropicRoutingFor("anthropic").recordAnthropicAccount429(config, failedAccountId, retryAfterHeader, now, rateLimitHeaders);
}

export function recordAnthropicAccountRefusal(
  config: OcxConfig,
  failedAccountId: string,
  status: 429 | 403,
  retryAfterHeader: string | null | undefined,
  now = Date.now(),
  rateLimitHeaders?: AnthropicRateLimitHeaders | null,
): boolean {
  return anthropicRoutingFor("anthropic").recordAnthropicAccountRefusal(config, failedAccountId, status, retryAfterHeader, now, rateLimitHeaders);
}

export function promoteAnthropicActiveAccount(
  accountId: string,
  expectedSelection: OAuthAccountSelection | null,
  options: AnthropicSelectionRoutingOptions,
): Promise<OAuthAccountSelection | null> {
  return anthropicRoutingFor("anthropic").promoteAnthropicActiveAccount(accountId, expectedSelection, options);
}

export function commitAnthropicSelectionRouting(
  accountId: string,
  expectedSelection: OAuthAccountSelection,
  committed: OAuthAccountSelection,
  options: AnthropicSelectionRoutingOptions,
): boolean {
  return anthropicRoutingFor("anthropic").commitAnthropicSelectionRouting(accountId, expectedSelection, committed, options);
}

export function resetAnthropicRoutingForManualSelection(accountId: string): void {
  return anthropicRoutingFor("anthropic").resetAnthropicRoutingForManualSelection(accountId);
}

export function flushAnthropicManualSelectionReset(): Promise<boolean> {
  return anthropicRoutingFor("anthropic").flushAnthropicManualSelectionReset();
}

export function resetAnthropicSessionAffinityConfirmed(): Promise<boolean> {
  return anthropicRoutingFor("anthropic").resetAnthropicSessionAffinityConfirmed();
}

export function flushAnthropicAccountPause(): Promise<boolean> {
  return anthropicRoutingFor("anthropic").flushAnthropicAccountPause();
}

export function getAnthropicPoolAccessToken(accountId: string): Promise<string> {
  return anthropicRoutingFor("anthropic").getAnthropicPoolAccessToken(accountId);
}

export function getAnthropicPoolAccessSnapshot(accountId: string): Promise<OAuthAccessSnapshot> {
  return anthropicRoutingFor("anthropic").getAnthropicPoolAccessSnapshot(accountId);
}

export function canRefreshAnthropicPoolAccount(accountId: string): boolean {
  return anthropicRoutingFor("anthropic").canRefreshAnthropicPoolAccount(accountId);
}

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
