import { normalizeResetAt } from "../providers/quota-wire";
import type { OcxConfig } from "../types";
import type { CodexQuotaAutoRefreshWindows } from "./quota-auto-refresh-state";
import type { ReadonlyQuotaHistorySample } from "./quota-history";
import type { StoredAccountQuota } from "./quota-types";

export type ActivationSetting = NonNullable<OcxConfig["codexQuotaAutoRefresh"]>[string];
export type ActivationWindow = keyof CodexQuotaAutoRefreshWindows;

export const activationWindows = ["fiveHour", "weekly"] as const;
const span = { fiveHour: 18_000_000, weekly: 604_800_000 };
const SKEW = 5_000;
const FRESH = 5 * 60_000;
// Passive account refresh can be six minutes apart. Bound the whole pair, not just the gap.
const PAIR_AGE = 15 * 60_000;
const GAP = 60_000;

export function attemptKey(key: ActivationWindow) {
  return key === "weekly" ? "idleWeeklyAttempt" : "idleFiveHourAttempt";
}

/** Use only actual account windows, never a carried display field or another quota family. */
function reading(sample: ReadonlyQuotaHistorySample, key: ActivationWindow) {
  const window = sample.windows.find(w => w.family === "account"
    && w.window === (key === "weekly" ? "weekly" : "short"));
  if (!window?.resetAtMs || (key === "fiveHour" && window.windowSeconds !== 18_000)) return;
  return { reset: window.resetAtMs, used: window.usedPercent };
}

function sliding(sample: ReadonlyQuotaHistorySample, key: ActivationWindow): boolean {
  const row = reading(sample, key);
  return sample.source === "wham" && row?.used === 0
    && Math.abs(row.reset - sample.observedAt - span[key]) <= SKEW;
}

/**
 * Classify only consecutive observations of one live credential. A moving zero is
 * evidence for one opt-in start. Matching response headers after use can retire a
 * premature deadline even if intervening traffic has evicted the idle samples.
 */
export function observedActivation(
  rows: readonly ReadonlyQuotaHistorySample[], generation: number, quota: StoredAccountQuota | null,
  setting: ActivationSetting, retained: CodexQuotaAutoRefreshWindows, now: number,
) {
  const start: CodexQuotaAutoRefreshWindows = {};
  const anchored: CodexQuotaAutoRefreshWindows = {};
  const latest = rows.at(-1);
  const prior = rows.at(-2);
  if (!quota || !latest || !prior || latest.credentialGeneration !== generation
    || prior.credentialGeneration !== generation || latest.observedAt > now
    || now - latest.observedAt > FRESH || latest.observedAt <= prior.observedAt
    || now - prior.observedAt > PAIR_AGE) return { start, anchored };
  for (const key of activationWindows) {
    const due = retained[key];
    const current = reading(latest, key);
    const previous = reading(prior, key);
    if (!setting[key] || !due || !current || !previous || current.reset <= now
      || current.reset > latest.observedAt + span[key] + SKEW) continue;
    const weekly = key === "weekly";
    if (!weekly && quota.shortWindowSeconds !== 18_000) continue;
    if (normalizeResetAt(weekly ? quota.weeklyResetAt : quota.shortResetAt) !== current.reset
      || (weekly ? quota.weeklyPercent : quota.shortPercent) !== current.used) continue;
    const last = normalizeResetAt(weekly ? setting.lastWeeklyResetAt : setting.lastFiveHourResetAt) ?? 0;
    if (prior.observedAt <= last) continue;
    if ((latest.source === "response-header" || prior.source === "response-header")
      && current.used >= previous.used && current.reset > due && current.reset === previous.reset
      && (current.used > 0 || latest.observedAt - prior.observedAt >= GAP)
      && latest.observedAt - (current.reset - span[key]) <= 30 * 60_000) {
      anchored[key] = current.reset;
      continue;
    }
    if (due <= now + FRESH || latest.observedAt - prior.observedAt < GAP
      || !sliding(prior, key) || !sliding(latest, key)) continue;
    const attempt = setting[attemptKey(key)];
    if (attempt?.generation === generation && (prior.observedAt <= attempt.at || now - attempt.at < FRESH
      || (last >= attempt.at && now < attempt.at + span[key]))) continue;
    start[key] = current.reset;
  }
  return { start, anchored };
}
