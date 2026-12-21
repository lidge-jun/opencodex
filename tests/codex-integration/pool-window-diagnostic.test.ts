import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  diagnosePoolWindows,
  POOL_FIVE_HOUR_WINDOW_MS,
  POOL_FIVE_HOUR_WINDOW_SECONDS,
  type PoolWindowDiagnosticAccount,
  type PoolWindowDiagnosticSample,
  type PoolWindowDiagnosticWindow,
} from "../../src/codex/pool-window-diagnostic";
import { cmdAccountHistory } from "../../src/cli/account-history";
import type { AccountDeps } from "../../src/cli/account-api";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const H = 3_600_000;
const M = 60_000;
const D = 24 * H;
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);

function short(usedPercent: number, resetAtMs: number | undefined, windowSeconds: number | undefined = POOL_FIVE_HOUR_WINDOW_SECONDS,
  family: "account" | "spark" = "account"): PoolWindowDiagnosticWindow {
  return {
    family, window: "short", usedPercent,
    ...(resetAtMs !== undefined ? { resetAtMs } : {}),
    ...(windowSeconds !== undefined ? { windowSeconds } : {}),
  };
}

function weekly(usedPercent: number, resetAtMs: number | undefined = NOW + 3 * D): PoolWindowDiagnosticWindow {
  return { family: "account", window: "weekly", usedPercent, ...(resetAtMs !== undefined ? { resetAtMs } : {}) };
}

function sample(observedAt: number, windows: PoolWindowDiagnosticWindow[], credentialGeneration = 1): PoolWindowDiagnosticSample {
  return { observedAt, source: "wham", credentialGeneration, windows };
}

function stableSamples(resetAtMs: number, options: {
  usedPercent?: number; weeklyUsed?: number; weeklyReset?: number; observedAt?: number; previousAt?: number;
  generation?: number; shortSeconds?: number; shortFamily?: "account" | "spark"; omitShort?: boolean; omitReset?: boolean;
  omitWeekly?: boolean;
} = {}): PoolWindowDiagnosticSample[] {
  const generation = options.generation ?? 1;
  const observedAt = options.observedAt ?? NOW - 5 * M;
  const previousAt = options.previousAt ?? NOW - 15 * M;
  const windows = [
    ...(options.omitShort ? [] : [short(options.usedPercent ?? 20, options.omitReset ? undefined : resetAtMs,
      options.shortSeconds, options.shortFamily)]),
    ...(options.omitWeekly ? [] : [weekly(options.weeklyUsed ?? 10, options.weeklyReset ?? NOW + 3 * D)]),
  ];
  return [sample(previousAt, windows, generation), sample(observedAt, windows, generation)];
}

function account(id: string, samples: PoolWindowDiagnosticSample[], overrides: Partial<PoolWindowDiagnosticAccount> = {}): PoolWindowDiagnosticAccount {
  return { accountId: id, logLabel: `p${id.slice(-6).padStart(6, "0")}`, paused: false, planExcluded: false,
    needsReauth: false, credentialGeneration: 1, samples, ...overrides };
}

function phaseAccounts(count: number): PoolWindowDiagnosticAccount[] {
  const step = POOL_FIVE_HOUR_WINDOW_MS / count;
  const firstStart = NOW - POOL_FIVE_HOUR_WINDOW_MS + step / 2;
  return Array.from({ length: count }, (_, index) => {
    const start = firstStart + index * step;
    const reset = start + POOL_FIVE_HOUR_WINDOW_MS;
    return account(`pool-${index + 1}`, stableSamples(reset));
  });
}

