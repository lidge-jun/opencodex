/**
 * JEV subscription fallback: keep paid API targets out of JEV until a matching subscription pool
 * has independent, current exhaustion evidence. Advisory scores, cooldowns, speed forecasts,
 * transient failures and caller failures are never spend evidence.
 */
import type { OcxComboConfig, OcxComboTarget, OcxConfig } from "../types";
import type { RouteResult } from "../router";
import type { AnthropicRouteDecision } from "../oauth/anthropic-model-routes";
import type { CodexAuthContext } from "../codex/auth-context";
import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";
import { anthropicModelFamily } from "../oauth/anthropic-model-family";
import { resolveAnthropicModelRouteForInstance, routeCandidates } from "../oauth/anthropic-model-routes";
import { anthropicRoutingFor } from "../oauth/anthropic-routing";
import { credentialGeneration, peekAuthStore } from "../oauth/store";
import { configuredAnthropicInstance } from "../providers/anthropic-instance";
import { getProviderRegistryEntry } from "../providers/registry";
import { normalizedBaseUrl } from "../providers/openai-forward-destination";
import { isCanonicalOpenAiForwardProvider } from "../providers/openai-tiers-destination";
import {
  codexAccountHasFreshAvailableUsage, codexAccountHasFreshConfirmedUsageLimit, codexAccountIdentity,
  codexPoolApplicableAccountIdentities, codexPoolHasFreshConfirmedUsageLimit,
} from "../codex/routing/selection";
import { codexQuotaScopeForModel, getCodexQuotaHealthSnapshot } from "../codex/routing/health-store";
import { readLoadedDecisionQuotaPool, readLoadedDecisionQuotaRoster } from "../lib/decision-quota-sink";
import { validResetAtToMs } from "../codex/quota-types";
import { configuredComboProviderBilling } from "./billing";
import { targetKey } from "./identifiers";
import { parseRetryAfterMs } from "./retry-after-delay";
import { comboAccountNamespaceTargetUsable, resolveComboTargetProvider } from "./target-provider";

const EXHAUSTED_WINDOW_MAX_AGE_MS = 30 * 60_000;
const RECEIPT_DEFAULT_HOLD_MS = 60_000;
const MAX_RECEIPT_HOLD_MS = 24 * 60 * 60_000;

type FallbackCombo = Pick<OcxComboConfig, "strategy" | "jevSubscriptionFallback"> & { targets: readonly OcxComboTarget[] };

export const jevSubscriptionFallback = (combo?: Pick<OcxComboConfig, "strategy" | "jevSubscriptionFallback">): boolean =>
  combo?.strategy === "jev" && combo.jevSubscriptionFallback === true;

type Pair = "openai" | "anthropic";
type Channel = { kind: "local" | "included" } | { kind: "subscription" | "api"; pair: Pair };

/** Only the canonical subscription/API pair can vouch for spend here; edited transports cannot. */
function channel(route: RouteResult, target: OcxComboTarget): Channel | undefined {
  const { provider: row, providerName: name } = route;
  const billing = configuredComboProviderBilling({ ...row, name });
  if (!target.metered && billing === "local") return { kind: "local" };
  const entry = getProviderRegistryEntry(name);
  if (!entry || row.adapter !== entry.adapter || !row.baseUrl
    || normalizedBaseUrl(row.baseUrl) !== normalizedBaseUrl(entry.baseUrl)
    || (row.authMode ?? "key") !== entry.authKind
    || Object.keys(row.headers ?? {}).some(header => /^(?:authorization|x-api-key|api-key|x-goog-api-key)$/i.test(header))
    || row.responsesPath || row.chatCompletionsPath
    || (row.modelAdapters?.[route.modelId] && row.modelAdapters[route.modelId] !== row.adapter)) return undefined;
  if (!target.metered && billing === "subscription") {
    if (name === "openai") return { kind: "subscription", pair: "openai" };
    if (name === "anthropic" || name === "anthropic2") return { kind: "subscription", pair: "anthropic" };
    return { kind: "included" };
  }
  if (name === "openai-apikey") return { kind: "api", pair: "openai" };
  if (name === "anthropic-apikey") return { kind: "api", pair: "anthropic" };
  return undefined;
}

