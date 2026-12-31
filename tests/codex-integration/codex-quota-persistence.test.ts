import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { repoPath } from "../helpers/repo-root";
import { capturePoolQuotaWriter, readCodexAccountRecord, saveCodexAccountCredential } from "../../src/codex/account-store";
import { applyAccountQuotaFromUpstreamHeaders, clearAccountQuota, flushQuotaObservationsForTests, getAccountQuota, getAccountQuotaHistory, hasCurrentMainShortWindowAbsence, hasCurrentPoolShortWindowAbsence, parseUsageQuota, peekAccountQuotaHistory, poolQuotaRefreshObservedAt, poolWhamPolicyObservation, recentPoolActivationSamples, setAccountQuotaFromParsed, settleQuotaPersistenceForTests } from "../../src/codex/quota";
import type { WhamUsageResponse } from "../../src/codex/quota-types";
import { codexQuotaHasFreshUsage } from "../../src/codex/quota-observation-freshness";
import { drainQuotaPersistence } from "../../src/codex/quota-persistence";
import { atomicWriteFileAsync } from "../../src/config";
import { setWindowsHardeningForTests } from "../../src/config/atomic-write";
import { flushConfigDirHardeningForTests, withConfigDirHardeningSettled } from "../../src/config/paths";
import { pendingBackgroundWork } from "../../src/lib/background-work";
import { configPathOwnership } from "../../src/lib/config-ownership";
import { readWindowsReplaceRetryCounters } from "../../src/lib/windows-atomic-replace";
import { hardenSecretDirAsync, resetHardenedStateForTests, setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests, setPlatformForTests, type IcaclsResult } from "../../src/lib/windows-secret-acl";
import { setSyntheticWindowsPrincipalForTests } from "../../src/lib/windows-user-principal";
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
  await settleWithTimers();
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

/** Settle a write that itself waits on timers, which are fake here. */
async function settleWithTimers(stepMs = 25, work: Promise<unknown>[] = []) {
  let settled = false;
  void Promise.all([...work, settleQuotaPersistenceForTests()]).then(() => { settled = true; });
  for (let i = 0; i < 500 && !settled; i++) {
    for (let k = 0; k < 100; k++) await Promise.resolve();
    if (!settled) advance(stepMs);
  }
  expect(settled).toBe(true);
}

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

  test("a short burst keeps the 250 ms idle debounce and writes the latest quota", async () => {
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    advance(100);
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 20 });
    advance(249);
    expect(existsSync(join(home, FILE))).toBe(false);
    advance(1);
    await settleQuotaPersistenceForTests();
    expect(snapshot()["pool-a"]?.weeklyPercent).toBe(20);
  });

  test("sustained updates persist the latest quota at each one-second deadline", async () => {
    for (let batch = 0; batch < 2; batch++) {
      for (let update = 1; update <= 10; update++) {
        setAccountQuotaFromParsed("pool-a", { weeklyPercent: batch * 10 + update });
        advance(100);
      }
      await settleQuotaPersistenceForTests();
      expect(snapshot()["pool-a"]?.weeklyPercent).toBe((batch + 1) * 10);
    }
  });

  test("clearing one account keeps the pending deadline and excludes its row", async () => {
    setAccountQuotaFromParsed("removed", { weeklyPercent: 75 });
    for (let update = 1; update <= 9; update++) {
      setAccountQuotaFromParsed("kept", { weeklyPercent: update });
      advance(100);
    }
    clearAccountQuota("removed");
    advance(100);
    await settleQuotaPersistenceForTests();
    expect(snapshot()).toEqual({ kept: expect.objectContaining({ weeklyPercent: 9 }) });
  });

  test("clearing all accounts cancels the old write and resets the deadline for a new home", async () => {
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
    await settleQuotaPersistenceForTests();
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

  test("a failed write remains best-effort and the next update gets a fresh debounce", async () => {
    mkdirSync(join(home, FILE));
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
    expect(() => advance(250)).not.toThrow();
    await settleWithTimers(); // Windows retries the refused rename on a timer
    rmdirSync(join(home, FILE));
    advance(1_000);
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 20 });
    advance(249);
    expect(existsSync(join(home, FILE))).toBe(false);
    advance(1);
    await settleQuotaPersistenceForTests();
    expect(snapshot()["pool-a"]?.weeklyPercent).toBe(20);
  });
});

