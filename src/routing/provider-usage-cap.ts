import type { OcxConfig } from "../types";
import { isCanonicalOpenAiForwardProvider } from "../providers/openai-tiers";
import { providerCodexAccountMode } from "../providers/registry";
import { configuredAnthropicInstance } from "../providers/anthropic-instance";
import { codexQuotaScopeForModel } from "../codex/routing/health-store";
import { codexPoolAtAutoSwitchCap } from "../codex/routing/selection";
import { isAnthropicPoolAtAutoSwitchThreshold } from "../oauth/anthropic-routing";
import { genericProviderAtUsageCap } from "../oauth/generic-account-usage-cap";

/**
 * Whether a provider target has no usable account left below its configured usage cap.
 *
 * Key providers keep their credential-bound provider quota path in `combos/resolve.ts`.
 * This covers the three account pools (Codex, Anthropic and generic OAuth, including
 * Google Antigravity), using each pool's own account eligibility and quota-window rules.
 */
export function providerUsageCapReached(
  config: OcxConfig,
  providerName: string,
  modelId: string,
  now = Date.now(),
): boolean {
  const provider = config.providers?.[providerName];
  if (!provider || provider.disabled === true) return false;
  if (isCanonicalOpenAiForwardProvider(provider)
    && providerCodexAccountMode(providerName, provider) === "pool"
    && codexQuotaScopeForModel(modelId) === "shared") {
    return codexPoolAtAutoSwitchCap(config, now);
  }
  const anthropic = configuredAnthropicInstance(config, providerName);
  if (anthropic) return isAnthropicPoolAtAutoSwitchThreshold(anthropic, config, now, modelId);
  if (provider.authMode === "oauth") return genericProviderAtUsageCap(config, providerName, modelId, now);
  return false;
}