/** A fresh, accepted window at 100% that has not reset yet confirms only the account that reported it. */
function anthropicWindowsConfirmExhaustion(
  windows: readonly { window: string; percent: number; observedAt: number; resetAt?: number; family?: string }[] | undefined,
  modelId: string,
  now: number,
): boolean {
  const family = anthropicModelFamily(modelId)?.toLowerCase();
  for (const row of windows ?? []) {
    if (row.family !== undefined) {
      if (row.family !== family) continue;
    } else if (!["5h", "weekly", "monthly"].includes(row.window) && family !== row.window) continue;
    if (!Number.isFinite(now) || now < 0 || !Number.isFinite(row.observedAt) || row.observedAt < 0 || row.observedAt > now
      || now - row.observedAt > EXHAUSTED_WINDOW_MAX_AGE_MS
      || !Number.isFinite(row.percent) || row.percent < 100
      || (row.resetAt !== undefined && (!Number.isFinite(row.resetAt) || row.resetAt <= now))) continue;
    return true;
  }
  return false;
}

function openAiPoolSubscriptionRoute(route: RouteResult): boolean {
  return route.providerName === "openai" && route.codexAccountMode === "pool" && !route.codexAccountId
    && isCanonicalOpenAiForwardProvider(route.provider)
    && codexQuotaScopeForModel(route.modelId) === "shared";
}

function openAiNamespaceSubscriptionRoute(route: RouteResult): boolean {
  return route.providerName === "openai" && route.codexAccountMode === "pool"
    && route.codexAccountNamespace !== undefined && route.codexAccountId !== undefined
    && isCanonicalOpenAiForwardProvider(route.provider)
    && codexQuotaScopeForModel(route.modelId) === "shared";
}

function spent(config: OcxConfig, route: RouteResult, pair: Pair, now: number): boolean {
  if (pair === "openai") {
    if (openAiPoolSubscriptionRoute(route)) {
      return codexPoolHasFreshConfirmedUsageLimit(config, now, EXHAUSTED_WINDOW_MAX_AGE_MS);
    }
    if (openAiNamespaceSubscriptionRoute(route)) {
      const accountId = route.codexAccountId!;
      return codexAccountIdentity(config, accountId) !== undefined
        && codexAccountHasFreshConfirmedUsageLimit(config, accountId, now, EXHAUSTED_WINDOW_MAX_AGE_MS);
    }
    return false;
  }
  if (route.provider.authMode !== "oauth") return false;
  const instance = configuredAnthropicInstance(config, route.providerName);
  if (!instance) return false;
  const rule = resolveAnthropicModelRouteForInstance(instance, config, route.modelId);
  if (rule.error) return false;
  if (instance === "anthropic") {
    const pool = readLoadedDecisionQuotaPool("anthropic");
    if (pool !== undefined) {
      const usable = pool.filter(row => row.usable);
      if (usable.length === 0) return false;
      if (!rule.decision || rule.decision.fallback) {
        return usable.every(row => anthropicWindowsConfirmExhaustion(row.windows, route.modelId, now));
      }
      const ids = new Set(routeCandidates(usable.map(row => row.id), rule.decision));
      if (ids.size === 0) return false;
      return usable.filter(row => ids.has(row.id)).every(row => anthropicWindowsConfirmExhaustion(row.windows, route.modelId, now));
    }
  }
  return anthropicRoutingFor(instance).anthropicPoolUsageLimitAfterRefusal(now, rule.decision, route.modelId) !== null;
}

type AccountIdentity = { id: string; generation: string | number };

function applicableAnthropicIdentities(
  identities: readonly AccountIdentity[],
  decision: AnthropicRouteDecision | null,
): AccountIdentity[] {
  if (decision && !decision.fallback) {
    const ids = new Set(routeCandidates(identities.map(row => row.id), decision));
    return identities.filter(row => ids.has(row.id));
  }
  return [...identities];
}

