import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capturePoolQuotaWriter, readCodexAccountRecord, saveCodexAccountCredential } from "../../src/codex/account-store";
import { applyAccountQuotaFromUpstreamHeaders, clearAccountQuota, flushQuotaObservationsForTests, getAccountQuota, hasCurrentMainShortWindowAbsence, hasCurrentPoolShortWindowAbsence, parseUsageQuota, poolQuotaRefreshObservedAt, poolWhamPolicyObservation, setAccountQuotaFromParsed, settleQuotaPersistenceForTests } from "../../src/codex/quota";
import { codexQuotaHasFreshUsage } from "../../src/codex/quota-observation-freshness";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const previousHome = process.env.OPENCODEX_HOME;
const FILE = "codex-quota-cache.json";
let homes: string[];
let home: string;
let elapsed: number;
let restoreClock: () => void;

function advance(ms: number): void {
  elapsed += ms;
  jest.advanceTimersByTime(ms);
}

function snapshot(): Record<string, { weeklyPercent: number }> {
  return JSON.parse(readFileSync(join(home, FILE), "utf8")).quotas;
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "ocx-codex-quota-persist-"));
  homes = [home];
  process.env.OPENCODEX_HOME = home;
  clearAccountQuota();
  await flushQuotaObservationsForTests();
  // Real icacls children would run against fake timers here.
  setIcaclsRunnerForTests(() => ({ success: true, exitCode: 0, timedOut: false, stdout: "" }));
  setAsyncIcaclsRunnerForTests(async () => ({ success: true, exitCode: 0, timedOut: false, stdout: "" }));
  jest.useFakeTimers();
  elapsed = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => elapsed);
  restoreClock = () => clock.mockRestore();
});

afterEach(async () => {
  clearAccountQuota();
  await flushQuotaObservationsForTests();
  restoreClock();
  jest.clearAllTimers();
  jest.useRealTimers();
  await flushConfigDirHardeningForTests();
  setIcaclsRunnerForTests(null);
  setAsyncIcaclsRunnerForTests(null);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  for (const path of homes) removeTreeWithRetry(path);
});

