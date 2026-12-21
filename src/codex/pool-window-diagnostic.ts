/**
 * Read-only pool-window diagnostic for #7206.
 *
 * Projects already-captured quota-history observations into observed five-hour phases and a
 * clearly separate hypothetical spacing target. It performs no I/O, reads no clock, persists no
 * plan, schedules no timer and never authorizes an upstream warmup or activation.
 */
/** Matches the existing capacity display bound (src/providers/codex-capacity.ts); routing freshness is unchanged. */
export const POOL_WINDOW_DIAGNOSTIC_MAX_EVIDENCE_AGE_MS = 30 * 60_000;
export const POOL_FIVE_HOUR_WINDOW_SECONDS = 5 * 60 * 60;
export const POOL_FIVE_HOUR_WINDOW_MS = 300 * 60_000;
/** Reset-time jitter for one stable window; a sliding reset moves with observation time instead. */
const RESET_STABILITY_TOLERANCE_MS = 2 * 60_000;
const HYPOTHETICAL_NOTE = "Hypothetical spacing only; provider activation semantics are unverified and nothing is scheduled or executed.";

export type PoolWindowDiagnosticStatus =
  | "comparable"
  | "stale"
  | "missing"
  | "weekly_blocked"
  | "weekly_unverified"
  | "window_unknown"
  | "excluded";

export type PoolWindowDiagnosticReason =
  | "paused"
  | "plan_excluded"
  | "needs_reauth"
  | "credential_unavailable"
  | "no_history"
  | "no_short_window"
  | "unsupported_window"
  | "reset_missing"
  | "stale_evidence"
  | "reset_elapsed"
  | "sliding_reset"
  | "zero_usage_unconfirmed"
  | "weekly_missing"
  | "weekly_stale"
  | "weekly_reset_elapsed"
  | "weekly_exhausted";

export interface PoolWindowDiagnosticWindow {
  family: "account" | "spark";
  window: "short" | "weekly" | "monthly";
  usedPercent: number;
  resetAtMs?: number;
  windowSeconds?: number;
}

export interface PoolWindowDiagnosticSample {
  observedAt: number;
  source: "wham" | "response-header";
  credentialGeneration: number;
  windows: readonly PoolWindowDiagnosticWindow[];
}

export interface PoolWindowDiagnosticAccount {
  accountId: string;
  logLabel: string;
  paused: boolean;
  planExcluded: boolean;
  needsReauth: boolean;
  /** Current stored credential generation, or undefined when no live credential exists. */
  credentialGeneration?: number;
  samples: readonly PoolWindowDiagnosticSample[];
}

export interface PoolWindowObservedEvidence {
  observedAt: number;
  source: "wham" | "response-header";
  usedPercent: number;
  resetAtMs?: number;
  windowSeconds?: number;
  /** resetAtMs minus the exact five-hour duration, only for a future observed window. */
  windowStartedAtMs?: number;
  weeklyUsedPercent?: number;
  weeklyResetAtMs?: number;
}

export interface PoolWindowDiagnosticRow {
  accountId: string;
  logLabel: string;
  status: PoolWindowDiagnosticStatus;
  reason?: PoolWindowDiagnosticReason;
  observed?: PoolWindowObservedEvidence;
}

export interface PoolWindowDiagnosticCoverage {
  configured: number;
  comparable: number;
  stale: number;
  missing: number;
  weeklyBlocked: number;
  weeklyUnverified: number;
  windowUnknown: number;
  excluded: number;
}

export interface PoolWindowObservedPhase {
  accountId: string;
  logLabel: string;
  observedAt: number;
  source: "wham" | "response-header";
  usedPercent: number;
  windowSeconds: number;
  resetAtMs: number;
  windowStartedAtMs: number;
}

export interface PoolWindowHypotheticalSpacing {
  kind: "hypothetical";
  executes: false;
  activationSemantics: "unverified";
  suggestedAdjacentGapMinutes: number | null;
  recommendation: "insufficient-evidence-to-propose-activation-time" | "insufficient-comparable-evidence";
  note: string;
}

export interface PoolWindowDiagnosticResult {
  generatedAt: number;
  evidenceMaxAgeMs: number;
  fiveHourWindowMs: number;
  rows: PoolWindowDiagnosticRow[];
  coverage: PoolWindowDiagnosticCoverage;
  observed: {
    comparableAccounts: number;
    phases: PoolWindowObservedPhase[];
    cyclicGapsMinutes: number[];
  };
  hypothetical: PoolWindowHypotheticalSpacing;
}

