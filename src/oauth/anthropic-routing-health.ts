import { normalizeAccountPoolStickyLimit, normalizeAccountPoolStrategy, notePoolRotationFailure } from "../codex/pool-rotation";
import { sweepExpiredOnWrite } from "../lib/state-store-sweeper";
import { configuredAnthropicInstance } from "../providers/anthropic-instance";
import { anthropicInactiveSessionPercent } from "../providers/quota/anthropic-family-headers";
import type { ProviderQuota } from "../providers/quota-types";
import type { OcxAccountPoolRotationStrategy, OcxConfig } from "../types";
import type { AnthropicAccountPoolConfig } from "../types/anthropic-account-pool";
import { effectiveAnthropicAccountThresholdForInstance } from "./anthropic-account-threshold";
import { anthropicModelFamily } from "./anthropic-model-family";
import { routeCandidates, type AnthropicRouteDecision } from "./anthropic-model-routes";
import { resolveAnthropicAccountPoolConfig } from "./anthropic-pool-config";
import { anthropicRetryAfterMs, classifyAnthropic429 } from "./anthropic-rate-limit-policy";
import { parseRateLimitReset, parseRetryAfterMs, rejectedQuotaWindowsIn, rejectedWindowsReset } from "./anthropic-routing-score";
import {
  ACCOUNT_REFUSAL_COOLDOWN_MS, AnthropicAccountCooldownError, DEFAULT_AUTO_SWITCH_THRESHOLD, DEFAULT_COOLDOWN_MS,
  QUORUM_CACHE_TTL_MS, type AccountHealth, type AnthropicAccountHold, type AnthropicCooldownRecoveryClaim,
  type AnthropicCooldownRecoverySettlement, type AnthropicInstanceContext, type AnthropicQuotaWindow,
  type AnthropicRateLimitHeaders,
} from "./anthropic-routing-types";
import type { OAuthAccessSnapshot } from "./index";
import { REFRESH_SKEW_MS } from "./refresh-policy";
import { credentialGeneration, getAccountCredential, getAccountCredentialWithStatus, getAccountSet } from "./store";

export const admitted = (ctx: AnthropicInstanceContext, config: OcxConfig): boolean =>
  configuredAnthropicInstance(config, ctx.instance) === ctx.instance;

export const anthropicAccountPoolConfigFor = (ctx: AnthropicInstanceContext, config: OcxConfig): AnthropicAccountPoolConfig =>
  resolveAnthropicAccountPoolConfig(config, ctx.instance);

export const isAnthropicPoolEnabledFor = (ctx: AnthropicInstanceContext, config: OcxConfig): boolean =>
  anthropicAccountPoolConfigFor(ctx, config).enabled === true;

export function anthropicAutoSwitchThresholdFor(ctx: AnthropicInstanceContext, config: OcxConfig): number {
  const value = anthropicAccountPoolConfigFor(ctx, config).autoSwitchThreshold;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100 ? value : DEFAULT_AUTO_SWITCH_THRESHOLD;
}

export function anthropicAccountAutoSwitchThresholdFor(ctx: AnthropicInstanceContext, config: OcxConfig, accountId: string): number {
  return effectiveAnthropicAccountThresholdForInstance(ctx.instance, config, getAccountSet(ctx.instance)?.accounts.find(row => row.id === accountId));
}

export const stickyLimitForPool = (ctx: AnthropicInstanceContext, config: OcxConfig): number =>
  normalizeAccountPoolStickyLimit(anthropicAccountPoolConfigFor(ctx, config).stickyLimit);

export const anthropicPoolStrategyFor = (ctx: AnthropicInstanceContext, config: OcxConfig): OcxAccountPoolRotationStrategy =>
  normalizeAccountPoolStrategy(anthropicAccountPoolConfigFor(ctx, config).strategy);