function anthropicApplicableRoster(
  config: OcxConfig,
  instance: AnthropicInstanceId,
  modelId: string,
): { rule: { decision: AnthropicRouteDecision | null; error?: string }; accounts: AccountIdentity[] } | undefined {
  const rule = resolveAnthropicModelRouteForInstance(instance, config, modelId);
  if (rule.error) return undefined;
  if (instance === "anthropic") {
    const roster = readLoadedDecisionQuotaRoster("anthropic");
    if (roster !== undefined) {
      const usable = roster.filter(row => row.usable).map(row => ({ id: row.id, generation: row.generation }));
      return { rule, accounts: applicableAnthropicIdentities(usable, rule.decision) };
    }
  }
  try {
    const set = peekAuthStore()[instance];
    if (!set) return { rule, accounts: [] };
    const usable = set.accounts
      .filter(account => account.paused !== true && account.needsReauth !== true
        && Boolean(account.credential.access || account.credential.refresh))
      .map(account => ({ id: account.id, generation: credentialGeneration(account.credential) }));
    return { rule, accounts: applicableAnthropicIdentities(usable, rule.decision) };
  } catch {
    return undefined;
  }
}

const identityKey = (row: AccountIdentity): string => `${row.id}\0${String(row.generation)}`;
const rosterKey = (rows: readonly AccountIdentity[]): string => rows.map(identityKey).sort().join("\n");

/** Fresh applicable windows that no longer prove exhaustion (for example after a reset). */
function anthropicFreshAvailable(
  row: { windows?: readonly { window: string; percent: number; observedAt: number; resetAt?: number; family?: string }[] },
  modelId: string,
  now: number,
  notBefore?: number,
): boolean {
  if (!row.windows?.length) return false;
  const family = anthropicModelFamily(modelId)?.toLowerCase();
  let observed = false;
  for (const item of row.windows) {
    if (item.family !== undefined) {
      if (item.family !== family) continue;
    } else if (!["5h", "weekly", "monthly"].includes(item.window) && family !== item.window) continue;
    if (!Number.isFinite(now) || now < 0 || !Number.isFinite(item.observedAt) || item.observedAt < 0 || item.observedAt > now
      || now - item.observedAt > EXHAUSTED_WINDOW_MAX_AGE_MS || (notBefore !== undefined && item.observedAt < notBefore)
      || !Number.isFinite(item.percent)) continue;
    observed = true;
    if (item.percent >= 100 && (item.resetAt === undefined || (Number.isFinite(item.resetAt) && item.resetAt > now))) return false;
  }
  return observed;
}

function failureHoldDeadline(failure: { retryAfter?: string; resetAt?: readonly string[] }, now: number): number | undefined {
  const deadlines: number[] = [];
  const retryDelay = parseRetryAfterMs(failure.retryAfter, now, { preserveServerDelay: true });
  if (retryDelay !== undefined) deadlines.push(now + retryDelay);
  for (const raw of failure.resetAt ?? []) {
    if (typeof raw !== "string" || raw.trim() === "") continue;
    const reset = validResetAtToMs(Number(raw));
    if (reset !== undefined && reset > now) deadlines.push(reset);
  }
  return deadlines.length > 0 ? Math.min(Math.max(...deadlines), now + MAX_RECEIPT_HOLD_MS) : undefined;
}

export type JevSubscriptionFallbackPair = Pair;
function anthropicAccountQuotaHold(
  routing: ReturnType<typeof anthropicRoutingFor>,
  accountId: string,
  modelId: string,
  now: number,
): boolean {
  const health = routing.getAnthropicAccountHealthSnapshot(accountId, now);
  if (!health || typeof health.cooldownUntil !== "number" || health.cooldownUntil <= now) return false;
  // Scope the usage-limit verdict to this account: it is non-null only for a quota hold,
  // never for an entitlement (403) or transient refusal.
  return routing.anthropicPoolUsageLimitAfterRefusal(now,
    { position: 1, accounts: [accountId], fallback: false }, modelId) !== null;
}

export interface JevSubscriptionExhaustionReceipt {
  providerName: string;
  modelId: string;
  pair: JevSubscriptionFallbackPair;
  codexAccountNamespace?: string;
  codexAccountId?: string;
  accounts: readonly AccountIdentity[];
  refused?: AccountIdentity;
  createdAt: number;
  expiresAt: number;
  refusedHealthObserved?: boolean;
}

