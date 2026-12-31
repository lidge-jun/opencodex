import { hasNonEmptyOverageAfterLimit, isTerminalShortWindow, resetAtToMs, type CodexSpendableCredits } from "../../../src/codex/quota-types";
import { isModelQuotaWindow, isQuotaPercentExhausted } from "../quota/unified-model";
import { accountQuotaFromReport } from "./report";
import { isThirtyDayOnlyPlan, type AccountQuota, type QuotaWindowReading } from "../codex-quota-scoring";
import { formatRemainingTime } from "../intl-formatters";

type PoolWindow = "fiveHour" | "weekly";
export type PoolKey = "gemini" | "claudeGpt" | "argon" | "subscription";

interface QuotaLike {
  fiveHourPercent?: number;
  fiveHourResetAt?: number;
  shortPercent?: number;
  shortResetAt?: number;
  shortObservedAt?: number;
  weeklyPercent?: number;
  weeklyResetAt?: number;
  monthlyPercent?: number;
  monthlyResetAt?: number;
  credits?: CodexSpendableCredits | null;
  creditsUsd?: { unlimited?: boolean; remaining?: number; percent?: number };
  customWindows?: readonly QuotaWindowReading[];
}

type Reading = { percent: number; resetAt?: number };
interface PoolSpec {
  key: PoolKey;
  /** Scarce pools are spent soonest-reset first; Gemini is effectively unlimited. */
  scarce: boolean;
  read(quota: QuotaLike): Partial<Record<PoolWindow, Reading>>;
}

/** Window labels a pool column already shows; every other custom window stays in the row's detail line. */
const POOL_LABELS = new Set<string>();

const byLabel = (fiveHour: string, weekly: string) => {
  POOL_LABELS.add(fiveHour);
  POOL_LABELS.add(weekly);
  return (quota: QuotaLike) => {
    const find = (label: string) => quota.customWindows?.find(window => window.label === label && !isModelQuotaWindow(window));
    const out: Partial<Record<PoolWindow, Reading>> = {};
    const short = find(fiveHour);
    const long = find(weekly);
    if (short) out.fiveHour = short;
    if (long) out.weekly = long;
    return out;
  };
};

const QUOTA_POOLS: readonly PoolSpec[] = [
  { key: "gemini", scarce: false, read: byLabel("Gem", "Gem (Weekly)") },
  { key: "claudeGpt", scarce: true, read: byLabel("Cla", "Cla (Weekly)") },
  { key: "argon", scarce: false, read: byLabel("Argon", "Argon (Weekly)") },
  {
    key: "subscription",
    scarce: true,
    read: quota => ({
      ...(typeof quota.fiveHourPercent === "number" ? { fiveHour: { percent: quota.fiveHourPercent, resetAt: quota.fiveHourResetAt } } : {}),
      ...(typeof quota.weeklyPercent === "number" ? { weekly: { percent: quota.weeklyPercent, resetAt: quota.weeklyResetAt } } : {}),
    }),
  },
];

/** Custom windows no pool column shows (per-model rows, unknown labels), in their original order. */
export function uncoveredWindows<W extends Pick<QuotaWindowReading, "label" | "scope" | "modelId">>(windows: readonly W[] | undefined): W[] {
  return (windows ?? []).filter(window => isModelQuotaWindow(window) || !POOL_LABELS.has(window.label));
}

/** Upstream tier ids seen in the wild, mapped to their product names. Anything else shows raw. */
const PLAN_NAMES: Readonly<Record<string, string>> = {
  "g1-pro-tier": "Pro",
  "free-tier": "Free",
  "standard-tier": "Standard",
  free: "Free",
  plus: "Plus",
  pro: "Pro",
  team: "Team",
  business: "Business",
  enterprise: "Enterprise",
  edu: "Edu",
};

