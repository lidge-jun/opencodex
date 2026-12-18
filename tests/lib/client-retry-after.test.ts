import { describe, expect, test } from "bun:test";
import { appendClientRetryIn, formatClientRetryAfter, formatClientRetryIn, MAX_CLIENT_RETRY_AFTER_SECONDS } from "../../src/lib/client-retry-after";

const now = Date.parse("2026-11-02T00:00:00Z");

describe("formatClientRetryAfter", () => {
  test("delay seconds become a proxy-formatted integer", () => {
    expect(formatClientRetryAfter("15", now)).toBe("15");
    expect(formatClientRetryAfter(" 15 ", now)).toBe("15");
    expect(formatClientRetryAfter("0", now)).toBe("0");
    expect(formatClientRetryAfter("000", now)).toBe("0");
    expect(formatClientRetryAfter("1.2", now)).toBe("2");
    expect(formatClientRetryAfter("007", now)).toBe("7");
    expect(formatClientRetryAfter(0, now)).toBe("0");
    expect(formatClientRetryAfter(7.01, now)).toBe("8");
  });

  test("long delays clamp to the client maximum", () => {
    expect(MAX_CLIENT_RETRY_AFTER_SECONDS).toBe(691_200);
    expect(formatClientRetryAfter("84692", now)).toBe("84692");
    expect(formatClientRetryAfter("172800", now)).toBe("172800");
    expect(formatClientRetryAfter("691200", now)).toBe("691200");
    expect(formatClientRetryAfter("691201", now)).toBe("691200");
    // An all-digit value of credential length is a valid delay, but its bytes are never echoed.
    expect(formatClientRetryAfter("73915028461739205817", now)).toBe("691200");
    expect(formatClientRetryAfter(1e30, now)).toBe("691200");
  });

  test("HTTP dates become seconds from now", () => {
    expect(formatClientRetryAfter("Mon, 02 Nov 2026 00:00:30 GMT", now)).toBe("30");
    expect(formatClientRetryAfter("Mon, 02 Nov 2026 00:00:00 GMT", now)).toBe("0");
    expect(formatClientRetryAfter("Sun, 01 Nov 2026 23:00:00 GMT", now)).toBe("0");
    expect(formatClientRetryAfter("Tue, 03 Nov 2026 00:00:00 GMT", now)).toBe("86400");
    expect(formatClientRetryAfter("Mon, 30 Nov 2026 00:00:00 GMT", now)).toBe("691200");
  });

  test.each([
    "Sat, 31 Dec 2016 23:59:60 GMT",
    "Saturday, 31-Dec-16 23:59:60 GMT",
    "Sat Dec 31 23:59:60 2016",
  ])("carries the leap second into the following UTC day: %s", value => {
    const before = Date.parse("2016-12-31T23:59:59Z");
    expect(formatClientRetryAfter(value, before)).toBe("1");
    expect(formatClientRetryAfter(value, before + 1000)).toBe("0");
  });

  test("leap-second handling still rejects invalid calendar dates, positions, and seconds", () => {
    expect(formatClientRetryAfter("Sat, 31 Apr 2016 23:59:60 GMT", now)).toBeUndefined();
    expect(formatClientRetryAfter("Sat, 31 Dec 2016 23:59:61 GMT", now)).toBeUndefined();
    expect(formatClientRetryAfter("Mon, 02 Nov 2026 12:34:60 GMT", now)).toBeUndefined();
    expect(formatClientRetryAfter("Thu, 15 Dec 2016 23:59:60 GMT", now)).toBeUndefined();
    expect(formatClientRetryAfter("Sun, 28 Feb 2016 23:59:60 GMT", now)).toBeUndefined();
    const feb29 = Date.parse("2016-02-29T23:59:59Z");
    expect(formatClientRetryAfter("Mon, 29 Feb 2016 23:59:60 GMT", feb29)).toBe("1");
  });

  test("obsolete RFC 850 and asctime dates are read as GMT", () => {
    expect(formatClientRetryAfter("Monday, 02-Nov-26 00:00:30 GMT", now)).toBe("30");
    expect(formatClientRetryAfter("Sunday, 01-Nov-26 23:00:00 GMT", now)).toBe("0");
    // A two-digit year far in the future is the previous century, so it is already past.
    expect(formatClientRetryAfter("Friday, 02-Nov-99 00:00:30 GMT", now)).toBe("0");
    expect(formatClientRetryAfter("Mon Nov  2 00:00:30 2026", now)).toBe("30");
    expect(formatClientRetryAfter("Tue Nov 03 00:00:00 2026", now)).toBe("86400");
    expect(formatClientRetryAfter("Mon Feb 30 00:00:00 2026", now)).toBeUndefined();
    expect(formatClientRetryAfter("Monday, 02-Xyz-26 00:00:30 GMT", now)).toBeUndefined();
    expect(formatClientRetryAfter("Mon, 02 Nov 2026 25:00:00 GMT", now)).toBeUndefined();
  });

  test("RFC 850 two-digit years at the 50-year boundary roll back only when later than now", () => {
    const boundaryNow = Date.parse("2026-12-11T00:00:00Z");
    expect(formatClientRetryAfter("Sunday, 12-Dec-76 00:00:00 GMT", boundaryNow)).toBe("0");
    expect(formatClientRetryAfter("Thursday, 10-Dec-76 00:00:00 GMT", boundaryNow)).toBe("691200");
  });

  test("anything else yields no advice", () => {
    for (const value of ["", "  ", "-1", "1e3", "Infinity", "NaN", "15s", "0x10", "must-not-echo",
      "2026-11-02T00:00:30Z", "Mon, 02 Nov 2026 00:00:30 GMT extra", "9".repeat(200), null, undefined,
      -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(formatClientRetryAfter(value as string | number | null | undefined, now)).toBeUndefined();
    }
  });
});

describe("formatClientRetryIn", () => {
  test("seconds, minutes, hours and days pick the largest readable unit", () => {
    expect(formatClientRetryIn("1", now)).toBe("1s");
    expect(formatClientRetryIn("45", now)).toBe("45s");
    expect(formatClientRetryIn("60", now)).toBe("1m");
    expect(formatClientRetryIn("119", now)).toBe("2m");
    expect(formatClientRetryIn("3600", now)).toBe("1h");
    expect(formatClientRetryIn("3660", now)).toBe("2h");
    expect(formatClientRetryIn("86400", now)).toBe("1d");
    expect(formatClientRetryIn("90000", now)).toBe("2d");
  });

  test("HTTP dates and clamped delays use the same ceiling as the header advice", () => {
    expect(formatClientRetryIn("Mon, 02 Nov 2026 00:00:30 GMT", now)).toBe("30s");
    expect(formatClientRetryIn("Tue, 10 Nov 2026 00:00:00 GMT", now)).toBe("8d");
    expect(formatClientRetryIn(1e30, now)).toBe("8d");
    expect(formatClientRetryIn("0", now)).toBe("1s");
  });

  test("unusable advice stays absent", () => {
    for (const value of ["", "-1", "NaN", "must-not-echo", null, undefined]) {
      expect(formatClientRetryIn(value as string | number | null | undefined, now)).toBeUndefined();
    }
  });
});

describe("appendClientRetryIn", () => {
  test("the wait goes before a trailing period, or at the end without one", () => {
    expect(appendClientRetryIn("No available targets for combo", "120", now)).toBe("No available targets for combo (retry in ~2m)");
    expect(appendClientRetryIn("Review cooldowns before retrying.", "45", now)).toBe("Review cooldowns before retrying (retry in ~45s).");
  });

  test("unusable advice leaves the sentence byte-identical", () => {
    for (const value of ["", "-1", "must-not-echo", null, undefined]) {
      expect(appendClientRetryIn("Review cooldowns before retrying.", value, now)).toBe("Review cooldowns before retrying.");
    }
  });
});