/**
 * A bounded request-local receipt for a subscription refusal that confirmed exhaustion. It names
 * the applicable pool roster and credential generations, and expires when the confirmed hold ends.
 */
export function createJevSubscriptionExhaustionReceipt(
  config: OcxConfig,
  input: {
    target: OcxComboTarget;
    route: RouteResult;
    now: number;
    auth?: CodexAuthContext;
    retryAfter?: string;
    resetAt?: readonly string[];
  },
): JevSubscriptionExhaustionReceipt | undefined {
  const { route, now } = input;
  try {
    const kind = channel(route, input.target);
    if (kind?.kind !== "subscription") return undefined;
    if (kind.pair === "openai") {
      if (openAiNamespaceSubscriptionRoute(route)) {
        const account = codexAccountIdentity(config, route.codexAccountId!);
        if (!account) return undefined;
        const auth = input.auth;
        const refused = ((auth?.kind === "pool" && auth.fixedAccount === true && auth.accountId === account.id && auth.generation === account.generation)
          || (auth?.kind === "main-pool" && auth.fixedAccount === true && auth.accountId === account.id))
          ? account : undefined;
        const health = refused ? getCodexQuotaHealthSnapshot(refused.id, codexQuotaScopeForModel(route.modelId), now) : null;
        const healthUntil = health && typeof health.cooldownUntil === "number" && health.cooldownUntil > now
          ? health.cooldownUntil : undefined;
        const expiresAt = healthUntil ?? failureHoldDeadline(input, now) ?? now + RECEIPT_DEFAULT_HOLD_MS;
        return {
          providerName: route.providerName, modelId: route.modelId, pair: kind.pair,
          codexAccountNamespace: route.codexAccountNamespace, codexAccountId: account.id,
          accounts: [account], createdAt: now,
          ...(refused ? { refused } : {}), ...(healthUntil !== undefined ? { refusedHealthObserved: true } : {}), expiresAt,
        };
      }
      if (!openAiPoolSubscriptionRoute(route)) return undefined;
      const accounts = codexPoolApplicableAccountIdentities(config);
      if (accounts.length === 0) return undefined;
      const auth = input.auth;
      const refused = auth?.kind === "pool" && auth.fixedAccount !== true
        ? accounts.find(row => row.id === auth.accountId && row.generation === auth.generation) : undefined;
      const health = refused ? getCodexQuotaHealthSnapshot(refused.id, codexQuotaScopeForModel(route.modelId), now) : null;
      const healthUntil = health && typeof health.cooldownUntil === "number" && health.cooldownUntil > now
        ? health.cooldownUntil : undefined;
      const expiresAt = healthUntil ?? failureHoldDeadline(input, now) ?? now + RECEIPT_DEFAULT_HOLD_MS;
      return { providerName: route.providerName, modelId: route.modelId, pair: kind.pair, accounts, createdAt: now,
        ...(refused ? { refused } : {}), ...(healthUntil !== undefined ? { refusedHealthObserved: true } : {}), expiresAt };
    }
    if (route.provider.authMode !== "oauth") return undefined;
    const instance = configuredAnthropicInstance(config, route.providerName);
    if (!instance) return undefined;
    const captured = anthropicApplicableRoster(config, instance, route.modelId);
    if (!captured || captured.accounts.length === 0) return undefined;
    const routing = anthropicRoutingFor(instance);
    const healthDeadlines = captured.accounts.map(row => routing.getAnthropicAccountHealthSnapshot(row.id, now)?.cooldownUntil)
      .filter((until): until is number => typeof until === "number" && until > now);
    const healthUntil = healthDeadlines.length > 0 ? Math.min(...healthDeadlines) : undefined;
    const expiresAt = healthUntil ?? failureHoldDeadline(input, now) ?? now + RECEIPT_DEFAULT_HOLD_MS;
    return { providerName: route.providerName, modelId: route.modelId, pair: kind.pair, accounts: captured.accounts, createdAt: now,
      ...(healthUntil !== undefined ? { refusedHealthObserved: true } : {}), expiresAt };
  } catch {
    return undefined;
  }
}

