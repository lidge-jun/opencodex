import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { bindCodexPoolRoutingConfigForTests, bindStoredCodexPoolRoutingForTests } from "../helpers/codex-pool-routing";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as z from "zod/v4";
import {
  codexQuotaAutoRefreshStatus,
  dueCodexQuotaAutoRefreshWindows,
  resetCodexQuotaAutoRefreshForTests,
  runCodexQuotaAutoRefresh,
  type CodexQuotaAutoRefreshWindows,
} from "../../src/codex/quota-auto-refresh";
import { preparePoolStart } from "../../src/codex/quota-idle-activation";
import { CodexWarmupError, warmCodexAccount } from "../../src/codex/warmup";
import { recordIdleQuotaStart, withConfigMutationLockSync } from "../../src/config/mutation-lock";
import {
  clearAccountQuota,
  getAccountQuota,
  getAccountQuotaHistory,
  setAccountQuotaFromParsed,
  type StoredAccountQuota,
} from "../../src/codex/quota";
import { handleManagementAPI, type ManagementApiDeps } from "../../src/server/management-api";
import {
  armClaudeCodeBaseline, loadConfig, readConfigDiagnostics, saveConfigPreservingClaudeCode,
  setPersistedConfigMutationBeforeCommitForTests, validateConfigCandidate,
} from "../../src/config";
import type { OcxConfig } from "../../src/types";
import { startupHealthFixture } from "../helpers/startup-health";
import * as accounts from "../../src/codex/account-store";
import { capturePoolQuotaWriter, readCodexAccountRecord, saveCodexAccountCredential, saveCodexAccountCredentialIfGeneration } from "../../src/codex/account-store";
import { clearAccountNeedsReauth, isAccountNeedsReauth } from "../../src/codex/account-runtime-state";
import { drainAndRemoveFixtureRoots } from "../helpers/fixture-teardown";

const NOW = 1_800_000_000_000;
const RESET_SECONDS = NOW / 1000;
let testHome = "";
let previousHome: string | undefined;
let previousFetch: typeof fetch;

function writePoolCredential(accessToken = "activation-fixture") {
  saveCodexAccountCredential("pool-a", {
    accessToken, refreshToken: "activation-refresh-fixture",
    expiresAt: NOW + 86_400_000, chatgptAccountId: "activation-workspace-fixture",
  });
}

function completedWithQuota(resetAt: number) {
  return new Response('data: {"type":"response.completed"}\n\n', { headers: {
    "content-type": "text/event-stream",
    "x-codex-primary-used-percent": "0",
    "x-codex-primary-window-minutes": "300",
    "x-codex-primary-reset-at": String(resetAt),
  } });
}

function config(): OcxConfig {
  return {
    defaultProvider: "openai",
    providers: {
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
        codexAccountMode: "pool",
      },
    },
    codexAccounts: [{ id: "pool-a", email: "p***a@example.test", plan: "team", isMain: false }],
    codexQuotaAutoRefresh: { "pool-a": { fiveHour: true, weekly: true } },
  };
}

function quota(overrides: Partial<StoredAccountQuota> = {}): StoredAccountQuota {
  return {
    shortWindowSeconds: 5 * 60 * 60,
    shortResetAt: RESET_SECONDS,
    weeklyResetAt: RESET_SECONDS,
    updatedAt: NOW,
    ...overrides,
  };
}

function recordMarkers(
  cfg: OcxConfig,
  accountId: string,
  completed: CodexQuotaAutoRefreshWindows,
): boolean {
  cfg.codexQuotaAutoRefresh = {
    ...cfg.codexQuotaAutoRefresh,
    [accountId]: {
      ...cfg.codexQuotaAutoRefresh?.[accountId],
      ...(completed.fiveHour !== undefined ? { lastFiveHourResetAt: completed.fiveHour } : {}),
      ...(completed.weekly !== undefined ? { lastWeeklyResetAt: completed.weekly } : {}),
    },
  };
  return true;
}

const routeDeps: ManagementApiDeps = {
  saveConfigPreservingClaudeCode: () => {},
  getCachedStartupHealth: async () => startupHealthFixture(),
};

function putSettings(cfg: OcxConfig, value: unknown): Promise<Response | null> {
  const request = new Request("http://127.0.0.1:10100/api/settings", {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      host: "127.0.0.1:10100",
      origin: "http://127.0.0.1:10100",
    },
    body: JSON.stringify(value),
  });
  return handleManagementAPI(request, new URL(request.url), cfg, routeDeps);
}

beforeEach(() => {
  previousFetch = globalThis.fetch;
  previousHome = process.env.OPENCODEX_HOME;
  testHome = mkdtempSync(join(tmpdir(), "ocx-quota-auto-refresh-"));
  process.env.OPENCODEX_HOME = testHome;
  bindStoredCodexPoolRoutingForTests();
  clearAccountQuota();
  resetCodexQuotaAutoRefreshForTests();
});

afterEach(async () => {
  globalThis.fetch = previousFetch;
  clearAccountNeedsReauth("pool-a");
  clearAccountQuota();
  resetCodexQuotaAutoRefreshForTests();
  // Windows may still hold credential-hardening handles after a quota assertion. Drain their
  // owners before removal; synchronous EBUSY retries alone cannot deliver an async child reap.
  await drainAndRemoveFixtureRoots({
    roots: testHome ? [{ path: testHome }] : [],
    restoreEnvironment: () => {
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
    },
  });
});

