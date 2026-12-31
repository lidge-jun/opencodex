import type { Locale, TFn } from "../i18n/translation-context";
import { cachedDateFormatter, formatRemainingTime } from "../intl-formatters";
import { type AccountQuota, normalizeQuotaForPlan } from "../codex-quota-scoring";
import { bcp47ForLocale, isModelQuotaWindow, normalizeResetEpochMs } from "./unified-model";

export type QuotaWindowKey = "fiveHour" | "weekly" | "monthly";
export type QuotaBarRow = {
  id: string;
  windowKey?: QuotaWindowKey;
  creditPair?: { used: number; limit: number };
  customLabel?: string;
  modelScoped?: boolean;
  label: string;
  /** Presentation-only text; identity stays in customLabel. */
  displayLabel?: string;
  limitLabel: string;
  percent: number;
  resetAt?: number;
  /** Share of the weekly limit this model family may use, when upstream reports it. */
  weeklyAllowancePercent?: number;
  /** Upstream reports this limit as not the one in effect; it never gates routing. */
  notInEffect?: boolean;
};

function rawCustomWindowRank(rawLabel: string): number {
  if (rawLabel === "5h") return 0;
  if (rawLabel === "First-party models") return 2;
  if (rawLabel === "API usage") return 3;
  if (rawLabel === "Total subscription credits") return 4.5;
  return 5;
}

export const SUBSCRIPTION_CREDITS_LABEL = "Total subscription credits";

function canonicalCustomWindowLabel(rawLabel: string): string {
  return rawLabel.trim().toLowerCase() === SUBSCRIPTION_CREDITS_LABEL.toLowerCase()
    ? SUBSCRIPTION_CREDITS_LABEL
    : rawLabel;
}

/** Coverage metadata carries raw labels, while subscription rows use a canonical identity. */
export function isCustomQuotaWindowIncomplete(
  customLabel: string | undefined,
  incompleteLabels?: ReadonlySet<string>,
): boolean {
  if (customLabel === undefined || !incompleteLabels) return false;
  const canonical = canonicalCustomWindowLabel(customLabel);
  for (const label of incompleteLabels) {
    if (canonicalCustomWindowLabel(label) === canonical) return true;
  }
  return false;
}

function localizeCustomQuotaLabel(rawLabel: string, t: TFn): string {
  switch (rawLabel) {
    case "First-party models":
      return t("quota.cursorFirstParty");
    case "API usage":
      return t("quota.cursorApiUsage");
    case "Total subscription credits":
      return t("quota.totalSubscriptionCredits");
    default:
      return rawLabel;
  }
}

