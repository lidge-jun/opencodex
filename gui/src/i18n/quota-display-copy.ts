type Locale = "en" | "ko" | "de" | "fr" | "zh" | "zh-TW" | "ru" | "ja" | "tr" | "vi" | "pt" | "es";
const locales: readonly Locale[] = ["en", "ko", "de", "fr", "zh", "zh-TW", "ru", "ja", "tr", "vi", "pt", "es"];
type Row = readonly [string, string, string, string, string, string, string, string, string, string, string, string];

const rows = {
  "quota.remainingPercent": [
    "{pct}% left",
    "{pct}% 남음",
    "{pct} % übrig",
    "{pct} % restants",
    "剩余 {pct}%",
    "剩餘 {pct}%",
    "Осталось {pct}%",
    "残り {pct}%",
    "%{pct} kaldı",
    "Còn {pct}%",
    "{pct}% restante",
    "{pct}% restante",
  ],
} satisfies Record<string, Row>;

export type QuotaDisplayKey = keyof typeof rows;

export function quotaDisplayCopy(locale: Locale): Record<QuotaDisplayKey, string> {
  const index = locales.indexOf(locale);
  return Object.fromEntries(
    Object.entries(rows).map(([key, row]) => [key, row[index >= 0 ? index : 0]!]),
  ) as Record<QuotaDisplayKey, string>;
}
