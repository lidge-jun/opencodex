// Pure parser and `limitId`-aware sparse merger for `codex app-server` `account/rateLimits/read`
// responses and `account/rateLimits/updated` notifications.
import { validResetAtToMs } from "../../codex/quota-types";
import { markDisplayOnlyQuota, type ProviderQuota, type ProviderQuotaWindow } from "../../providers/quota-types";
import { remainingPercentFromUsed } from "../../providers/quota-unified/types";
import type { CodexAppServerProfileAuthKind } from "./profiles";

export type CodexAppServerUsageStatus = "ok" | "needs_login" | "unavailable";

export type CodexAppServerUsageFailureCode =
  | "needs_login"
  | "unsupported_auth_mode"
  | "binary_missing"
  | "feature_disabled"
  | "timeout"
  | "protocol_error"
  | "unavailable";

export interface CodexAppServerQuotaWindow {
  readonly usedPercent: number;
  readonly remainingPercent: number;
  readonly resetAt?: number;
  readonly windowDurationMins?: number;
}

export interface CodexAppServerCredits {
  readonly hasCredits: boolean;
  readonly unlimited: boolean;
  readonly balance?: number | null;
}

export interface CodexAppServerUsageResult {
  readonly status: CodexAppServerUsageStatus;
  readonly profileName?: string;
  readonly authKind?: CodexAppServerProfileAuthKind;
  readonly limitId?: string;
  readonly accountId?: string;
  readonly email?: string;
  readonly planType?: string;
  readonly ordinaryUsageAllowed?: boolean | null;
  readonly spendControlReached?: boolean | null;
  readonly rateLimitReachedType?: string | null;
  readonly fiveHour?: CodexAppServerQuotaWindow;
  readonly weekly?: CodexAppServerQuotaWindow;
  readonly monthly?: CodexAppServerQuotaWindow;
  readonly customWindows?: ProviderQuotaWindow[];
  /** Maps secondary `limitId` -> display base label so null-name updates replace in place. */
  readonly secondaryLimitLabels?: Readonly<Record<string, string>>;
  readonly credits?: CodexAppServerCredits;
  /** Unified display-only OpenCodex quota shape (`fiveHourPercent`, `weeklyPercent`, `monthlyPercent`). */
  readonly quota: ProviderQuota | null;
  readonly failureCode?: CodexAppServerUsageFailureCode;
  readonly updatedAt: number;
}

const SHORT_WINDOW_MAX_MINS = 24 * 60;
const WEEKLY_WINDOW_MAX_MINS = 14 * 24 * 60;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Parse one `RateLimitWindow` fail-closed: preserves 0%, rejects null/NaN/out-of-range percents. */
export function parseRateLimitWindow(raw: unknown): CodexAppServerQuotaWindow | undefined {
  if (!isRecord(raw)) return undefined;
  const used = raw.usedPercent ?? raw.used_percent;
  if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100) return undefined;
  const rawReset = raw.resetsAt ?? raw.reset_at;
  const resetAt = validResetAtToMs(rawReset);
  const rawDuration = raw.windowDurationMins ?? (
    typeof raw.limit_window_seconds === "number" && Number.isFinite(raw.limit_window_seconds)
      ? Math.round(raw.limit_window_seconds / 60)
      : undefined
  );
  const windowDurationMins = typeof rawDuration === "number" && Number.isFinite(rawDuration) && rawDuration > 0
    ? rawDuration
    : undefined;
  return {
    usedPercent: used,
    remainingPercent: remainingPercentFromUsed(used) ?? 0,
    ...(resetAt !== undefined ? { resetAt } : {}),
    ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
  };
}

function classifyWindowSlot(
  window: CodexAppServerQuotaWindow,
  fallbackSlot: "fiveHour" | "weekly",
): "fiveHour" | "weekly" | "monthly" {
  if (window.windowDurationMins !== undefined) {
    if (window.windowDurationMins <= SHORT_WINDOW_MAX_MINS) return "fiveHour";
    if (window.windowDurationMins <= WEEKLY_WINDOW_MAX_MINS) return "weekly";
    return "monthly";
  }
  return fallbackSlot;
}

