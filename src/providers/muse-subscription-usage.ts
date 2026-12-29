/** Meta's subscription-usage SSE frame. */
import { asRecord, normalizePercent, normalizeResetAt, toFiniteNumber } from "./quota-wire";
import type { ProviderQuota, ProviderQuotaWindow } from "./quota-types";
import { parseMuseMspSubscriptionUsage } from "./muse-msp-wire";

/** The SSE frame type Meta emits on streaming turns. */
export const MUSE_SUBSCRIPTION_USAGE_TYPE = "response.subscription_usage";

/** Meta's five-hour window, identified by its declared duration rather than assumed. */
const FIVE_HOUR_WINDOW_MINS = 300;

/** True when a parsed SSE payload is the subscription-usage frame. */
export function isMuseSubscriptionUsagePayload(payload: unknown): boolean {
  return asRecord(payload)?.type === MUSE_SUBSCRIPTION_USAGE_TYPE;
}

/** Translate the frame into a `ProviderQuota`. */
export function museUsageWindowsToQuota(usage: unknown): ProviderQuota | null {
  const subscription = asRecord(usage);
  if (!subscription) return null;

  const quota: ProviderQuota = { updatedAt: Date.now() };
  let sawWindow = false;

  const window = asRecord(subscription.window);
  if (window) {
    const percent = normalizePercent(window.used_percent);
    const resetAt = normalizeResetAt(window.resets_at);
    const durationMins = toFiniteNumber(window.window_duration_mins);
    if (percent !== undefined) {
      if (durationMins === FIVE_HOUR_WINDOW_MINS) {
        quota.fiveHourPercent = percent;
        if (resetAt !== undefined) quota.fiveHourResetAt = resetAt;
        sawWindow = true;
      } else {
        // A window of some other length is NOT forced into the five-hour slot: filing a
        // ten-hour window there would understate usage by the ratio of the two windows,
        // and would do so with full confidence. Carry it with its real duration instead.
        const custom: ProviderQuotaWindow = {
          label: durationMins === undefined ? "subscription" : `${durationMins}m`,
          percent,
          ...(resetAt !== undefined ? { resetAt } : {}),
        };
        quota.customWindows = [...(quota.customWindows ?? []), custom];
        sawWindow = true;
      }
    }
  }

  const weekly = asRecord(subscription.weekly);
  if (weekly) {
    const percent = normalizePercent(weekly.used_percent);
    if (percent !== undefined) {
      quota.weeklyPercent = percent;
      const resetAt = normalizeResetAt(weekly.resets_at);
      if (resetAt !== undefined) quota.weeklyResetAt = resetAt;
      sawWindow = true;
    }
  }

  if (sawWindow) return quota;
  // Also accept MSP 1.4 camelCase subscription usage payloads (`usedPercent`, `resetsAtMs`,
  // `windowDurationMins`, `observedAtMs`) through the shared MSP projection helper.
  return parseMuseMspSubscriptionUsage(subscription)?.quota ?? null;
}

/**
 * The streaming-frame entry point. Kept as a thin adapter over the shared mapper: the frame nests the
 * same two windows under `subscription`, the muse-code/key response nests them under `subs_usage`.
 */
export function parseMuseSubscriptionUsage(payload: unknown): ProviderQuota | null {
  return museUsageWindowsToQuota(asRecord(payload)?.subscription);
}