interface ShortPoint {
  observedAt: number;
  source: "wham" | "response-header";
  usedPercent: number;
  resetAtMs?: number;
  windowSeconds?: number;
  family: "account" | "spark";
}
interface WeeklyPoint {
  observedAt: number;
  usedPercent: number;
  resetAtMs?: number;
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const finiteNonNegative = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const percent = (value: unknown): value is number => finiteNonNegative(value) && value <= 100;
const source = (value: unknown): value is "wham" | "response-header" => value === "wham" || value === "response-header";
const roundMinutes = (milliseconds: number): number => Math.round(milliseconds / 600) / 100;

function validSamples(account: PoolWindowDiagnosticAccount, now: number): PoolWindowDiagnosticSample[] {
  if (!Number.isSafeInteger(account.credentialGeneration) || (account.credentialGeneration as number) < 0
    || !Array.isArray(account.samples)) return [];
  const generation = account.credentialGeneration as number;
  return account.samples
    .filter((sample): sample is PoolWindowDiagnosticSample =>
      record(sample) && source(sample.source) && finiteNonNegative(sample.observedAt) && sample.observedAt <= now
      && Number.isSafeInteger(sample.credentialGeneration) && sample.credentialGeneration === generation
      && Array.isArray(sample.windows))
    .slice()
    .sort((a, b) => a.observedAt - b.observedAt);
}

function latestShort(points: readonly ShortPoint[]): ShortPoint | undefined {
  return points.at(-1);
}

function latestWeekly(points: readonly WeeklyPoint[]): WeeklyPoint | undefined {
  return points.at(-1);
}

function isAccountFiveHourWindow(point: ShortPoint | undefined): point is ShortPoint & { windowSeconds: number } {
  return !!point && point.family === "account" && point.windowSeconds === POOL_FIVE_HOUR_WINDOW_SECONDS
    && percent(point.usedPercent);
}

function isAccountFiveHourShort(point: ShortPoint | undefined): point is ShortPoint & { resetAtMs: number; windowSeconds: number } {
  return isAccountFiveHourWindow(point) && finiteNonNegative(point.resetAtMs);
}

function isSlidingReset(points: readonly ShortPoint[], latest: ShortPoint & { resetAtMs: number; windowSeconds: number }): boolean {
  // Check every earlier pending observation rather than only the immediate predecessor, so an
  // intermediate sample cannot hide movement. An earlier reset that had already elapsed before
  // the latest observation is a genuine rollover, not a sliding pending window.
  for (const earlier of points) {
    if (earlier.observedAt >= latest.observedAt || !isAccountFiveHourShort(earlier)) continue;
    if (earlier.resetAtMs <= latest.observedAt) continue;
    const observedDelta = latest.observedAt - earlier.observedAt;
    const resetDelta = latest.resetAtMs - earlier.resetAtMs;
    // A reset whose movement tracks the observation interval is sliding. When the span is only
    // slightly longer than the jitter tolerance, a reset that still moved more than half the span
    // cannot be distinguished from tracking movement and must stay unknown; small jitter stays stable.
    if (observedDelta > RESET_STABILITY_TOLERANCE_MS
      && resetDelta > observedDelta - resetDelta
      && Math.abs(resetDelta - observedDelta) <= RESET_STABILITY_TOLERANCE_MS) return true;
  }
  return false;
}

function hasStableZeroUsageCorroboration(
  points: readonly ShortPoint[],
  latest: ShortPoint & { resetAtMs: number; windowSeconds: number },
): boolean {
  if (latest.usedPercent !== 0) return true;
  return points.some(point => latest.observedAt - point.observedAt > RESET_STABILITY_TOLERANCE_MS
    && isAccountFiveHourShort(point)
    && Math.abs(point.resetAtMs - latest.resetAtMs) <= RESET_STABILITY_TOLERANCE_MS);
}

function diagnoseAccount(account: PoolWindowDiagnosticAccount, now: number): PoolWindowDiagnosticRow {
  const base = { accountId: account.accountId, logLabel: account.logLabel };
  if (account.paused) return { ...base, status: "excluded", reason: "paused" };
  if (account.planExcluded) return { ...base, status: "excluded", reason: "plan_excluded" };
  if (account.needsReauth) return { ...base, status: "excluded", reason: "needs_reauth" };
  if (!Number.isSafeInteger(account.credentialGeneration) || (account.credentialGeneration as number) < 0) {
    return { ...base, status: "missing", reason: "credential_unavailable" };
  }
  const samples = validSamples(account, now);
  if (samples.length === 0) return { ...base, status: "missing", reason: "no_history" };

  const shortPoints: ShortPoint[] = [];
  const weeklyPoints: WeeklyPoint[] = [];
  let latestAuthoritativeShortAbsenceAt: number | undefined;
  for (const sample of samples) {
    let bestShort: ShortPoint | undefined;
    for (const window of sample.windows) {
      if (!record(window) || !percent(window.usedPercent)) continue;
      if (window.window === "short" && (window.family === "account" || window.family === "spark")) {
        const candidate: ShortPoint = {
          observedAt: sample.observedAt,
          source: sample.source,
          usedPercent: window.usedPercent,
          family: window.family,
          ...(finiteNonNegative(window.resetAtMs) ? { resetAtMs: window.resetAtMs } : {}),
          ...(finiteNonNegative(window.windowSeconds) && window.windowSeconds > 0 ? { windowSeconds: window.windowSeconds } : {}),
        };
        // Prefer the shared account scope when one sample carries both scopes.
        if (!bestShort || candidate.family === "account") bestShort = candidate;
      } else if (window.family === "account" && window.window === "weekly") {
        weeklyPoints.push({
          observedAt: sample.observedAt,
          usedPercent: window.usedPercent,
          ...(finiteNonNegative(window.resetAtMs) ? { resetAtMs: window.resetAtMs } : {}),
        });
      }
    }
    if (bestShort) shortPoints.push(bestShort);
    // A complete WHAM sample with a nonempty topology and no short window supersedes an
    // earlier short point. Response headers are partial observations and may omit it without
    // proving that the upstream window disappeared.
    if (sample.source === "wham" && sample.windows.length > 0 && !sample.windows.some(window => window.window === "short")) {
      latestAuthoritativeShortAbsenceAt = sample.observedAt;
    }
  }
  const short = latestShort(shortPoints.filter(point => latestAuthoritativeShortAbsenceAt === undefined
    || point.observedAt > latestAuthoritativeShortAbsenceAt));
  const weekly = latestWeekly(weeklyPoints);
  const weeklyEvidence = weekly ? {
    weeklyUsedPercent: weekly.usedPercent,
    ...(weekly.resetAtMs !== undefined ? { weeklyResetAtMs: weekly.resetAtMs } : {}),
  } : {};
  const observedShort = (point: ShortPoint & { resetAtMs?: number }): PoolWindowObservedEvidence => ({
    observedAt: point.observedAt,
    source: point.source,
    usedPercent: point.usedPercent,
    ...(point.windowSeconds !== undefined ? { windowSeconds: point.windowSeconds } : {}),
    ...(point.resetAtMs !== undefined ? { resetAtMs: point.resetAtMs } : {}),
    ...weeklyEvidence,
  });

  if (!short) return { ...base, status: "missing", reason: "no_short_window" };
  if (!isAccountFiveHourWindow(short)) {
    return { ...base, status: "window_unknown", reason: "unsupported_window", observed: observedShort(short) };
  }
  if (!isAccountFiveHourShort(short)) {
    return { ...base, status: "missing", reason: "reset_missing", observed: observedShort(short) };
  }
  if (now - short.observedAt > POOL_WINDOW_DIAGNOSTIC_MAX_EVIDENCE_AGE_MS) {
    return { ...base, status: "stale", reason: "stale_evidence", observed: observedShort(short) };
  }
  if (short.resetAtMs <= now) {
    return { ...base, status: "window_unknown", reason: "reset_elapsed", observed: observedShort(short) };
  }
  if (isSlidingReset(shortPoints, short)) {
    return { ...base, status: "window_unknown", reason: "sliding_reset", observed: observedShort(short) };
  }
  if (!hasStableZeroUsageCorroboration(shortPoints, short)) {
    return { ...base, status: "window_unknown", reason: "zero_usage_unconfirmed", observed: observedShort(short) };
  }

  if (!weekly) {
    return { ...base, status: "weekly_unverified", reason: "weekly_missing", observed: observedShort(short) };
  }
  if (now - weekly.observedAt > POOL_WINDOW_DIAGNOSTIC_MAX_EVIDENCE_AGE_MS) {
    return { ...base, status: "weekly_unverified", reason: "weekly_stale", observed: observedShort(short) };
  }
  if (weekly.usedPercent >= 100) {
    if (weekly.resetAtMs !== undefined && weekly.resetAtMs <= now) {
      return { ...base, status: "weekly_unverified", reason: "weekly_reset_elapsed", observed: observedShort(short) };
    }
    return { ...base, status: "weekly_blocked", reason: "weekly_exhausted", observed: observedShort(short) };
  }
  if (weekly.resetAtMs !== undefined && weekly.resetAtMs <= now) {
    return { ...base, status: "weekly_unverified", reason: "weekly_reset_elapsed", observed: observedShort(short) };
  }

  const observed: PoolWindowObservedEvidence = {
    ...observedShort(short),
    windowStartedAtMs: short.resetAtMs - POOL_FIVE_HOUR_WINDOW_MS,
  };
  return { ...base, status: "comparable", observed };
}

/** Pure projection over one captured pool snapshot. No timer, persistence, network or routing input. */
export function diagnosePoolWindows(input: {
  now: number;
  accounts: readonly PoolWindowDiagnosticAccount[];
}): PoolWindowDiagnosticResult {
  const now = finiteNonNegative(input.now) ? input.now : 0;
  const rows = [...(input.accounts ?? [])]
    .map(account => diagnoseAccount(account, now))
    .sort((a, b) => a.accountId.localeCompare(b.accountId) || a.logLabel.localeCompare(b.logLabel));
  const coverage: PoolWindowDiagnosticCoverage = {
    configured: rows.length,
    comparable: 0,
    stale: 0,
    missing: 0,
    weeklyBlocked: 0,
    weeklyUnverified: 0,
    windowUnknown: 0,
    excluded: 0,
  };
  for (const row of rows) {
    switch (row.status) {
      case "comparable": coverage.comparable++; break;
      case "stale": coverage.stale++; break;
      case "missing": coverage.missing++; break;
      case "weekly_blocked": coverage.weeklyBlocked++; break;
      case "weekly_unverified": coverage.weeklyUnverified++; break;
      case "window_unknown": coverage.windowUnknown++; break;
      case "excluded": coverage.excluded++; break;
    }
  }
  const phases: PoolWindowObservedPhase[] = rows
    .flatMap(row => row.status === "comparable" && row.observed?.windowStartedAtMs !== undefined
      && row.observed.resetAtMs !== undefined && row.observed.windowSeconds === POOL_FIVE_HOUR_WINDOW_SECONDS
      ? [{
        accountId: row.accountId,
        logLabel: row.logLabel,
        observedAt: row.observed.observedAt,
        source: row.observed.source,
        usedPercent: row.observed.usedPercent,
        windowSeconds: row.observed.windowSeconds,
        resetAtMs: row.observed.resetAtMs,
        windowStartedAtMs: row.observed.windowStartedAtMs,
      }]
      : [])
    .sort((a, b) => a.windowStartedAtMs - b.windowStartedAtMs || a.accountId.localeCompare(b.accountId));
  const positions = phases
    .map(phase => ((phase.windowStartedAtMs % POOL_FIVE_HOUR_WINDOW_MS) + POOL_FIVE_HOUR_WINDOW_MS) % POOL_FIVE_HOUR_WINDOW_MS)
    .sort((a, b) => a - b);
  const cyclicGapsMinutes = positions.length >= 2
    ? positions.map((position, index) => {
      const next = index + 1 < positions.length ? positions[index + 1] : positions[0] + POOL_FIVE_HOUR_WINDOW_MS;
      return roundMinutes(next - position);
    })
    : [];
  const comparable = phases.length;
  return {
    generatedAt: now,
    evidenceMaxAgeMs: POOL_WINDOW_DIAGNOSTIC_MAX_EVIDENCE_AGE_MS,
    fiveHourWindowMs: POOL_FIVE_HOUR_WINDOW_MS,
    rows,
    coverage,
    observed: {
      comparableAccounts: comparable,
      phases,
      cyclicGapsMinutes,
    },
    hypothetical: {
      kind: "hypothetical",
      executes: false,
      activationSemantics: "unverified",
      suggestedAdjacentGapMinutes: comparable >= 2 ? Math.round((300 / comparable) * 100) / 100 : null,
      recommendation: comparable >= 2 ? "insufficient-evidence-to-propose-activation-time" : "insufficient-comparable-evidence",
      note: HYPOTHETICAL_NOTE,
    },
  };
}
