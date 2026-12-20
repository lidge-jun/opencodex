import type { OcxConfig } from "../types";
import type { ProviderAccount } from "./types";
import { getAccountSet } from "./store";
import { accountHeadroomPercent } from "./account-quota-rank";
import { antigravityAccountSupportsModel } from "../providers/antigravity-account-roster";
import {
  effectiveGenericAccountThreshold,
  parseAccountAutoSwitchThreshold,
} from "./account-auto-switch";

/**
 * Whether generic OAuth usage-cap policy is active for this provider.
 *
 * Explicitly disabled providers stay off. A stored positive threshold or any per-account
 * override opts the provider in without requiring `pool.kernel`, `enabled`, or a particular
 * strategy. An unset provider keeps its previous quota behavior; `fill-first` still applies
 * its existing default threshold through the kernel strategy path.
 */
export function isGenericUsageCapActive(config: OcxConfig, providerName: string): boolean {
  const provider = config.providers?.[providerName];
  if (!provider) return false;
  if (provider.oauthAccountFailover?.enabled === false) return false;
  const stored = parseAccountAutoSwitchThreshold(provider.oauthAccountFailover?.autoSwitchThreshold);
  if (stored !== null && stored > 0) return true;
  const accounts = getAccountSet(providerName)?.accounts ?? [];
  return accounts.some(account => parseAccountAutoSwitchThreshold(account.autoSwitchThresholdOverride) !== null);
}

/** Usage percentage for the windows that govern this request, or null when unmeasured. */
export function genericAccountUsagePercent(
  providerName: string,
  accountId: string,
  requestedModelId?: string | null,
  account?: ProviderAccount,
  now = Date.now(),
): number | null {
  const headroom = accountHeadroomPercent(providerName, accountId, requestedModelId, account, now);
  return headroom === null ? null : 100 - headroom;
}

/** True when the account is unmeasured, has threshold zero, or sits below its cap. */
export function genericAccountHasUsageCapHeadroom(
  config: OcxConfig,
  providerName: string,
  accountId: string,
  requestedModelId?: string | null,
  account?: ProviderAccount,
  now = Date.now(),
): boolean {
  if (!isGenericUsageCapActive(config, providerName)) return true;
  const threshold = effectiveGenericAccountThreshold(config, providerName, account);
  if (threshold <= 0) return true;
  const usage = genericAccountUsagePercent(providerName, accountId, requestedModelId, account, now);
  return usage === null || usage < threshold;
}

/** Prefer accounts still below their own cap, falling back to the input when none are. */
export function preferGenericAccountsBelowUsageCap(
  config: OcxConfig,
  providerName: string,
  ids: readonly string[],
  requestedModelId?: string | null,
  accounts?: ReadonlyMap<string, ProviderAccount>,
  now = Date.now(),
): string[] {
  if (!isGenericUsageCapActive(config, providerName)) return [...ids];
  const below = ids.filter(id => genericAccountHasUsageCapHeadroom(
    config, providerName, id, requestedModelId, accounts?.get(id), now));
  return below.length > 0 ? below : [...ids];
}

/**
 * Whether every usable account of a generic OAuth provider has reached its cap.
 *
 * When the cap is inactive the comparison falls back to exhaustion (100%), preserving the
 * previous "only the spent pool is skipped" meaning. Unknown usage keeps the provider usable.
 */
export function genericProviderAtUsageCap(
  config: OcxConfig,
  providerName: string,
  requestedModelId?: string | null,
  now = Date.now(),
): boolean {
  const set = getAccountSet(providerName);
  if (!set) return false;
  const usable = set.accounts.filter(account => account.paused !== true && account.needsReauth !== true
    && (providerName !== "google-antigravity" || !requestedModelId
      || antigravityAccountSupportsModel(providerName, account.id, requestedModelId) !== false));
  if (usable.length === 0) return false;
  const capActive = isGenericUsageCapActive(config, providerName);
  return usable.every(account => {
    const threshold = capActive ? effectiveGenericAccountThreshold(config, providerName, account) : 100;
    if (threshold <= 0) return false;
    const usage = genericAccountUsagePercent(providerName, account.id, requestedModelId, account, now);
    return usage !== null && usage >= threshold;
  });
}