describe("Codex quota snapshot persistence", () => {
  test("a persisted Main absence without in-process evidence fails closed", () => {
    writeFileSync(join(home, FILE), JSON.stringify({ version: 1, quotas: {
      __main__: { weeklyPercent: 30, shortWindowAbsent: true, updatedAt: Date.now() },
    } }));
    expect(getAccountQuota("__main__")?.shortWindowAbsent).toBe(true);
    expect(hasCurrentMainShortWindowAbsence()).toBe(false);
  });

  test("the topology read owed after an empty WHAM survives a restart and later headers", async () => {
    const start = Date.now();
    const usage = { rate_limit: { allowed: true,
      primary_window: { limit_window_seconds: 604800, used_percent: 30 }, secondary_window: null } };
    const parsed = parseUsageQuota(usage);
    saveCodexAccountCredential("pool-a", {
      accessToken: "fixture-access", refreshToken: "fixture-refresh", chatgptAccountId: "fixture-account",
      expiresAt: start + 3600_000,
    });
    setAccountQuotaFromParsed("pool-a", parsed, undefined, undefined, poolWhamPolicyObservation(usage, parsed));
    setAccountQuotaFromParsed("pool-a", null, undefined, undefined, null, undefined, false, true, null, { data: { rate_limit: {} } });
    expect(getAccountQuota("pool-a")?.shortWindowAbsent).toBeUndefined();
    advance(250);
    await settleQuotaPersistenceForTests();
    const path = join(home, FILE);
    const saved = readFileSync(path);
    clearAccountQuota();
    writeFileSync(path, saved);
    jest.setSystemTime(start + 4 * 60_000);
    const record = readCodexAccountRecord("pool-a");
    const writer = record?.credential && capturePoolQuotaWriter("pool-a", { ...record.credential, generation: record.generation });
    if (!writer) throw new Error("missing writer");
    applyAccountQuotaFromUpstreamHeaders("pool-a", new Headers({
      "x-codex-primary-window-minutes": "10080", "x-codex-primary-used-percent": "31",
    }), undefined, undefined, { poolWriter: writer, poolResponse: true });
    const quota = getAccountQuota("pool-a");
    expect(quota).toMatchObject({ weeklyPercent: 31, updatedAt: start + 4 * 60_000 });
    expect(poolQuotaRefreshObservedAt(quota!, record)).toBeLessThan(start + 60_000);
  });

  test("a weekly-only WHAM observation retains absence through the existing disk format", async () => {
    saveCodexAccountCredential("pool-a", {
      accessToken: "fixture-access", refreshToken: "fixture-refresh", chatgptAccountId: "fixture-account",
      expiresAt: Date.now() + 3600_000,
    });
    const usage = { rate_limit: { allowed: true,
      primary_window: { limit_window_seconds: 604800, used_percent: 30 }, secondary_window: null } };
    const parsed = parseUsageQuota(usage);
    setAccountQuotaFromParsed("pool-a", parsed, undefined, undefined, poolWhamPolicyObservation(usage, parsed));
    setAccountQuotaFromParsed("legacy", { weeklyPercent: 30 });
    advance(250);
    // Saving the credential starts the Windows config-directory ACL work, and the write waits for it.
    await settleQuotaPersistenceForTests();
    const path = join(home, FILE);
    const saved = readFileSync(path);
    clearAccountQuota();
    writeFileSync(path, saved);
    const restored = getAccountQuota("pool-a");
    expect(restored).toMatchObject({ weeklyPercent: 30, shortWindowAbsent: true });
    expect(restored && hasCurrentPoolShortWindowAbsence(restored, readCodexAccountRecord("pool-a"))).toBe(true);
    expect(getAccountQuota("legacy")).toMatchObject({ weeklyPercent: 30 });
    expect(getAccountQuota("legacy")).not.toHaveProperty("shortWindowAbsent");
  });

  test("an empty WHAM read removes absence without losing usage freshness", () => {
    saveCodexAccountCredential("pool-a", {
      accessToken: "fixture-access", refreshToken: "fixture-refresh", chatgptAccountId: "fixture-account",
      expiresAt: Date.now() + 3600_000,
    });
    const usage = { rate_limit: { allowed: true,
      primary_window: { limit_window_seconds: 604800, used_percent: 30 }, secondary_window: null } };
    const parsed = parseUsageQuota(usage)!;
    setAccountQuotaFromParsed("pool-a", parsed, undefined, undefined, poolWhamPolicyObservation(usage, parsed));
    const before = getAccountQuota("pool-a")!;
    expect(codexQuotaHasFreshUsage(before, "team", Date.now(), 300_000)).toBe(true);

    setAccountQuotaFromParsed("pool-a", null, undefined, undefined, null, undefined, false, true, null, {
      data: { rate_limit: { allowed: false } },
    });

    const retained = getAccountQuota("pool-a")!;
    expect(retained).not.toHaveProperty("shortWindowAbsent");
    expect(codexQuotaHasFreshUsage(retained, "team", Date.now(), 300_000)).toBe(true);
  });

  test("a short burst keeps the 250 ms idle debounce and writes the latest quota", () => {
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    advance(100);
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 20 });
    advance(249);
    expect(existsSync(join(home, FILE))).toBe(false);
    advance(1);
    expect(snapshot()["pool-a"]?.weeklyPercent).toBe(20);
  });

  test("sustained updates persist the latest quota at each one-second deadline", () => {
    for (let batch = 0; batch < 2; batch++) {
      for (let update = 1; update <= 10; update++) {
        setAccountQuotaFromParsed("pool-a", { weeklyPercent: batch * 10 + update });
        advance(100);
      }
      expect(snapshot()["pool-a"]?.weeklyPercent).toBe((batch + 1) * 10);
    }
  });

  test("clearing one account keeps the pending deadline and excludes its row", () => {
    setAccountQuotaFromParsed("removed", { weeklyPercent: 75 });
    for (let update = 1; update <= 9; update++) {
      setAccountQuotaFromParsed("kept", { weeklyPercent: update });
      advance(100);
    }
    clearAccountQuota("removed");
    advance(100);
    expect(snapshot()).toEqual({ kept: expect.objectContaining({ weeklyPercent: 9 }) });
  });

  test("clearing all accounts cancels the old write and resets the deadline for a new home", () => {
    const oldHome = home;
    for (let update = 0; update < 9; update++) {
      setAccountQuotaFromParsed("old-account", { weeklyPercent: update });
      advance(100);
    }
    clearAccountQuota();
    home = mkdtempSync(join(tmpdir(), "ocx-codex-quota-next-"));
    homes.push(home);
    process.env.OPENCODEX_HOME = home;
    setAccountQuotaFromParsed("new-account", { weeklyPercent: 15 });
    advance(249);
    expect(existsSync(join(home, FILE))).toBe(false);
    expect(existsSync(join(oldHome, FILE))).toBe(false);
    advance(1);
    expect(snapshot()).toEqual({ "new-account": expect.objectContaining({ weeklyPercent: 15 }) });
  });

  test("a failed write remains best-effort and the next update gets a fresh debounce", () => {
    mkdirSync(join(home, FILE));
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    expect(() => advance(250)).not.toThrow();
    rmdirSync(join(home, FILE));
    advance(1_000);
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 20 });
    advance(249);
    expect(existsSync(join(home, FILE))).toBe(false);
    advance(1);
    expect(snapshot()["pool-a"]?.weeklyPercent).toBe(20);
  });
});