/** Revalidate a receipt against current capacity, roster and credential generations before admitting anything. */
export function jevSubscriptionExhaustionReceiptActive(
  config: OcxConfig,
  receipt: JevSubscriptionExhaustionReceipt | undefined,
  route: RouteResult,
  now: number,
): boolean {
  if (!receipt || receipt.providerName !== route.providerName || receipt.modelId !== route.modelId
    || receipt.codexAccountNamespace !== route.codexAccountNamespace
    || receipt.codexAccountId !== route.codexAccountId) return false;
  if (!Number.isFinite(now) || now < 0 || !Number.isFinite(receipt.expiresAt) || receipt.expiresAt <= now) return false;
  try {
    if (receipt.pair === "openai") {
      if (receipt.codexAccountId !== undefined) {
        if (!openAiNamespaceSubscriptionRoute(route)) return false;
        const account = codexAccountIdentity(config, receipt.codexAccountId);
        if (!account || rosterKey([account]) !== rosterKey(receipt.accounts)) return false;
        if (codexAccountHasFreshAvailableUsage(config, account.id, now, EXHAUSTED_WINDOW_MAX_AGE_MS, receipt.createdAt)) return false;
        if (codexAccountHasFreshConfirmedUsageLimit(config, account.id, now, EXHAUSTED_WINDOW_MAX_AGE_MS)) return true;
        if (!receipt.refused || identityKey(account) !== identityKey(receipt.refused)) return false;
        if (receipt.refusedHealthObserved) {
          const health = getCodexQuotaHealthSnapshot(account.id, codexQuotaScopeForModel(route.modelId), now);
          if (!health || typeof health.cooldownUntil !== "number" || health.cooldownUntil <= now) return false;
        }
        return true;
      }
      if (!openAiPoolSubscriptionRoute(route)) return false;
      const current = codexPoolApplicableAccountIdentities(config);
      if (current.length === 0 || rosterKey(current) !== rosterKey(receipt.accounts)) return false;
      if (current.some(row => codexAccountHasFreshAvailableUsage(config, row.id, now, EXHAUSTED_WINDOW_MAX_AGE_MS, receipt.createdAt))) return false;
      if (codexPoolHasFreshConfirmedUsageLimit(config, now, EXHAUSTED_WINDOW_MAX_AGE_MS)) return true;
      const refused = receipt.refused && current.find(row => identityKey(row) === identityKey(receipt.refused!));
      if (!refused) return false;
      if (!current.every(row => identityKey(row) === identityKey(refused)
        || codexAccountHasFreshConfirmedUsageLimit(config, row.id, now, EXHAUSTED_WINDOW_MAX_AGE_MS))) return false;
      if (receipt.refusedHealthObserved) {
        const health = getCodexQuotaHealthSnapshot(refused.id, codexQuotaScopeForModel(route.modelId), now);
        if (!health || typeof health.cooldownUntil !== "number" || health.cooldownUntil <= now) return false;
      }
      return true;
    }
    if (route.provider.authMode !== "oauth") return false;
    const instance = configuredAnthropicInstance(config, route.providerName);
    if (!instance) return false;
    const captured = anthropicApplicableRoster(config, instance, route.modelId);
    if (!captured || captured.accounts.length === 0 || rosterKey(captured.accounts) !== rosterKey(receipt.accounts)) return false;
    if (instance === "anthropic") {
      const pool = readLoadedDecisionQuotaPool("anthropic");
      if (pool !== undefined) {
        const byId = new Map(pool.filter(row => row.usable).map(row => [row.id, row]));
        if (receipt.accounts.some(row => {
          const poolRow = byId.get(row.id);
          return poolRow !== undefined && anthropicFreshAvailable(poolRow, route.modelId, now, receipt.createdAt);
        })) return false;
        if (receipt.accounts.every(row => {
          const poolRow = byId.get(row.id);
          return poolRow !== undefined && anthropicWindowsConfirmExhaustion(poolRow.windows, route.modelId, now);
        })) return true;
      }
    }
    const routing = anthropicRoutingFor(instance);
    if (routing.anthropicPoolUsageLimitAfterRefusal(now, captured.rule.decision, route.modelId) !== null) return true;
    if (receipt.refusedHealthObserved) {
      const pool = instance === "anthropic" ? readLoadedDecisionQuotaPool("anthropic") : undefined;
      const byId = pool ? new Map(pool.filter(row => row.usable).map(row => [row.id, row])) : undefined;
      return captured.accounts.every(row => {
        const poolRow = byId?.get(row.id);
        return (poolRow !== undefined && anthropicWindowsConfirmExhaustion(poolRow.windows, route.modelId, now))
          || anthropicAccountQuotaHold(routing, row.id, route.modelId, now);
      });
    }
    return false;
  } catch {
    return false;
  }
}