describe("read-only pool-window diagnostic planner (#7206)", () => {
  test.each([2, 3, 5])("N=%i comparable accounts produce observed phases and a hypothetical 300/N gap", count => {
    const result = diagnosePoolWindows({ now: NOW, accounts: phaseAccounts(count) });
    const expectedGap = 300 / count;
    expect(result.coverage).toEqual({
      configured: count, comparable: count, stale: 0, missing: 0, weeklyBlocked: 0,
      weeklyUnverified: 0, windowUnknown: 0, excluded: 0,
    });
    expect(result.rows.every(row => row.status === "comparable" && row.reason === undefined)).toBe(true);
    expect(result.observed.comparableAccounts).toBe(count);
    expect(result.observed.phases).toHaveLength(count);
    expect(result.observed.phases.every(phase => phase.windowSeconds === POOL_FIVE_HOUR_WINDOW_SECONDS
      && phase.windowStartedAtMs === phase.resetAtMs - POOL_FIVE_HOUR_WINDOW_MS)).toBe(true);
    expect(result.observed.cyclicGapsMinutes).toEqual(Array.from({ length: count }, () => expectedGap));
    expect(result.hypothetical).toMatchObject({
      kind: "hypothetical", executes: false, activationSemantics: "unverified",
      suggestedAdjacentGapMinutes: expectedGap,
      recommendation: "insufficient-evidence-to-propose-activation-time",
    });
    expect(result.hypothetical.note).toContain("Hypothetical");
  });

  test("drift after real usage replaces the observed phase instead of treating it as a sliding reset", () => {
    const oldReset = NOW + 2 * H;
    const newReset = NOW + 4 * H;
    const drifted = account("pool-a", [
      sample(NOW - 20 * M, [short(30, oldReset), weekly(10)], 1),
      sample(NOW - 5 * M, [short(55, newReset), weekly(10)], 1),
    ]);
    const stable = account("pool-b", stableSamples(NOW + 3 * H));
    const result = diagnosePoolWindows({ now: NOW, accounts: [drifted, stable] });
    expect(result.rows.find(row => row.accountId === "pool-a")).toMatchObject({
      status: "comparable",
      observed: { resetAtMs: newReset, windowStartedAtMs: newReset - POOL_FIVE_HOUR_WINDOW_MS, usedPercent: 55 },
    });
    expect(result.observed.phases.find(phase => phase.accountId === "pool-a")?.resetAtMs).toBe(newReset);
    expect(result.coverage.comparable).toBe(2);
  });

  test("a newer WHAM absence retires an earlier short point from the cohort", () => {
    const reset = NOW + 2 * H;
    const accountWithRetiredWindow = account("pool-a", [
      sample(NOW - 15 * M, [short(20, reset), weekly(10)], 1),
      sample(NOW - 5 * M, [weekly(10)], 1),
    ]);
    const result = diagnosePoolWindows({ now: NOW, accounts: [accountWithRetiredWindow] });
    expect(result.rows[0]).toMatchObject({ status: "missing", reason: "no_short_window" });
    expect(result.observed.phases).toEqual([]);
    expect(result.coverage.comparable).toBe(0);
  });

  test("a response-header omission preserves the earlier short point", () => {
    const reset = NOW + 2 * H;
    const accountWithPartialHeader = account("pool-a", [
      sample(NOW - 15 * M, [short(20, reset), weekly(10)], 1),
      { observedAt: NOW - 5 * M, source: "response-header", credentialGeneration: 1, windows: [weekly(10)] },
    ]);
    const result = diagnosePoolWindows({ now: NOW, accounts: [accountWithPartialHeader] });
    expect(result.rows[0]).toMatchObject({ status: "comparable", observed: { usedPercent: 20, resetAtMs: reset } });
    expect(result.observed.phases).toHaveLength(1);
  });

  test("cohort replacement and exclusions recompute N from current evidence", () => {
    const oldGeneration = account("pool-a", stableSamples(NOW + 2 * H, { generation: 1 }), { credentialGeneration: 2 });
    const fresh = account("pool-b", stableSamples(NOW + 3 * H));
    const paused = account("pool-c", stableSamples(NOW + 4 * H), { paused: true });
    const planExcluded = account("pool-d", stableSamples(NOW + 4 * H), { planExcluded: true });
    const reauth = account("pool-e", stableSamples(NOW + 4 * H), { needsReauth: true });
    const result = diagnosePoolWindows({ now: NOW, accounts: [oldGeneration, fresh, paused, planExcluded, reauth] });
    expect(result.rows.find(row => row.accountId === "pool-a")).toMatchObject({ status: "missing", reason: "no_history" });
    expect(result.rows.find(row => row.accountId === "pool-c")).toMatchObject({ status: "excluded", reason: "paused" });
    expect(result.rows.find(row => row.accountId === "pool-d")).toMatchObject({ status: "excluded", reason: "plan_excluded" });
    expect(result.rows.find(row => row.accountId === "pool-e")).toMatchObject({ status: "excluded", reason: "needs_reauth" });
    expect(result.coverage).toMatchObject({ configured: 5, comparable: 1, missing: 1, excluded: 3 });
    expect(result.observed.comparableAccounts).toBe(1);
    expect(result.hypothetical.suggestedAdjacentGapMinutes).toBeNull();
    expect(result.hypothetical.recommendation).toBe("insufficient-comparable-evidence");
  });

  test("weekly exhaustion, missing/stale weekly evidence and reset rollover are reported separately", () => {
    const exhausted = account("pool-a", stableSamples(NOW + 2 * H, { weeklyUsed: 100, weeklyReset: NOW + 2 * D }));
    const missingWeekly = account("pool-b", stableSamples(NOW + 2 * H, { omitWeekly: true }));
    const staleWeekly = account("pool-c", [
      sample(NOW - 5 * M, [short(20, NOW + 2 * H)], 1),
      sample(NOW - 40 * M, [short(20, NOW + 2 * H), weekly(10)], 1),
    ]);
    const elapsedWeekly = account("pool-d", stableSamples(NOW + 2 * H, { weeklyUsed: 20, weeklyReset: NOW - M }));
    const result = diagnosePoolWindows({ now: NOW, accounts: [exhausted, missingWeekly, staleWeekly, elapsedWeekly] });
    expect(result.rows.find(row => row.accountId === "pool-a")).toMatchObject({ status: "weekly_blocked", reason: "weekly_exhausted" });
    expect(result.rows.find(row => row.accountId === "pool-b")).toMatchObject({ status: "weekly_unverified", reason: "weekly_missing" });
    expect(result.rows.find(row => row.accountId === "pool-c")).toMatchObject({ status: "weekly_unverified", reason: "weekly_stale" });
    expect(result.rows.find(row => row.accountId === "pool-d")).toMatchObject({ status: "weekly_unverified", reason: "weekly_reset_elapsed" });
    expect(result.coverage).toMatchObject({ weeklyBlocked: 1, weeklyUnverified: 3, comparable: 0 });
  });

  test("stale, missing, unsupported, elapsed, sliding and restart-absent evidence fail safely", () => {
    const stale = account("pool-a", stableSamples(NOW + 2 * H, { observedAt: NOW - 40 * M, previousAt: NOW - 55 * M }));
    const noHistory = account("pool-b", []);
    const noShort = account("pool-c", [sample(NOW - 5 * M, [weekly(10)], 1)]);
    const wrongDuration = account("pool-d", stableSamples(NOW + 2 * H, { shortSeconds: 3600 }));
    const sparkScope = account("pool-e", stableSamples(NOW + 2 * H, { shortFamily: "spark" }));
    const resetElapsed = account("pool-f", stableSamples(NOW - 10 * M));
    const resetMissing = account("pool-g", stableSamples(NOW + 2 * H, { omitReset: true }));
    const sliding = account("pool-h", [
      sample(NOW - 10 * M, [short(0, NOW + 290 * M), weekly(5)], 1),
      sample(NOW - 5 * M, [short(0, NOW + 295 * M), weekly(5)], 1),
    ]);
    const result = diagnosePoolWindows({ now: NOW, accounts: [stale, noHistory, noShort, wrongDuration, sparkScope, resetElapsed, resetMissing, sliding] });
    expect(result.rows.find(row => row.accountId === "pool-a")).toMatchObject({ status: "stale", reason: "stale_evidence" });
    expect(result.rows.find(row => row.accountId === "pool-b")).toMatchObject({ status: "missing", reason: "no_history" });
    expect(result.rows.find(row => row.accountId === "pool-c")).toMatchObject({ status: "missing", reason: "no_short_window" });
    expect(result.rows.find(row => row.accountId === "pool-d")).toMatchObject({ status: "window_unknown", reason: "unsupported_window" });
    expect(result.rows.find(row => row.accountId === "pool-e")).toMatchObject({ status: "window_unknown", reason: "unsupported_window" });
    expect(result.rows.find(row => row.accountId === "pool-f")).toMatchObject({ status: "window_unknown", reason: "reset_elapsed" });
    expect(result.rows.find(row => row.accountId === "pool-g")).toMatchObject({ status: "missing", reason: "reset_missing" });
    expect(result.rows.find(row => row.accountId === "pool-h")).toMatchObject({ status: "window_unknown", reason: "sliding_reset" });
    expect(result.coverage).toEqual({
      configured: 8, comparable: 0, stale: 1, missing: 3, weeklyBlocked: 0,
      weeklyUnverified: 0, windowUnknown: 4, excluded: 0,
    });
    expect(result.observed.phases).toEqual([]);
    expect(result.observed.cyclicGapsMinutes).toEqual([]);
    expect(result.hypothetical.suggestedAdjacentGapMinutes).toBeNull();
  });

  test("zero usage with a fresh stable future reset is an observed phase, not an unstarted claim", () => {
    const result = diagnosePoolWindows({ now: NOW, accounts: [account("pool-a", stableSamples(NOW + 2 * H, { usedPercent: 0 }))] });
    expect(result.rows[0]).toMatchObject({ status: "comparable", observed: { usedPercent: 0 } });
    expect(result.rows[0]).not.toHaveProperty("unstarted");
  });

  test("a lone zero-usage observation with a future reset stays unknown", () => {
    const lone = account("pool-a", [sample(NOW - 5 * M, [short(0, NOW + 2 * H), weekly(5)], 1)]);
    const result = diagnosePoolWindows({ now: NOW, accounts: [lone] });
    expect(result.rows[0]).toMatchObject({ status: "window_unknown", reason: "zero_usage_unconfirmed" });
    expect(result.coverage).toMatchObject({ comparable: 0, windowUnknown: 1 });
    expect(result.observed.cyclicGapsMinutes).toEqual([]);
    expect(result.hypothetical.suggestedAdjacentGapMinutes).toBeNull();
  });

  test("a short-span zero-usage pair does not confirm a stable reset", () => {
    const shortSpan = account("pool-a", [
      sample(NOW - 2 * M, [short(0, NOW + 2 * H), weekly(5)], 1),
      sample(NOW - M, [short(0, NOW + 2 * H + M), weekly(5)], 1),
    ]);
    const result = diagnosePoolWindows({ now: NOW, accounts: [shortSpan] });
    expect(result.rows[0]).toMatchObject({ status: "window_unknown", reason: "zero_usage_unconfirmed" });
    expect(result.coverage).toMatchObject({ comparable: 0, windowUnknown: 1 });
    expect(result.observed.cyclicGapsMinutes).toEqual([]);
    expect(result.hypothetical.suggestedAdjacentGapMinutes).toBeNull();
  });

  test("sliding-like zero-usage movement is rejected while small jitter remains corroborated", () => {
    const latestAt = NOW - M;
    const earlierAt = latestAt - 121_000;
    const reset = NOW + 2 * H;
    const sliding = account("pool-a", [
      sample(earlierAt, [short(0, reset - 120_000), weekly(5)], 1),
      sample(latestAt, [short(0, reset), weekly(5)], 1),
    ]);
    const jitter = account("pool-b", [
      sample(earlierAt, [short(0, reset - 1_000), weekly(5)], 1),
      sample(latestAt, [short(0, reset), weekly(5)], 1),
    ]);
    const result = diagnosePoolWindows({ now: NOW, accounts: [sliding, jitter] });
    expect(result.rows.find(row => row.accountId === "pool-a")).toMatchObject({ status: "window_unknown", reason: "sliding_reset" });
    expect(result.rows.find(row => row.accountId === "pool-b")).toMatchObject({ status: "comparable", observed: { usedPercent: 0 } });
    expect(result.coverage).toMatchObject({ comparable: 1, windowUnknown: 1 });
  });

  test("a genuine rollover is not classified as a sliding reset", () => {
    const at = (hour: number, minute: number) => Date.UTC(2026, 11, 20, hour, minute);
    const rollover = account("pool-a", [
      sample(at(6, 55), [short(40, at(9, 0)), weekly(10)], 1),
      sample(at(11, 55), [short(20, at(14, 0)), weekly(10)], 1),
    ]);
    const result = diagnosePoolWindows({ now: at(12, 0), accounts: [rollover] });
    expect(result.rows[0]).toMatchObject({
      status: "comparable",
      observed: { resetAtMs: at(14, 0), windowStartedAtMs: at(9, 0) },
    });
  });

  test("an intermediate observation cannot hide an established sliding reset", () => {
    const sliding = account("pool-a", [
      sample(NOW - 10 * M, [short(0, NOW + 290 * M), weekly(5)], 1),
      sample(NOW - 6 * M, [short(0, NOW + 294 * M), weekly(5)], 1),
      sample(NOW - 5 * M, [short(0, NOW + 295 * M), weekly(5)], 1),
    ]);
    const result = diagnosePoolWindows({ now: NOW, accounts: [sliding] });
    expect(result.rows[0]).toMatchObject({ status: "window_unknown", reason: "sliding_reset" });
  });
});