/** `null` means upstream did not say; the caller renders "unknown plan" rather than a guess. */
export function planDisplayName(plan: string | null | undefined, planLabel?: string): string | null {
  if (planLabel?.trim()) return planLabel.trim();
  const label = plan?.trim();
  if (!label) return null;
  const tier = label.toLowerCase();
  return Object.hasOwn(PLAN_NAMES, tier) ? PLAN_NAMES[tier]! : label;
}

export type AccountFlag = "ok" | "banned" | "paused" | "verify" | "reauth" | "rateLimited" | "quotaLimited" | "quotaExhausted" | "quotaFull" | "warning" | "probeFailed" | "slow" | "stale";

interface QuotaFlagWindow {
  period: "short" | "weekly" | "monthly";
  resetAt?: number;
}

/** A probe slower than this is flagged; real Antigravity quota reads answer in about a second. */
export const SLOW_PROBE_MS = 8_000;

export interface QuotaTableAccount {
  id: string;
  label: string;
  plan?: string | null;
  planLabel?: string;
  active: boolean;
  paused: boolean;
  /** True only for Codex accounts, where go/free plans ignore weekly windows in favor of 30-day + burst. */
  isCodex?: boolean;
  creditsAfterLimit?: boolean;
  credits?: {
    hasCredits?: boolean;
    unlimited?: boolean;
    overageLimitReached?: boolean;
    balance?: string;
  };
  needsReauth?: boolean;
  /** Upstream asked for account verification (a 403), as opposed to a refused refresh token. */
  verifyRequired?: boolean;
  banned?: { message?: string; pausedAt?: number; statusCode?: number };
  health?: { status: string; reason?: string };
  quota?: QuotaLike | null;
  /** Keep quota for status calculation when the detail row renders all the meters together. */
  quotaInDetails?: boolean;
  quotaUnavailable?: boolean;
  probe?: { status: string; latencyMs?: number };
}

export interface PoolCell {
  /** Consumed share, 0–100 — the same direction every other quota surface reports. */
  used: number;
  /** Epoch milliseconds. */
  resetAt?: number;
}

export interface QuotaTableRow {
  account: QuotaTableAccount;
  plan: string | null;
  flag: AccountFlag;
  /** Probe status when the flag came from a probe, for its label. */
  probeStatus?: string;
  /** Governing window behind `quotaExhausted` or `quotaFull`, for per-window tooltips. */
  quotaFlagWindow?: QuotaFlagWindow;
  cells: Partial<Record<PoolKey, Partial<Record<PoolWindow, PoolCell>>>>;
  /** Scarce pools whose soonest reset among usable accounts belongs to this row. */
  next: PoolKey[];
}

/** Omit only meters the pool columns already show. Preserve failed readings beside the last known limits. */
export function accountQuotaDetails({ account, cells }: QuotaTableRow): { uncoveredQuota?: AccountQuota | null } | null {
  if (account.quotaInDetails && account.banned) return null;
  if (!account.quota || Object.keys(cells).length === 0) return {};
  const uncoveredQuota = accountQuotaFromReport({ quota: {
    ...account.quota,
    customWindows: uncoveredWindows(account.quota.customWindows),
    ...(cells.subscription ? { fiveHourPercent: undefined, fiveHourResetAt: undefined, weeklyPercent: undefined, weeklyResetAt: undefined } : {}),
  } });
  return uncoveredQuota || account.quotaUnavailable ? { uncoveredQuota } : null;
}

interface QuotaTable {
  pools: PoolSpec[];
  rows: QuotaTableRow[];
}

/** Upstream resets arrive in seconds or milliseconds; QuotaBars reads them the same way. */
function toMs(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return resetAtToMs(value);
}

function clampUsed(usedPercent: number): number {
  return Math.max(0, Math.min(100, usedPercent));
}

type WindowExhaustion = { state: "none" | "window_full" | "unavailable"; resetAt?: number };

