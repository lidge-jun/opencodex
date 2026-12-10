import type { OcxComboConfig, OcxComboTarget, OcxConfig } from "../types";
import type { RouteResult } from "../router";
import { jevCodexPoolExhausted } from "./jev-codex-subscription-proof";
import { targetKey } from "./identifiers";
import { configuredComboProviderBilling } from "./billing";
import { getProviderRegistryEntry } from "../providers/registry";
import { normalizedBaseUrl } from "../providers/openai-forward-destination";
import { configuredAnthropicInstance } from "../providers/anthropic-instance";
import { anthropicRoutingFor } from "../oauth/anthropic-routing";
import { resolveAnthropicModelRouteForInstance } from "../oauth/anthropic-model-routes";

export const jevSubscriptionFallback = (combo?: OcxComboConfig): boolean =>
  combo?.strategy === "jev" && combo.jevSubscriptionFallback === true;

type Pair = "openai" | "anthropic";
type Channel = { kind: "local" | "included" } | { kind: "subscription" | "api"; pair: Pair };

function channel(route: RouteResult, target: OcxComboTarget): Channel | undefined {
  const { provider: row, providerName: name } = route;
  const billing = configuredComboProviderBilling({ ...row, name });
  if (!target.metered && billing === "local") return { kind: "local" };
  const entry = getProviderRegistryEntry(name);
  // Only the canonical wire, credential mode and endpoint can vouch for a matching API.
  // Overrides that could change the credential or the destination cannot grant spend.
  if (!entry || row.adapter !== entry.adapter || !row.baseUrl
    || normalizedBaseUrl(row.baseUrl) !== normalizedBaseUrl(entry.baseUrl)
    || (row.authMode ?? "key") !== entry.authKind
    || Object.keys(row.headers ?? {}).some(k => /^(?:authorization|x-api-key|api-key|x-goog-api-key)$/i.test(k))
    || row.responsesPath || row.chatCompletionsPath
    || (row.modelAdapters?.[route.modelId] && row.modelAdapters[route.modelId] !== row.adapter)) return undefined;
  if (!target.metered && billing === "subscription") {
    if (name === "openai") return { kind: "subscription", pair: "openai" };
    if (name === "anthropic" || name === "anthropic2") return { kind: "subscription", pair: "anthropic" };
    return { kind: "included" };
  }
  if (name === "openai-apikey" || name === "anthropic-apikey") {
    return { kind: "api", pair: name === "openai-apikey" ? "openai" : "anthropic" };
  }
  return undefined;
}

function spent(config: OcxConfig, route: RouteResult, pair: Pair, now: number) {
  if (pair === "openai") return jevCodexPoolExhausted(config, route, now);
  const instance = configuredAnthropicInstance(config, route.providerName);
  if (!instance) return false;
  const rule = resolveAnthropicModelRouteForInstance(instance, config, route.modelId);
  return !rule.error && !!anthropicRoutingFor(instance).anthropicPoolUsageLimitAfterRefusal(now, rule.decision, route.modelId);
}

/** No advisory JEV scores, cooldowns, attempted-set exclusions or caller failures are spend evidence.
 * Evaluate the actual same-model pool again at every physical send, including after provider pacing. */
export function jevSubscriptionTargetAllowed(
  config: OcxConfig, combo: OcxComboConfig | undefined, target: OcxComboTarget,
  options: {
    resolveTarget: (config: OcxConfig, selector: string) => RouteResult;
    paidConsent: boolean;
    actual?: RouteResult;
    selectedModel?: string;
    peerEligible?: (target: OcxComboTarget, route: RouteResult) => boolean;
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
    if (actual.kind === "subscription") return !spent(config, planned, actual.pair, now);
    if (actual.kind !== "api") return true;
    // Keep included siblings available through ordinary failover; only paid hops pin the model.
    if (!options.paidConsent || (options.selectedModel !== undefined && options.selectedModel !== route.modelId)) return false;
    let matched: RouteResult | undefined;
    for (const peer of combo.targets) {
      if (peer.metered || !config.providers[peer.provider] || config.providers[peer.provider]!.disabled) continue;
      const resolved = options.resolveTarget(config, targetKey(peer));
      if (peer.provider !== resolved.providerName || resolved.modelId !== route.modelId) continue;
      const subscription = channel(resolved, peer);
      if (subscription?.kind !== "subscription" || subscription.pair !== actual.pair) continue;
      if (!spent(config, resolved, subscription.pair, now)) return false;
      if (options.peerEligible?.(peer, resolved) !== false) matched ??= resolved;
    }
    if (matched) options.onPaidSource?.(matched);
    return matched !== undefined;
  } catch { return false; }
}