describe("Codex quota window auto refresh", () => {
  function idleFixture(flags: {weekly?: boolean; fiveHour?: boolean} = { weekly: true }) {
    const cfg = config();
    const now = Date.now() - 1000;
    const week = 7 * 86_400_000;
    const first = now - 6 * 60_000;
    const retained = now + 16 * 3600_000;
    cfg.codexQuotaAutoRefresh = { "pool-a": { ...flags, nextWeeklyResetAt: retained, lastWeeklyResetAt: now - 4 * 86_400_000 } };
    writeFileSync(join(testHome, "config.json"), JSON.stringify(cfg));
    writePoolCredential();
    const record = readCodexAccountRecord("pool-a")!;
    const writer = capturePoolQuotaWriter("pool-a", { ...record.credential!, generation: record.generation })!;
    function publish(at: number, raw: Omit<StoredAccountQuota, "updatedAt">, source: "wham" | "response-header" = "wham") {
      setAccountQuotaFromParsed("pool-a", raw, undefined, undefined, raw, { writer, observedAt: at, source, raw });
    }
    const zero = (at: number) => ({ weeklyPercent: 0, weeklyResetAt: at + week });
    const calls = { warm: 0, refresh: 0 };
    const deps = {
      warmAccount: async () => { calls.warm++; },
      refreshQuota: async () => { calls.refresh++; },
    };
    return { cfg, now, week, first, retained, publish, zero, calls, deps };
  }

  test.each(["absent", "empty", "flags omitted", "disabled"])(
    "no opt-in (%s) skips discovery, sliding clocks and due windows across restart",
    async mode => {
      const { cfg, now, first, publish, zero, calls, deps } = idleFixture({});
      let requests = 0;
      globalThis.fetch = Object.assign(async () => {
        requests++;
        return new Response("", { status: 403 });
      }, { preconnect: previousFetch.preconnect });
      const flags = mode === "disabled" ? { fiveHour: false, weekly: false } : {};
      if (mode === "absent") delete cfg.codexQuotaAutoRefresh;
      else if (mode === "empty") cfg.codexQuotaAutoRefresh = {};
      else cfg.codexQuotaAutoRefresh = { "pool-a": flags, __main__: flags };
      const path = join(testHome, "config.json");
      writeFileSync(path, JSON.stringify(cfg));
      await runCodexQuotaAutoRefresh(loadConfig(), first, deps); // No metadata.

      for (const at of [first, now]) {
        publish(at, { ...zero(at), shortPercent: 0, shortWindowSeconds: 18_000, shortResetAt: at + 18_000_000 });
      }
      await runCodexQuotaAutoRefresh(loadConfig(), now, deps);
      expect(loadConfig().codexQuotaActivationHolds).toBeUndefined();

      // Old scheduling state, including an expired hold, cannot re-enable either account.
      for (const row of Object.values(cfg.codexQuotaAutoRefresh ?? {})) {
        row.nextWeeklyResetAt = row.nextFiveHourResetAt = now;
      }
      cfg.codexQuotaActivationHolds = { "pool-a": { weekly: now, fiveHour: now } };
      writeFileSync(path, JSON.stringify(cfg));
      resetCodexQuotaAutoRefreshForTests();
      await runCodexQuotaAutoRefresh(loadConfig(), now, { ...deps, getQuota: () => quota({
        shortResetAt: now, weeklyResetAt: now, updatedAt: now,
      }) });
      expect(calls).toEqual({ warm: 0, refresh: 0 });
      expect(requests).toBe(0);
      expect(loadConfig().codexQuotaAutoRefresh).toEqual(cfg.codexQuotaAutoRefresh);
    },
  );

  test("sliding unused weekly quota starts once before the stale deadline without a new probe", async () => {
    const {cfg, now, week, first, retained, publish, zero, calls, deps} = idleFixture();
    publish(first, zero(first));
    await runCodexQuotaAutoRefresh(cfg, first, deps);
    expect(calls).toEqual({ warm: 0, refresh: 0 });
    publish(now, zero(now));
    await runCodexQuotaAutoRefresh(cfg, now, deps);
    expect(calls).toEqual({ warm: 1, refresh: 0 });
    const after = loadConfig();
    expect(after.codexQuotaAutoRefresh?.["pool-a"]?.nextWeeklyResetAt).toBe(now + week);
    resetCodexQuotaAutoRefreshForTests();
    await runCodexQuotaAutoRefresh(after, now + 60_000, deps);
    await runCodexQuotaAutoRefresh(after, retained, deps);
    expect(calls).toEqual({ warm: 1, refresh: 0 });
    await runCodexQuotaAutoRefresh(after, now + week, deps);
    expect(calls.warm).toBe(2);
  });

  /** A due five-hour start: refused at minute 2, then successful at minute 8 without quota headers. */
  async function headerlessStart() {
    const { cfg, now, publish, deps } = idleFixture({ fiveHour: true });
    const row = cfg.codexQuotaAutoRefresh!["pool-a"]!;
    row.nextFiveHourResetAt = now + 60_000;
    row.lastFiveHourResetAt = now - 86_400_000;
    writeFileSync(join(testHome, "config.json"), JSON.stringify(cfg));
    const live = loadConfig();
    const starts: number[] = [];
    let attempts = 0;
    let during: (() => void) | undefined;
    const at = (minute: number) => { setSystemTime(new Date(now + minute * 60_000)); return now + minute * 60_000; };
    const read = (minute: number) => {
      const time = at(minute);
      publish(time, { shortPercent: 0, shortWindowSeconds: 18_000, shortResetAt: time + 18_000_000 });
    };
    const sweep = async (minute: number, reading: boolean) => {
      if (reading) read(minute);
      at(minute);
      await runCodexQuotaAutoRefresh(live, undefined, { ...deps, warmAccount: async () => {
        if (++attempts === 1) throw new CodexWarmupError("http_status", "refused");
        during?.();
        during = undefined;
        starts.push(minute);
      } });
    };
    for (const minute of [2, 4, 6]) await sweep(minute, true);
    return { starts, at, read, sweep, during: (run: () => void) => { during = run; } };
  }

  test("readings from before a completed scheduled start cannot start the same window again", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { starts, sweep } = await headerlessStart();
      await sweep(8, true);
      for (const minute of [10, 12]) await sweep(minute, false);
      expect(starts).toEqual([8]);
      // Two later readings that still slide show that the window did not start.
      for (const minute of [14, 16]) await sweep(minute, true);
      expect(starts).toEqual([8, 16]);
    } finally { warn.mockRestore(); setSystemTime(); }
  });

  test("readings taken while the successful request is prepared cannot start the window again", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { starts, read, sweep, during } = await headerlessStart();
      during(() => { read(8.05); read(9.1); });
      await sweep(8, false);
      await sweep(10, false);
      expect(starts).toEqual([8]);
    } finally { warn.mockRestore(); setSystemTime(); }
  });

  test("a clock set back after a start still lets new readings start an idle window", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { starts, sweep } = await headerlessStart();
      await sweep(8, false);
      expect(starts).toEqual([8]);
      for (const minute of [6.1, 7.5]) await sweep(minute, true);
      expect(starts).toEqual([8, 7.5]);
    } finally { warn.mockRestore(); setSystemTime(); }
  });

  test.each([1, 2, 3, 4, 5, 6, 7])("failed account read %i after a start and a clock set back cannot start the window again", async position => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const original = accounts.readCodexAccountRecord;
    let reads = 0;
    let probe: ReturnType<typeof spyOn> | undefined;
    try {
      const { starts, sweep, at, during } = await headerlessStart();
      during(() => {
        at(3);
        probe = spyOn(accounts, "readCodexAccountRecord").mockImplementation(id => ++reads === position ? null : original(id));
      });
      await sweep(8, false);
      expect(reads).toBeGreaterThanOrEqual(position);
      probe?.mockRestore();
      await sweep(7, false);
      expect(starts).toEqual([8]);
    } finally { probe?.mockRestore(); warn.mockRestore(); setSystemTime(); }
  });

  test("traffic after a sliding clock replaces the obsolete deadline without another warmup", async () => {
    const {cfg, now, week, first, retained, publish, zero, calls, deps} = idleFixture();
    publish(first - 60_000, zero(first - 60_000));
    publish(first, zero(first));
    const active = now + week - 25_000;
    publish(now - 25_000, {weeklyPercent: 0, weeklyResetAt: active}, "response-header");
    publish(now, {weeklyPercent: 1, weeklyResetAt: active}, "response-header");
    await runCodexQuotaAutoRefresh(cfg, now, deps);
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]?.nextWeeklyResetAt).toBe(active);
    resetCodexQuotaAutoRefreshForTests();
    await runCodexQuotaAutoRefresh(loadConfig(), retained, deps);
    expect(calls).toEqual({ warm: 0, refresh: 0 });
  });

  test("a current pool absence suppresses only the retained short deadline", async () => {
    const { cfg, now, week, publish } = idleFixture({ weekly: true, fiveHour: true });
    const row = cfg.codexQuotaAutoRefresh!["pool-a"]!;
    row.nextFiveHourResetAt = now - 2_000;
    row.nextWeeklyResetAt = now - 1_000;
    publish(now, { weeklyPercent: 1, weeklyResetAt: now + week, shortWindowAbsent: true });
    const quota = getAccountQuota("pool-a")!;
    expect(quota.shortWindowAbsent).toBe(true);
    const due = (sample: StoredAccountQuota) => dueCodexQuotaAutoRefreshWindows(cfg, "pool-a", sample, now);
    expect(due(quota)).toEqual({ weekly: now - 1_000 });
    // Copying a display flag does not copy evidence of the account that reported it.
    expect(due({ ...quota })?.fiveHour).toBe(now - 2_000);
    const record = readCodexAccountRecord("pool-a")!;
    expect(saveCodexAccountCredentialIfGeneration("pool-a", record.generation, {
      ...record.credential!, chatgptAccountId: "other-owner",
    })).toBe(true);
    expect(due(quota)?.fiveHour).toBe(now - 2_000);
  });

  test("a fixed zero-percent clock does not establish idle quota", async () => {
    const {cfg, now, first, publish, zero, calls, deps} = idleFixture();
    publish(first, zero(first));
    publish(now, zero(first));
    await runCodexQuotaAutoRefresh(cfg, now, deps);
    expect(calls).toEqual({ warm: 0, refresh: 0 });
  });

  test("active header with a matching passive sample corrects an old reservation", async () => {
    const { cfg, now, week, retained, publish, calls, deps } = idleFixture();
    const row = { weeklyPercent: 1, weeklyResetAt: now + week - 60_000 };
    publish(now - 50_000, row, "response-header");
    publish(now, row);
    await runCodexQuotaAutoRefresh(cfg, now, deps);
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]?.nextWeeklyResetAt).toBe(row.weeklyResetAt);
    await runCodexQuotaAutoRefresh(cfg, retained, deps);
    expect(calls.warm).toBe(0);
  });

  test("an idle five-hour window and a due weekly window coalesce, including across a restart", async () => {
    const { cfg, now, first, retained, publish, calls, deps } = idleFixture({ weekly: true, fiveHour: true });
    const short = (at: number) => ({
      shortPercent: 0, shortWindowSeconds: 18_000, shortResetAt: at + 18_000_000,
      weeklyResetAt: now, weeklyPercent: 1,
    });
    publish(first, short(first));
    publish(now, short(now));
    await runCodexQuotaAutoRefresh(cfg, now, deps);
    expect(calls).toEqual({ warm: 1, refresh: 0 });
    const after = loadConfig();
    expect(after.codexQuotaAutoRefresh?.["pool-a"]).toMatchObject({
      lastFiveHourResetAt: now, lastWeeklyResetAt: now, nextFiveHourResetAt: now + 18_000_000,
    });
    resetCodexQuotaAutoRefreshForTests();
    await runCodexQuotaAutoRefresh(after, Math.min(retained, now + 60_000), deps);
    expect(calls.warm).toBe(1);
  });

  test("fresh success headers rearm the idle window at the server's clock", async () => {
    const { cfg, now, week, first, publish, zero, deps } = idleFixture();
    const reset = now + week + 850;
    publish(first, zero(first));
    publish(now, zero(now));
    await runCodexQuotaAutoRefresh(cfg, now, {
      ...deps, warmAccount: async () => publish(now + 1, { weeklyPercent: 1, weeklyResetAt: reset }, "response-header"),
    });
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]?.nextWeeklyResetAt).toBe(reset);
  });

  test("a due sibling cannot forget the response deadline of a pending weekly receipt", async () => {
    const { cfg, now, first, week, publish, zero, calls, deps } = idleFixture({ weekly: true, fiveHour: true });
    const due = now + 60_000;
    const confirmed = now + week - 90_000;
    const both = (at: number) => ({ ...zero(at), shortPercent: 20, shortWindowSeconds: 18_000, shortResetAt: due });
    for (const at of [first, now]) publish(at, both(at));
    await runCodexQuotaAutoRefresh(cfg, now, { ...deps, warmAccount: async () => {
      calls.warm++;
      publish(now + 1, { ...both(now), weeklyPercent: 1, weeklyResetAt: confirmed }, "response-header");
    }, persistCompleted: () => false });
    let writes = 0;
    await runCodexQuotaAutoRefresh(cfg, due, { ...deps, persistCompleted: () => { writes++; return false; } });
    expect(calls.warm).toBe(2);
    expect(writes).toBe(2);
    await runCodexQuotaAutoRefresh(cfg, due + 60_000, deps);
    expect(calls.warm).toBe(2);
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]).toMatchObject({
      lastWeeklyResetAt: now, lastFiveHourResetAt: due, nextWeeklyResetAt: confirmed,
    });
  });

  test("a confirmed refusal retries a busy schedule edit without another request", async () => {
    const { cfg, first, now, retained, week, publish, zero, calls, deps } = idleFixture();
    for (const at of [first, now]) publish(at, zero(at));
    try {
      await runCodexQuotaAutoRefresh(cfg, now, { ...deps, warmAccount: async () => {
        calls.warm++;
        setPersistedConfigMutationBeforeCommitForTests(() => { throw new Error("fixture busy"); });
        throw new CodexWarmupError("http_status", "fixture", { status: 429 });
      } });
    } finally { setPersistedConfigMutationBeforeCommitForTests(null); }
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]?.nextWeeklyResetAt).toBe(now + week);
    await runCodexQuotaAutoRefresh(cfg, now + 60_000, deps);
    expect(calls.warm).toBe(1);
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]?.nextWeeklyResetAt).toBe(retained);
    expect(cfg.codexQuotaActivationHolds?.["pool-a"]?.weekly).toBe(retained);
  });

  test("an unreadable owner cannot replace a future reservation with an old cache", async () => {
    const { cfg, first, now, retained, week, publish, zero, calls, deps } = idleFixture();
    for (const at of [first, now]) publish(at, zero(at));
    await runCodexQuotaAutoRefresh(cfg, now, { ...deps, warmAccount: async () => { throw new Error("unknown"); } });
    resetCodexQuotaAutoRefreshForTests();
    const disk = loadConfig();
    delete disk.codexQuotaActivationHolds;
    writeFileSync(join(testHome, "config.json"), JSON.stringify(disk));
    const probe = spyOn(accounts, "readCodexAccountRecord").mockReturnValue(null);
    try {
      await runCodexQuotaAutoRefresh(disk, retained, { ...deps, getQuota: () => ({
        weeklyPercent: 0, weeklyResetAt: retained, updatedAt: retained,
      }) });
    } finally { probe.mockRestore(); }
    expect(calls.warm).toBe(0);
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]?.nextWeeklyResetAt).toBe(now + week);
  });

  test("an earlier due value cannot cross a live reservation when the schedule update was busy", () => {
    const { cfg, now, retained, week } = idleFixture();
    const owner = readCodexAccountRecord("pool-a")!.quotaHistoryIdentity!;
    const weekly = now + week;
    expect(preparePoolStart(cfg, "pool-a", null, { weekly }, now, () => true, owner)?.early.weekly).toBe(weekly);
    delete cfg.codexQuotaActivationHolds;
    writeFileSync(join(testHome, "config.json"), JSON.stringify(cfg));
    const retry = preparePoolStart(cfg, "pool-a", { weekly: retained }, {}, retained, () => true, owner);
    expect(retry?.accepted.weekly).toBeUndefined();
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]?.nextWeeklyResetAt).toBe(weekly);
  });

  test("a missed idle reservation cannot block a sibling at its real deadline", async () => {
    const { cfg, now, first, publish, zero, calls, deps } = idleFixture({ weekly: true, fiveHour: true });
    const row = (at: number) => ({ ...zero(at), shortPercent: 20, shortWindowSeconds: 18_000, shortResetAt: now + 60_000 });
    publish(first, row(first));
    publish(now, row(now));
    await runCodexQuotaAutoRefresh(cfg, now, { ...deps, warmAccount: async () => { throw new Error("fixture"); } });
    expect(loadConfig().codexQuotaActivationHolds?.["pool-a"]?.weekly).toBe(zero(now).weeklyResetAt);
    await runCodexQuotaAutoRefresh(cfg, now + 60_000, deps);
    expect(calls.warm).toBe(1);
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]?.lastFiveHourResetAt).toBe(now + 60_000);
  });

  test("ordinary use during preparation cancels only the idle start", async () => {
    const { cfg, now, week, first, publish, zero, calls, deps } = idleFixture({ weekly: true, fiveHour: true });
    const row = (at: number) => ({ ...zero(at), shortPercent: 15, shortWindowSeconds: 18_000, shortResetAt: now });
    publish(first, row(first));
    publish(now, row(now));
    let reads = 0;
    await runCodexQuotaAutoRefresh(cfg, now, { ...deps, clock: () => {
      if (++reads === 3) publish(now + 1, { ...row(now), weeklyPercent: 1, weeklyResetAt: now + week }, "response-header");
      return now + (reads >= 3 ? 1 : 0);
    } });
    expect(calls.warm).toBe(1);
    const saved = loadConfig().codexQuotaAutoRefresh?.["pool-a"];
    expect(saved?.lastFiveHourResetAt).toBe(now);
    expect(loadConfig().codexQuotaActivationHolds?.["pool-a"]?.weekly).toBeUndefined();
    expect(saved?.lastWeeklyResetAt).toBe(now - 4 * 86_400_000);
  });

  test("an unpersistable or revoked idle start sends nothing", async () => {
    const { cfg, now, first, publish, zero, calls, deps } = idleFixture();
    publish(first, zero(first));
    publish(now, zero(now));
    const disk = structuredClone(cfg);
    disk.codexQuotaAutoRefresh!["pool-a"]!.weekly = false;
    writeFileSync(join(testHome, "config.json"), JSON.stringify(disk));
    await runCodexQuotaAutoRefresh(cfg, now, deps);
    expect(calls.warm).toBe(0);
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]?.weekly).toBe(false);
    writeFileSync(join(testHome, "config.json"), "{");
    await runCodexQuotaAutoRefresh(cfg, now + 1, deps);
    expect(calls.warm).toBe(0);
  });

  test("ignore stale evidence and never infer a short window from a weekly clock", async () => {
    const { cfg, now, first, publish, zero, calls, deps } = idleFixture({ weekly: true, fiveHour: true });
    publish(first, zero(first));
    publish(now, zero(now));
    await runCodexQuotaAutoRefresh(cfg, now + 6 * 60_000, deps);
    expect(calls.warm).toBe(0);
    cfg.codexQuotaAutoRefresh!["pool-a"]!.weekly = false;
    await runCodexQuotaAutoRefresh(cfg, now, deps);
    expect(calls.warm).toBe(0);
  });

  test("replacement credentials cannot consume a previous generation's idle evidence", async () => {
    const { cfg, now, first, publish, zero, calls, deps } = idleFixture();
    publish(first, zero(first));
    publish(now, zero(now));
    writePoolCredential("another-fixture");
    await runCodexQuotaAutoRefresh(cfg, now, deps);
    expect(calls.warm).toBe(0);
  });

  test("a missing post-send snapshot does not restore the old future reset", async () => {
    const { cfg, now, week, first, retained, publish, zero, calls, deps } = idleFixture();
    publish(first, zero(first));
    publish(now, zero(now));
    let missing = false;
    await runCodexQuotaAutoRefresh(cfg, now, {
      ...deps,
      getQuota: id => missing ? null : getAccountQuota(id),
      warmAccount: async () => { calls.warm++; missing = true; },
    });
    const after = loadConfig();
    expect(after.codexQuotaAutoRefresh?.["pool-a"]?.nextWeeklyResetAt).toBe(now + week);
    resetCodexQuotaAutoRefreshForTests();
    await runCodexQuotaAutoRefresh(after, retained, { ...deps, getQuota: () => null });
    expect(calls).toEqual({ warm: 1, refresh: 0 });
  });

  test("new rolling samples cannot repeat a successful start after a restart", async () => {
    const { cfg, now, week, first, publish, zero, calls, deps } = idleFixture();
    const original = now - 25 * 60_000;
    publish(original - 6 * 60_000, zero(original - 6 * 60_000));
    publish(original, zero(original));
    await runCodexQuotaAutoRefresh(cfg, original, deps);
    expect(calls.warm).toBe(1);
    resetCodexQuotaAutoRefreshForTests();
    publish(first, zero(first));
    publish(now, zero(now));
    await runCodexQuotaAutoRefresh(loadConfig(), now, deps);
    expect(calls).toEqual({ warm: 1, refresh: 0 });
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]?.nextWeeklyResetAt).toBe(original + week);
  });

  test("idle eligibility is rechecked independently at the five-minute boundary", async () => {
    const { cfg, now, first, publish, zero, calls, deps } = idleFixture({ weekly: true, fiveHour: true });
    const shortDue = now + 301_000;
    cfg.codexQuotaAutoRefresh!["pool-a"]!.nextFiveHourResetAt = shortDue;
    writeFileSync(join(testHome, "config.json"), JSON.stringify(cfg));
    const both = (at: number) => ({ ...zero(at), shortPercent: 0, shortWindowSeconds: 18_000, shortResetAt: at + 18_000_000 });
    publish(first, both(first));
    publish(now, both(now));
    let reads = 0;
    await runCodexQuotaAutoRefresh(cfg, now, { ...deps, clock: () => ++reads < 3 ? now : now + 2_000 });
    expect(calls.warm).toBe(1);
    const saved = loadConfig().codexQuotaAutoRefresh!["pool-a"]!;
    expect(saved.lastWeeklyResetAt).toBe(now + 2_000);
    expect(saved.nextFiveHourResetAt).toBe(shortDue);
    expect(saved.lastFiveHourResetAt).toBeUndefined();
  });

  test("ordinary traffic observed more than 30 minutes after start retires the stale deadline", async () => {
    const { cfg, now, week, retained, first, publish, calls, deps } = idleFixture();
    const active = { weeklyPercent: 1, weeklyResetAt: now + week - 3_600_000 };
    publish(first, active, "response-header");
    publish(now, active);
    await runCodexQuotaAutoRefresh(cfg, now, deps);
    resetCodexQuotaAutoRefreshForTests();
    await runCodexQuotaAutoRefresh(loadConfig(), retained, deps);
    expect(calls.warm).toBe(0);
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]?.nextWeeklyResetAt).toBe(active.weeklyResetAt);
  });

  test.each(["off", "revoked", "stale", "opted-in", "expired"])("an exhausted sibling respects paid credit policy (%s)", async mode => {
    const { cfg, now, first, publish, calls, deps } = idleFixture({ fiveHour: true });
    if (mode !== "off" && mode !== "expired") cfg.creditCodexAccountIds = ["pool-a"];
    writeFileSync(join(testHome, "config.json"), JSON.stringify(cfg));
    const row = (at: number) => ({
      shortPercent: 0, shortWindowSeconds: 18_000, shortResetAt: at + 18_000_000,
      weeklyPercent: 100, weeklyResetAt: mode === "expired" ? now - 1 : now + 5_000_000,
      credits: { observedAt: mode === "stale" ? now - 360_000 : at, hasCredits: true, balance: 5 },
    });
    publish(first, row(first));
    publish(now, row(now));
    let reads = 0;
    await runCodexQuotaAutoRefresh(cfg, now, { ...deps, clock: () => {
      if (++reads === 3 && mode === "revoked") {
        const disk = loadConfig();
        delete disk.creditCodexAccountIds;
        writeFileSync(join(testHome, "config.json"), JSON.stringify(disk));
      }
      return now;
    } });
    const canSend = mode === "opted-in" || mode === "expired";
    expect(calls.warm).toBe(canSend ? 1 : 0);
    if (!canSend) expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]?.lastFiveHourResetAt).toBeUndefined();
  });

  test("unknown dispatch outcome survives fresh samples, restart and the old deadline", async () => {
    const { cfg, now, first, week, retained, publish, zero, calls, deps } = idleFixture();
    const original = now - 25 * 60_000;
    publish(original - 360_000, zero(original - 360_000));
    publish(original, zero(original));
    await runCodexQuotaAutoRefresh(cfg, original, { ...deps, warmAccount: async () => {
      calls.warm++;
      throw new Error("response lost");
    } });
    const after = loadConfig();
    expect(after.codexQuotaAutoRefresh?.["pool-a"]?.lastWeeklyResetAt).toBe(now - 4 * 86_400_000);
    resetCodexQuotaAutoRefreshForTests();
    publish(first, zero(first));
    publish(now, zero(now));
    await runCodexQuotaAutoRefresh(after, now, deps);
    await runCodexQuotaAutoRefresh(after, retained, deps);
    expect(calls.warm).toBe(1);
    await runCodexQuotaAutoRefresh(after, original + week, deps);
    expect(calls.warm).toBe(2);
  });

  test.each(["before selection", "during confirmation"])("an owner replaced %s cannot inherit an idle decision", phase => {
    const { cfg, now, week, retained } = idleFixture();
    const owner = readCodexAccountRecord("pool-a")!.quotaHistoryIdentity!;
    const replace = () => writePoolCredential("replacement-fixture");
    if (phase === "before selection") replace();
    else setPersistedConfigMutationBeforeCommitForTests(replace);
    try {
      // Isolate the history fence even if generation and policy predicates accept the replacement.
      expect(preparePoolStart(cfg, "pool-a", null, { weekly: now + week }, now, () => true, owner)).toBeUndefined();
    } finally {
      setPersistedConfigMutationBeforeCommitForTests(null);
    }
    expect(readCodexAccountRecord("pool-a")!.quotaHistoryIdentity).not.toBe(owner);
    const disk = loadConfig();
    expect(disk.codexQuotaAutoRefresh?.["pool-a"]?.nextWeeklyResetAt).toBe(retained);
    expect(disk.codexQuotaActivationHolds).toBeUndefined();
  });

  test("failure to reserve an idle week still permits the scheduled five-hour start", async () => {
    const { cfg, first, now, retained, publish, zero, calls, deps } = idleFixture({ weekly: true, fiveHour: true });
    for (const at of [first, now]) {
      publish(at, { ...zero(at), shortPercent: 1, shortWindowSeconds: 18_000, shortResetAt: now });
    }
    withConfigMutationLockSync(() => recordIdleQuotaStart("other-owner", "weekly", now + 60_000, now));
    const db = new Database(join(testHome, "config-mutation.sqlite"));
    try {
      db.exec(`CREATE TRIGGER reject_weekly BEFORE INSERT ON codex_idle_quota_claims
        WHEN NEW.window_kind = 'weekly' BEGIN SELECT RAISE(ABORT, 'fixture rejection'); END`);
      await runCodexQuotaAutoRefresh(cfg, now, deps);
      expect(calls.warm).toBe(1);
      const after = loadConfig();
      expect(after.codexQuotaAutoRefresh?.["pool-a"]).toMatchObject({
        lastFiveHourResetAt: now, nextWeeklyResetAt: retained, lastWeeklyResetAt: now - 4 * 86_400_000,
      });
      expect(after.codexQuotaActivationHolds?.["pool-a"]?.weekly).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test("a failed second SQLite insert restores both clocks and the prior hold before retry", async () => {
    const { cfg, first, now, publish, zero, calls, deps } = idleFixture({ weekly: true, fiveHour: true });
    cfg.codexQuotaAutoRefresh!["pool-a"]!.nextFiveHourResetAt = now + 3_600_000;
    cfg.codexQuotaActivationHolds = { "pool-a": { weekly: now - 1 }, "pool-b": { fiveHour: now + 60_000 } };
    writeFileSync(join(testHome, "config.json"), JSON.stringify(cfg));
    const original = structuredClone(cfg);
    for (const at of [first, now]) {
      publish(at, { ...zero(at), shortPercent: 0, shortWindowSeconds: 18_000, shortResetAt: at + 18_000_000 });
    }
    withConfigMutationLockSync(() => recordIdleQuotaStart("other-owner", "weekly", now + 60_000, now));
    const db = new Database(join(testHome, "config-mutation.sqlite"));
    try {
      db.exec(`CREATE TRIGGER reject_weekly BEFORE INSERT ON codex_idle_quota_claims
        WHEN NEW.window_kind = 'weekly' BEGIN SELECT RAISE(ABORT, 'fixture rejection'); END`);
      await runCodexQuotaAutoRefresh(cfg, now, deps);
      expect(calls.warm).toBe(0);
      const disk = loadConfig();
      expect(disk.codexQuotaAutoRefresh).toEqual(original.codexQuotaAutoRefresh);
      expect(disk.codexQuotaActivationHolds).toEqual(original.codexQuotaActivationHolds);
      expect(db.query("SELECT scope FROM codex_idle_quota_claims").all()).toEqual([{ scope: "other-owner" }]);
      db.exec("DROP TRIGGER reject_weekly");
      await runCodexQuotaAutoRefresh(cfg, now + 1, deps);
      expect(calls.warm).toBe(1);
    } finally {
      db.close();
    }
  });

  test.each([[false, false], [false, true], [true, false], [true, true]] as const)(
    "rollback respects an edit and SQLite result (committed: %p, legacy save: %p)", (committed, legacy) => {
    const { cfg, now, week, retained } = idleFixture({ weekly: true, fiveHour: true });
    const owner = readCodexAccountRecord("pool-a")!.quotaHistoryIdentity!;
    const path = join(testHome, "config.json");
    const early = { weekly: now + week, fiveHour: now + 18_000_000 };
    const edited = early.fiveHour + 60_000;
    const exec = Database.prototype.exec;
    let failed = false;
    const commit = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, ...args: Parameters<typeof exec>) {
      if (!failed && args[0] === "COMMIT") {
        const disk: OcxConfig = JSON.parse(readFileSync(path, "utf8"));
        if (disk.codexQuotaActivationHolds?.["pool-a"]?.weekly === early.weekly) {
          failed = true;
          disk.showCodexCredits = true;
          disk.codexQuotaAutoRefresh!["pool-a"]!.nextFiveHourResetAt = edited;
          disk.codexQuotaActivationHolds["pool-a"].fiveHour = edited;
          if (legacy) delete disk.codexQuotaActivationHolds;
          writeFileSync(path, JSON.stringify(disk));
          if (committed) exec.apply(this, args); // Losing the acknowledgement cannot reopen the claim.
          throw new Error("fixture commit failure");
        }
      }
      return exec.apply(this, args);
    });
    try {
      expect(preparePoolStart(cfg, "pool-a", null, early, now, () => true, owner)).toBeUndefined();
    } finally {
      commit.mockRestore();
    }
    expect(failed).toBe(true);
    const after = loadConfig();
    expect(after.showCodexCredits).toBe(true);
    expect(after.codexQuotaAutoRefresh?.["pool-a"]).toMatchObject({
      nextWeeklyResetAt: committed ? early.weekly : retained, nextFiveHourResetAt: edited,
    });
    expect(after.codexQuotaActivationHolds).toEqual(legacy ? undefined : {
      "pool-a": { fiveHour: edited, ...(committed ? { weekly: early.weekly } : {}) },
    });
  });

  test("a revoked tentative reservation consumes neither a request nor the next opt-in", async () => {
    const { cfg, first, now, publish, zero, calls, deps } = idleFixture();
    publish(first, zero(first));
    publish(now, zero(now));
    const path = join(testHome, "config.json");
    const original = readFileSync(path, "utf8");
    const disabled = structuredClone(cfg);
    disabled.codexQuotaAutoRefresh!["pool-a"]!.weekly = false;
    setPersistedConfigMutationBeforeCommitForTests(() => writeFileSync(path, JSON.stringify(disabled)));
    try {
      await runCodexQuotaAutoRefresh(cfg, now, deps);
    } finally {
      setPersistedConfigMutationBeforeCommitForTests(null);
    }
    expect(calls.warm).toBe(0);
    expect(loadConfig().codexQuotaActivationHolds).toBeUndefined();
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]?.weekly).toBe(false);
    writeFileSync(path, original);
    resetCodexQuotaAutoRefreshForTests();
    await runCodexQuotaAutoRefresh(loadConfig(), now + 1, deps);
    expect(calls.warm).toBe(1);
  });

  test("a stale pre-upgrade writer losing the holds cannot repeat either early request", async () => {
    const { cfg, first, now, week, publish, zero, calls, deps } = idleFixture({ weekly: true, fiveHour: true });
    const path = join(testHome, "config.json");
    const at = now - 25 * 60_000;
    const sliding = (t: number) => ({ ...zero(t), shortPercent: 0, shortWindowSeconds: 18_000, shortResetAt: t + 18_000_000 });
    publish(at - 360_000, sliding(at - 360_000));
    publish(at, sliding(at));
    await runCodexQuotaAutoRefresh(cfg, at, { ...deps, warmAccount: async () => {
      calls.warm++;
      throw new Error("no receipt");
    } });
    const persisted = loadConfig();
    expect(persisted.codexQuotaActivationHolds?.["pool-a"]).toEqual({ weekly: at + week, fiveHour: at + 18_000_000 });
    // A running older server picks up the six known policy fields, but drops a
    // disk-only top-level section when it saves an unrelated live preference.
    delete persisted.codexQuotaActivationHolds;
    writeFileSync(path, JSON.stringify({ ...persisted, showCodexCredits: true }));
    resetCodexQuotaAutoRefreshForTests();
    publish(first, sliding(first));
    publish(now, sliding(now));
    const upgraded = loadConfig();
    expect(upgraded.showCodexCredits).toBe(true);
    await runCodexQuotaAutoRefresh(upgraded, now, deps);
    expect(calls.warm).toBe(1);
    await runCodexQuotaAutoRefresh(upgraded, at + 18_000_000, deps);
    expect(calls.warm).toBe(2);
  });

  test("a legacy config round trip preserves both holds already on disk at dispatch", async () => {
    const { cfg, now, first, week, publish, zero, calls, deps } = idleFixture({ weekly: true, fiveHour: true });
    const path = join(testHome, "config.json");
    const start = now - 12 * 60_000;
    const sliding = (at: number) => ({ ...zero(at), shortPercent: 0, shortWindowSeconds: 18_000, shortResetAt: at + 18_000_000 });
    publish(start - 360_000, sliding(start - 360_000));
    publish(start, sliding(start));
    let atDispatch = "";
    await runCodexQuotaAutoRefresh(cfg, start, { ...deps, warmAccount: async () => {
      atDispatch = readFileSync(path, "utf8");
      throw new Error("lost response");
    } });

    // Freeze the pre-holds reader's strict entry shape and top-level passthrough.
    // An unknown field in one account's policy would silently disable the entire old map.
    const reset = z.number().finite().nonnegative().optional();
    const legacy = z.object({
      codexQuotaAutoRefresh: z.record(z.string(), z.object({
        fiveHour: z.boolean().optional(), weekly: z.boolean().optional(),
        lastFiveHourResetAt: reset, lastWeeklyResetAt: reset,
        nextFiveHourResetAt: reset, nextWeeklyResetAt: reset,
      }).strict()).optional().catch(undefined),
    }).passthrough().parse(JSON.parse(atDispatch));
    const holds = { fiveHour: start + 18_000_000, weekly: start + week };
    expect(legacy.codexQuotaAutoRefresh?.["pool-a"]).toEqual({
      fiveHour: true, weekly: true, lastWeeklyResetAt: now - 4 * 86_400_000,
      nextFiveHourResetAt: holds.fiveHour, nextWeeklyResetAt: holds.weekly,
    });
    writeFileSync(path, JSON.stringify({ ...legacy, codexPreserveSignedInAccount: true }));
    resetCodexQuotaAutoRefreshForTests();
    const upgraded = loadConfig();
    expect(upgraded.codexPreserveSignedInAccount).toBe(true);
    expect(upgraded.codexQuotaAutoRefresh).toEqual(legacy.codexQuotaAutoRefresh);
    expect(upgraded.codexQuotaActivationHolds).toEqual({ "pool-a": holds });
    publish(first, sliding(first));
    publish(now, sliding(now));
    await runCodexQuotaAutoRefresh(upgraded, now, deps);
    expect(calls).toEqual({ warm: 0, refresh: 0 });
    await runCodexQuotaAutoRefresh(upgraded, holds.fiveHour, deps);
    expect(calls.warm).toBe(1);
  });

  test("a completed warmup with an uncommitted receipt cannot replay at the old deadline", async () => {
    const { cfg, now, first, retained, week, publish, zero, calls, deps } = idleFixture();
    cfg.codexQuotaAutoRefresh!["__main__"] = { fiveHour: false, lastFiveHourResetAt: now - 10_000 };
    writeFileSync(join(testHome, "config.json"), JSON.stringify(cfg));
    publish(first, zero(first));
    publish(now, zero(now));
    await runCodexQuotaAutoRefresh(cfg, now, { ...deps, persistCompleted: () => false });
    resetCodexQuotaAutoRefreshForTests();
    const disk = loadConfig();
    expect(disk.codexQuotaAutoRefresh!["__main__"]).toEqual(cfg.codexQuotaAutoRefresh!["__main__"]!);
    expect(disk.codexQuotaAutoRefresh!["pool-a"]).toEqual({
      weekly: true, lastWeeklyResetAt: now - 4 * 86_400_000, nextWeeklyResetAt: now + week,
    });
    await runCodexQuotaAutoRefresh(disk, retained, deps);
    expect(calls.warm).toBe(1);
  });

  test.each(["replace", "refresh"])("a successful idle response races a credential %s inside marker persistence", async mode => {
    const { cfg, now, first, week, publish, zero, deps } = idleFixture();
    const original = cfg.codexQuotaAutoRefresh!["pool-a"]!.lastWeeklyResetAt;
    const before = readCodexAccountRecord("pool-a")!;
    const confirmed = now + week - 60_000;
    for (const at of [first, now]) publish(at, zero(at));
    try {
      await runCodexQuotaAutoRefresh(cfg, now, { ...deps, warmAccount: async () => {
        publish(now + 1, { weeklyPercent: 1, weeklyResetAt: confirmed }, "response-header");
        setPersistedConfigMutationBeforeCommitForTests(() => {
          if (mode === "replace") writePoolCredential("new-login");
          else saveCodexAccountCredentialIfGeneration("pool-a", before.generation, {
            ...before.credential!, accessToken: "fresh-token",
          });
        });
      } });
    } finally {
      setPersistedConfigMutationBeforeCommitForTests(null);
    }
    expect(readCodexAccountRecord("pool-a")!.generation).toBeGreaterThan(before.generation);
    const disk = loadConfig();
    const expected = mode === "refresh" ? confirmed : now + week;
    expect(disk.codexQuotaAutoRefresh?.["pool-a"]).toMatchObject({
      lastWeeklyResetAt: mode === "refresh" ? now : original, nextWeeklyResetAt: expected,
    });
    expect(disk.codexQuotaActivationHolds?.["pool-a"]?.weekly).toBe(expected);
  });

  test("a same-owner credential refresh cannot reopen the previous activation", async () => {
    const { cfg, now, first, publish, zero, calls, deps } = idleFixture();
    const at = now - 25 * 60_000;
    publish(at - 360_000, zero(at - 360_000));
    publish(at, zero(at));
    await runCodexQuotaAutoRefresh(cfg, at, deps);
    const old = readCodexAccountRecord("pool-a")!;
    expect(saveCodexAccountCredentialIfGeneration("pool-a", old.generation, {
      ...old.credential!, accessToken: "new-fixture",
    })).toBe(true);
    const current = readCodexAccountRecord("pool-a")!;
    expect(current.quotaHistoryIdentity).toBe(old.quotaHistoryIdentity);
    const writer = capturePoolQuotaWriter("pool-a", { ...current.credential!, generation: current.generation })!;
    resetCodexQuotaAutoRefreshForTests();
    for (const observedAt of [first, now]) {
      const raw = zero(observedAt);
      setAccountQuotaFromParsed("pool-a", raw, undefined, undefined, raw, { writer, observedAt, source: "wham", raw });
    }
    await runCodexQuotaAutoRefresh(loadConfig(), now, deps);
    expect(calls.warm).toBe(1);
  });

  test.each([false, true])("unrelated live save preserves another worker's activation clock (owner %p)", async owner => {
    const { cfg, now, first, week, publish, zero, deps } = idleFixture();
    const live = owner ? cfg : loadConfig();
    armClaudeCodeBaseline(live);
    publish(first, zero(first));
    publish(now, zero(now));
    await runCodexQuotaAutoRefresh(cfg, now, deps);
    const disk = loadConfig();
    const boundary = now + week + 10_000;
    disk.codexQuotaAutoRefresh!["pool-a"]!.nextWeeklyResetAt = boundary;
    disk.codexQuotaActivationHolds!["pool-a"]!.weekly = boundary;
    writeFileSync(join(testHome, "config.json"), JSON.stringify(disk));
    live.showCodexCredits = true;
    saveConfigPreservingClaudeCode(live);
    const after = loadConfig();
    expect(after.showCodexCredits).toBe(true);
    expect(after.codexQuotaAutoRefresh!["pool-a"]!.lastWeeklyResetAt).toBe(now);
    expect(after.codexQuotaAutoRefresh!["pool-a"]!.nextWeeklyResetAt).toBe(boundary);
    expect(after.codexQuotaActivationHolds?.["pool-a"]?.weekly).toBe(boundary);
  });

  test("a stale worker cannot write the old deadline back over a durable reservation", async () => {
    const { cfg, now, first, retained, week, publish, zero, calls, deps } = idleFixture();
    const stale = structuredClone(cfg);
    publish(first, zero(first));
    publish(now, zero(now));
    await runCodexQuotaAutoRefresh(cfg, now, { ...deps, persistCompleted: () => false });
    resetCodexQuotaAutoRefreshForTests();
    await runCodexQuotaAutoRefresh(stale, retained, deps);
    await runCodexQuotaAutoRefresh(stale, retained + 60_000, deps);
    expect(calls.warm).toBe(1);
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]?.nextWeeklyResetAt).toBe(now + week);
  });

  test("credit hold also protects a due and an idle window sharing the same physical request", async () => {
    const { cfg, now, first, publish, calls, deps } = idleFixture({ weekly: true, fiveHour: true });
    cfg.codexQuotaAutoRefresh!["pool-a"]!.nextWeeklyResetAt = now;
    writeFileSync(join(testHome, "config.json"), JSON.stringify(cfg));
    const row = (at: number) => ({
      shortWindowSeconds: 18_000, shortPercent: 0, shortResetAt: at + 18_000_000,
      weeklyPercent: 100, weeklyResetAt: now + 60_000,
      credits: { observedAt: at, hasCredits: true, balance: 2 },
    });
    publish(first, row(first));
    publish(now, row(now));
    await runCodexQuotaAutoRefresh(cfg, now, deps);
    expect(calls.warm).toBe(0);
    expect(loadConfig().codexQuotaActivationHolds).toBeUndefined();
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]?.nextWeeklyResetAt).toBe(now);
    await runCodexQuotaAutoRefresh(cfg, now + 60_000, deps);
    expect(calls.warm).toBe(1);
  });

  test.each([400, 404])("an idle sibling preserves scheduled fallback after HTTP %i", async status => {
    const { cfg, first, now, publish } = idleFixture({ weekly: true, fiveHour: true });
    for (const at of [first, now]) publish(at, {
      shortPercent: 0, shortWindowSeconds: 18_000, shortResetAt: at + 18_000_000,
      weeklyResetAt: now, weeklyPercent: 1,
    });
    let sends = 0;
    globalThis.fetch = Object.assign(async () => ++sends === 1
      ? new Response("", { status }) : completedWithQuota((now + 18_000_000) / 1000),
    { preconnect: previousFetch.preconnect });
    await runCodexQuotaAutoRefresh(cfg, now);
    expect(sends).toBe(2);
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]).toMatchObject({
      lastWeeklyResetAt: now, lastFiveHourResetAt: now,
    });
  });

  test.each(["exact", "retry", "edited", "missing", "different", "expired", "marker"])(
    "success after a legacy writer drops the JSON hold (%s)", async mode => {
      const { cfg, first, now, week, publish, zero, deps, calls } = idleFixture();
      const reset = now + week - 60_000;
      for (const at of [first, now]) publish(at, zero(at));
      let sent = false;
      const last = cfg.codexQuotaAutoRefresh!["pool-a"]!.lastWeeklyResetAt!;
      await runCodexQuotaAutoRefresh(cfg, now, { ...deps,
        clock: () => sent && mode === "expired" ? now + week : now,
        ...(mode === "retry" ? { persistCompleted: () => false } : {}),
        warmAccount: async () => {
          sent = true;
          const disk = loadConfig();
          delete disk.codexQuotaActivationHolds;
          disk.showCodexCredits = true;
          if (mode === "edited") disk.codexQuotaAutoRefresh!["pool-a"]!.nextWeeklyResetAt = now + week + 1;
          if (mode === "marker") disk.codexQuotaAutoRefresh!["pool-a"]!.lastWeeklyResetAt = last + 1;
          writeFileSync(join(testHome, "config.json"), JSON.stringify(disk));
          if (mode === "missing" || mode === "different") {
            const db = new Database(join(testHome, "config-mutation.sqlite"));
            try {
              db.exec(mode === "missing" ? "DELETE FROM codex_idle_quota_claims"
                : "UPDATE codex_idle_quota_claims SET expires_at = expires_at + 1");
            } finally { db.close(); }
          }
          publish(now + 1, { weeklyPercent: 1, weeklyResetAt: reset }, "response-header");
        },
      });
      expect(sent).toBe(true);
      if (mode === "retry") await runCodexQuotaAutoRefresh(cfg, now + 60_000, deps);
      resetCodexQuotaAutoRefreshForTests();
      const after = loadConfig();
      const confirmed = mode === "exact" || mode === "retry";
      expect(after.showCodexCredits).toBe(true);
      expect(after.codexQuotaAutoRefresh?.["pool-a"]).toMatchObject({
        nextWeeklyResetAt: confirmed ? reset : now + week + Number(mode === "edited"),
        lastWeeklyResetAt: confirmed ? now : last + Number(mode === "marker"),
      });
      expect(after.codexQuotaActivationHolds?.["pool-a"]?.weekly).toBe(confirmed ? reset : undefined);
      expect(calls.warm).toBe(0);
    },
  );

  test("a restarted worker keeps an unconfirmed claim over an earlier cached deadline", async () => {
    const { cfg, first, retained, now, week, publish, zero, deps, calls } = idleFixture();
    for (const at of [first, now]) publish(at, zero(at));
    await runCodexQuotaAutoRefresh(cfg, now, { ...deps, warmAccount: async () => { throw new Error("response lost"); } });
    resetCodexQuotaAutoRefreshForTests();
    const disk = loadConfig();
    delete disk.codexQuotaActivationHolds;
    writeFileSync(join(testHome, "config.json"), JSON.stringify(disk));
    await runCodexQuotaAutoRefresh(loadConfig(), retained, { ...deps, getQuota: () => ({
      weeklyPercent: 0, weeklyResetAt: retained, updatedAt: retained,
    }) });
    expect(calls.warm).toBe(0);
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]?.nextWeeklyResetAt).toBe(now + week);
  });

  test.each(["exact", "missing", "different", "expired", "edited", "unknown"])(
    "a legacy save drops the JSON hold during dispatch (%s)", async mode => {
      const { cfg, first, now, retained, week, publish, zero, deps } = idleFixture();
      for (const at of [first, now]) publish(at, zero(at));
      let rejected = false;
      await runCodexQuotaAutoRefresh(cfg, now, { ...deps, clock: () => rejected && mode === "expired" ? now + week : now,
        warmAccount: async () => {
          const disk = loadConfig();
          delete disk.codexQuotaActivationHolds;
          disk.showCodexCredits = true;
          if (mode === "edited") disk.codexQuotaAutoRefresh!["pool-a"]!.nextWeeklyResetAt = now + week + 1;
          writeFileSync(join(testHome, "config.json"), JSON.stringify(disk));
          if (mode === "missing" || mode === "different") {
            const db = new Database(join(testHome, "config-mutation.sqlite"));
            try {
              db.exec(mode === "missing" ? "DELETE FROM codex_idle_quota_claims"
                : "UPDATE codex_idle_quota_claims SET expires_at = expires_at + 1");
            } finally { db.close(); }
          }
          rejected = true;
          if (mode === "unknown") throw new Error("response lost");
          throw new CodexWarmupError("http_status", "fixture", { status: 429 });
        },
      });
      expect(rejected).toBe(true);
      const after = loadConfig();
      expect(after.showCodexCredits).toBe(true);
      expect(after.codexQuotaAutoRefresh?.["pool-a"]?.nextWeeklyResetAt)
        .toBe(mode === "exact" ? retained : now + week + Number(mode === "edited"));
      expect(after.codexQuotaActivationHolds?.["pool-a"]?.weekly).toBe(mode === "exact" ? retained : undefined);
    },
  );

  test.each([true, false])("a rejected early start restores only its own quota history after rotation (%p)", async same => {
    const { cfg, first, now, retained, week, publish, zero } = idleFixture();
    publish(first, zero(first));
    publish(now, zero(now));
    const old = readCodexAccountRecord("pool-a")!;
    let rotated = false;
    globalThis.fetch = Object.assign(async () => {
      rotated = saveCodexAccountCredentialIfGeneration("pool-a", old.generation, {
        ...old.credential!, accessToken: "rotated-fixture",
        chatgptAccountId: same ? old.credential!.chatgptAccountId : "other-workspace-fixture",
      });
      return new Response("", { status: 429 });
    }, { preconnect: previousFetch.preconnect });
    await runCodexQuotaAutoRefresh(cfg, now);
    expect(rotated).toBe(true);
    const after = loadConfig();
    expect(after.codexQuotaAutoRefresh?.["pool-a"]?.nextWeeklyResetAt).toBe(same ? retained : now + week);
    expect(after.codexQuotaActivationHolds?.["pool-a"]?.weekly).toBe(same ? retained : now + week);
  });

  test.each([400, 401, 403, 404, 429, 500])("a stalled HTTP %i error preserves only confirmed rejections", async status => {
    const { cfg, now, first, retained, week, publish, zero } = idleFixture();
    publish(first, zero(first));
    publish(now, zero(now));
    let sends = 0;
    let cancelled = 0;
    globalThis.fetch = Object.assign(async () => {
      sends++;
      return new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled++; } }), { status });
    }, { preconnect: previousFetch.preconnect });
    await runCodexQuotaAutoRefresh(cfg, now, {
      warmAccount: () => warmCodexAccount({
        accessToken: "fixture", chatgptAccountId: "fixture", timeoutMs: 20, allowModelFallback: false,
      }),
    });
    expect(sends).toBe(1);
    expect(cancelled).toBe(1);
    const expected = status === 500 ? now + week : retained;
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]?.nextWeeklyResetAt).toBe(expected);
  });

  test("explicit login changes history even for the same account and keeps an outstanding hold", async () => {
    const { cfg, first, now, retained, week, publish, zero, calls, deps } = idleFixture();
    publish(first, zero(first));
    publish(now, zero(now));
    const original = readCodexAccountRecord("pool-a")!;
    globalThis.fetch = Object.assign(async () => {
      writePoolCredential("reauthenticated");
      return new Response("", { status: 403 });
    }, { preconnect: previousFetch.preconnect });
    await runCodexQuotaAutoRefresh(cfg, now);
    const replacement = readCodexAccountRecord("pool-a")!;
    expect(replacement.credential!.chatgptAccountId).toBe(original.credential!.chatgptAccountId);
    expect(replacement.quotaHistoryIdentity).not.toBe(original.quotaHistoryIdentity);
    const after = loadConfig();
    expect(after.codexQuotaActivationHolds?.["pool-a"]?.weekly).toBe(now + week);
    resetCodexQuotaAutoRefreshForTests();
    clearAccountQuota();
    await runCodexQuotaAutoRefresh(after, retained, deps);
    expect(calls.warm).toBe(0);
    await runCodexQuotaAutoRefresh(after, now + week, deps);
    expect(calls.warm).toBe(1);
  });

  test("a local egress refusal restores the original deadline without retrying early", async () => {
    const { cfg, first, now, retained, publish, zero, deps, calls } = idleFixture();
    publish(first, zero(first));
    publish(now, zero(now));
    let sends = 0;
    globalThis.fetch = Object.assign(async () => {
      sends++;
      throw new Error("unexpected transport");
    }, { preconnect: previousFetch.preconnect });
    bindCodexPoolRoutingConfigForTests({ ...cfg, codexAccounts: [] });
    await runCodexQuotaAutoRefresh(cfg, now);
    expect(sends).toBe(0);
    const after = loadConfig();
    expect(after.codexQuotaAutoRefresh?.["pool-a"]?.nextWeeklyResetAt).toBe(retained);
    expect(after.codexQuotaActivationHolds?.["pool-a"]?.weekly).toBe(retained);
    bindStoredCodexPoolRoutingForTests();
    resetCodexQuotaAutoRefreshForTests();
    await runCodexQuotaAutoRefresh(after, now + 60_000, deps);
    expect(calls.warm).toBe(0);
    await runCodexQuotaAutoRefresh(after, retained, deps);
    expect(calls.warm).toBe(1);
  });

  test("an idle-only activation makes one transport attempt when the helper model is unavailable", async () => {
    const { cfg, now, retained, first, publish, zero } = idleFixture();
    publish(first, zero(first));
    publish(now, zero(now));
    let sends = 0;
    globalThis.fetch = Object.assign(async () => {
      sends++;
      return new Response("", { status: 404 });
    }, { preconnect: previousFetch.preconnect });
    await runCodexQuotaAutoRefresh(cfg, now);
    expect(sends).toBe(1);
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]?.nextWeeklyResetAt).toBe(retained);
  });

  test("an idle decision expiring during preparation is not sent or marked", async () => {
    const { cfg, now, first, publish, zero, calls, deps } = idleFixture();
    publish(first, zero(first));
    publish(now, zero(now));
    let reads = 0;
    await runCodexQuotaAutoRefresh(cfg, now, { ...deps, clock: () => ++reads < 3 ? now : now + 6 * 60_000 });
    expect(calls.warm).toBe(0);
    expect(loadConfig().codexQuotaActivationHolds?.["pool-a"]?.weekly).toBeUndefined();
  });

  test("early activation uses the stored account's ordinary warmup and returned weekly reset", async () => {
    const { cfg, now, week, first, publish, zero } = idleFixture();
    publish(first, zero(first));
    publish(now, zero(now));
    const serverReset = Math.floor((now + week + 5_000) / 1000);
    let calls = 0;
    globalThis.fetch = Object.assign(async () => {
      calls++;
      return new Response('data: {"type":"response.completed"}\n\n', { headers: {
        "content-type": "text/event-stream",
        "x-codex-primary-used-percent": "0",
        "x-codex-primary-window-minutes": "10080",
        "x-codex-primary-reset-at": String(serverReset),
      } });
    }, { preconnect: previousFetch.preconnect });
    await runCodexQuotaAutoRefresh(cfg, now, { refreshQuota: async () => { throw new Error("unexpected probe"); } });
    expect(calls).toBe(1);
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]?.nextWeeklyResetAt).toBe(serverReset * 1000);
  });

  test.each([false, true])("disk revocation during token preparation filters the due sibling (weekly %p)", async weekly => {
    const { cfg, now, first, publish, zero, calls, deps } = idleFixture({ weekly: true, fiveHour: true });
    const row = (at: number) => ({ ...zero(at), shortPercent: 20, shortWindowSeconds: 18_000, shortResetAt: now });
    publish(first, row(first));
    publish(now, row(now));
    let reads = 0;
    await runCodexQuotaAutoRefresh(cfg, now, { ...deps, clock: () => {
      if (++reads === 3) {
        const updated = loadConfig();
        const setting = updated.codexQuotaAutoRefresh!["pool-a"]!;
        setting.weekly = weekly;
        delete setting.fiveHour;
        writeFileSync(join(testHome, "config.json"), JSON.stringify(updated));
      }
      return now;
    } });
    expect(calls.warm).toBe(weekly ? 1 : 0);
    const result = loadConfig().codexQuotaAutoRefresh!["pool-a"]!;
    expect(result.lastFiveHourResetAt).toBeUndefined();
    expect(result.fiveHour).toBeUndefined();
    expect(result.weekly).toBe(weekly);
  });

  test.each(["refresh", "replacement", "pause", "credit", "activity"])(
    "token preparation discards idle evidence and rechecks the due sibling (%s)", async mode => {
      const { cfg, now, first, publish, zero, calls, deps } = idleFixture({ weekly: true, fiveHour: true });
      const before = readCodexAccountRecord("pool-a")!;
      const row = (at: number) => ({ ...zero(at), shortPercent: 20, shortWindowSeconds: 18_000, shortResetAt: now });
      for (const at of [first, now]) publish(at, row(at));
      let reads = 0;
      await runCodexQuotaAutoRefresh(cfg, now, { ...deps, clock: () => {
        if (++reads === 3) {
          if (mode === "replacement") writePoolCredential("other-login");
          else saveCodexAccountCredentialIfGeneration("pool-a", before.generation, {
            ...before.credential!, accessToken: "refreshed-token",
          });
          if (mode === "pause") {
            const disk = loadConfig();
            disk.pausedCodexAccountIds = ["pool-a"];
            writeFileSync(join(testHome, "config.json"), JSON.stringify(disk));
          }
          if (mode === "activity" || mode === "credit") {
            const live = readCodexAccountRecord("pool-a")!;
            const writer = capturePoolQuotaWriter("pool-a", { ...live.credential!, generation: live.generation })!;
            const raw = { ...row(now), ...(mode === "credit" ? { weeklyPercent: 100 } : { shortResetAt: now + 18_000_000 }) };
            setAccountQuotaFromParsed("pool-a", raw, undefined, undefined, raw,
              { writer, observedAt: now + 1, source: "response-header", raw });
          }
        }
        return reads >= 3 ? now + 2 : now;
      } });
      expect(readCodexAccountRecord("pool-a")!.generation).toBeGreaterThan(before.generation);
      const disk = loadConfig();
      expect(calls.warm).toBe(mode === "refresh" ? 1 : 0);
      expect(disk.codexQuotaAutoRefresh?.["pool-a"]?.lastFiveHourResetAt).toBe(mode === "refresh" ? now : undefined);
      if (mode === "activity") {
        expect(disk.codexQuotaAutoRefresh?.["pool-a"]?.nextFiveHourResetAt).toBe(now + 18_000_000);
        await runCodexQuotaAutoRefresh(cfg, now + 60_000, deps);
        expect(calls.warm).toBe(0);
        resetCodexQuotaAutoRefreshForTests();
        await runCodexQuotaAutoRefresh(loadConfig(), now + 120_000, deps);
        expect(calls.warm).toBe(0);
      }
      expect(disk.codexQuotaActivationHolds).toBeUndefined();
    },
  );

  test("a due-only pool start sees a new active window during token preparation", async () => {
    const {cfg, now, week, publish, calls, deps} = idleFixture();
    cfg.codexQuotaAutoRefresh!["pool-a"]!.nextWeeklyResetAt = now;
    writeFileSync(join(testHome, "config.json"), JSON.stringify(cfg));
    publish(now - 60_000, {weeklyPercent: 100, weeklyResetAt: now});
    let reads = 0;
    await runCodexQuotaAutoRefresh(cfg, now, { ...deps, clock: () => {
      if (++reads === 3) {
        const active = {weeklyPercent: 1, weeklyResetAt: now + week};
        publish(now, active, "response-header");
        publish(now + 1, active, "response-header");
      }
      return reads >= 3 ? now + 2 : now;
    } });
    expect(calls.warm).toBe(0);
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]?.nextWeeklyResetAt).toBe(now + week);
  });

  test("pending validation suppresses scheduled inference and completion markers", async () => {
    const cfg = config();
    saveCodexAccountCredential("pool-a", {
      accessToken: "pending-access", refreshToken: "pending-refresh", expiresAt: NOW + 3600_000, chatgptAccountId: "pool-a",
    }, { validationPending: true });
    let warmups = 0;
    await runCodexQuotaAutoRefresh(cfg, NOW, {
      getQuota: () => quota(), warmAccount: async () => { warmups++; }, persistCompleted: recordMarkers,
    });
    expect(warmups).toBe(0);
    expect(cfg.codexQuotaAutoRefresh?.["pool-a"]).toEqual({ fiveHour: true, weekly: true });
  });
  test("replacement pending validation during metadata refresh suppresses scheduled inference", async () => {
    const cfg = config();
    writePoolCredential();
    let observed: StoredAccountQuota | null = null;
    let warmups = 0;
    let refreshes = 0;
    await runCodexQuotaAutoRefresh(cfg, NOW, {
      getQuota: () => observed,
      refreshQuota: async () => {
        refreshes++;
        saveCodexAccountCredential("pool-a", {
          accessToken: "pending-access", refreshToken: "pending-refresh",
          expiresAt: NOW + 3600_000, chatgptAccountId: "pool-a",
        }, { validationPending: true });
        observed = quota();
      },
      warmAccount: async () => { warmups++; },
      persistCompleted: recordMarkers,
    });
    expect(refreshes).toBe(1);
    expect(warmups).toBe(0);
    expect(cfg.codexQuotaAutoRefresh?.["pool-a"]).toEqual({ fiveHour: true, weekly: true });
  });
  test("regression: successive idle windows use completed response quota headers", async () => {
    const cfg = config();
    cfg.codexQuotaAutoRefresh = { "pool-a": { fiveHour: true } };
    writeFileSync(join(testHome, "config.json"), JSON.stringify(cfg));
    writePoolCredential();
    setAccountQuotaFromParsed("pool-a", quota({ shortPercent: 100 }));
    let calls = 0;
    globalThis.fetch = Object.assign(async () => completedWithQuota(RESET_SECONDS + ++calls * 18_000),
      { preconnect: previousFetch.preconnect });
    const deps = { refreshQuota: async () => {} };
    await runCodexQuotaAutoRefresh(cfg, NOW, deps);
    expect(getAccountQuota("pool-a")).toMatchObject({ shortPercent: 0, shortResetAt: RESET_SECONDS + 18_000 });
    resetCodexQuotaAutoRefreshForTests();
    await runCodexQuotaAutoRefresh(loadConfig(), NOW + 18_000_000, deps);
    expect(getAccountQuotaHistory("pool-a").observations).toHaveLength(2);
    expect(getAccountQuotaHistory("pool-a").observations.every(row => row.source === "response-header" && row.windows[0]?.usedPercent === 0)).toBe(true);
    expect(calls).toBe(2);
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]?.lastFiveHourResetAt).toBe(NOW + 18_000_000);
  });

  test("regression: failed windows survive shifted metadata and restart", async () => {
    let cfg = config();
    writeFileSync(join(testHome, "config.json"), JSON.stringify(cfg));
    let observed = quota();
    let calls = 0;
    const deps = {
      getQuota: (id: string) => id === "pool-a" ? observed : null,
      refreshQuota: async () => {},
      warmAccount: async () => { if (++calls === 1) throw new Error("fixture failure"); },
    };
    await runCodexQuotaAutoRefresh(cfg, NOW, deps);
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]).toMatchObject({
      nextFiveHourResetAt: NOW, nextWeeklyResetAt: NOW,
    });
    observed = quota({ shortResetAt: RESET_SECONDS + 18_000, weeklyResetAt: RESET_SECONDS + 604_800 });
    resetCodexQuotaAutoRefreshForTests();
    cfg = loadConfig();
    await runCodexQuotaAutoRefresh(cfg, NOW + 300_000, deps);
    expect(calls).toBe(2);
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]).toMatchObject({
      lastFiveHourResetAt: NOW, lastWeeklyResetAt: NOW,
    });
    await runCodexQuotaAutoRefresh(cfg, NOW + 300_001, deps);
    expect(calls).toBe(2);
  });

  test("regression: stale idle metadata refresh is bounded and disabled accounts do not probe", async () => {
    const cfg = config();
    let probes = 0;
    let warmups = 0;
    const deps = {
      getQuota: () => null,
      refreshQuota: async () => { probes += 1; },
      warmAccount: async () => { warmups += 1; },
    };
    await runCodexQuotaAutoRefresh(cfg, NOW, deps);
    await runCodexQuotaAutoRefresh(cfg, NOW + 299_999, deps);
    expect(probes).toBe(1);
    await runCodexQuotaAutoRefresh(cfg, NOW + 300_000, deps);
    expect(probes).toBe(2);
    cfg.codexQuotaAutoRefresh = {};
    await runCodexQuotaAutoRefresh(cfg, NOW + 600_000, deps);
    expect(probes).toBe(2);
    expect(warmups).toBe(0);
  });

  test.each(["pool-a", "__main__"])("known deadlines need no metadata polling for %s, including after restart", async accountId => {
    let cfg = config();
    cfg.codexQuotaAutoRefresh = { [accountId]: { fiveHour: true, weekly: true } };
    writeFileSync(join(testHome, "config.json"), JSON.stringify(cfg));
    let observed: StoredAccountQuota | null = quota({
      shortResetAt: RESET_SECONDS + 18_000, weeklyResetAt: RESET_SECONDS + 18_000,
      updatedAt: NOW - 600_000,
    });
    let probes = 0;
    let warmups = 0;
    const deps = {
      getQuota: () => observed,
      refreshQuota: async () => { probes++; },
      warmAccount: async () => {
        warmups++;
        observed = quota({ shortResetAt: RESET_SECONDS + 36_000, weeklyResetAt: RESET_SECONDS + 604_800 });
      },
    };
    await runCodexQuotaAutoRefresh(cfg, NOW, deps);
    resetCodexQuotaAutoRefreshForTests();
    cfg = loadConfig();
    observed = null; // Durable deadlines must work without an in-memory quota snapshot.
    for (let elapsed = 60_000; elapsed < 18_000_000; elapsed += 60_000) {
      await runCodexQuotaAutoRefresh(cfg, NOW + elapsed, deps);
    }
    expect(probes).toBe(0);
    expect(warmups).toBe(0);
    await runCodexQuotaAutoRefresh(cfg, NOW + 18_000_000, deps);
    expect(warmups).toBe(1);
    expect(probes).toBe(0);
    expect(loadConfig().codexQuotaAutoRefresh?.[accountId]).toMatchObject({
      lastFiveHourResetAt: NOW + 18_000_000, lastWeeklyResetAt: NOW + 18_000_000,
      nextFiveHourResetAt: NOW + 36_000_000, nextWeeklyResetAt: NOW + 604_800_000,
    });
    await runCodexQuotaAutoRefresh(cfg, NOW + 18_060_000, deps);
    expect(probes).toBe(0);
    expect(warmups).toBe(1);
  });

  test("missing-window discovery backs off to an hour and stops when passive headers supply it", async () => {
    const cfg = config();
    let observed = quota({ shortResetAt: RESET_SECONDS + 86_400, weeklyResetAt: undefined, updatedAt: NOW - 600_000 });
    let probes = 0;
    const deps = {
      getQuota: () => observed,
      refreshQuota: async () => { probes++; }, // A successful read without the missing field also backs off.
      warmAccount: async () => { throw new Error("not due"); },
    };
    let elapsed = 0;
    await runCodexQuotaAutoRefresh(cfg, NOW, deps);
    for (const delay of [5, 10, 20, 40, 60, 60]) {
      await runCodexQuotaAutoRefresh(cfg, NOW + elapsed + delay * 60_000 - 1, deps);
      const before = probes;
      elapsed += delay * 60_000;
      await runCodexQuotaAutoRefresh(cfg, NOW + elapsed, deps);
      expect(probes).toBe(before + 1);
    }
    expect(probes).toBe(7);
    observed = { ...observed, weeklyResetAt: RESET_SECONDS + 604_800 };
    await runCodexQuotaAutoRefresh(cfg, NOW + elapsed + 60_000, deps);
    await runCodexQuotaAutoRefresh(cfg, NOW + elapsed + 3_600_000, deps);
    expect(probes).toBe(7);
  });

  test("activation without next-window headers discovers the next deadline once", async () => {
    const cfg = config();
    cfg.codexQuotaAutoRefresh = { "pool-a": { fiveHour: true } };
    let observed = quota();
    let probes = 0;
    let warmups = 0;
    const deps = {
      getQuota: () => observed,
      refreshQuota: async () => {
        probes++;
        observed = quota({ shortResetAt: RESET_SECONDS + 18_000 });
      },
      warmAccount: async () => { warmups++; },
      persistCompleted: recordMarkers,
    };
    await runCodexQuotaAutoRefresh(cfg, NOW, deps);
    await runCodexQuotaAutoRefresh(cfg, NOW + 300_000, deps);
    await runCodexQuotaAutoRefresh(cfg, NOW + 600_000, deps);
    expect(warmups).toBe(1);
    expect(probes).toBe(1);
  });

  test("failed activations back off without probing known deadlines", async () => {
    const cfg = config();
    let probes = 0;
    let warmups = 0;
    const deps = {
      getQuota: () => quota({ updatedAt: NOW - 600_000 }),
      refreshQuota: async () => { probes++; },
      warmAccount: async () => { warmups++; throw new Error("fixture failure"); },
    };
    await runCodexQuotaAutoRefresh(cfg, NOW, deps);
    await runCodexQuotaAutoRefresh(cfg, NOW + 300_000, deps);
    await runCodexQuotaAutoRefresh(cfg, NOW + 600_000, deps);
    expect(warmups).toBe(2);
    await runCodexQuotaAutoRefresh(cfg, NOW + 900_000, deps);
    expect(warmups).toBe(3);
    expect(probes).toBe(0);
  });

  test("regression: inference 401 quarantines a time-valid bearer and stops retries", async () => {
    const cfg = config();
    writeFileSync(join(testHome, "config.json"), JSON.stringify(cfg));
    writePoolCredential();
    setAccountQuotaFromParsed("pool-a", quota());
    const request = spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 401 }));
    try {
      const deps = { refreshQuota: async () => {}, persistCompleted: recordMarkers };
      await runCodexQuotaAutoRefresh(cfg, NOW, deps);
      expect(isAccountNeedsReauth("pool-a")).toBe(true);
      await runCodexQuotaAutoRefresh(cfg, NOW + 300_000, deps);
      expect(request).toHaveBeenCalledTimes(1);
      expect(cfg.codexQuotaAutoRefresh?.["pool-a"]?.lastWeeklyResetAt).toBeUndefined();
    } finally { request.mockRestore(); }
  });

  test.each([200, 401])("regression: late HTTP %i cannot publish quota or quarantine replacement credentials", async status => {
    const cfg = config();
    writeFileSync(join(testHome, "config.json"), JSON.stringify(cfg));
    writePoolCredential();
    setAccountQuotaFromParsed("pool-a", quota({ shortPercent: 90 }));
    globalThis.fetch = Object.assign(async () => {
      writePoolCredential("replacement-fixture");
      return status === 200 ? completedWithQuota(RESET_SECONDS + 18_000) : new Response("{}", { status });
    }, { preconnect: previousFetch.preconnect });
    await runCodexQuotaAutoRefresh(cfg, NOW, { refreshQuota: async () => {}, persistCompleted: recordMarkers });
    expect(isAccountNeedsReauth("pool-a")).toBe(false);
    expect(getAccountQuota("pool-a")).toMatchObject({ shortPercent: 90, shortResetAt: RESET_SECONDS });
    expect(cfg.codexQuotaAutoRefresh?.["pool-a"]?.lastFiveHourResetAt).toBeUndefined();
  });

  test("detects only reported 5-hour and weekly capabilities", () => {
    const cfg = config();
    expect(codexQuotaAutoRefreshStatus(cfg, "pool-a", quota())).toEqual({
      fiveHourAvailable: true,
      weeklyAvailable: true,
      fiveHourEnabled: true,
      weeklyEnabled: true,
    });
    expect(codexQuotaAutoRefreshStatus(cfg, "pool-a", quota({ shortWindowSeconds: 3600 })))
      .toMatchObject({ fiveHourAvailable: false, weeklyAvailable: true });
  });

  test("accepts reset timestamps in seconds or milliseconds and ignores completed windows", () => {
    const cfg = config();
    expect(dueCodexQuotaAutoRefreshWindows(cfg, "pool-a", quota(), NOW)).toEqual({
      fiveHour: NOW,
      weekly: NOW,
    });
    expect(dueCodexQuotaAutoRefreshWindows(
      cfg,
      "pool-a",
      quota({ shortResetAt: NOW, weeklyResetAt: NOW }),
      NOW,
    )).toEqual({ fiveHour: NOW, weekly: NOW });
    expect(dueCodexQuotaAutoRefreshWindows(
      cfg,
      "pool-a",
      quota(),
      NOW,
      { fiveHour: RESET_SECONDS, weekly: RESET_SECONDS },
    )).toBeNull();
  });

  test.each([
    [RESET_SECONDS, NOW],
    [NOW, RESET_SECONDS],
  ])("deduplicates saved and completed markers across units (%i -> %i)", (marker, observed) => {
    const cfg = config();
    const snapshot = quota({ shortResetAt: observed, weeklyResetAt: observed });
    expect(dueCodexQuotaAutoRefreshWindows(cfg, "pool-a", snapshot, NOW, {
      fiveHour: marker,
      weekly: marker,
    })).toBeNull();
    cfg.codexQuotaAutoRefresh = {
      "pool-a": { fiveHour: true, weekly: true, lastFiveHourResetAt: marker, lastWeeklyResetAt: marker },
    };
    expect(dueCodexQuotaAutoRefreshWindows(cfg, "pool-a", snapshot, NOW)).toBeNull();
    expect(dueCodexQuotaAutoRefreshWindows(cfg, "pool-a", quota({
      shortResetAt: RESET_SECONDS + 1,
      weeklyResetAt: NOW + 1000,
    }), NOW)).toBeNull();
    expect(dueCodexQuotaAutoRefreshWindows(cfg, "pool-a", quota({
      shortResetAt: RESET_SECONDS + 1,
      weeklyResetAt: NOW + 1000,
    }), NOW + 1000)).toEqual({ fiveHour: NOW + 1000, weekly: NOW + 1000 });
  });

  test.each([
    [RESET_SECONDS, NOW],
    [NOW, RESET_SECONDS],
  ])("persists canonical markers and avoids warmup after a unit change and restart (%i -> %i)", async (first, second) => {
    const cfg = config();
    writeFileSync(join(testHome, "config.json"), JSON.stringify(cfg));
    let observed = first;
    let warmups = 0;
    const deps = {
      getQuota: (id: string) => id === "pool-a"
        ? quota({ shortResetAt: observed, weeklyResetAt: observed }) : null,
      warmAccount: async () => { warmups += 1; },
    };
    await runCodexQuotaAutoRefresh(cfg, NOW, deps);
    expect(readConfigDiagnostics().config.codexQuotaAutoRefresh?.["pool-a"]).toMatchObject({
      lastFiveHourResetAt: NOW,
      lastWeeklyResetAt: NOW,
    });
    observed = second;
    await runCodexQuotaAutoRefresh(cfg, NOW + 1, deps);
    resetCodexQuotaAutoRefreshForTests();
    await runCodexQuotaAutoRefresh(loadConfig(), NOW + 2, deps);
    expect(warmups).toBe(1);
    observed = RESET_SECONDS + 1;
    await runCodexQuotaAutoRefresh(loadConfig(), NOW + 1000, deps);
    expect(warmups).toBe(2);
    expect(readConfigDiagnostics().config.codexQuotaAutoRefresh?.["pool-a"]).toMatchObject({
      lastFiveHourResetAt: NOW + 1000,
      lastWeeklyResetAt: NOW + 1000,
    });
  });

  test("coalesces simultaneous windows into one warmup and persists both markers", async () => {
    const cfg = config();
    const warmed: string[] = [];
    await runCodexQuotaAutoRefresh(cfg, NOW, {
      getQuota: id => id === "pool-a" ? quota() : null,
      warmAccount: async (_config, id) => { warmed.push(id); },
      persistCompleted: recordMarkers,
    });
    await runCodexQuotaAutoRefresh(cfg, NOW + 1, {
      getQuota: id => id === "pool-a" ? quota() : null,
      warmAccount: async (_config, id) => { warmed.push(id); },
      persistCompleted: recordMarkers,
    });
    expect(warmed).toEqual(["pool-a"]);
    expect(cfg.codexQuotaAutoRefresh?.["pool-a"]).toMatchObject({
      lastFiveHourResetAt: NOW,
      lastWeeklyResetAt: NOW,
    });
  });

  test("only false skips completion and backoff; existing void success still completes", async () => {
    const cfg = config();
    let attempts = 0;
    let writes = 0;
    const deps = {
      getQuota: (id: string) => id === "pool-a" ? quota() : null,
      warmAccount: async (): Promise<void | false> => {
        attempts += 1;
        if (attempts === 1) return false;
      },
      persistCompleted: (target: OcxConfig, id: string, completed: CodexQuotaAutoRefreshWindows) => {
        writes += 1;
        return recordMarkers(target, id, completed);
      },
    };
    await runCodexQuotaAutoRefresh(cfg, NOW, deps);
    expect(writes).toBe(0);
    expect(cfg.codexQuotaAutoRefresh?.["pool-a"]?.lastWeeklyResetAt).toBeUndefined();
    await runCodexQuotaAutoRefresh(cfg, NOW + 1, deps);
    expect(attempts).toBe(2);
    expect(writes).toBe(1);
    expect(cfg.codexQuotaAutoRefresh?.["pool-a"]?.lastWeeklyResetAt).toBe(NOW);
  });

  test("does not schedule pool-account warmups in Direct mode", async () => {
    const cfg = config();
    cfg.providers.openai.codexAccountMode = "direct";
    const warmed: string[] = [];
    await runCodexQuotaAutoRefresh(cfg, NOW, {
      getQuota: id => id === "pool-a" ? quota() : null,
      warmAccount: async (_config, id) => { warmed.push(id); },
      persistCompleted: recordMarkers,
    });
    expect(warmed).toEqual([]);
  });

  test("retries a failed marker write without sending a second warmup", async () => {
    const cfg = config();
    let warmups = 0;
    let writes = 0;
    let observed = RESET_SECONDS;
    const persist = (target: OcxConfig, id: string, completed: CodexQuotaAutoRefreshWindows) => {
      writes += 1;
      return writes > 2 ? recordMarkers(target, id, completed) : false;
    };
    const deps = {
      getQuota: (id: string) => id === "pool-a"
        ? quota({ shortResetAt: observed, weeklyResetAt: observed }) : null,
      warmAccount: async () => { warmups += 1; },
      persistCompleted: persist,
    };
    await runCodexQuotaAutoRefresh(cfg, NOW, deps);
    observed = NOW;
    await runCodexQuotaAutoRefresh(cfg, NOW + 1, deps);
    expect(warmups).toBe(1);
    expect(writes).toBe(2);
    await runCodexQuotaAutoRefresh(cfg, NOW + 2, deps);
    expect(warmups).toBe(1);
    expect(writes).toBe(3);
    expect(cfg.codexQuotaAutoRefresh?.["pool-a"]).toMatchObject({
      lastFiveHourResetAt: NOW,
      lastWeeklyResetAt: NOW,
    });
    // Equivalent legacy markers must not cause another persistence attempt either.
    cfg.codexQuotaAutoRefresh = {
      "pool-a": { fiveHour: true, weekly: true, lastFiveHourResetAt: RESET_SECONDS, lastWeeklyResetAt: RESET_SECONDS },
    };
    await runCodexQuotaAutoRefresh(cfg, NOW + 3, deps);
    expect(warmups).toBe(1);
    expect(writes).toBe(3);
  });

  test("backs a failed main-account claim or warmup off for five minutes", async () => {
    const cfg = config();
    cfg.codexQuotaAutoRefresh = { __main__: { fiveHour: true, weekly: true } };
    let attempts = 0;
    const deps = {
      getQuota: (id: string) => id === "__main__" ? quota() : null,
      warmAccount: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("busy");
      },
      persistCompleted: recordMarkers,
    };
    await runCodexQuotaAutoRefresh(cfg, NOW, deps);
    await runCodexQuotaAutoRefresh(cfg, NOW + 5 * 60_000 - 1, deps);
    await runCodexQuotaAutoRefresh(cfg, NOW + 5 * 60_000, deps);
    expect(attempts).toBe(2);
    expect(cfg.codexQuotaAutoRefresh?.__main__?.lastFiveHourResetAt).toBe(NOW);
  });

  test("settings route persists supported toggles and rejects unavailable windows", async () => {
    const cfg = config();
    cfg.codexQuotaAutoRefresh = {};
    setAccountQuotaFromParsed("pool-a", quota({
      shortResetAt: Math.floor(Date.now() / 1000) + 3600,
      weeklyResetAt: Math.floor(Date.now() / 1000) + 3600,
    }));
    const enabled = await putSettings(cfg, {
      codexQuotaAutoRefresh: { id: "pool-a", window: "fiveHour", enabled: true },
    });
    expect(enabled?.status).toBe(200);
    expect(cfg.codexQuotaAutoRefresh?.["pool-a"]?.fiveHour).toBe(true);

    clearAccountQuota();
    const rejected = await putSettings(cfg, {
      codexQuotaAutoRefresh: { id: "pool-a", window: "weekly", enabled: true },
    });
    expect(rejected?.status).toBe(409);
  });

  test("malformed sibling holds cannot reauthorize an uncertain start", async () => {
    const { cfg, now, first, publish, zero, calls, deps } = idleFixture();
    const weekly = zero(now).weeklyResetAt;
    const fiveHour = now + 18_000_000;
    const raw = { ...cfg, codexQuotaActivationHolds: {
      "pool-a": { weekly, fiveHour: -1 }, "pool-b": { fiveHour, weekly: "invalid" },
      "pool-c": null, constructor: { weekly }, __main__: { weekly }, "pool-d": { weekly: 0.5 },
    } };
    writeFileSync(join(testHome, "config.json"), JSON.stringify(raw));
    const parsed = loadConfig();
    expect(parsed.codexQuotaActivationHolds).toEqual({ "pool-a": { weekly }, "pool-b": { fiveHour } });
    publish(first, zero(first));
    publish(now, zero(now));
    await runCodexQuotaAutoRefresh(parsed, now, deps);
    expect(calls.warm).toBe(0);
  });

  test("degrades reserved quota-map keys with a warning and rejects them at write boundaries", () => {
    const raw = '{"providers":{"openai":{"adapter":"openai-responses",'
      + '"baseUrl":"https://chatgpt.com/backend-api/codex","authMode":"forward"}},'
      + '"defaultProvider":"openai","codexQuotaAutoRefresh":{"__proto__":{"weekly":true}}}';
    writeFileSync(join(testHome, "config.json"), raw);

    const diagnostics = readConfigDiagnostics();
    expect(diagnostics.config.codexQuotaAutoRefresh).toBeUndefined();
    expect(diagnostics.warnings).toContainEqual(expect.stringContaining("automatic quota-window activation is disabled"));
    expect(validateConfigCandidate(JSON.parse(raw))).toMatchObject({
      ok: false,
      error: expect.stringContaining("codexQuotaAutoRefresh"),
    });

    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(loadConfig().codexQuotaAutoRefresh).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("automatic quota-window activation is disabled"));
    } finally {
      warn.mockRestore();
    }
  });

  test("loads valid quota settings and rejects malformed entries without discarding config", () => {
    const valid = config();
    valid.codexQuotaAutoRefresh = {
      "pool-a": { fiveHour: true, lastFiveHourResetAt: RESET_SECONDS },
    };
    writeFileSync(join(testHome, "config.json"), JSON.stringify(valid));
    expect(readConfigDiagnostics().config.codexQuotaAutoRefresh).toEqual(valid.codexQuotaAutoRefresh);
    expect(validateConfigCandidate(valid)).toMatchObject({ ok: true });

    for (const codexQuotaAutoRefresh of [
      { "pool-a": true },
      { "pool-a": { weekly: true, lastWeeklyResetAt: -1 } },
      { "bad/id": { weekly: true } },
    ]) {
      const malformed = { ...config(), codexQuotaAutoRefresh };
      writeFileSync(join(testHome, "config.json"), JSON.stringify(malformed));
      const diagnostics = readConfigDiagnostics();
      expect(diagnostics.config.codexQuotaAutoRefresh).toBeUndefined();
      expect(diagnostics.warnings).toContainEqual(
        expect.stringContaining("automatic quota-window activation is disabled"),
      );
      expect(validateConfigCandidate(malformed)).toMatchObject({
        ok: false,
        error: expect.stringContaining("codexQuotaAutoRefresh"),
      });
    }
  });
});