function classifyQuotaWindow(percent: number | undefined, resetAt: number | undefined, now: number): WindowExhaustion {
  if (!isQuotaPercentExhausted(percent)) return { state: "none" };
  const resetMs = toMs(resetAt);
  if (resetMs !== undefined) {
    return resetMs > now ? { state: "unavailable", resetAt: resetMs } : { state: "none" };
  }
  return { state: "window_full" };
}

function evaluateGoverningQuotaFlag(
  account: QuotaTableAccount,
  now: number,
): { flag: "quotaExhausted" | "quotaFull"; quotaFlagWindow?: QuotaFlagWindow } | null {
  if (account.quotaUnavailable || !account.quota) return null;
  const quota = account.quota;
  if (hasNonEmptyOverageAfterLimit({
    creditsAfterLimit: account.creditsAfterLimit,
    credits: account.credits,
    quotaCredits: quota.credits,
    creditsUsd: quota.creditsUsd,
  })) return null;

  const shortPercent = quota.fiveHourPercent ?? quota.shortPercent;
  const shortResetAt = quota.fiveHourResetAt ?? quota.shortResetAt;
  const shortState: WindowExhaustion = account.isCodex === true
    && isTerminalShortWindow({
      ...(typeof shortPercent === "number" ? { shortPercent } : {}),
      ...(typeof shortResetAt === "number" ? { shortResetAt } : {}),
      ...(typeof quota.shortObservedAt === "number" ? { shortObservedAt: quota.shortObservedAt } : {}),
    }, now)
    ? { state: "unavailable", resetAt: toMs(shortResetAt) }
    : classifyQuotaWindow(shortPercent, shortResetAt, now);

  // Only Codex accounts treat `go`/`free` as 30-day-only plans; other providers keep weekly governing.
  const codexThirtyDayOnly = account.isCodex === true && isThirtyDayOnlyPlan(account.plan);
  const standardCandidates: Array<{ period: QuotaFlagWindow["period"]; result: WindowExhaustion }> = [
    ...(codexThirtyDayOnly ? [] : [{ period: "weekly" as const, result: classifyQuotaWindow(quota.weeklyPercent, quota.weeklyResetAt, now) }]),
    { period: "monthly", result: classifyQuotaWindow(quota.monthlyPercent, quota.monthlyResetAt, now) },
    { period: "short", result: shortState },
  ];

  const standardUnavailable = standardCandidates.find(entry => entry.result.state === "unavailable");
  if (standardUnavailable) {
    return {
      flag: "quotaExhausted",
      quotaFlagWindow: {
        period: standardUnavailable.period,
        ...(standardUnavailable.result.resetAt !== undefined ? { resetAt: standardUnavailable.result.resetAt } : {}),
      },
    };
  }
  const standardFull = standardCandidates.find(entry => entry.result.state === "window_full");
  if (standardFull) {
    return { flag: "quotaFull", quotaFlagWindow: { period: standardFull.period } };
  }

  // Vendor-specific multi-pool providers (Antigravity Gem / Cla / Argon): flag the whole account
  // only when every reported non-subscription pool has an active (non-expired) full window.
  const vendorPoolStates: Array<"none" | "window_full" | "unavailable"> = [];
  for (const pool of QUOTA_POOLS) {
    if (pool.key === "subscription") continue;
    const readings = pool.read(quota);
    const present = [readings.fiveHour, readings.weekly].filter((reading): reading is Reading =>
      reading !== undefined && Number.isFinite(reading.percent));
    if (present.length === 0) continue;
    const classified = present.map(reading => classifyQuotaWindow(reading.percent, reading.resetAt, now));
    if (classified.some(entry => entry.state === "unavailable")) vendorPoolStates.push("unavailable");
    else if (classified.some(entry => entry.state === "window_full")) vendorPoolStates.push("window_full");
    else vendorPoolStates.push("none");
  }
  if (vendorPoolStates.length > 0 && vendorPoolStates.every(state => state !== "none")) {
    return { flag: vendorPoolStates.every(state => state === "unavailable") ? "quotaExhausted" : "quotaFull" };
  }
  return null;
}

