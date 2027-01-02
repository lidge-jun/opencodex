import type {
  QuotaBucket,
  QuotaDetail,
  QuotaGroup,
  QuotaStatus,
  QuotaWindowKind,
  UnifiedAccountQuota,
} from "../../generated/contracts";

export type {
  QuotaBucket,
  QuotaDetail,
  QuotaGroup,
  QuotaStatus,
  QuotaWindowKind,
  UnifiedAccountQuota,
};

const QUOTA_EXHAUSTED_USED_PERCENT = 99.5;
const MAX_BELOW_EXHAUSTED_USED_PERCENT = 99.49999999999999;

/**
 * Canonical integer remaining share (0..100) from a consumed percent.
 * Floors consumed percent so remaining stays aligned with 70%/90% severity cutoffs, and treats >= 99.5% used as 0% left.
 */
export function remainingPercentFromUsed(usedPercent: number | undefined): number | null {
  if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) return null;
  const clamped = Math.max(0, Math.min(100, usedPercent));
  return clamped >= QUOTA_EXHAUSTED_USED_PERCENT ? 0 : Math.max(0, 100 - Math.floor(clamped));
}

/** Exact used percentage (0..100) from a [0, 1] remaining fraction, cleaning IEEE-754 drift without crossing the 99.5% cutoff. */
export function usedPercentFromFraction(fraction: number): number {
  const clamped = Math.max(0, Math.min(1, fraction));
  const raw = (1 - clamped) * 100;
  const cleaned = Math.max(0, Math.min(100, Math.round(raw * 1e12) / 1e12));
  if (clamped > 0.005 && cleaned >= QUOTA_EXHAUSTED_USED_PERCENT) return Math.min(raw, MAX_BELOW_EXHAUSTED_USED_PERCENT);
  if (clamped <= 0.005 && cleaned < QUOTA_EXHAUSTED_USED_PERCENT) return QUOTA_EXHAUSTED_USED_PERCENT;
  return cleaned;
}

/** Canonical integer remaining share (0..100) from a [0, 1] remaining fraction, matching `remainingPercentFromUsed`. */
export function remainingPercentFromFraction(fraction: number | undefined): number | null {
  if (typeof fraction !== "number" || !Number.isFinite(fraction)) return null;
  const clamped = Math.max(0, Math.min(1, fraction));
  if (clamped <= 0.005) return 0;
  return Math.max(1, 100 - Math.floor(Math.min(99, usedPercentFromFraction(clamped))));
}
