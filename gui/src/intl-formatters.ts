/** Cached Intl formatters — avoids reconstructing on every render/call. */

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

const dateFormatters = new Map<string, Intl.DateTimeFormat>();

function cachedDateFormatter(locale: string | undefined, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = cacheKey(locale, options);
  let fmt = dateFormatters.get(key);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, options);
    dateFormatters.set(key, fmt);
  }
  return fmt;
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

/**
 * Format a USD cost estimate for display. Returns "—" when unavailable.
 * The amount is a fixed `$1.2345` regardless of locale: the Logs column header and the CLI
 * usage report both print `~$`, and `Intl` under ko/zh renders `US$`, which read as a
 * different unit. The locale parameter is kept so callers stay source-compatible.
 */
export function formatEstimatedUsdValue(value: number, _locale?: string): string {
  if (!Number.isFinite(value) || value < 0) return "\u2014";
  return `~${USD_ESTIMATE_FORMAT.format(value)}`;
}

/**
 * Display width of a remaining-time string. `short` spells whole days out ("1 Tag", "2 Tage",
 * "1 day") and abbreviates the smaller units ("2 Std. 59 Min."); `narrow` is the compact table
 * form ("6d 10h", "45m").
 */
export type RemainingTimeStyle = "short" | "narrow";

type DurationUnit = "day" | "hour" | "minute" | "second";

function formatUnit(value: number, unit: DurationUnit, locale: string | undefined, style: RemainingTimeStyle): string {
  const unitDisplay = style === "narrow" ? "narrow" : unit === "day" ? "long" : "short";
  return cachedNumberFormat(locale, { style: "unit", unit, unitDisplay }).format(value);
}

/**
 * Time left until `targetMs` in at most two units, pluralized by the locale through `Intl`:
 * seconds under a minute, minutes under an hour, hours and minutes under a day, and days and
 * hours from there ("45 Sek.", "59 Min.", "2 Std. 59 Min.", "1 Tag 3 Std.", "6 Tage 10 Std.").
 * A zero second unit is left out ("3 Std.", "1 Tag"). Seconds round up, so the text reads
 * "1 Sek." until the instant passes rather than "0 Sek." before it. Returns null when the
 * target is not in the future or not a finite time, so callers can show their expired copy.
 */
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
