import type { Locale } from "./i18n/translation-context";
import { cachedNumberFormat } from "./intl-formatters";

const UNITS = ["B", "KiB", "MiB", "GiB", "TiB"] as const;

export function formatBytes(bytes: number, locale: Locale, options?: { fixed?: boolean }): string {
  if (options?.fixed) {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
    const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), UNITS.length - 1);
    const value = bytes / 1024 ** exp;
    const digits = exp === 0 ? 0 : 1;
    return `${cachedNumberFormat(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value)} ${UNITS[exp]}`;
  }
  if (bytes < 1024) return `${bytes} B`;
  let value = bytes;
  let unit = 0;
  do {
    value /= 1024;
    unit++;
  } while (value >= 1024 && unit < UNITS.length - 1);
  return `${value.toLocaleString(locale, { maximumFractionDigits: 1 })} ${UNITS[unit]}`;
}