describe("pool-window diagnostic route and CLI (#7206)", () => {
  let home = "";
  let isolated: IsolatedCodexHome | null = null;
  let previousHome: string | undefined;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    previousHome = process.env.OPENCODEX_HOME;
    isolated = installIsolatedCodexHome("ocx-pool-window-codex-");
    home = mkdtempSync(join(tmpdir(), "ocx-pool-window-"));
    process.env.OPENCODEX_HOME = home;
    globalThis.fetch = (async () => new Response(null, { status: 503 })) as unknown as typeof fetch;
  });

  afterEach(async () => {
    const { clearAccountQuota } = await import("../../src/codex/quota");
    clearAccountQuota();
    globalThis.fetch = originalFetch;
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    isolated?.restore();
    isolated = null;
    removeTreeWithRetry(home);
  });

  test("snapshot reauthentication check preserves account-wide and generation-scoped quarantine", async () => {
    const { markAccountNeedsReauth, clearAccountNeedsReauth, isAccountNeedsReauthForRecord } = await import("../../src/codex/account-runtime-state");
    const wide = "snapshot-reauth-wide";
    const scoped = "snapshot-reauth-scoped";
    const credential = { accessToken: "a", refreshToken: "r", expiresAt: 1, chatgptAccountId: "c" };
    try {
      markAccountNeedsReauth(wide);
      expect(isAccountNeedsReauthForRecord(wide, null)).toBe(true);
      markAccountNeedsReauth(scoped, Number.MAX_SAFE_INTEGER, 7);
      expect(isAccountNeedsReauthForRecord(scoped, { credential, generation: 7 })).toBe(true);
      expect(isAccountNeedsReauthForRecord(scoped, { credential, generation: 6 })).toBe(false);
      expect(isAccountNeedsReauthForRecord(scoped, null)).toBe(false);
    } finally {
      clearAccountNeedsReauth(wide);
      clearAccountNeedsReauth(scoped);
    }
  });

  test("API projects cached pool rows without secrets, upstream calls, refresh or warmup", async () => {
    const { loadConfig, saveConfig } = await import("../../src/config");
    const { capturePoolQuotaWriter, readCodexAccountRecord, saveCodexAccountCredential } = await import("../../src/codex/account-store");
    const { setAccountQuotaFromParsed } = await import("../../src/codex/quota");
    const { handleCodexAuthAPI } = await import("../../src/codex/auth-api/routes");
    const autoRefresh = await import("../../src/codex/quota-auto-refresh");
    const warmup = await import("../../src/codex/warmup");
    const { markAccountNeedsReauth, clearAccountNeedsReauth } = await import("../../src/codex/account-runtime-state");
    const now = Date.now();
    saveConfig({ port: 0, hostname: "127.0.0.1", defaultProvider: "openai",
      providers: { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" } },
      codexAccounts: [
        { id: "pool-a", email: "a@example.test", isMain: false, plan: "plus" },
        { id: "pool-b", email: "b@example.test", isMain: false, plan: "plus" },
        { id: "pool-paused", email: "paused@example.test", isMain: false, plan: "plus" },
        { id: "pool-reauth", email: "reauth@example.test", isMain: false, plan: "plus" },
      ],
      pausedCodexAccountIds: ["pool-paused"] } as never);
    const seed = (id: string, resetAt: number) => {
      saveCodexAccountCredential(id, { accessToken: `access-${id}`, refreshToken: `refresh-${id}`,
        expiresAt: now + H, chatgptAccountId: `acct-${id}` });
      const record = readCodexAccountRecord(id)!;
      const writer = capturePoolQuotaWriter(id, { ...record.credential!, generation: record.generation })!;
      const raw = { shortPercent: 20, shortResetAt: resetAt, shortWindowSeconds: POOL_FIVE_HOUR_WINDOW_SECONDS,
        weeklyPercent: 10, weeklyResetAt: now + 3 * D };
      for (const observedAt of [now - 15 * M, now - 5 * M]) {
        setAccountQuotaFromParsed(id, raw, undefined, undefined, raw, { writer, observedAt, source: "wham", raw });
      }
      return { writer, generation: record.generation };
    };
    const seededA = seed("pool-a", now + 60 * M);
    seed("pool-b", now + 210 * M);
    const seededReauth = seed("pool-reauth", now + 120 * M);
    markAccountNeedsReauth("pool-reauth", undefined, seededReauth.generation);
    let networkCalls = 0;
    globalThis.fetch = (async () => { networkCalls++; throw new Error("upstream network is forbidden"); }) as unknown as typeof fetch;
    const warmSpy = spyOn(warmup, "warmCodexAccount");
    const refreshSpy = spyOn(autoRefresh, "runCodexQuotaAutoRefresh");
    const { registerDecisionQuotaSink } = await import("../../src/lib/decision-quota-sink");
    let storeLoadedNotifications = 0;
    let detachSink: (() => void) | null = registerDecisionQuotaSink({
      codexStoreLoaded: () => { storeLoadedNotifications++; },
    } as never);
    try {
      const request = new Request("http://localhost/api/codex-auth/quota/pool-windows");
      const response = await handleCodexAuthAPI(request, new URL(request.url), loadConfig());
      expect(response?.status).toBe(200);
      const body = await response!.json() as Awaited<ReturnType<typeof diagnosePoolWindows>>;
      expect(body.coverage).toMatchObject({ configured: 4, comparable: 2, excluded: 2 });
      expect(body.rows.find(row => row.accountId === "pool-a")).toMatchObject({
        status: "comparable",
        observed: { windowStartedAtMs: now + 60 * M - POOL_FIVE_HOUR_WINDOW_MS },
      });
      expect(body.rows.find(row => row.accountId === "pool-paused")).toMatchObject({ status: "excluded", reason: "paused" });
      expect(body.rows.find(row => row.accountId === "pool-reauth")).toMatchObject({ status: "excluded", reason: "needs_reauth" });
      expect(body.observed.cyclicGapsMinutes).toEqual([150, 150]);
      expect(body.hypothetical).toMatchObject({
        kind: "hypothetical", executes: false, activationSemantics: "unverified",
        suggestedAdjacentGapMinutes: 150,
        recommendation: "insufficient-evidence-to-propose-activation-time",
      });
      const serialized = JSON.stringify(body);
      for (const privateValue of ["access-pool-a", "refresh-pool-a", "acct-pool-a", seededA.writer.historyIdentity!, "credentialGeneration"]) {
        expect(serialized).not.toContain(privateValue);
      }
      expect(networkCalls).toBe(0);
      expect(warmSpy).not.toHaveBeenCalled();
      expect(refreshSpy).not.toHaveBeenCalled();
      expect(storeLoadedNotifications).toBe(0);

      const withQuery = new Request("http://localhost/api/codex-auth/quota/pool-windows?accountId=pool-a");
      const rejected = await handleCodexAuthAPI(withQuery, new URL(withQuery.url), loadConfig());
      expect(rejected?.status).toBe(400);
      await rejected!.text();
      expect(storeLoadedNotifications).toBe(0);
      detachSink();
      detachSink = null;

      // A same-account credential refresh advances generation but retains publication identity:
      // old-generation samples must not be stitched into the current cohort.
      saveCodexAccountCredential("pool-a", { accessToken: "access-pool-a-2", refreshToken: "refresh-pool-a-2",
        expiresAt: now + H, chatgptAccountId: "acct-pool-a" });
      expect(readCodexAccountRecord("pool-a")!.generation).toBeGreaterThan(seededA.generation);
      detachSink = registerDecisionQuotaSink({
        codexStoreLoaded: () => { storeLoadedNotifications++; },
      } as never);
      const afterRefreshRequest = new Request("http://localhost/api/codex-auth/quota/pool-windows");
      const afterRefresh = await handleCodexAuthAPI(afterRefreshRequest, new URL(afterRefreshRequest.url), loadConfig());
      const refreshedBody = await afterRefresh!.json() as Awaited<ReturnType<typeof diagnosePoolWindows>>;
      expect(refreshedBody.rows.find(row => row.accountId === "pool-a")).toMatchObject({ status: "missing", reason: "no_history" });
      expect(refreshedBody.coverage).toMatchObject({ comparable: 1, missing: 1 });
      expect(networkCalls).toBe(0);
      expect(warmSpy).not.toHaveBeenCalled();
      expect(refreshSpy).not.toHaveBeenCalled();
      expect(storeLoadedNotifications).toBe(0);
    } finally {
      detachSink?.();
      clearAccountNeedsReauth("pool-reauth");
      warmSpy.mockRestore();
      refreshSpy.mockRestore();
    }
  });

  test("malformed account store stays untouched with no backup or roster publication", async () => {
    const { loadConfig, saveConfig } = await import("../../src/config");
    const { handleCodexAuthAPI } = await import("../../src/codex/auth-api/routes");
    const { registerDecisionQuotaSink } = await import("../../src/lib/decision-quota-sink");
    saveConfig({ port: 0, hostname: "127.0.0.1", defaultProvider: "openai",
      providers: { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" } },
      codexAccounts: [{ id: "pool-broken", email: "broken@example.test", isMain: false, plan: "plus" }] } as never);
    const accountsPath = join(home, "codex-accounts.json");
    writeFileSync(accountsPath, "{not-json");
    let notifications = 0;
    const detach = registerDecisionQuotaSink({
      codexStoreLoaded: () => { notifications++; },
    } as never);
    try {
      const request = new Request("http://localhost/api/codex-auth/quota/pool-windows");
      const response = await handleCodexAuthAPI(request, new URL(request.url), loadConfig());
      expect(response?.status).toBe(200);
      const body = await response!.json() as Awaited<ReturnType<typeof diagnosePoolWindows>>;
      expect(body.rows.find(row => row.accountId === "pool-broken")).toMatchObject({
        status: "missing", reason: "credential_unavailable",
      });
      expect(notifications).toBe(0);
      expect(readFileSync(accountsPath, "utf8")).toBe("{not-json");
      expect(readdirSync(home).filter(name => name.startsWith("codex-accounts.json.invalid-"))).toEqual([]);
    } finally {
      detach();
    }
  });

  test("CLI reads exactly one cached endpoint and separates observed output from the hypothetical spacing target", async () => {
    const result = diagnosePoolWindows({ now: NOW, accounts: phaseAccounts(2) });
    let calls: string[] = [];
    const deps: AccountDeps = { baseUrl: "http://127.0.0.1:10100", fetchImpl: (async input => {
      calls.push(String(input));
      return Response.json(result);
    }) as typeof fetch };
    const human = await new Promise<{ code: number; stdout: string }>(async resolve => {
      const logs: string[] = [];
      const original = console.log;
      console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
      try {
        const code = await cmdAccountHistory(["openai", "--pool-windows"], deps);
        resolve({ code, stdout: logs.join("\n") });
      } finally { console.log = original; }
    });
    expect(human.code).toBe(0);
    expect(calls).toEqual(["http://127.0.0.1:10100/api/codex-auth/quota/pool-windows"]);
    expect(human.stdout).toContain("OBSERVED");
    expect(human.stdout).toContain("WINDOW START");
    expect(human.stdout).toContain("Observed cyclic phase gaps (minutes): 150, 150");
    expect(human.stdout).toContain("Coverage: total 2, comparable 2");
    expect(human.stdout).toContain("HYPOTHETICAL (read-only; nothing is executed)");
    expect(human.stdout).toContain("Suggested adjacent gap (minutes): 150");
    expect(human.stdout).toContain("insufficient evidence to propose an activation time");

    let jsonLogs: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => { jsonLogs.push(args.map(String).join(" ")); };
    let code: number;
    try {
      code = await cmdAccountHistory(["openai", "--pool-windows", "--json"], deps);
    } finally { console.log = original; }
    expect(code).toBe(0);
    expect(JSON.parse(jsonLogs.join("\n"))).toEqual(result);
    expect(calls).toHaveLength(2);

    for (const args of [["anthropic", "--pool-windows"], ["openai", "--pool-windows", "pool-a"], ["openai", "--pool-windows", "--limit", "2"], ["openai", "pool-a", "--pool-windows"]]) {
      const originalError = console.error;
      console.error = () => {};
      try {
        expect(await cmdAccountHistory(args, deps)).toBe(1);
      } finally { console.error = originalError; }
    }
    expect(calls).toHaveLength(2);
  });
});