function accountFlag(
  account: QuotaTableAccount,
  now: number,
): { flag: AccountFlag; probeStatus?: string; quotaFlagWindow?: QuotaFlagWindow } {
  if (account.banned) return { flag: "banned" };
  if (account.paused) return { flag: "paused" };
  if (account.verifyRequired) return { flag: "verify" };
  if (account.needsReauth || account.health?.status === "reauth_required") return { flag: "reauth" };
  if (account.health?.status === "cooldown") return { flag: account.health.reason === "rate_limit" ? "rateLimited" : "quotaLimited" };
  const probe = account.probe;
  // An expired access token is routine (refreshed on the next request), not a failed probe.
  if (probe && probe.status !== "ok" && probe.status !== "paused" && probe.status !== "token_expired") return { flag: "probeFailed", probeStatus: probe.status };
  const quotaFlag = evaluateGoverningQuotaFlag(account, now);
  if (quotaFlag) return quotaFlag;
  if (account.health?.status === "warning") return { flag: "warning" };
  if (probe?.status === "ok" && typeof probe.latencyMs === "number" && probe.latencyMs > SLOW_PROBE_MS) return { flag: "slow" };
  if (account.quotaUnavailable) return { flag: account.quota ? "warning" : "stale" };
  return { flag: "ok" };
}

const USABLE: ReadonlySet<AccountFlag> = new Set(["ok", "slow", "stale", "warning"]);

export function buildQuotaTable(accounts: readonly QuotaTableAccount[], now = Date.now(), strategy?: string): QuotaTable {
  const rows: QuotaTableRow[] = accounts.map(account => {
    const cells: QuotaTableRow["cells"] = {};
    if (account.quota && !account.quotaInDetails) {
      for (const pool of QUOTA_POOLS) {
        const readings = pool.read(account.quota);
        const cell: Partial<Record<PoolWindow, PoolCell>> = {};
        for (const window of ["fiveHour", "weekly"] as const) {
          const reading = readings[window];
          if (!reading || !Number.isFinite(reading.percent)) continue;
          const resetAt = toMs(reading.resetAt);
          cell[window] = { used: clampUsed(reading.percent), ...(resetAt && resetAt > now ? { resetAt } : {}) };
        }
        if (cell.fiveHour || cell.weekly) cells[pool.key] = cell;
      }
    }
    return { account, plan: planDisplayName(account.plan, account.planLabel), ...accountFlag(account, now), cells, next: [] };
  });

  const pools = QUOTA_POOLS.filter(pool => rows.some(row => row.cells[pool.key]));
  // Mirror of reset-first: among accounts that can serve and still have headroom, the one whose
  // allowance expires first is used first, so nothing lapses unspent.
  for (const pool of strategy === "reset-first" ? pools.filter(spec => spec.scarce) : []) {
    let best: { row: QuotaTableRow; resetAt: number } | undefined;
    for (const row of rows) {
      const cell = row.cells[pool.key];
      if (!cell || !USABLE.has(row.flag)) continue;
      const windows = [cell.fiveHour, cell.weekly].filter((window): window is PoolCell => window !== undefined);
      if (windows.some(window => isQuotaPercentExhausted(window.used))) continue;
      const resetAt = (cell.weekly ?? cell.fiveHour)?.resetAt;
      if (resetAt === undefined) continue;
      if (!best || resetAt < best.resetAt) best = { row, resetAt };
    }
    best?.row.next.push(pool.key);
  }
  return { pools, rows };
}

/** Compact, locale-aware countdown: "45m", "3h 12m", "2d 5h" in English; null once past. */
export function formatCountdown(resetAt: number, now = Date.now(), locale = "en"): string | null {
  return formatRemainingTime(resetAt, locale, now, "narrow");
}