function parseCredits(raw: unknown): CodexAppServerCredits | undefined {
  if (!isRecord(raw)) return undefined;
  const hasCredits = raw.hasCredits === true || raw.has_credits === true;
  const unlimited = raw.unlimited === true;
  let balance: number | null | undefined;
  if (typeof raw.balance === "number" && Number.isFinite(raw.balance)) {
    balance = raw.balance;
  } else if (typeof raw.balance === "string" && /^\d+(?:\.\d+)?$/.test(raw.balance.trim())) {
    balance = Number(raw.balance.trim());
  } else if (raw.balance === null) {
    balance = null;
  }
  return { hasCredits, unlimited, ...(balance !== undefined ? { balance } : {}) };
}

interface ParsedSnapshotFields {
  limitId?: string;
  limitName?: string;
  fiveHour?: CodexAppServerQuotaWindow;
  weekly?: CodexAppServerQuotaWindow;
  monthly?: CodexAppServerQuotaWindow;
  credits?: CodexAppServerCredits;
  planType?: string;
  spendControlReached?: boolean | null;
  rateLimitReachedType?: string | null;
}

function parseSnapshot(raw: unknown): ParsedSnapshotFields {
  if (!isRecord(raw)) return {};
  const primary = parseRateLimitWindow(raw.primary ?? raw.primary_window);
  const secondary = parseRateLimitWindow(raw.secondary ?? raw.secondary_window);

  let fiveHour: CodexAppServerQuotaWindow | undefined;
  let weekly: CodexAppServerQuotaWindow | undefined;
  let monthly: CodexAppServerQuotaWindow | undefined;

  const assignSlot = (win: CodexAppServerQuotaWindow, fallback: "fiveHour" | "weekly"): void => {
    const slot = classifyWindowSlot(win, fallback);
    if (slot === "fiveHour") fiveHour ??= win;
    else if (slot === "weekly") weekly ??= win;
    else monthly ??= win;
  };
  if (primary) assignSlot(primary, "fiveHour");
  if (secondary) assignSlot(secondary, "weekly");

  const limitId = typeof raw.limitId === "string" && raw.limitId.trim() ? raw.limitId.trim() : undefined;
  const limitName = typeof raw.limitName === "string" && raw.limitName.trim() ? raw.limitName.trim() : undefined;
  const credits = parseCredits(raw.credits);
  const planType = typeof raw.planType === "string" && raw.planType.trim() ? raw.planType.trim() : undefined;
  const spendControlReached = typeof raw.spendControlReached === "boolean"
    ? raw.spendControlReached
    : raw.spendControlReached === null
      ? null
      : undefined;
  const rateLimitReachedType = typeof raw.rateLimitReachedType === "string"
    ? raw.rateLimitReachedType
    : raw.rateLimitReachedType === null
      ? null
      : undefined;

  return {
    ...(limitId ? { limitId } : {}),
    ...(limitName ? { limitName } : {}),
    ...(fiveHour ? { fiveHour } : {}),
    ...(weekly ? { weekly } : {}),
    ...(monthly ? { monthly } : {}),
    ...(credits ? { credits } : {}),
    ...(planType ? { planType } : {}),
    ...(spendControlReached !== undefined ? { spendControlReached } : {}),
    ...(rateLimitReachedType !== undefined ? { rateLimitReachedType } : {}),
  };
}

function buildProviderQuota(
  fiveHour: CodexAppServerQuotaWindow | undefined,
  weekly: CodexAppServerQuotaWindow | undefined,
  monthly: CodexAppServerQuotaWindow | undefined,
  customWindows: ProviderQuotaWindow[] | undefined,
  updatedAt: number,
): ProviderQuota | null {
  if (!fiveHour && !weekly && !monthly && (!customWindows || customWindows.length === 0)) return null;
  return markDisplayOnlyQuota({
    ...(fiveHour ? { fiveHourPercent: fiveHour.usedPercent } : {}),
    ...(fiveHour?.resetAt !== undefined ? { fiveHourResetAt: fiveHour.resetAt } : {}),
    ...(weekly ? { weeklyPercent: weekly.usedPercent } : {}),
    ...(weekly?.resetAt !== undefined ? { weeklyResetAt: weekly.resetAt } : {}),
    ...(monthly ? { monthlyPercent: monthly.usedPercent } : {}),
    ...(monthly?.resetAt !== undefined ? { monthlyResetAt: monthly.resetAt } : {}),
    ...(customWindows && customWindows.length > 0 ? { customWindows } : {}),
    updatedAt,
  });
}

