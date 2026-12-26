/**
 * Auto speed: the fastest speed tier an account can sustain until its quota windows reset.
 *
 * Inputs are the account's current windows (the loaded decision snapshot) and its own history
 * (`jev-quota-pacing-history.ts`). Nothing here probes upstream, reads disk or resolves a credential.
 *
 * For each window the forecast is `used + rate x time from observation to reset`. A tier is sustainable
 * when every window stays at or under the ceiling. The rate for a tier comes from the account's own
 * observed consumption in the current reset period:
 *
 *  - only matching wire-model intervals can establish the requested model's rate;
 *  - a matching interval at that tier or faster counts as measured. A slower one needs a factor;
 *  - other traffic uses the generic factors and cannot dilute the model's own rate;
 *  - a growing recent trend needs some measured consumption on this model too.
 *
 * The observed rate is never reduced: the standard forecast is the plain observed rate, and no past
 * consumption is discounted on the guess that it ran at a faster tier.
 *
 * Unknown evidence always resolves to standard: no usable account row, a stale or missing window,
 * a window without a future reset, or a current-period history shorter than the minimum span.
 */
import { NATIVE_GPT63_ASTRA_MODEL } from "../codex/catalog/native-models";
import { readLoadedDecisionQuotaPool } from "../lib/decision-quota-sink";
import type { OcxComboSpeedTier } from "../types";
import {
  JEV_PACING_WINDOWS, jevPacingModelKey, readJevPacingHistory, sameJevPacingPeriod,
  type JevPacingPeriods, type JevPacingPoint, type JevPacingProvider, type JevPacingSeries, type JevPacingTierRank, type JevPacingWindowName,
} from "./jev-quota-pacing-history";

export type JevPacedTier = "standard" | OcxComboSpeedTier;
export const JEV_PACING_TIER_RANK: Readonly<Record<JevPacedTier, JevPacingTierRank>> = { standard: 0, fast: 1, ultrafast: 2 };

/**
 * Planning factors: how much more quota the same demand is assumed to consume at an accelerated
 * tier than at standard, wherever this account has no measured consumption at that tier.
 *
 * 3 and 8 are conservative default planning parameters. They are not measured subscription burn
 * rates and not a billing statement. Same-model measurements replace them as they accumulate.
 */
export const JEV_PACING_PLANNING_FACTOR: Readonly<Record<OcxComboSpeedTier, number>> = { fast: 3, ultrafast: 8 };
/** A tier is sustainable only if every window is forecast at or under this used percentage at reset. */
export const JEV_PACING_CEILING_PERCENT = 95;
export const JEV_PACING_MAX_READING_AGE_MS = 30 * 60_000;
export const JEV_PACING_MAX_LOOKBACK_MS = 7 * 86_400_000;
export const JEV_PACING_MIN_POINTS = 3;
const WINDOW_LENGTH_MS: Readonly<Record<JevPacingWindowName, number>> = { "5h": 5 * 3_600_000, weekly: 7 * 86_400_000, monthly: 30 * 86_400_000 };
/** History must span at least this long before a window's rate is trusted. */
export const JEV_PACING_MIN_SPAN_MS: Readonly<Record<JevPacingWindowName, number>> = { "5h": 30 * 60_000, weekly: 6 * 3_600_000, monthly: 6 * 3_600_000 };

export type JevPacingReason =
  | "sustainable" | "no_sustainable_accelerated_tier" | "no_permitted_tier" | "unknown_account"
  | "account_unusable" | "no_current_window" | "stale_window" | "missing_window" | "window_without_reset" | "insufficient_history";

export interface JevPacingWindowForecast {
  window: JevPacingWindowName;
  usedPercent: number;
  resetsInMs: number;
  spanMs: number;
  points: number;
  /** Forecast used percentage at reset per tier. */
  projected: Record<JevPacedTier, number>;
}
export interface JevPacingChoice {
  tier: JevPacedTier;
  reason: JevPacingReason;
  forecasts: JevPacingWindowForecast[];
}
export interface JevPacingCurrentWindow { window: string; percent: number; observedAt: number; resetAt?: number; family?: string }

const TIERS = ["standard", "fast", "ultrafast"] as const;

function planningFactor(point: JevPacingPoint, tier: OcxComboSpeedTier, modelId?: string): number {
  if (point.tier !== undefined && point.tier >= JEV_PACING_TIER_RANK[tier]) return 1;
  // The account percentage already reflects the model's cost. Estimate only the change of speed.
  if (modelId === NATIVE_GPT63_ASTRA_MODEL && tier === "fast" && point.tier === 0) return 2;
  return JEV_PACING_PLANNING_FACTOR[tier];
}

