import { describe, expect, test } from "bun:test";
import { formatMainHardLockMessage, type MainHardLockRefusalDetails } from "../../src/codex/main-account-hard-lock-message";
import { isValidDateTimestampMs, validResetAtToMs } from "../../src/codex/quota-types";

describe("main account hard-lock message", () => {
  const details: MainHardLockRefusalDetails = {
    windows: [
      { kind: "short", period: "short", percent: 98, threshold: 98, resetAt: Date.parse("2026-12-10T18:00:00Z") },
      { kind: "long", period: "weekly", percent: 99, threshold: 95 },
    ], mode: "pool", recheck: "still-blocked",
  };
  test("includes each blocking window, its usage, threshold, reset, fresh check and pool remedy", () => {
    const message = formatMainHardLockMessage(details, Date.parse("2026-12-10T17:00:00Z"));
    expect(message).toContain("5-hour window is at 98% (protection threshold 98%), resets at 2026-12-10T18:00:00Z");
    expect(message).toContain("weekly window is at 99% (protection threshold 95%), reset time unknown");
    expect(message).toContain("A fresh usage check confirmed it.");
    expect(message).toContain("Another pool account will be used when one is eligible");
  });
  test("names monthly and direct remedies and failed or skipped rechecks", () => {
    for (const recheck of ["failed", "skipped"] as const) {
      const message = formatMainHardLockMessage({ windows: [{ kind: "long", period: "monthly", percent: 100, threshold: 98 }], mode: "direct", recheck }, 0);
      expect(message).toContain("monthly window is at 100%");
      expect(message).toContain("could not re-check usage just now");
      expect(message).toContain("Set a fallback model for the main-account lock, switch to Pool mode");
    }
  });
  test("offers the per-window unlock from the main card or the CLI, naming the blocked window", () => {
    expect(formatMainHardLockMessage(details, 0)).toContain(
      "You can also allow both windows up to 100% until their reset from the main account card or with `ocx system settings --main-account-hard-lock-unlock both`.");
    const weekly = formatMainHardLockMessage({ windows: [{ kind: "long", period: "weekly", percent: 99, threshold: 98 }], mode: "direct", recheck: "not-needed" }, 0);
    expect(weekly).toContain("You can also allow this window up to 100% until its reset from the main account card or with `ocx system settings --main-account-hard-lock-unlock long`.");
  });
});

describe("quota deadline date arithmetic", () => {
  test("the JavaScript Date upper bound is inclusive", () => {
    const lastDateMs = 100_000_000 * 24 * 60 * 60 * 1000;
    expect(isValidDateTimestampMs(lastDateMs)).toBe(true);
    expect(isValidDateTimestampMs(lastDateMs + 1)).toBe(false);
    expect(validResetAtToMs(lastDateMs)).toBe(lastDateMs);
    expect(validResetAtToMs(lastDateMs + 1)).toBeUndefined();
  });

  test("numeric seconds and milliseconds normalize to the same date", () => {
    const milliseconds = Date.UTC(2026, 0, 1);
    expect(validResetAtToMs(milliseconds / 1000)).toBe(milliseconds);
    expect(validResetAtToMs(milliseconds)).toBe(milliseconds);
    expect(isValidDateTimestampMs(undefined)).toBe(false);
    expect(validResetAtToMs(undefined)).toBeUndefined();
  });
});
