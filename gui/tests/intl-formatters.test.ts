import { describe, expect, test } from "bun:test";
import { creditExpiry } from "../src/components/codex-account-pool-utils";
import { formatCreditDate, formatCreditDateTime, formatRemainingTime } from "../src/intl-formatters";

describe("credit date formatting", () => {
  test("keeps the compact date format for grant dates", () => {
    const iso = "2026-07-31T12:34:56Z";
    const time = new Intl.DateTimeFormat("de-DE", { hour: "2-digit", minute: "2-digit" }).format(new Date(iso));

    expect(formatCreditDate(iso, "de-DE")).not.toContain(time);
  });

  test("includes the local time for expiration dates", () => {
    const iso = "2026-07-31T12:34:56Z";

    const time = new Intl.DateTimeFormat("de-DE", { hour: "2-digit", minute: "2-digit" }).format(new Date(iso));

    expect(formatCreditDateTime(iso, "de-DE")).toContain(time);
    expect(formatCreditDateTime(iso, "de-DE")).not.toBe("—");
  });

  test("handles invalid dates consistently", () => {
    expect(formatCreditDateTime("invalid")).toBe("—");
  });
});

describe("remaining time", () => {
  const NOW = Date.UTC(2026, 11, 25, 5, 0, 0);
  const SEC = 1000;
  const MIN = 60 * SEC;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;
  const de = (ms: number) => formatRemainingTime(NOW + ms, "de", NOW);
  const en = (ms: number) => formatRemainingTime(NOW + ms, "en", NOW);

  test("a past, present or invalid target has no remaining time", () => {
    expect(de(0)).toBeNull();
    expect(de(-5 * MIN)).toBeNull();
    expect(formatRemainingTime(Number.NaN, "de", NOW)).toBeNull();
  });

  test("under a minute counts seconds, rounding up so it never reads zero", () => {
    expect(de(1)).toBe("1 Sek.");
    expect(de(45 * SEC)).toBe("45 Sek.");
    expect(de(59 * SEC + 500)).toBe("1 Min.");
    expect(en(45 * SEC)).toBe("45 sec");
  });

  test("under an hour counts minutes", () => {
    expect(de(MIN)).toBe("1 Min.");
    expect(de(59 * MIN)).toBe("59 Min.");
    expect(en(59 * MIN + 59 * SEC)).toBe("59 min");
  });

  test("under a day counts hours and minutes, never rounding up to a day", () => {
    // The reported case: a reset about three hours away read "noch 1 Tage".
    expect(de(2 * HOUR + 59 * MIN)).toBe("2 Std. 59 Min.");
    expect(de(3 * HOUR)).toBe("3 Std.");
    expect(de(23 * HOUR + 59 * MIN)).toBe("23 Std. 59 Min.");
    expect(en(3 * HOUR + 12 * MIN)).toBe("3 hr 12 min");
  });

  test("from a day on, days are spelled out with the locale's plural and keep the hours", () => {
    expect(de(DAY)).toBe("1 Tag");
    expect(de(DAY + 3 * HOUR)).toBe("1 Tag 3 Std.");
    expect(de(2 * DAY)).toBe("2 Tage");
    expect(de(6 * DAY + 10 * HOUR + 30 * MIN)).toBe("6 Tage 10 Std.");
    expect(de(45 * DAY)).toBe("45 Tage");
    expect(en(DAY)).toBe("1 day");
    expect(en(2 * DAY + 5 * HOUR)).toBe("2 days 5 hr");
    expect(formatRemainingTime(NOW + 2 * DAY, "ru", NOW)).toBe("2 дня");
    expect(formatRemainingTime(NOW + 5 * DAY, "ru", NOW)).toBe("5 дней");
  });

  test("the narrow style is the compact table form", () => {
    const narrow = (ms: number) => formatRemainingTime(NOW + ms, "en", NOW, "narrow");
    expect(narrow(30 * SEC)).toBe("30s");
    expect(narrow(45 * MIN)).toBe("45m");
    expect(narrow(3 * HOUR + 12 * MIN)).toBe("3h 12m");
    expect(narrow(6 * DAY + 10 * HOUR)).toBe("6d 10h");
  });

  test("credit expiry keeps the week-long urgency window and reports a passed expiry as expired", () => {
    const iso = (ms: number) => new Date(NOW + ms).toISOString();
    expect(creditExpiry(iso(3 * HOUR), "de", NOW)).toEqual({ remaining: "3 Std.", urgent: true });
    expect(creditExpiry(iso(7 * DAY), "de", NOW)).toEqual({ remaining: "7 Tage", urgent: true });
    expect(creditExpiry(iso(8 * DAY), "de", NOW)).toEqual({ remaining: "8 Tage", urgent: false });
    expect(creditExpiry(iso(-HOUR), "de", NOW)).toEqual({ remaining: null, urgent: true });
    expect(creditExpiry("not a date", "de", NOW)).toBeNull();
  });
});