/** Disjoint intervals count toward the same minimum, without charging the intervening time to this model. */
function modelDemand(points: readonly JevPacingPoint[], modelId: string, minSpanMs: number) {
  const key = jevPacingModelKey(modelId);
  if (!key) return undefined;
  let span = 0, intervals = 0, fast = 0, ultrafast = 0;
  for (let index = 1; index < points.length; index++) {
    const point = points[index]!, previous = points[index - 1]!;
    if (point.modelKey !== key || point.tier === undefined) continue;
    intervals++;
    span += point.at - previous.at;
    const delta = point.percent - previous.percent;
    fast += delta * planningFactor(point, "fast", modelId);
    ultrafast += delta * planningFactor(point, "ultrafast", modelId);
  }
  if (intervals < JEV_PACING_MIN_POINTS - 1 || span < minSpanMs) return undefined;
  return { key, modelId, fast: fast / span, ultrafast: ultrafast / span };
}

/** Quota per millisecond a tier is forecast to consume, from consecutive points of one period. */
function tierRate(points: readonly JevPacingPoint[], tier: JevPacedTier, demand?: ReturnType<typeof modelDemand>): number {
  let consumed = 0;
  for (let index = 1; index < points.length; index++) {
    const point = points[index]!, previous = points[index - 1]!;
    const delta = point.percent - previous.percent;
    // An unlabelled, flat interval contributes elapsed time only.
    if (delta === 0 && point.tier === undefined) continue;
    if (tier === "standard") consumed += delta;
    else if (demand && (point.modelKey !== demand.key || point.tier === undefined)) {
      // A cheaper model cannot lower the target rate. A busier account can still raise it.
      consumed += Math.max(delta * JEV_PACING_PLANNING_FACTOR[tier], demand[tier] * (point.at - previous.at));
    } else consumed += delta * planningFactor(point, tier, demand?.modelId);
  }
  const spanMs = points.at(-1)!.at - points[0]!.at;
  return spanMs > 0 ? consumed / spanMs : Number.POSITIVE_INFINITY;
}

/**
 * Forecast one window, or undefined when its history cannot be trusted.
 *
 * Only the verifiable tail of the CURRENT reset period is used: points that carry the current
 * reset instant, in time order, never decreasing, ending at the current reading. An older period
 * says nothing verifiable about this one, and a reading that drops inside a period restarts the
 * tail. The tail must span the window's minimum.
 *
 * The rate is the larger of the whole-tail average and the recent rate over one quarter of the
 * time left before the reset (never less than the minimum span), so a recent burst counts.
 */
export function forecastJevPacingWindow(
  window: JevPacingWindowName,
  current: { percent: number; resetAt: number; observedAt: number },
  series: readonly JevPacingPoint[] | undefined,
  now: number,
  modelId?: string,
): JevPacingWindowForecast | undefined {
  const lookback = Math.min(WINDOW_LENGTH_MS[window], JEV_PACING_MAX_LOOKBACK_MS);
  const tail: JevPacingPoint[] = [{ at: current.observedAt, percent: current.percent, resetAt: current.resetAt }];
  const stored = series ?? [];
  for (let index = stored.length - 1; index >= 0; index--) {
    const point = stored[index]!, next = tail.at(-1)!;
    if (point.at > current.observedAt) return undefined; // history newer than the reading it is judged against
    if (point.at === next.at && point.percent !== next.percent) return undefined; // conflicting observations at one instant
    if (point.at < now - lookback || !sameJevPacingPeriod(point.resetAt, current.resetAt) || point.percent > next.percent) break;
    // The stored point that IS the current reading keeps its label; the bare reading has none.
    if (point.at === next.at) tail[tail.length - 1] = point;
    else tail.push(point);
  }
  tail.reverse();
  const spanMs = tail.at(-1)!.at - tail[0]!.at;
  if (tail.length < JEV_PACING_MIN_POINTS || spanMs < JEV_PACING_MIN_SPAN_MS[window]) return undefined;
  const demand = modelId === undefined ? undefined : modelDemand(tail, modelId, JEV_PACING_MIN_SPAN_MS[window]);
  if (modelId !== undefined && !demand) return undefined;
  const resetsInMs = current.resetAt - now;
  // A cached percentage still describes the observation instant, even close to reset.
  const forecastMs = current.resetAt - current.observedAt;
  const recentMs = Math.max(JEV_PACING_MIN_SPAN_MS[window], forecastMs / 4);
  let recentFrom = tail.length - 2;
  while (recentFrom > 0 && tail.at(-1)!.at - tail[recentFrom]!.at < recentMs) recentFrom--;
  const recent = tail.slice(recentFrom);
  // A label describes the interval ending at that reading, so the anchor is outside the trend.
  // After a model switch, old samples alone cannot explain a rise on the shared account.
  if (demand && current.percent > recent[0]!.percent && !recent.some((point, index) =>
    index > 0 && point.modelKey === demand.key && point.tier !== undefined && point.percent > recent[index - 1]!.percent)) return undefined;
  const projected = {} as Record<JevPacedTier, number>;
  for (const tier of TIERS) {
    projected[tier] = current.percent + Math.max(tierRate(tail, tier, demand), tierRate(recent, tier, demand)) * forecastMs;
  }
  return { window, usedPercent: current.percent, resetsInMs, spanMs, points: tail.length, projected };
}

