import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";
import { resolveAnthropicAccountPoolConfig } from "./anthropic-pool-config";
import { DEFAULT_ACCOUNT_AUTO_SWITCH_THRESHOLD, parseAccountAutoSwitchThreshold } from "./account-auto-switch";
import type { OcxConfig } from "../types";
import type { ProviderAccount } from "./types";

/** Kept as the Anthropic-facing name; the validation boundary is shared by every account pool. */
export const parseAnthropicAccountThreshold = parseAccountAutoSwitchThreshold;

/** Missing or malformed legacy metadata inherits; concrete zero must survive nullish fallback. */
export function effectiveAnthropicAccountThresholdForInstance(instance: AnthropicInstanceId, config: OcxConfig, account?: Pick<ProviderAccount, "autoSwitchThresholdOverride">): number {
  return parseAccountAutoSwitchThreshold(account?.autoSwitchThresholdOverride)
    ?? parseAccountAutoSwitchThreshold(resolveAnthropicAccountPoolConfig(config, instance).autoSwitchThreshold)
    ?? DEFAULT_ACCOUNT_AUTO_SWITCH_THRESHOLD;
}

export function effectiveAnthropicAccountThreshold(config: OcxConfig, account?: Pick<ProviderAccount, "autoSwitchThresholdOverride">): number {
  return effectiveAnthropicAccountThresholdForInstance("anthropic", config, account);
}