function customWindowsForSnapshot(labelBase: string, parsed: ParsedSnapshotFields): ProviderQuotaWindow[] {
  const out: ProviderQuotaWindow[] = [];
  if (parsed.fiveHour) {
    out.push({
      label: `${labelBase} (5h)`,
      percent: parsed.fiveHour.usedPercent,
      ...(parsed.fiveHour.resetAt !== undefined ? { resetAt: parsed.fiveHour.resetAt } : {}),
    });
  }
  if (parsed.weekly) {
    out.push({
      label: `${labelBase} (Weekly)`,
      percent: parsed.weekly.usedPercent,
      ...(parsed.weekly.resetAt !== undefined ? { resetAt: parsed.weekly.resetAt } : {}),
    });
  }
  if (parsed.monthly) {
    out.push({
      label: `${labelBase} (Monthly)`,
      percent: parsed.monthly.usedPercent,
      ...(parsed.monthly.resetAt !== undefined ? { resetAt: parsed.monthly.resetAt } : {}),
    });
  }
  return out;
}

function extractExtraLimits(
  byLimitId: Record<string, unknown>,
  primaryLimitId: string | undefined,
): { customWindows: ProviderQuotaWindow[]; secondaryLimitLabels: Record<string, string> } {
  const customWindows: ProviderQuotaWindow[] = [];
  const secondaryLimitLabels: Record<string, string> = {};
  for (const [limitId, rawSnapshot] of Object.entries(byLimitId)) {
    if (limitId === primaryLimitId || limitId === "codex") continue;
    if (!isRecord(rawSnapshot)) continue;
    const parsed = parseSnapshot(rawSnapshot);
    const labelBase = parsed.limitName ?? limitId;
    secondaryLimitLabels[limitId] = labelBase;
    customWindows.push(...customWindowsForSnapshot(labelBase, parsed));
  }
  return { customWindows, secondaryLimitLabels };
}

/** Parse official `account/rateLimits/read` result into the unified 5-hour / weekly / monthly / status shape. */
export function parseRateLimitsResponse(raw: unknown, now = Date.now()): CodexAppServerUsageResult {
  if (!isRecord(raw)) {
    return { status: "unavailable", quota: null, failureCode: "protocol_error", updatedAt: now };
  }

  const byLimitId = isRecord(raw.rateLimitsByLimitId) ? raw.rateLimitsByLimitId : undefined;
  const primaryRaw = isRecord(raw.rateLimits)
    ? raw.rateLimits
    : isRecord(byLimitId?.codex)
      ? byLimitId.codex
      : undefined;

  if (!primaryRaw) {
    return { status: "unavailable", quota: null, failureCode: "protocol_error", updatedAt: now };
  }

  const parsed = parseSnapshot(primaryRaw);
  const primaryLimitId = parsed.limitId ?? "codex";
  const extra = byLimitId
    ? extractExtraLimits(byLimitId, primaryLimitId)
    : { customWindows: [], secondaryLimitLabels: {} };

  const ordinaryUsageAllowed = typeof raw.ordinaryUsageAllowed === "boolean"
    ? raw.ordinaryUsageAllowed
    : raw.ordinaryUsageAllowed === null
      ? null
      : undefined;
  const accountId = typeof raw.accountId === "string" && raw.accountId.trim() ? raw.accountId.trim() : undefined;

  const quota = buildProviderQuota(parsed.fiveHour, parsed.weekly, parsed.monthly, extra.customWindows, now);
  return {
    status: "ok",
    limitId: primaryLimitId,
    ...(accountId ? { accountId } : {}),
    ...(parsed.planType ? { planType: parsed.planType } : {}),
    ...(ordinaryUsageAllowed !== undefined ? { ordinaryUsageAllowed } : {}),
    ...(parsed.spendControlReached !== undefined ? { spendControlReached: parsed.spendControlReached } : {}),
    ...(parsed.rateLimitReachedType !== undefined ? { rateLimitReachedType: parsed.rateLimitReachedType } : {}),
    ...(parsed.fiveHour ? { fiveHour: parsed.fiveHour } : {}),
    ...(parsed.weekly ? { weekly: parsed.weekly } : {}),
    ...(parsed.monthly ? { monthly: parsed.monthly } : {}),
    ...(extra.customWindows.length > 0 ? { customWindows: extra.customWindows } : {}),
    ...(Object.keys(extra.secondaryLimitLabels).length > 0 ? { secondaryLimitLabels: extra.secondaryLimitLabels } : {}),
    ...(parsed.credits ? { credits: parsed.credits } : {}),
    quota,
    updatedAt: now,
  };
}