/**
 * Choose the fastest permitted tier every current window can sustain. `permitted` is the target's
 * explicit speed permission: pacing never selects a tier outside it.
 *
 * Every applicable window must be current. A stale or malformed reading, a window without a
 * future reset, and a window whose stored period is still running but which the current reading
 * no longer lists all resolve to standard: an unseen window may be the one that is nearly full.
 */
export function chooseJevPacedTier(input: {
  windows: readonly JevPacingCurrentWindow[] | undefined;
  series: JevPacingSeries | undefined;
  periods?: JevPacingPeriods;
  modelId?: string;
  permitted: readonly OcxComboSpeedTier[];
  ceilingPercent?: number;
  now: number;
}): JevPacingChoice {
  const { now, ceilingPercent = JEV_PACING_CEILING_PERCENT } = input;
  const standard = (reason: JevPacingReason, forecasts: JevPacingWindowForecast[] = []): JevPacingChoice => ({ tier: "standard", reason, forecasts });
  if (!input.permitted.length) return standard("no_permitted_tier");
  if (!input.windows || !Number.isFinite(now) || now < 0) return standard("unknown_account");
  const current = new Map<JevPacingWindowName, JevPacingCurrentWindow>();
  for (const row of input.windows) {
    const name = JEV_PACING_WINDOWS.find(window => window === row.window);
    if (!name || row.family !== undefined) continue;
    if (!Number.isFinite(row.percent) || row.percent < 0 || row.percent > 100 || current.has(name)
      || !Number.isFinite(row.observedAt) || row.observedAt > now || now - row.observedAt > JEV_PACING_MAX_READING_AGE_MS) return standard("stale_window");
    if (row.resetAt === undefined || !Number.isFinite(row.resetAt) || row.resetAt <= now) return standard("window_without_reset");
    current.set(name, row);
  }
  if (!current.size) return standard("no_current_window");
  for (const name of JEV_PACING_WINDOWS) {
    const resetAt = input.periods?.[name]?.resetAt ?? input.series?.[name]?.at(-1)?.resetAt;
    if (resetAt !== undefined && resetAt > now && !current.has(name)) return standard("missing_window");
  }
  const forecasts: JevPacingWindowForecast[] = [];
  for (const [name, row] of current) {
    const forecast = forecastJevPacingWindow(name, { percent: row.percent, resetAt: row.resetAt!, observedAt: row.observedAt },
      input.series?.[name], now, input.modelId);
    if (!forecast) return standard("insufficient_history");
    forecasts.push(forecast);
  }
  for (const tier of ["ultrafast", "fast"] as const) {
    if (input.permitted.includes(tier) && forecasts.every(forecast =>
      forecast.usedPercent < 100 && forecast.projected[tier] <= ceilingPercent)) {
      return { tier, reason: "sustainable", forecasts };
    }
  }
  return standard("no_sustainable_accelerated_tier", forecasts);
}

/** Pace one concrete account from loaded evidence only. An account the snapshot does not list as usable is unknown. */
export function jevPacedTierForAccount(
  account: { provider: JevPacingProvider; id: string } | undefined,
  permitted: readonly OcxComboSpeedTier[],
  now = Date.now(),
  ceilingPercent = JEV_PACING_CEILING_PERCENT,
  modelId?: string,
): JevPacingChoice {
  if (!account || !permitted.length) return chooseJevPacedTier({ windows: undefined, series: undefined, permitted, now });
  const row = readLoadedDecisionQuotaPool(account.provider)?.find(candidate => candidate.id === account.id);
  if (!row?.usable || !row.windows?.length) {
    return { tier: "standard", reason: row?.usable === false ? "account_unusable" : "no_current_window", forecasts: [] };
  }
  const history = readJevPacingHistory(account.provider, account.id);
  return chooseJevPacedTier({
    windows: row.windows,
    series: history?.series, periods: history?.periods,
    permitted, now, ceilingPercent, modelId,
  });
}
