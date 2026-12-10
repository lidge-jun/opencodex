/** Closed, credential-free fields shared by tier serialization and usage log normalization. */
export const JEV_PACING_REASONS = [
  "sustainable", "no_sustainable_accelerated_tier", "no_permitted_tier", "unknown_account",
  "account_unusable", "no_current_window", "stale_window", "missing_window", "window_without_reset", "insufficient_history",
  "native_wire_standard", "accelerated_tier_not_serialized",
  "caller_standard", "caller_tier", "caller_tier_downgraded", "quota_pacing_disabled",
] as const;
export type JevPacingReportReason = typeof JEV_PACING_REASONS[number];
const TIERS = ["standard", "fast", "ultrafast"] as const;
export type JevPacingReportTier = typeof TIERS[number];
const REQUEST_TIERS = [...TIERS, "priority", "default", "auto", "flex", "scale", "unsupported"] as const;
export type JevPacingRequestedTier = typeof REQUEST_TIERS[number];

export interface JevQuotaPacingReport {
  requestedTier: JevPacingRequestedTier | null;
  sentTier: JevPacingReportTier;
  reason: JevPacingReportReason;
}

export function jevPacingRequestedTier(raw: unknown): JevPacingRequestedTier | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  if (raw.length > 16) return "unsupported";
  const normalized = raw.toLowerCase();
  return REQUEST_TIERS.find(tier => tier === normalized) ?? "unsupported";
}

export function normalizeJevQuotaPacingReport(raw: unknown): JevQuotaPacingReport | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const row = raw as Record<string, unknown>;
  const sentTier = TIERS.find(tier => tier === row.sentTier);
  const reason = JEV_PACING_REASONS.find(code => code === row.reason);
  const requestedTier = row.requestedTier === null ? null : REQUEST_TIERS.find(tier => tier === row.requestedTier);
  if (sentTier && reason && requestedTier !== undefined) return { requestedTier, sentTier, reason };
}