/** The write runs icacls three times. These stand-ins decide how long each run takes. */
describe("Codex quota snapshot writes on Windows", () => {
  const ok: IcaclsResult = { success: true, exitCode: 0, timedOut: false, stdout: "" };
  let onThread: string[];
  let running: string[];
  let clashes: string[];
  let writes: Set<string>;
  const isQuotaTemp = (path: string) => path.includes(`${sep}${FILE}.ocx.`);
  const observe = (weeklyPercent: number) => { setAccountQuotaFromParsed("pool-a", { weeklyPercent }); advance(250); };
  const saved = () => snapshot()["pool-a"]?.weeklyPercent;
  /** Let promises run without moving the fake clock. */
  async function until(reached: () => boolean) {
    for (let i = 0; i < 2_000 && !reached(); i++) await Promise.resolve();
    expect(reached()).toBe(true);
  }
  const noteClash = (path: string) => clashes.push(...running
    .filter(other => other === path || path.startsWith(other + sep) || other.startsWith(path + sep))
    .map(other => `${path} during ${other}`));
  function asyncIcacls(work: (path: string, timeoutMs: number) => Promise<IcaclsResult>) {
    setAsyncIcaclsRunnerForTests(async (args, timeoutMs) => {
      const path = args[0]!;
      if (isQuotaTemp(path)) writes.add(path);
      noteClash(path);
      running.push(path);
      try { return await work(path, timeoutMs); } finally { running.splice(running.indexOf(path), 1); }
    });
  }

  beforeEach(() => {
    onThread = []; running = []; clashes = []; writes = new Set();
    setPlatformForTests("win32");
    setWindowsHardeningForTests(true);
    setSyntheticWindowsPrincipalForTests("*S-1-5-21-1-2-3-1001");
    resetHardenedStateForTests();
    setIcaclsRunnerForTests(args => { onThread.push(args[0]!); noteClash(args[0]!); return ok; });
    asyncIcacls(async () => ok);
  });
  afterEach(() => {
    setPlatformForTests(null);
    setWindowsHardeningForTests(null);
    setSyntheticWindowsPrincipalForTests(null);
    resetHardenedStateForTests();
  });

  test("a save waits for the one before it and the file ends with the newest figures", async () => {
    const first = Promise.withResolvers<void>();
    asyncIcacls(async () => { await first.promise; return ok; });
    observe(10);
    await until(() => writes.size === 1);
    observe(20);
    observe(30);
    for (let i = 0; i < 200; i++) await Promise.resolve();
    expect({ started: writes.size, file: existsSync(join(home, FILE)) }).toEqual({ started: 1, file: false });
    // Whoever removes the folder has to be able to wait for the save.
    expect(pendingBackgroundWork()).toContain("codex-quota-cache-save");
    first.resolve();
    await settleQuotaPersistenceForTests();
    // Two saves were waiting; the newest covers both.
    expect({ started: writes.size, saved: saved() }).toEqual({ started: 2, saved: 30 });
  });

  // A folder in the file's place makes Windows refuse the rename; the writer tries again 25 ms later.
  test.skipIf(process.platform !== "win32")("a save whose rename Windows refused still lands before the newer one", async () => {
    const target = join(home, FILE);
    const refused = () => readWindowsReplaceRetryCounters()["config:EPERM"]?.retried ?? 0;
    const before = refused();
    const older = Promise.withResolvers<void>();
    asyncIcacls(async () => { await older.promise; return ok; });
    mkdirSync(target);
    observe(10);
    await until(() => writes.size === 1);
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 20 });
    advance(240);
    older.resolve();
    await until(() => refused() > before);
    rmdirSync(target);
    // The newer save is due after 10 ms, the older one tries again after 25 ms.
    for (const ms of [10, 15]) {
      advance(ms);
      for (let k = 0; k < 2_000; k++) await Promise.resolve();
    }
    await settleWithTimers();
    expect({ refused: refused() - before, saved: saved() }).toEqual({ refused: 1, saved: 20 });
  });

  test("an icacls that hangs for 5 s is not waited for on the event loop, and saving goes on", async () => {
    const child = Promise.withResolvers<void>();
    let hung = false;
    asyncIcacls(async path => {
      if (isQuotaTemp(path) && !hung) { hung = true; await child.promise; }
      return ok;
    });
    observe(10);
    await until(() => hung);
    advance(5_000);
    for (let i = 0; i < 200; i++) await Promise.resolve();
    expect(existsSync(join(home, FILE))).toBe(false);
    child.resolve();
    await settleQuotaPersistenceForTests();
    expect(saved()).toBe(10);
    observe(20);
    await settleQuotaPersistenceForTests();
    expect(saved()).toBe(20);
    expect(onThread.filter(isQuotaTemp)).toEqual([]);
  });

  test("an icacls that outlives its whole time limit costs that save only", async () => {
    const child = Promise.withResolvers<void>();
    asyncIcacls(async path => { if (isQuotaTemp(path)) await child.promise; return ok; });
    observe(10);
    await until(() => writes.size === 1);
    await settleWithTimers(1_000);
    expect(existsSync(join(home, FILE))).toBe(false);
    child.resolve();
    asyncIcacls(async () => ok);
    observe(20);
    await settleQuotaPersistenceForTests();
    expect(saved()).toBe(20);
  });

  test.each(["save first", "folder first"])("permission work on the folder and its other files stays apart (%s)", async order => {
    // Long enough for the other work to start meanwhile.
    asyncIcacls(async () => { for (let i = 0; i < 300; i++) await Promise.resolve(); return ok; });
    const neighbour = join(home, "neighbour.json"), blocking = join(home, "blocking.json");
    let ranDuring: string[] | undefined;
    const others = () => [
      hardenSecretDirAsync(home, { required: true }),
      atomicWriteFileAsync(neighbour, "neighbour"),
      // What providers/account-quota-disk.ts does: a write on the thread, only while no icacls runs.
      withConfigDirHardeningSettled(home, () => { ranDuring = [...running]; writeFileSync(blocking, "blocking"); }),
    ];
    const work: Promise<unknown>[] = [];
    if (order === "folder first") work.push(...others());
    observe(10);
    if (order === "save first") { await until(() => writes.size === 1); work.push(...others()); }
    await settleWithTimers(5, work);
    expect({ clashes, ranDuring }).toEqual({ clashes: [], ranDuring: [] });
    expect({ saved: saved(), neighbour: readFileSync(neighbour, "utf8"), blocking: readFileSync(blocking, "utf8") })
      .toEqual({ saved: 10, neighbour: "neighbour", blocking: "blocking" });
    expect(readdirSync(home).filter(name => name.endsWith(".tmp"))).toEqual([]);
  });

  test("a full clear during a save does not bring the old figures back", async () => {
    const child = Promise.withResolvers<void>();
    asyncIcacls(async () => { await child.promise; return ok; });
    observe(10);
    await until(() => writes.size === 1);
    clearAccountQuota();
    child.resolve();
    // A reader between publishing and a later removal would load the old rows again, so look after every microtask.
    let published = false;
    for (let tick = 0; tick < 2_000; tick += 1) {
      await Promise.resolve();
      published ||= existsSync(join(home, FILE));
    }
    await settleQuotaPersistenceForTests();
    expect(published).toBe(false);
    expect(readdirSync(home).filter(name => name.endsWith(".tmp"))).toEqual([]);
    expect(existsSync(join(home, FILE))).toBe(false);
    expect(getAccountQuota("pool-a")).toBeNull();
  });

  test("clearing one account during a save drops that save and the next one leaves the account out", async () => {
    const child = Promise.withResolvers<void>();
    asyncIcacls(async () => { await child.promise; return ok; });
    setAccountQuotaFromParsed("pool-b", { weeklyPercent: 20 });
    observe(10);
    await until(() => writes.size === 1);
    clearAccountQuota("pool-a");
    const drained = drainQuotaPersistence(home);
    child.resolve();
    let restored = false;
    for (let tick = 0; tick < 2_000; tick++) {
      await Promise.resolve();
      restored ||= existsSync(join(home, FILE)) && !!snapshot()["pool-a"];
    }
    expect(restored).toBe(false);
    await drained;
    expect(Object.keys(snapshot())).toEqual(["pool-b"]);
    const savedWrites = writes.size;
    advance(250);
    await settleQuotaPersistenceForTests();
    expect(Object.keys(snapshot())).toEqual(["pool-b"]);

    expect(writes.size).toBe(savedWrites);
    const held = Promise.withResolvers<void>();
    asyncIcacls(async () => { await held.promise; return ok; });
    setAccountQuotaFromParsed("pool-b", { weeklyPercent: 42 });
    observe(15);
    await until(() => writes.size > savedWrites);
    const other = mkdtempSync(join(tmpdir(), "ocx-quota-remap-"));
    homes.push(other);
    process.env.OPENCODEX_HOME = other;
    setAccountQuotaFromParsed("pool-b", { weeklyPercent: 75 });
    setAccountQuotaFromParsed("only-b", { weeklyPercent: 90 });
    clearAccountQuota("pool-a");
    held.resolve();
    await drainQuotaPersistence(home);
    expect(snapshot()).toEqual({ "pool-b": expect.objectContaining({ weeklyPercent: 42 }) });
    advance(250);
    await settleQuotaPersistenceForTests();
    const current = JSON.parse(readFileSync(join(other, FILE), "utf8"));
    expect(current.quotas).toEqual({
      "pool-b": expect.objectContaining({ weeklyPercent: 75 }),
      "only-b": expect.objectContaining({ weeklyPercent: 90 }),
    });
    expect(snapshot()).toEqual({ "pool-b": expect.objectContaining({ weeklyPercent: 42 }) });
  });

  test("uninstall still knows the file", async () => {
    observe(10);
    await settleQuotaPersistenceForTests();
    expect(configPathOwnership(home, join(home, FILE))).toBe("listed");
  });
});