function resolveConfiguredMember(
  config: OcxConfig,
  member: OcxComboTarget,
  resolveTarget: (config: OcxConfig, selector: string) => RouteResult,
): RouteResult | undefined {
  const resolved = resolveComboTargetProvider(config, member);
  if (!resolved.provider || resolved.provider.disabled) return undefined;
  if (resolved.namespaced && !comboAccountNamespaceTargetUsable(resolved, member)) return undefined;
  const planned = resolveTarget(config, targetKey(member));
  if (resolved.namespaced) {
    if (planned.providerName !== resolved.providerName
      || planned.codexAccountNamespace !== resolved.codexAccountNamespace
      || planned.codexAccountId !== resolved.codexAccountId) return undefined;
    return planned;
  }
  if (member.provider !== planned.providerName || planned.codexAccountNamespace !== undefined || planned.codexAccountId !== undefined) {
    return undefined;
  }
  return planned;
}

/**
 * Whether one JEV target may be offered or dispatched with `jevSubscriptionFallback` enabled.
 * Subscription targets stay available only while not confirmed exhausted. A paid API target needs
 * paid consent, the same resolved model, and every matching supported subscription peer exhausted.
 */
export function jevSubscriptionTargetAllowed(
  config: OcxConfig,
  combo: FallbackCombo | undefined,
  target: OcxComboTarget,
  options: {
    resolveTarget: (config: OcxConfig, selector: string) => RouteResult;
    paidConsent: boolean;
    actual?: RouteResult;
    selectedModel?: string;
    peerEligible?: (target: OcxComboTarget, route: RouteResult) => boolean;
    /** Request-local confirmed exhaustion from a failed subscription attempt on this route. */
    confirmedExhausted?: (route: RouteResult) => boolean;
    onPaidSource?: (route: RouteResult) => void;
    now?: number;
  },
): boolean {
  if (!jevSubscriptionFallback(combo) || !combo) return false;
  const member = combo.targets.find(row => targetKey(row) === targetKey(target));
  if (!member) return false;
  try {
    const planned = resolveConfiguredMember(config, member, options.resolveTarget);
    if (!planned) return false;
    const route = options.actual ?? planned;
    if (planned.providerName !== route.providerName || planned.modelId !== route.modelId
      || planned.codexAccountNamespace !== route.codexAccountNamespace
      || planned.codexAccountId !== route.codexAccountId) return false;
    const actual = channel(route, member);
    const intended = channel(planned, member);
    if (!actual || !intended || actual.kind !== intended.kind) return false;
    const now = options.now ?? Date.now();
    const exhausted = (candidate: RouteResult, pair: Pair) => spent(config, candidate, pair, now)
      || options.confirmedExhausted?.(candidate) === true;
    if (actual.kind === "subscription") return !exhausted(planned, actual.pair);
    if (actual.kind !== "api") return true;
    if (!options.paidConsent || (options.selectedModel !== undefined && options.selectedModel !== route.modelId)) return false;
    let matched: RouteResult | undefined;
    for (const peer of combo.targets) {
      if (peer.metered) continue;
      const resolved = resolveConfiguredMember(config, peer, options.resolveTarget);
      if (!resolved || resolved.modelId !== route.modelId) continue;
      const subscription = channel(resolved, peer);
      if (subscription?.kind !== "subscription" || subscription.pair !== actual.pair) continue;
      if (!exhausted(resolved, subscription.pair)) return false;
      if (options.peerEligible?.(peer, resolved) !== false) matched ??= resolved;
    }
    if (matched) options.onPaidSource?.(matched);
    return matched !== undefined;
  } catch {
    return false;
  }
}
