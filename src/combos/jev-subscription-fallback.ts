/**
 * JEV subscription fallback: keep paid API targets out of JEV until a matching subscription pool
 * has independent, current exhaustion evidence. Advisory scores, cooldowns, speed forecasts,
 * transient failures and caller failures are never spend evidence.
 */
import type { OcxComboConfig, OcxComboTarget, OcxConfig } from "../types";
import type { RouteResult } from "../router";
import { anthropicModelFamily } from "../oauth/anthropic-model-family";
import { resolveAnthropicModelRouteForInstance, routeCandidates } from "../oauth/anthropic-model-routes";
import { anthropicRoutingFor } from "../oauth/anthropic-routing";
import { configuredAnthropicInstance } from "../providers/anthropic-instance";
import { getProviderRegistryEntry } from "../providers/registry";
import { normalizedBaseUrl } from "../providers/openai-forward-destination";
import { isCanonicalOpenAiForwardProvider } from "../providers/openai-tiers-destination";
import { codexPoolHasConfirmedUsageLimit } from "../codex/routing/selection";
import { codexQuotaScopeForModel } from "../codex/routing/health-store";
import { readLoadedDecisionQuotaPool } from "../lib/decision-quota-sink";
import { configuredComboProviderBilling } from "./billing";
import { targetKey } from "./identifiers";

const EXHAUSTED_WINDOW_MAX_AGE_MS = 30 * 60_000;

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

function spent(config: OcxConfig, route: RouteResult, pair: Pair, now: number): boolean {
  if (pair === "openai") {
    return route.providerName === "openai" && route.codexAccountMode === "pool" && !route.codexAccountId
      && isCanonicalOpenAiForwardProvider(route.provider)
      && codexQuotaScopeForModel(route.modelId) === "shared"
      && codexPoolHasConfirmedUsageLimit(config, now);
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
      const ids = new Set(routeCandidates(usable.map(row => row.id), rule.decision));
      const applicable = usable.filter(row => ids.has(row.id));
      return applicable.length > 0 && applicable.every(row => anthropicWindowsConfirmExhaustion(row.windows, route.modelId, now));
    }
  }
  return anthropicRoutingFor(instance).anthropicPoolUsageLimitAfterRefusal(now, rule.decision, route.modelId) !== null;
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
  if (!member || !config.providers[member.provider] || config.providers[member.provider]!.disabled) return false;
  try {
    const planned = options.resolveTarget(config, targetKey(member));
    const route = options.actual ?? planned;
    if (member.provider !== planned.providerName || planned.providerName !== route.providerName || planned.modelId !== route.modelId) return false;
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
      if (peer.metered || !config.providers[peer.provider] || config.providers[peer.provider]!.disabled) continue;
      const resolved = options.resolveTarget(config, targetKey(peer));
      if (peer.provider !== resolved.providerName || resolved.modelId !== route.modelId) continue;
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