function recoverableQuotaWindows(entry: AccountHealth): readonly AnthropicQuotaWindow[] | null {
  if (entry.refusalStatus !== 429) return null;
  if (entry.rejectedQuotaWindows?.length) return entry.rejectedQuotaWindows;
  if (entry.refusedQuotaWindows.length) return entry.refusedQuotaWindows;
  if (entry.aggregateQuotaWindows) return entry.aggregateQuotaWindows.length ? entry.aggregateQuotaWindows : null;
  return [];
}

export function captureCooldownRecovery(ctx: AnthropicInstanceContext, accountId: string, now = Date.now()): AnthropicCooldownRecoveryClaim | null {
  const entry = ctx.upstreamHealth.get(accountId);
  const windows = entry && entry.cooldownUntil > now ? recoverableQuotaWindows(entry) : null;
  if (!entry || windows === null) return null;
  return { instance: ctx.instance, accountId, cooldownGeneration: entry.cooldownGeneration, claimedAt: now };
}

export function settleCooldownRecovery(
  ctx: AnthropicInstanceContext,
  claim: AnthropicCooldownRecoveryClaim,
  quota: ProviderQuota,
): AnthropicCooldownRecoverySettlement {
  if (claim.instance !== ctx.instance) return "superseded";
  const entry = ctx.upstreamHealth.get(claim.accountId);
  const windows = entry ? recoverableQuotaWindows(entry) : null;
  if (!entry || windows === null
    || entry.cooldownGeneration !== claim.cooldownGeneration
    || ctx.quota.anthropicCooldownGeneration(claim.accountId) !== claim.cooldownGeneration
    || !Number.isFinite(quota.updatedAt) || quota.updatedAt < claim.claimedAt) return "superseded";
  const percentOf = (window: AnthropicQuotaWindow): number | undefined => {
    const percent = window === "five-hour" ? quota.fiveHourPercent ?? anthropicInactiveSessionPercent(quota) : quota.weeklyPercent;
    return typeof percent === "number" && Number.isFinite(percent) && percent >= 0 ? percent : undefined;
  };
  if (!windows.length) {
    const all: readonly AnthropicQuotaWindow[] = ["five-hour", "weekly"];
    if (all.every(window => percentOf(window) !== undefined)) {
      entry.aggregateQuotaWindows = all.filter(window => percentOf(window)! >= 100);
    }
    return "retained";
  }
  if (!windows.every(window => (percentOf(window) ?? 100) < 100)) return "retained";
  ctx.upstreamHealth.delete(claim.accountId);
  ctx.quota.noteAnthropicCooldownMutation(claim.accountId);
  return "cleared";
}

export function getAccountHealthSnapshot(
  ctx: AnthropicInstanceContext,
  accountId: string,
  now = Date.now(),
): { cooldownUntil?: number; cooldownSource?: AccountHealth["cooldownSource"] } | null {
  const entry = ctx.upstreamHealth.get(accountId);
  if (!entry) return null;
  if (entry.cooldownUntil <= now) {
    ctx.upstreamHealth.delete(accountId);
    ctx.quota.noteAnthropicCooldownMutation(accountId);
    return null;
  }
  return { cooldownUntil: entry.cooldownUntil, cooldownSource: entry.cooldownSource };
}

export function clearAccountCooldown(ctx: AnthropicInstanceContext, accountId: string): boolean {
  const cleared = ctx.upstreamHealth.delete(accountId);
  if (cleared) ctx.quota.noteAnthropicCooldownMutation(accountId);
  return cleared;
}

export function clearAccountCooldownForReset(
  ctx: AnthropicInstanceContext,
  accountId: string,
  claimedAt: number,
  clearedWindows: ReadonlySet<AnthropicQuotaWindow>,
): "cleared" | "absent" | "newer" | "uncovered" {
  const entry = ctx.upstreamHealth.get(accountId);
  if (!entry) return "absent";
  if (entry.recordedAt >= claimedAt) return "newer";
  const named = entry.rejectedQuotaWindows?.length ? entry.rejectedQuotaWindows : entry.refusedQuotaWindows;
  const required: readonly AnthropicQuotaWindow[] = named.length ? named : ["five-hour", "weekly"];
  if (entry.refusalStatus !== 429 || !required.every(window => clearedWindows.has(window))) {
    entry.cooldownGeneration = ctx.quota.noteAnthropicCooldownMutation(accountId);
    return "uncovered";
  }
  ctx.upstreamHealth.delete(accountId);
  ctx.quota.noteAnthropicCooldownMutation(accountId);
  return "cleared";
}

