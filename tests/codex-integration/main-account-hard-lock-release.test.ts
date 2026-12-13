import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getMainAccountHardLockStatus, resolveMainAccountHardLockThresholds } from "../../src/codex/main-account-hard-lock";
import { captureMainQuotaWriter, clearMainAccountInfoCache, observeMainQuotaIdentity } from "../../src/codex/main-account-cache";
import { clearAccountQuota, setAccountQuotaFromParsed, type StoredAccountQuota } from "../../src/codex/quota";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const now = Date.UTC(2026, 8, 5);
const HOUR = 60 * 60_000;
let home: string;
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-main-release-"));
  process.env.OPENCODEX_HOME = home;
  clearAccountQuota();
  clearMainAccountInfoCache();
  observeMainQuotaIdentity("release-account-a");
});

afterEach(() => {
  clearAccountQuota();
  clearMainAccountInfoCache();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

function observe(quota: Omit<StoredAccountQuota, "updatedAt">): void {
  const writer = captureMainQuotaWriter("release-account-a");
  if (!writer) throw new Error("fixture identity was not observed");
  setAccountQuotaFromParsed("__main__", quota, undefined, writer);
}

describe("main-account hard lock judgement", () => {
  test("both windows default to 98 and each blocks on its own", () => {
    expect(resolveMainAccountHardLockThresholds(undefined)).toEqual({ short: 98, long: 98 });
    observe({ shortPercent: 97, shortResetAt: now + HOUR, weeklyPercent: 10, weeklyResetAt: now + 48 * HOUR });
    expect(getMainAccountHardLockStatus({}, now).state).toBe("ready");
    observe({ shortPercent: 98, shortResetAt: now + HOUR, weeklyPercent: 10, weeklyResetAt: now + 48 * HOUR });
    const status = getMainAccountHardLockStatus({}, now);
    expect(status.state).toBe("blocked");
    expect(status.window).toBe("short");
    expect(status.windows).toEqual([
      { kind: "short", period: "short", state: "blocked", threshold: 98, percent: 98, resetAt: now + HOUR },
      { kind: "long", period: "weekly", state: "ready", threshold: 98, percent: 10, resetAt: now + 48 * HOUR },
    ]);
  });

  test("a window whose own known reset has passed is released and asks for a recheck", () => {
    observe({ weeklyPercent: 99, weeklyResetAt: now - 1 });
    const status = getMainAccountHardLockStatus({}, now);
    expect(status.state).toBe("unknown");
    expect(status.recheck).toBe(true);
    expect(status.windows).toEqual([
      { kind: "long", period: "weekly", state: "reset-passed", threshold: 98, percent: 99, resetAt: now - 1 },
    ]);
  });

  test("a missing reset is not a passed reset: the window keeps blocking", () => {
    observe({ weeklyPercent: 99 });
    const status = getMainAccountHardLockStatus({}, now);
    expect(status.state).toBe("blocked");
    expect(status.recheck).toBeUndefined();
    expect(status.resetAt).toBeUndefined();
  });

  test("one window passed while the other still blocks stays blocked and still asks for a recheck", () => {
    observe({ shortPercent: 99, shortResetAt: now - 1, weeklyPercent: 99, weeklyResetAt: now + 48 * HOUR });
    const status = getMainAccountHardLockStatus({}, now);
    expect(status.state).toBe("blocked");
    expect(status.window).toBe("long");
    expect(status.resetAt).toBe(now + 48 * HOUR);
    expect(status.recheck).toBe(true);
    expect(status.windows.map(w => w.state)).toEqual(["reset-passed", "blocked"]);
  });

  test("reset times given in seconds compare like milliseconds", () => {
    observe({ weeklyPercent: 99, weeklyResetAt: Math.floor((now - 1000) / 1000) });
    expect(getMainAccountHardLockStatus({}, now).windows[0]?.state).toBe("reset-passed");
  });

  test("a monthly-only account reports the monthly period on its long window", () => {
    observe({ monthlyPercent: 99, monthlyResetAt: now + 10 * 24 * HOUR, monthlyIsPrimaryWindow: true });
    const status = getMainAccountHardLockStatus({}, now);
    expect(status.state).toBe("blocked");
    expect(status.windows[0]).toMatchObject({ kind: "long", period: "monthly", state: "blocked" });
  });
});

describe("explicit bypasses of the local lock", () => {
  test("use-remaining admits at 100 instead of emulating thresholds of 100", () => {
    observe({ weeklyPercent: 100, weeklyResetAt: now + 48 * HOUR });
    const config = { codexUseRemainingQuotaAccountIds: ["__main__"] };
    expect(resolveMainAccountHardLockThresholds(config)).toEqual({ short: 98, long: 98 });
    const status = getMainAccountHardLockStatus(config, now);
    expect(status.state).toBe("ready");
    expect(status.windows[0]).toMatchObject({ state: "unlocked", unlockedBy: "use-remaining", percent: 100 });
  });

  test("credits after the limit with a fresh spendable balance are not shadowed by the lock", () => {
    observe({
      weeklyPercent: 99, weeklyResetAt: now + 48 * HOUR,
      credits: { observedAt: now, hasCredits: true, balance: 25 },
    });
    const config = { creditCodexAccountIds: ["__main__"] };
    const status = getMainAccountHardLockStatus(config, now);
    expect(status.state).toBe("ready");
    expect(status.windows[0]).toMatchObject({ state: "unlocked", unlockedBy: "credits" });
  });

  test("credits allowed but not spendable keep the lock", () => {
    observe({
      weeklyPercent: 99, weeklyResetAt: now + 48 * HOUR,
      credits: { observedAt: now, hasCredits: true, balance: 0 },
    });
    expect(getMainAccountHardLockStatus({ creditCodexAccountIds: ["__main__"] }, now).state).toBe("blocked");
  });

  test("spendable credits without the per-account opt-in keep the lock", () => {
    observe({
      weeklyPercent: 99, weeklyResetAt: now + 48 * HOUR,
      credits: { observedAt: now, hasCredits: true, balance: 25 },
    });
    expect(getMainAccountHardLockStatus({}, now).state).toBe("blocked");
  });
});

