import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { repoPath } from "../helpers/repo-root";
import { join } from "node:path";
import { capturePoolQuotaWriter, readCodexAccountRecord, saveCodexAccountCredential } from "../../src/codex/account-store";
import { applyAccountQuotaFromUpstreamHeaders, clearAccountQuota, flushQuotaObservationsForTests, getAccountQuota, getAccountQuotaHistory, hasCurrentMainShortWindowAbsence, hasCurrentPoolShortWindowAbsence, parseUsageQuota, peekAccountQuotaHistory, poolQuotaRefreshObservedAt, poolWhamPolicyObservation, recentPoolActivationSamples, setAccountQuotaFromParsed, settleQuotaPersistenceForTests } from "../../src/codex/quota";
import type { WhamUsageResponse } from "../../src/codex/quota-types";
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

  const weeklyUsage = { rate_limit: { allowed: true,
    primary_window: { limit_window_seconds: 604800, used_percent: 30 }, secondary_window: null } };
  const wham = (usage: Parameters<typeof parseUsageQuota>[0]) => {
    const parsed = parseUsageQuota(usage);
    setAccountQuotaFromParsed("pool-a", parsed, undefined, undefined, poolWhamPolicyObservation(usage, parsed),
      undefined, false, true, null, { data: usage });
  };
  async function restartOwingTopologyRead(start: number, savedAt?: unknown) {
    saveCodexAccountCredential("pool-a", {
      accessToken: "fixture-access", refreshToken: "fixture-refresh", chatgptAccountId: "fixture-account",
      expiresAt: start + 3600_000,
    });
    wham(weeklyUsage);
    wham({ rate_limit: {} });
    expect(getAccountQuota("pool-a")?.shortWindowAbsent).toBeUndefined();
    advance(250);
    await settleQuotaPersistenceForTests();
    const path = join(home, FILE);
    const file = JSON.parse(readFileSync(path, "utf8"));
    expect(file.poolTopologyUnknownAt["pool-a"]).toBeNumber();
    if (savedAt !== undefined) file.poolTopologyUnknownAt["pool-a"] = savedAt;
    clearAccountQuota();
    writeFileSync(path, JSON.stringify(file));
    const record = readCodexAccountRecord("pool-a");
    const writer = record?.credential && capturePoolQuotaWriter("pool-a", { ...record.credential, generation: record.generation });
    if (!writer) throw new Error("missing writer");
    return {
      header(minutes: string) {
        applyAccountQuotaFromUpstreamHeaders("pool-a", new Headers({
          "x-codex-primary-window-minutes": minutes, "x-codex-primary-used-percent": "31",
        }), undefined, undefined, { poolWriter: writer, poolResponse: true });
        expect(getAccountQuota("pool-a")).toMatchObject({ updatedAt: Date.now() });
      },
      observedAt: () => poolQuotaRefreshObservedAt(getAccountQuota("pool-a")!, record),
    };
  }

  test.each([["weekly", "10080"], ["five-hour", "300"]])("the topology read owed after an empty WHAM survives a restart and a later %s header", async (_window, minutes) => {
    const start = Date.now();
    const account = await restartOwingTopologyRead(start);
    jest.setSystemTime(start + 4 * 60_000);
    account.header(minutes);
    expect(account.observedAt()).toBeLessThan(start + 60_000);
  });

  test("a credits-only WHAM restarts an owed topology read and a full one settles it", async () => {
    const start = Date.now();
    const account = await restartOwingTopologyRead(start);
    jest.setSystemTime(start + 2 * 60_000);
    wham({ rate_limit_reset_credits: { available_count: 1 } } as Parameters<typeof parseUsageQuota>[0]);
    jest.setSystemTime(start + 4 * 60_000);
    account.header("10080");
    expect(account.observedAt()).toBe(start + 2 * 60_000);
    wham(weeklyUsage);
    expect(account.observedAt()).toBe(start + 4 * 60_000);
    advance(250);
    await settleQuotaPersistenceForTests();
    expect(JSON.parse(readFileSync(join(home, FILE), "utf8")).poolTopologyUnknownAt).toBeUndefined();
  });

  test.each([["future", 8.64e15], ["negative", -1], ["text", "soon"], ["null", null]])("an owed topology read with a %s time is due at once", async (_kind, savedAt) => {
    const start = Date.now();
    const account = await restartOwingTopologyRead(start, savedAt);
    jest.setSystemTime(start + 4 * 60_000);
    account.header("10080");
    expect(account.observedAt()).toBe(0);
  });

  test("one account's owed topology read does not reach another account", () => {
    const now = Date.now();
    const quotas = { toString: { weeklyPercent: 30, updatedAt: now }, other: { weeklyPercent: 30, updatedAt: now } };
    clearAccountQuota();
    writeFileSync(join(home, FILE), JSON.stringify({ version: 1, quotas, poolTopologyUnknownAt: { other: now - 60_000 } }));
    const observedAt = (id: string) => poolQuotaRefreshObservedAt(getAccountQuota(id)!, null);
    expect([observedAt("toString"), observedAt("other")]).toEqual([now, now - 60_000]);
  });

  test("history records proven short absence but not an unmeasured short window", () => {
    saveCodexAccountCredential("pool-a", {
      accessToken: "fixture-access", refreshToken: "fixture-refresh", chatgptAccountId: "fixture-account",
      expiresAt: Date.now() + 3600_000,
    });
    const record = readCodexAccountRecord("pool-a");
    const writer = record?.credential && capturePoolQuotaWriter("pool-a", { ...record.credential, generation: record.generation });
    if (!writer) throw new Error("missing writer");
    const week = { limit_window_seconds: 604800, used_percent: 30 };
    const observe = (rate_limit: WhamUsageResponse["rate_limit"]) => {
      const usage = { rate_limit };
      const parsed = parseUsageQuota(usage);
      if (!parsed) throw new Error("fixture did not parse");
      setAccountQuotaFromParsed("pool-a", parsed, undefined, undefined, poolWhamPolicyObservation(usage, parsed),
        { writer, raw: parsed, observedAt: Date.now(), source: "wham" });
    };
    observe({ allowed: true, primary_window: { limit_window_seconds: 18000 }, secondary_window: week });
    observe({ allowed: true, primary_window: week, secondary_window: null });
    expect(peekAccountQuotaHistory("pool-a", record).map(row => row.shortWindowAbsent)).toEqual([undefined, true]);
    expect(JSON.stringify(getAccountQuotaHistory("pool-a"))).not.toContain("shortWindowAbsent");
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

  function legacyHistory() {
    const now = Date.now();
    const samples = Array.from({ length: 200 }, (_, index) => ({
      observedAt: now - 200 + index, source: "wham", credentialGeneration: 1,
      windows: [{ family: "account", window: "weekly", usedPercent: index % 100 }],
    }));
    const accounts = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [
      `pool-${index}`, { identity: crypto.randomUUID(), samples },
    ]));
    return { accounts, samples };
  }

  test.each(["before", "after"])("restart reads the last complete v1 quota snapshot on exit %s rename", phase => {
    const path = join(home, FILE);
    const { accounts, samples } = legacyHistory();
    const quotas = { "pool-0": { weeklyPercent: 10, updatedAt: Date.now() } };
    writeFileSync(path, JSON.stringify({ version: 1, quotas, history: { version: 1, accounts } }));
    const module = pathToFileURL(repoPath("src/codex/quota.ts")).href;
    const child = Bun.spawnSync([process.execPath, "--eval", `
      import { mock } from "bun:test";
      import * as fs from "node:fs";
      const real = { ...fs };
      mock.module("node:fs", () => ({ ...real, renameSync(from, to) {
        if (!String(to).endsWith(${JSON.stringify(FILE)})) return real.renameSync(from, to);
        if (${JSON.stringify(phase)} === "before") process.exit(71);
        real.renameSync(from, to);
        process.exit(72);
      }}));
      const { setAccountQuotaFromParsed, settleQuotaPersistenceForTests } = await import(${JSON.stringify(module)});
      setAccountQuotaFromParsed("pool-0", { weeklyPercent: 80 });
      await Bun.sleep(400);
      await settleQuotaPersistenceForTests();
    `], { env: { ...process.env, OPENCODEX_HOME: home }, timeout: 10_000 });
    expect(child.exitCode).toBe(phase === "before" ? 71 : 72);
    expect(getAccountQuota("pool-0")?.weeklyPercent).toBe(phase === "before" ? 10 : 80);
    expect(JSON.parse(readFileSync(path, "utf8")).history).toEqual({ version: 1, accounts });
    expect(recentPoolActivationSamples("pool-0", accounts["pool-0"].identity)).toEqual(samples.slice(-2));
    expect(recentPoolActivationSamples("pool-0", accounts["pool-1"].identity)).toEqual([]);
  });

  test("large legacy history survives current-only updates, removal and a fresh hydration", async () => {
    const path = join(home, FILE);
    const { accounts, samples } = legacyHistory();
    writeFileSync(path, JSON.stringify({ version: 1, quotas: {}, history: { version: 1, accounts } }));
    let historyOffset: number | undefined;
    for (const weeklyPercent of [10, 100, 7]) {
      setAccountQuotaFromParsed("pool-0", { weeklyPercent });
      advance(250);
      await settleQuotaPersistenceForTests();
      const saved = readFileSync(path, "utf8");
      const file = JSON.parse(saved);
      const offset = saved.indexOf(JSON.stringify(file.history));
      expect(offset).toBeGreaterThan(0);
      historyOffset ??= offset;
      expect(offset).toBe(historyOffset);
      expect(file.version).toBe(1);
      expect(file.quotas["pool-0"].weeklyPercent).toBe(weeklyPercent);
      expect(file.history).toEqual({ version: 1, accounts });
    }
    clearAccountQuota("pool-1");
    advance(250);
    await settleQuotaPersistenceForTests();
    const persisted = readFileSync(path, "utf8");
    const retained = { ...accounts };
    delete retained["pool-1"];
    expect(JSON.parse(persisted).history.accounts).toEqual(retained);
    clearAccountQuota();
    writeFileSync(path, persisted);
    expect(getAccountQuota("pool-0")?.weeklyPercent).toBe(7);
    expect(recentPoolActivationSamples("pool-0", accounts["pool-0"].identity)).toEqual(samples.slice(-2));
    expect(recentPoolActivationSamples("pool-1", accounts["pool-1"].identity)).toEqual([]);
    expect(recentPoolActivationSamples("pool-0", accounts["pool-1"].identity)).toEqual([]);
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