export function sweepExpiredRoutingHealth(ctx: AnthropicInstanceContext, now = Date.now()): number {
  let removed = 0;
  for (const [accountId, health] of ctx.upstreamHealth) {
    if (health.cooldownUntil > now) continue;
    ctx.upstreamHealth.delete(accountId);
    ctx.quota.noteAnthropicCooldownMutation(accountId);
    removed += 1;
  }
  return removed;
}

export const isCooled = (ctx: AnthropicInstanceContext, accountId: string, now: number): boolean =>
  getAccountHealthSnapshot(ctx, accountId, now) !== null;

export function canRefreshPoolAccount(ctx: AnthropicInstanceContext, accountId: string): boolean {
  const set = getAccountSet(ctx.instance);
  if (set?.accounts.find(account => account.id === accountId)?.paused) return false;
  const cred = getAccountCredential(ctx.instance, accountId);
  if (!cred) return false;
  if (ctx.instance === "anthropic2" && cred.source === "local-cli") return false;
  if (cred.source !== "local-cli") return true;
  return set?.activeAccountId === accountId;
}

/** Background `local-cli` slots with expired access are not pool-eligible. */
export function isPoolCredentialUsable(ctx: AnthropicInstanceContext, accountId: string, now: number): boolean {
  const cred = getAccountCredential(ctx.instance, accountId);
  return !!cred && isAnthropicPoolCredentialUsable(ctx.instance, cred, now, () => canRefreshPoolAccount(ctx, accountId));
}

export function isAnthropicPoolCredentialUsable(
  instance: AnthropicInstanceContext["instance"],
  credential: Pick<import("./types").OAuthCredentials, "source" | "expires">,
  now: number,
  canRefresh: () => boolean,
): boolean {
  if (credential.source !== "local-cli") return true;
  return instance !== "anthropic2" && (canRefresh() || credential.expires > now + REFRESH_SKEW_MS);
}

export function getEligibleAccounts(ctx: AnthropicInstanceContext, now = Date.now(), model?: string): string[] {
  const set = getAccountSet(ctx.instance);
  if (!set) return [];
  return set.accounts
    .filter(account => account.paused !== true && account.needsReauth !== true
      && !isCooled(ctx, account.id, now) && !ctx.quota.anthropicRatePauseUntil(account.id, now)
      && !ctx.quota.anthropicFamilyRejected(account.id, model, now) && isPoolCredentialUsable(ctx, account.id, now))
    .map(account => account.id);
}

/** Presence of >= 2 usable accounts for reactive failover (cooldowns intentionally ignored). */
export function hasFailoverQuorum(ctx: AnthropicInstanceContext, now = Date.now()): boolean {
  if (ctx.quorumCache && now >= ctx.quorumCache.readAt && now - ctx.quorumCache.readAt < QUORUM_CACHE_TTL_MS) {
    return ctx.quorumCache.value;
  }
  const set = getAccountSet(ctx.instance);
  let value = false;
  if (set) {
    let usable = 0;
    for (const account of set.accounts) {
      if (account.paused === true || account.needsReauth === true || !isPoolCredentialUsable(ctx, account.id, now)) continue;
      if (++usable >= 2) { value = true; break; }
    }
  }
  ctx.quorumCache = { value, readAt: now };
  return value;
}

export function forgetFailoverQuorum(ctx: AnthropicInstanceContext): void {
  ctx.quorumCache = null;
}