export function buildQuotaRows(quota: AccountQuota | null, plan: string | null | undefined, t: TFn): QuotaBarRow[] {
  const displayQuota = normalizeQuotaForPlan(quota, plan);
  if (!displayQuota) return [];
  // Intrinsic ranks for the standard slots; custom windows rank on their RAW labels.
  const ranked: Array<{ rank: number; row: Omit<QuotaBarRow, "id"> & { id?: string } }> = [];
  if (typeof displayQuota.fiveHourPercent === "number") {
    ranked.push({
      rank: 0,
      row: {
        windowKey: "fiveHour",
        label: t("codexAuth.fiveHour"),
        limitLabel: t("quota.fiveHourLimit"),
        percent: displayQuota.fiveHourPercent,
        resetAt: displayQuota.fiveHourResetAt,
      },
    });
  }
  if (typeof displayQuota.weeklyPercent === "number") {
    ranked.push({
      rank: 1,
      row: {
        windowKey: "weekly",
        label: t("codexAuth.weekly"),
        limitLabel: t("quota.weeklyLimit"),
        percent: displayQuota.weeklyPercent,
        resetAt: displayQuota.weeklyResetAt,
      },
    });
  }
  if (typeof displayQuota.monthlyPercent === "number") {
    ranked.push({
      rank: 4,
      row: {
        windowKey: "monthly",
        label: t("codexAuth.monthly"),
        limitLabel: t("quota.monthlyLimit"),
        ...(displayQuota.kiroCreditPools?.total ? { creditPair: displayQuota.kiroCreditPools.total } : {}),
        percent: displayQuota.monthlyPercent,
        resetAt: displayQuota.monthlyResetAt,
      },
    });
  }
  for (const w of displayQuota.customWindows ?? []) {
    const modelScoped = isModelQuotaWindow(w);
    const customLabel = modelScoped ? w.label : canonicalCustomWindowLabel(w.label);
    const localized = modelScoped ? w.label : localizeCustomQuotaLabel(customLabel, t);
    const creditPair = modelScoped ? undefined
      : customLabel === "Bonus credits" ? displayQuota.kiroCreditPools?.bonus
      : customLabel === "Free trial" ? displayQuota.kiroCreditPools?.trial : undefined;
    ranked.push({
      rank: rawCustomWindowRank(customLabel),
      row: {
        id: JSON.stringify([w.modelId ?? null, w.label, w.resetAt ?? null]),
        customLabel,
        ...(modelScoped ? { modelScoped: true } : {}),
        label: localized,
        ...(creditPair ? { creditPair } : {}),
        ...(typeof w.displayLabel === "string" && w.displayLabel.trim() ? { displayLabel: w.displayLabel } : {}),
        limitLabel: localized,
        percent: w.percent,
        resetAt: w.resetAt,
        ...(w.weeklyAllowancePercent !== undefined ? { weeklyAllowancePercent: w.weeklyAllowancePercent } : {}),
      },
    });
  }
  // Display-only limits (not in effect upstream) follow the routed rows they sit beside.
  for (const w of displayQuota.displayWindows ?? []) {
    const modelScoped = isModelQuotaWindow(w);
    const session = !modelScoped && w.label === "5h";
    // A measured 5h reading from response headers supersedes the display-only one.
    if (session && typeof displayQuota.fiveHourPercent === "number") continue;
    ranked.push({
      rank: session ? 0 : rawCustomWindowRank(w.label),
      row: {
        id: JSON.stringify(["display", w.label, w.resetAt ?? null]),
        customLabel: w.label,
        ...(modelScoped ? { modelScoped: true } : {}),
        label: session ? t("codexAuth.fiveHour") : w.label,
        limitLabel: session ? t("quota.fiveHourLimit") : w.label,
        percent: w.percent,
        resetAt: w.resetAt,
        ...(w.weeklyAllowancePercent !== undefined ? { weeklyAllowancePercent: w.weeklyAllowancePercent } : {}),
        notInEffect: true,
      },
    });
  }
  if (displayQuota.creditsUsd && typeof displayQuota.creditsUsd.percent === "number") {
    const hasSubscriptionCreditsCustom = displayQuota.customWindows?.some(
      w => !isModelQuotaWindow(w) && canonicalCustomWindowLabel(w.label) === SUBSCRIPTION_CREDITS_LABEL,
    );
    if (!hasSubscriptionCreditsCustom) {
      const localized = localizeCustomQuotaLabel(SUBSCRIPTION_CREDITS_LABEL, t);
      ranked.push({
        rank: rawCustomWindowRank(SUBSCRIPTION_CREDITS_LABEL),
        row: {
          customLabel: SUBSCRIPTION_CREDITS_LABEL,
          label: localized,
          limitLabel: localized,
          percent: displayQuota.creditsUsd.percent,
          resetAt: displayQuota.creditsUsd.expiresAt,
        },
      });
    }
  }
  const identities = new Map<string, number>();
  return ranked.sort((a, b) => a.rank - b.rank).map(({ row }) => {
    const identity = row.id ?? row.windowKey ?? row.customLabel!;
    const ordinal = identities.get(identity) ?? 0;
    identities.set(identity, ordinal + 1);
    return { ...row, id: JSON.stringify([identity, ordinal]) };
  });
}

