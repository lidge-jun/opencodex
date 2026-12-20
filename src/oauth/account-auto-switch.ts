import type { OcxConfig } from "../types";
import type { ProviderAccount } from "./types";

/** One default for every account pool, matching the Codex and Anthropic pools. */
export const DEFAULT_ACCOUNT_AUTO_SWITCH_THRESHOLD = 80;

/** Shared strict boundary for persisted rows and management writes. Zero is not exhaustion. */
export function parseAccountAutoSwitchThreshold(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100 ? value : null;
}

/** Stored provider threshold, or the shared account-pool default. */
export function genericProviderAutoSwitchThreshold(config: OcxConfig, providerName: string): number {
  const stored = parseAccountAutoSwitchThreshold(
    config.providers?.[providerName]?.oauthAccountFailover?.autoSwitchThreshold,
  );
  return stored ?? DEFAULT_ACCOUNT_AUTO_SWITCH_THRESHOLD;
}

/** Per-account override, else provider default, else the shared default. */
export function effectiveGenericAccountThreshold(
  config: OcxConfig,
  providerName: string,
  account?: Pick<ProviderAccount, "autoSwitchThresholdOverride">,
): number {
  return parseAccountAutoSwitchThreshold(account?.autoSwitchThresholdOverride)
    ?? genericProviderAutoSwitchThreshold(config, providerName);
}
