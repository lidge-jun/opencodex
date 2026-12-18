/** Closed, credential-free fields shared by tier serialization and usage log normalization. */
export const JEV_PACING_REASONS = [
  "sustainable", "no_sustainable_accelerated_tier", "no_permitted_tier", "unknown_account",
  "account_unusable", "no_current_window", "stale_window", "missing_window", "window_without_reset", "insufficient_history",
  "no_subscription_quota", "native_wire_standard", "accelerated_tier_not_serialized",
] as const;
export type JevPacingReportReason = typeof JEV_PACING_REASONS[number];
const TIERS = ["standard", "fast", "ultrafast"] as const;
export type JevPacingReportTier = typeof TIERS[number];

export interface JevQuotaPacingReport {
  requestedTier: "auto";
  plannedTier?: JevPacingReportTier;
  forecast?: JevPacingReportForecast;
  sentTier: JevPacingReportTier;
  reason: JevPacingReportReason;
}

export interface JevPacingReportForecast {
  ceiling: number;
  windows: { window: "5h" | "weekly" | "monthly"; used: number; standard: number; fast?: number; ultrafast?: number }[];
}

// Keep only bounded percentages. Neither credentials nor raw history belong in usage logs.
export function normalizeSpeedForecast(value: unknown): JevPacingReportForecast | undefined {
  if (!value || typeof value !== "object") return;
  const { ceiling, windows } = value as Partial<JevPacingReportForecast>;
  if (typeof ceiling !== "number" || !Number.isInteger(ceiling) || ceiling < 1 || ceiling > 100
    || !Array.isArray(windows) || !windows.length || windows.length > 3) return;
  const rows: JevPacingReportForecast["windows"] = [];
  const valid = (n: number) => Number.isFinite(n) && n >= 0 && n <= 1_000_000;
  const percent = (n: number) => Math.ceil(n * 10) / 10;
  for (const row of windows) {
    if (!row || !["5h", "weekly", "monthly"].includes(row.window) || rows.some(w => w.window === row.window)
      || !valid(row.used) || row.used > 100 || !valid(row.standard)
      || (row.fast !== undefined && !valid(row.fast)) || (row.ultrafast !== undefined && !valid(row.ultrafast))) return;
    rows.push({ window: row.window, used: percent(row.used), standard: percent(row.standard),
      ...(row.fast !== undefined ? { fast: percent(row.fast) } : {}),
      ...(row.ultrafast !== undefined ? { ultrafast: percent(row.ultrafast) } : {}) });
  }
  return { ceiling, windows: rows };
}

export function normalizeJevQuotaPacingReport(raw: unknown): JevQuotaPacingReport | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const row = raw as Record<string, unknown>;
  const sentTier = TIERS.find(tier => tier === row.sentTier);
  const reason = JEV_PACING_REASONS.find(code => code === row.reason);
  if (!sentTier || !reason || row.requestedTier !== "auto") return;
  const plannedTier = TIERS.find(tier => tier === row.plannedTier);
  const forecast = normalizeSpeedForecast(row.forecast);
  return { requestedTier: "auto", sentTier, reason, ...(plannedTier && { plannedTier }), ...(forecast && { forecast }) };
}