/** Max utilisation across known windows (for sorting providers by urgency). */
export function maxQuotaUtilisation(quota: AccountQuota | null): number {
  if (!quota) return -1;
  const vals = [quota.fiveHourPercent, quota.weeklyPercent, quota.monthlyPercent]
    .filter((n): n is number => typeof n === "number");
  for (const w of quota.customWindows ?? []) {
    if (isModelQuotaWindow(w)) continue;
    if (typeof w.percent === "number") vals.push(w.percent);
  }
  const hasSubscriptionCreditsCustom = quota.customWindows?.some(
    w => !isModelQuotaWindow(w) && canonicalCustomWindowLabel(w.label) === SUBSCRIPTION_CREDITS_LABEL,
  );
  if (!hasSubscriptionCreditsCustom && typeof quota.creditsUsd?.percent === "number") {
    vals.push(quota.creditsUsd.percent);
  }
  return vals.length ? Math.max(...vals) : -1;
}

export function formatObservedAge(observedAt: number, t: TFn, now = Date.now()): string | null {
  const elapsed = now - observedAt;
  if (!Number.isFinite(elapsed) || elapsed < 60_000) return null;
  // Units go through t(): the suffix is copy, and "m"/"h"/"d" do not survive translation.
  if (elapsed < 60 * 60_000) return t("quota.ageMinutes").replace("{n}", String(Math.floor(elapsed / 60_000)));
  if (elapsed < 24 * 60 * 60_000) return t("quota.ageHours").replace("{n}", String(Math.floor(elapsed / (60 * 60_000))));
  return t("quota.ageDays").replace("{n}", String(Math.floor(elapsed / (24 * 60 * 60_000))));
}

/** Normalize seconds-or-milliseconds epochs and reject values outside JavaScript Date's range. */
function resetDate(resetAt: number | undefined): { date: Date; ms: number } | null {
  const ms = normalizeResetEpochMs(resetAt);
  if (ms === null) return null;
  return { date: new Date(ms), ms };
}

export function formatResetAt(resetAt: number | undefined, t: TFn, locale: Locale): { day: string; time: string } {
  const normalized = resetDate(resetAt);
  if (!normalized) return { day: "", time: "" };
  const { date } = normalized;
  const now = new Date();
  const tag = bcp47ForLocale(locale);
  const time = cachedDateFormatter(tag, { hour: "2-digit", minute: "2-digit", hour12: false }).format(date);
  const isToday = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  if (isToday) return { day: t("codexAuth.today"), time };
  const day = cachedDateFormatter(tag, { day: "numeric", month: "short" }).format(date);
  return { day, time };
}

/** Future-facing reset copy: today/tomorrow when close; include year when not this year. */
export function formatResetFuture(
  resetAt: number | undefined,
  t: TFn,
  locale: Locale = "en",
  now = Date.now(),
): string {
  const normalized = resetDate(resetAt);
  if (!normalized) return "";
  const { date, ms } = normalized;
  const tag = bcp47ForLocale(locale);
  const time = cachedDateFormatter(tag, { hour: "2-digit", minute: "2-digit", hour12: false }).format(date);
  const nowDate = new Date(now);
  const startOfToday = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  const startOfTarget = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const dayDiff = Math.round((startOfTarget - startOfToday) / 86_400_000);

  if (dayDiff === 1) {
    return t("quota.resetsTomorrow", { time });
  }

  const includeYear = date.getFullYear() !== nowDate.getFullYear();
  const dateStr = cachedDateFormatter(tag, {
    day: "numeric",
    month: "short",
    ...(includeYear ? { year: "numeric" as const } : {}),
  }).format(date);

  if (ms <= now) {
    return t("quota.resetsAt", { date: dateStr, time, when: `${dateStr}, ${time}` });
  }

  // Close resets read as a precise countdown ("2 Std. 59 Min."), never a rounded hour. The
  // window is unchanged: under an hour, or under about twelve hours on the same day.
  const minutes = Math.round((ms - now) / 60_000);
  const remaining = formatRemainingTime(ms, tag, now);
  if (remaining && (minutes < 60 || (Math.round(minutes / 60) < 12 && dayDiff === 0))) {
    return t("quota.resetsIn", { time: remaining });
  }
  if (dayDiff === 0) return t("quota.resetsToday", { time });

  return t("quota.resetsAt", { date: dateStr, time, when: `${dateStr}, ${time}` });
}