function upsertCustomWindows(
  existing: ProviderQuotaWindow[] | undefined,
  updates: ProviderQuotaWindow[],
  previousLabelBase?: string,
  nextLabelBase?: string,
): ProviderQuotaWindow[] {
  const byLabel = new Map<string, ProviderQuotaWindow>();
  for (const item of existing ?? []) {
    if (previousLabelBase && nextLabelBase && previousLabelBase !== nextLabelBase) {
      const suffix = item.label.startsWith(`${previousLabelBase} (`)
        ? item.label.slice(previousLabelBase.length)
        : undefined;
      if (suffix) {
        byLabel.set(`${nextLabelBase}${suffix}`, { ...item, label: `${nextLabelBase}${suffix}` });
        continue;
      }
    }
    byLabel.set(item.label, item);
  }
  for (const item of updates) byLabel.set(item.label, item);
  return [...byLabel.values()];
}

/**
 * Merge a sparse `account/rateLimits/updated` notification into an existing snapshot.
 * Matches by `limitId`: updates for secondary limits upsert only `customWindows` (keyed by
 * `limitId` so null-name updates replace in place without duplicates) and never overwrite the
 * primary limit's windows. Absent/null windows never zero-fill prior readings.
 */
export function mergeRateLimitsUpdate(
  base: CodexAppServerUsageResult,
  notificationParams: unknown,
  now = Date.now(),
): CodexAppServerUsageResult {
  if (!isRecord(notificationParams)) return base;
  const rawSnapshot = isRecord(notificationParams.rateLimits) ? notificationParams.rateLimits : notificationParams;
  const incoming = parseSnapshot(rawSnapshot);

  const baseLimitId = base.limitId ?? "codex";
  if (incoming.limitId && incoming.limitId !== baseLimitId) {
    const priorLabelBase = base.secondaryLimitLabels?.[incoming.limitId];
    const labelBase = incoming.limitName ?? priorLabelBase ?? incoming.limitId;
    const secondaryUpdates = customWindowsForSnapshot(labelBase, incoming);
    if (secondaryUpdates.length === 0) return base;
    const customWindows = upsertCustomWindows(base.customWindows, secondaryUpdates, priorLabelBase, labelBase);
    const secondaryLimitLabels = { ...(base.secondaryLimitLabels ?? {}), [incoming.limitId]: labelBase };
    return {
      ...base,
      customWindows,
      secondaryLimitLabels,
      quota: buildProviderQuota(base.fiveHour, base.weekly, base.monthly, customWindows, now),
      updatedAt: now,
    };
  }

  const fiveHour = incoming.fiveHour ?? base.fiveHour;
  const weekly = incoming.weekly ?? base.weekly;
  const monthly = incoming.monthly ?? base.monthly;
  const credits = incoming.credits ?? base.credits;
  const planType = incoming.planType ?? base.planType;
  const spendControlReached = incoming.spendControlReached !== undefined && incoming.spendControlReached !== null
    ? incoming.spendControlReached
    : base.spendControlReached;
  const rateLimitReachedType = incoming.rateLimitReachedType !== undefined && incoming.rateLimitReachedType !== null
    ? incoming.rateLimitReachedType
    : base.rateLimitReachedType;

  return {
    ...base,
    status: base.status === "ok" || fiveHour || weekly || monthly ? "ok" : base.status,
    ...(planType ? { planType } : {}),
    ...(spendControlReached !== undefined ? { spendControlReached } : {}),
    ...(rateLimitReachedType !== undefined ? { rateLimitReachedType } : {}),
    ...(fiveHour ? { fiveHour } : {}),
    ...(weekly ? { weekly } : {}),
    ...(monthly ? { monthly } : {}),
    ...(credits ? { credits } : {}),
    quota: buildProviderQuota(fiveHour, weekly, monthly, base.customWindows, now),
    updatedAt: now,
  };
}
