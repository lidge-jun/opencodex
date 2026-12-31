import type { TFn } from "./i18n/translation-context";

const numberFormatters = new Map<string, Intl.NumberFormat>();

function cacheKey(locale: string | undefined, options: object): string {
  return `${locale ?? ""}\0${JSON.stringify(options)}`;
}

export function cachedNumberFormat(
  locale: string | undefined,
  options?: Intl.NumberFormatOptions,
): Intl.NumberFormat {
  const key = cacheKey(locale, options ?? {});
  let fmt = numberFormatters.get(key);
  if (!fmt) {
    fmt = new Intl.NumberFormat(locale, options);
    numberFormatters.set(key, fmt);
  }
  return fmt;
}

const CREDIT_DATE_OPTIONS: Intl.DateTimeFormatOptions = {
  month: "short",
  day: "numeric",
  year: "numeric",
};

const CREDIT_DATE_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZoneName: "shortOffset",
};

const MEDIUM_DATE_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  dateStyle: "medium",
  timeStyle: "short",
};

const dateFormatters = new Map<string, Intl.DateTimeFormat>();

export function cachedDateFormatter(locale: string | undefined, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = cacheKey(locale, options);
  let fmt = dateFormatters.get(key);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, options);
    dateFormatters.set(key, fmt);
  }
  return fmt;
}

export function formatMediumDateTime(value: string | number | Date | undefined, locale: string | undefined): string | null {
  if (value === undefined || value === "") return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return cachedDateFormatter(locale, MEDIUM_DATE_TIME_OPTIONS).format(date);
}

export function formatTimestamp(ms: number | undefined, locale: string, fallback = "\u2014"): string {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return fallback;
  return new Date(ms).toLocaleString(locale);
}

export function formatOptionalPct(value: number | null | undefined, unavailable = "\u2014"): string {
  return typeof value === "number" && Number.isFinite(value) ? `${Math.round(value * 100)}%` : unavailable;
}

export function formatContextWindow(value: number | undefined, t: TFn): string | null {
  if (!value) return null;
  // Providers report 2^20 (1048576); dividing by 1e6 would render as "1.048576M".
  if (value >= 1_048_576) return t("claudeDesktop.contextM", { n: Math.round(value / 1_048_576) });
  return value >= 1_000_000
    ? t("claudeDesktop.contextM", { n: value / 1_000_000 })
    : t("claudeDesktop.contextK", { n: Math.round(value / 1_000) });
}

export function formatCreditDate(iso: string, locale?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "\u2014";
  return cachedDateFormatter(locale, CREDIT_DATE_OPTIONS).format(date);
}

export function formatCreditDateTime(iso: string, locale?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "\u2014";
  return cachedDateFormatter(locale, CREDIT_DATE_TIME_OPTIONS).format(date);
}

const USD_ESTIMATE_FORMAT = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  currencyDisplay: "narrowSymbol",
  minimumFractionDigits: 4,
  maximumFractionDigits: 4,
});

export function formatEstimatedUsdValue(value: number, _locale?: string): string {
  if (!Number.isFinite(value) || value < 0) return "\u2014";
  return `~${USD_ESTIMATE_FORMAT.format(value)}`;
}

type RemainingTimeStyle = "short" | "narrow";

type DurationUnit = "day" | "hour" | "minute" | "second";

function formatUnit(value: number, unit: DurationUnit, locale: string | undefined, style: RemainingTimeStyle): string {
  const unitDisplay = style === "narrow" ? "narrow" : unit === "day" ? "long" : "short";
  return cachedNumberFormat(locale, { style: "unit", unit, unitDisplay }).format(value);
}

export function formatRemainingTime(
  targetMs: number,
  locale?: string,
  now = Date.now(),
  style: RemainingTimeStyle = "short",
): string | null {
  const remaining = targetMs - now;
  if (!Number.isFinite(remaining) || remaining <= 0) return null;
  const totalSeconds = Math.ceil(remaining / 1000);
  if (totalSeconds < 60) return formatUnit(totalSeconds, "second", locale, style);
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return formatUnit(totalMinutes, "minute", locale, style);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const [major, majorUnit, minor, minorUnit]: [number, DurationUnit, number, DurationUnit] = days > 0
    ? [days, "day", hours, "hour"]
    : [hours, "hour", minutes, "minute"];
  const head = formatUnit(major, majorUnit, locale, style);
  return minor > 0 ? `${head} ${formatUnit(minor, minorUnit, locale, style)}` : head;
}