export function recordRefusalCooldown(
  ctx: AnthropicInstanceContext,
  failedAccountId: string,
  status: 429 | 403,
  retryAfterHeader: string | null | undefined,
  now: number,
  rateLimitHeaders: AnthropicRateLimitHeaders | null | undefined,
  onClearAffinity: (accountId: string) => void,
): boolean {
  if (status === 429) {
    const headers = rateLimitHeaders ?? new Headers();
    const kind = classifyAnthropic429({ get: name => (name === "retry-after" ? retryAfterHeader ?? null : headers.get(name)) }, now);
    if (kind !== "shared-quota") {
      if (kind === "transient-rate") {
        ctx.quota.pauseAnthropicRateAdmission(failedAccountId, now + (anthropicRetryAfterMs(retryAfterHeader, now) ?? 100));
      }
      return false;
    }
  }
  const parsedRetry = parseRetryAfterMs(retryAfterHeader, now);
  const resetDerived = status === 429 && parsedRetry === undefined ? parseRateLimitReset(rateLimitHeaders, now) : undefined;
  const quotaReset = status === 429 ? rejectedWindowsReset(rateLimitHeaders, now) : undefined;
  const cooldownMs = parsedRetry ?? resetDerived?.delayMs ?? (status === 403 ? ACCOUNT_REFUSAL_COOLDOWN_MS : DEFAULT_COOLDOWN_MS);
  const cooldownGeneration = ctx.quota.noteAnthropicCooldownMutation(failedAccountId);
  ctx.upstreamHealth.set(failedAccountId, {
    cooldownUntil: now + cooldownMs,
    cooldownSource: parsedRetry !== undefined ? "retry-after" : resetDerived !== undefined ? "reset-derived" : "default",
    ...(resetDerived ? { rejectedQuotaWindows: resetDerived.rejectedQuotaWindows } : {}),
    cooldownGeneration,
    recordedAt: now,
    refusalStatus: status,
    refusedQuotaWindows: status === 429 ? rejectedQuotaWindowsIn(rateLimitHeaders) : [],
    ...(quotaReset !== undefined ? { quotaReset } : {}),
  });
  sweepExpiredOnWrite(now);
  onClearAffinity(failedAccountId);
  notePoolRotationFailure(ctx.poolKey, failedAccountId);
  ctx.quorumCache = null;
  return true;
}

function accountHold(ctx: AnthropicInstanceContext, accountId: string, now: number, model?: string): AnthropicAccountHold | null {
  const latest: AnthropicAccountHold = { until: 0, quota: false };
  let quotaResetKnown = true;
  const consider = (until: number | undefined, quota: boolean, reset?: AnthropicAccountHold["reset"]) => {
    if (until === undefined || until <= now) return;
    if (quota) {
      if (reset === undefined || reset.resetAt <= now) quotaResetKnown = false;
      else if (latest.reset === undefined || reset.resetAt > latest.reset.resetAt
        || (reset.resetAt === latest.reset.resetAt && !latest.reset.window)) latest.reset = reset;
    }
    if (until < latest.until || (until === latest.until && quota)) return;
    latest.until = until;
    latest.quota = quota;
  };
  const entry = getAccountHealthSnapshot(ctx, accountId, now) ? ctx.upstreamHealth.get(accountId) : undefined;
  consider(entry?.cooldownUntil, entry?.refusalStatus === 429, entry?.quotaReset);
  consider(ctx.quota.anthropicRatePauseUntil(accountId, now), false);
  const family = ctx.quota.anthropicFamilyHoldState(accountId, model);
  consider(ctx.quota.anthropicFamilyRetryAt(accountId, model, now), family?.revalidating === false,
    family?.resetAt === undefined ? undefined : { resetAt: family.resetAt, window: anthropicModelFamily(model) });
  if (latest.until === 0) return null;
  return { until: latest.until, quota: latest.quota, ...(latest.quota && quotaResetKnown && latest.reset ? { reset: latest.reset } : {}) };
}

