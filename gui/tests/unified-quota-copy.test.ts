import { describe, expect, test } from "bun:test";
import { LOCALES } from "../src/i18n/translation-context";
import {
  formatUnifiedQuotaCopy,
  UNIFIED_QUOTA_LOCALES,
  unifiedQuotaCopy,
  type UnifiedQuotaCopyKey,
} from "../src/i18n/unified-quota-copy";

const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;
const placeholders = (value: string): string[] =>
  [...value.matchAll(PLACEHOLDER_RE)].map(match => match[1]!).sort();

describe("unified-quota-copy 12-locale parity", () => {
  test("covers every registered dashboard locale", () => {
    expect([...UNIFIED_QUOTA_LOCALES].sort()).toEqual(LOCALES.map(l => l.code).sort());
  });

  test("every locale has non-empty strings, exact placeholders, and natural translations", () => {
    const en = unifiedQuotaCopy("en");
    const keys = Object.keys(en) as UnifiedQuotaCopyKey[];
    expect(keys.length).toBeGreaterThan(20);

    for (const locale of UNIFIED_QUOTA_LOCALES) {
      const dict = unifiedQuotaCopy(locale);
      expect(Object.keys(dict).sort()).toEqual([...keys].sort());
      for (const key of keys) {
        const value = dict[key];
        expect(value.trim().length, `${locale}.${key}`).toBeGreaterThan(0);
        expect(placeholders(value), `${locale}.${key}`).toEqual(placeholders(en[key]));
        if (locale !== "en") {
          expect(value, `${locale}.${key} must not ship an untranslated English placeholder`).not.toBe(en[key]);
        }
      }
    }
  });

  test("interpolates variables across locales", () => {
    expect(formatUnifiedQuotaCopy("en", "weeklyShare", { pct: 42 })).toBe("Up to 42% of weekly limit");
    expect(formatUnifiedQuotaCopy("ko", "resetsIn", { time: "5분" })).toBe("5분 후 초기화");
    expect(formatUnifiedQuotaCopy("ja", "liveCadence", { seconds: 15 })).toBe("自動更新 · 15秒ごと");
  });
});