/** Local refusal for a pool or model route with no admissible account. */
export function buildPoolCooldownError(
  ctx: AnthropicInstanceContext,
  now = Date.now(),
  decision: AnthropicRouteDecision | null = null,
  model?: string,
): AnthropicAccountCooldownError {
  const set = getAccountSet(ctx.instance);
  if (!set) return new AnthropicAccountCooldownError(null, decision?.position);
  const fallbackExpanded = decision?.fallback === true
    && !getEligibleAccounts(ctx, now, model).some(id => decision.accounts.includes(id));
  let earliest: number | null = null;
  let allQuota = true;
  let earliestReset: AnthropicAccountHold["reset"];
  let resetsKnown = true;
  for (const account of set.accounts) {
    if (account.paused === true || account.needsReauth === true || !isPoolCredentialUsable(ctx, account.id, now)) continue;
    if (decision && !fallbackExpanded && !decision.accounts.includes(account.id)) continue;
    const hold = accountHold(ctx, account.id, now, model);
    if (!hold) continue;
    if (!hold.quota) allQuota = false;
    else if (hold.reset === undefined) resetsKnown = false;
    else if (earliestReset === undefined || hold.reset.resetAt < earliestReset.resetAt
      || (hold.reset.resetAt === earliestReset.resetAt && !earliestReset.window)) earliestReset = hold.reset;
    if (earliest === null || hold.until < earliest) earliest = hold.until;
  }
  if (earliest === null) return new AnthropicAccountCooldownError(null, decision?.position);
  const exhausted = allQuota && routeCandidates(getEligibleAccounts(ctx, now, model), decision).length === 0;
  return new AnthropicAccountCooldownError(
    Math.max(1, Math.ceil((earliest - now) / 1000)),
    decision?.position,
    !exhausted ? null : !resetsKnown || earliestReset === undefined
      ? { resetsAt: null }
      : { resetsAt: earliestReset.resetAt, ...(earliestReset.window ? { window: earliestReset.window } : {}) },
  );
}

export function poolUsageLimitAfterRefusal(
  ctx: AnthropicInstanceContext,
  now = Date.now(),
  decision: AnthropicRouteDecision | null = null,
  model?: string,
): AnthropicAccountCooldownError | null {
  const refusal = buildPoolCooldownError(ctx, now, decision, model);
  return refusal.usageLimit === null ? null : refusal;
}

export function getPoolRetryAfterSeconds(
  ctx: AnthropicInstanceContext,
  now = Date.now(),
  decision: AnthropicRouteDecision | null = null,
  model?: string,
): number | null {
  return buildPoolCooldownError(ctx, now, decision, model).retryAfterSeconds;
}

export async function getPoolAccessToken(ctx: AnthropicInstanceContext, accountId: string): Promise<string> {
  const row = getAccountCredentialWithStatus(ctx.instance, accountId);
  if (row?.paused) {
    const { OAuthAccountPausedError } = await import("./index");
    throw new OAuthAccountPausedError();
  }
  const stored = row?.credential;
  if (!stored || (ctx.instance === "anthropic2" && stored.source === "local-cli")) {
    const { OAuthLoginRequiredError } = await import("./index");
    throw new OAuthLoginRequiredError(ctx.instance);
  }
  if (stored.expires > Date.now() + REFRESH_SKEW_MS) return stored.access;
  if (!canRefreshPoolAccount(ctx, accountId)) {
    throw new Error("background local-cli token expired; refuse CLI-adopting refresh for pool");
  }
  const { getValidAccessTokenForAccount } = await import("./index");
  return getValidAccessTokenForAccount(ctx.instance, accountId);
}

export async function getPoolAccessSnapshot(ctx: AnthropicInstanceContext, accountId: string): Promise<OAuthAccessSnapshot> {
  const accessToken = await getPoolAccessToken(ctx, accountId);
  const row = getAccountCredentialWithStatus(ctx.instance, accountId);
  if (row?.paused) {
    const { OAuthAccountPausedError } = await import("./index");
    throw new OAuthAccountPausedError();
  }
  if (!row || row.needsReauth || row.credential.access !== accessToken || row.credential.expires <= Date.now()) {
    throw new Error("Anthropic pool credential changed during account selection");
  }
  return { provider: ctx.instance, accountId, accessToken, generation: credentialGeneration(row.credential) };
}
