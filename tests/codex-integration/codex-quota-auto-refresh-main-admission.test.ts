import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAIN_CODEX_ACCOUNT_ID as MAIN } from "../../src/codex/account-id";
import { reconcileMainCodexAccountRuntimeState, resetMainCodexAccountIdentityTrackingForTests } from "../../src/codex/account-lifecycle";
import { clearAccountNeedsReauth, isAccountNeedsReauth, markAccountNeedsReauth } from "../../src/codex/account-runtime-state";
import { captureMainQuotaWriter, clearMainAccountInfoCache, observeMainQuotaIdentity } from "../../src/codex/main-account-cache";
import { getMainAccountHardLockStatus } from "../../src/codex/main-account-hard-lock";
import { setMainAccountPlan } from "../../src/codex/main-account";
import * as mainAccount from "../../src/codex/main-account";
import * as nativeClaim from "../../src/codex/native-main-claim";
import { clearAccountQuota, flushQuotaObservationsForTests, getAccountQuota, getMainPolicyQuota, setAccountQuotaFromParsed } from "../../src/codex/quota";
import { resetCodexQuotaAutoRefreshForTests, runCodexQuotaAutoRefresh, type CodexQuotaAutoRefreshWindows } from "../../src/codex/quota-auto-refresh";
import { getNativeMainProfileRequestCount, resetLifecycleDrainStateForTests } from "../../src/server/lifecycle";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const accountId = "fixture-auto-main";
const RESET_SECONDS = 1_700_000_000;
const RESET_MILLISECONDS = 1_700_000_000_000;
const responsesUrl = "https://chatgpt.com/backend-api/codex/responses";
const tokenUrl = "https://auth.openai.com/oauth/token";
const whamUrl = "https://chatgpt.com/backend-api/wham/usage";
let home: string;
let previousHome: string | undefined;
let previousCodexHome: string | undefined;
let previousFetch: typeof fetch;
let now: number;

function config(): OcxConfig {
  return { defaultProvider: "openai", codexMainAccountHardLock: true, providers: { openai: {
    adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "pool",
  } }, codexAccounts: [], codexQuotaAutoRefresh: { [MAIN]: { fiveHour: true, weekly: true } } };
}

function bearer(expired = false): string {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(now / 1000) + (expired ? -120 : 86_400),
    "https://api.openai.com/auth": { chatgpt_account_id: accountId } })).toString("base64url");
  return `header.${payload}.signature`;
}

function writeMain(accessToken = bearer(), workspace = accountId): void {
  writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: {
    access_token: accessToken, refresh_token: "fixture-refresh", account_id: workspace,
  } }));
}

function observe(percent: number): void {
  const writer = captureMainQuotaWriter(accountId);
  if (!writer) throw new Error("Expected observed fixture identity");
  setAccountQuotaFromParsed(MAIN, { shortPercent: percent, shortWindowSeconds: 18_000,
    shortResetAt: Math.floor(now / 1000) + 3600, weeklyPercent: 0, weeklyResetAt: Math.floor(now / 1000) + 3600 }, undefined, writer);
  const display = getAccountQuota(MAIN);
  if (!display) throw new Error("Expected display quota");
  display.shortResetAt = RESET_SECONDS;
  display.weeklyResetAt = RESET_SECONDS;
}

function recordMarkers(cfg: OcxConfig, id: string, completed: CodexQuotaAutoRefreshWindows): boolean {
  cfg.codexQuotaAutoRefresh = { ...cfg.codexQuotaAutoRefresh, [id]: {
    ...cfg.codexQuotaAutoRefresh?.[id],
    ...(completed.fiveHour !== undefined ? { lastFiveHourResetAt: completed.fiveHour } : {}),
    ...(completed.weekly !== undefined ? { lastWeeklyResetAt: completed.weekly } : {}),
  } };
  return true;
}

function completedResponse(): Response {
  return new Response('data: {"type":"response.completed"}\n\n', { headers: { "Content-Type": "text/event-stream" } });
}

function installFetch(handler: (url: string, init?: RequestInit) => Promise<Response>) {
  const calls: string[] = [];
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    calls.push(String(input));
    expect([tokenUrl, responsesUrl, whamUrl]).toContain(String(input));
    expect(getNativeMainProfileRequestCount()).toBe(1);
    return handler(String(input), init);
  }, { preconnect: previousFetch.preconnect });
  return calls;
}

function interceptShared(onOwned: () => void): () => void {
  const original = nativeClaim.withNativeMainSharedClaim;
  const spy = spyOn(nativeClaim, "withNativeMainSharedClaim").mockImplementation(async <T>(
    context: Parameters<typeof original>[0], operation: () => Promise<T>, options?: Parameters<typeof original>[2],
  ): Promise<T> => original(context, async () => { onOwned(); return operation(); }, options));
  return () => spy.mockRestore();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  now = Date.now();
  previousHome = process.env.OPENCODEX_HOME;
  previousCodexHome = process.env.CODEX_HOME;
  previousFetch = globalThis.fetch;
  home = mkdtempSync(join(tmpdir(), "ocx-auto-main-admission-"));
  process.env.OPENCODEX_HOME = home;
  process.env.CODEX_HOME = home;
  const aclOk = { success: true, exitCode: 0, timedOut: false, stdout: "" };
  setIcaclsRunnerForTests(() => aclOk);
  setAsyncIcaclsRunnerForTests(async () => aclOk);
  resetLifecycleDrainStateForTests();
  resetCodexQuotaAutoRefreshForTests();
  resetMainCodexAccountIdentityTrackingForTests();
  clearAccountQuota();
  clearAccountNeedsReauth(MAIN);
  clearMainAccountInfoCache();
  setMainAccountPlan(null);
  writeMain();
  reconcileMainCodexAccountRuntimeState();
  observe(0);
});

afterEach(async () => {
  globalThis.fetch = previousFetch;
  clearAccountQuota();
  await flushQuotaObservationsForTests();
  clearAccountNeedsReauth(MAIN);
  clearMainAccountInfoCache();
  setMainAccountPlan(null);
  resetMainCodexAccountIdentityTrackingForTests();
  resetCodexQuotaAutoRefreshForTests();
  resetLifecycleDrainStateForTests();
  try { await flushConfigDirHardeningForTests(); } finally {
    setIcaclsRunnerForTests(null);
    setAsyncIcaclsRunnerForTests(null);
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    removeTreeWithRetry(home);
  }
});

describe("quota auto-refresh native-main admission", () => {
  test.each([false, true])("expired main token is prepared before activation (missing deadline: %s)", async missingDeadline => {
    const cfg = config();
    writeMain(bearer(true));
    const cached = getAccountQuota(MAIN);
    if (!cached) throw new Error("Expected cached main quota");
    cached.updatedAt = now - 300_000;
    if (missingDeadline) delete cached.shortResetAt;
    const fresh = bearer();
    const calls = installFetch(async (url, init) => {
      if (url === tokenUrl) {
        return Response.json({ access_token: fresh, refresh_token: "fixture-rotated", expires_in: 86_400 });
      }
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${fresh}`);
      if (url === whamUrl) return Response.json({ plan_type: "plus", rate_limit: {
        primary_window: { used_percent: 0, limit_window_seconds: 18_000, reset_at: RESET_SECONDS },
        secondary_window: { used_percent: 0, limit_window_seconds: 604_800, reset_at: RESET_SECONDS },
      } });
      return completedResponse();
    });
    await runCodexQuotaAutoRefresh(cfg, now, { persistCompleted: recordMarkers });
    expect(calls).toEqual(missingDeadline ? [tokenUrl, whamUrl, responsesUrl] : [tokenUrl, responsesUrl]);
    expect(isAccountNeedsReauth(MAIN)).toBe(false);
    expect(cfg.codexQuotaAutoRefresh?.[MAIN]?.lastFiveHourResetAt).toBe(RESET_MILLISECONDS);
    expect(getNativeMainProfileRequestCount()).toBe(0);
  });

  test.each(["bearer", "workspace", "missing"] as const)(
    "%s replacement during main SSE cannot publish old quota or completion markers", async change => {
      const cfg = config();
      const entered = deferred<void>();
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const calls = installFetch(async () => new Response(new ReadableStream<Uint8Array>({
        start(value) { controller = value; },
        pull() { entered.resolve(); },
      }), { headers: {
        "content-type": "text/event-stream",
        "x-codex-primary-used-percent": "0",
        "x-codex-primary-window-minutes": "300",
        "x-codex-primary-reset-at": String(RESET_SECONDS + 18_000),
      } }));
      const run = runCodexQuotaAutoRefresh(cfg, now, { persistCompleted: recordMarkers });
      try {
        await Promise.race([entered.promise, run.then(() => { throw new Error("SSE was never reached"); })]);
        const workspace = change === "workspace" ? "fixture-replacement-workspace" : accountId;
        if (change === "missing") writeFileSync(join(home, "auth.json"), "{}");
        else writeMain("fixture-replacement-token", workspace);
        reconcileMainCodexAccountRuntimeState();
        const writer = captureMainQuotaWriter(workspace);
        if (!writer) throw new Error("Expected current quota owner");
        setAccountQuotaFromParsed(MAIN, { shortPercent: 77, shortWindowSeconds: 18_000,
          shortResetAt: RESET_SECONDS + 900 }, undefined, writer);
        const quotaBefore = { ...getAccountQuota(MAIN) };
        const policyBefore = { ...getMainPolicyQuota() };
        controller.enqueue(new TextEncoder().encode('data: {"type":"response.completed"}\n\n'));
        controller.close();
        await run;
        expect(calls).toEqual([responsesUrl]);
        expect(getAccountQuota(MAIN)).toEqual(quotaBefore);
        expect(getMainPolicyQuota()).toEqual(policyBefore);
        expect(cfg.codexQuotaAutoRefresh?.[MAIN]?.lastFiveHourResetAt).toBeUndefined();
        expect(cfg.codexQuotaAutoRefresh?.[MAIN]?.lastWeeklyResetAt).toBeUndefined();
        expect(isAccountNeedsReauth(MAIN)).toBe(false);
        expect(getNativeMainProfileRequestCount()).toBe(0);
      } finally {
        try { controller?.close(); } catch { /* Already closed after completion. */ }
        await run;
      }
    },
  );

  test("late main 401 cannot quarantine a replacement credential", async () => {
    const cfg = config();
    const entered = deferred<void>();
    const response = deferred<Response>();
    installFetch(async () => { entered.resolve(); return response.promise; });
    const run = runCodexQuotaAutoRefresh(cfg, now, { persistCompleted: recordMarkers });
    try {
      await Promise.race([entered.promise, run.then(() => { throw new Error("Inference was never reached"); })]);
      writeMain("fixture-replacement-token");
      response.resolve(new Response("{}", { status: 401 }));
      await run;
      expect(isAccountNeedsReauth(MAIN)).toBe(false);
      expect(cfg.codexQuotaAutoRefresh?.[MAIN]?.lastWeeklyResetAt).toBeUndefined();
      expect(getNativeMainProfileRequestCount()).toBe(0);
    } finally { response.resolve(new Response("{}", { status: 401 })); await run; }
  });

  test("owned reconciliation activates retained99 before token preparation when current identity was not observed", async () => {
    const cfg = config();
    const writer = captureMainQuotaWriter(accountId);
    if (!writer) throw new Error("Expected fixture's persisted policy owner");
    clearAccountQuota();
    resetMainCodexAccountIdentityTrackingForTests();
    clearMainAccountInfoCache();
    // Simulate a process which has not observed the current physical account yet.
    observeMainQuotaIdentity("fixture-unrelated-observation");
    writeMain(bearer(true));
    const quota = { shortPercent: 99, shortWindowSeconds: 18_000, shortResetAt: Math.floor(now / 1000) + 3600,
      weeklyPercent: 0, weeklyResetAt: Math.floor(now / 1000) + 3600, updatedAt: now };
    writeFileSync(join(home, "codex-quota-cache.json"), JSON.stringify({
      version: 1, quotas: { [MAIN]: { ...quota, shortResetAt: RESET_SECONDS, weeklyResetAt: RESET_SECONDS } },
      mainPolicyQuota: { identityKey: writer.identityKey, quota },
    }));
    expect(getMainAccountHardLockStatus(cfg).state).toBe("unknown");
    const token = spyOn(mainAccount, "getValidMainAccountToken");
    const calls = installFetch(async () => completedResponse());
    try {
      await runCodexQuotaAutoRefresh(cfg, now, { persistCompleted: recordMarkers });
      expect(getMainAccountHardLockStatus(cfg)).toMatchObject({ enabled: true, state: "blocked",
        thresholds: { short: 98, long: 98 }, window: "short" });
      expect(token).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
      expect(cfg.codexQuotaAutoRefresh?.[MAIN]).toEqual({ fiveHour: true, weekly: true });
      expect(getNativeMainProfileRequestCount()).toBe(0);
    } finally { token.mockRestore(); }
    writeMain();
    observe(0);
    await runCodexQuotaAutoRefresh(cfg, now + 1, { persistCompleted: recordMarkers });
    expect(calls).toEqual([responsesUrl]);
    expect(cfg.codexQuotaAutoRefresh?.[MAIN]?.lastWeeklyResetAt).toBe(RESET_MILLISECONDS);
  });

  test("live retained99 skips main while an added account completes; fresh0 admits main immediately", async () => {
    const cfg = config();
    cfg.codexAccounts = [{ id: "pool-a", email: "pool@example.test", isMain: false }];
    cfg.codexQuotaAutoRefresh!["pool-a"] = { weekly: true };
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 0, weeklyResetAt: RESET_SECONDS });
    observe(99);
    const warmed: string[] = [];
    await runCodexQuotaAutoRefresh(cfg, now, { warmAccount: async (_cfg, id) => { warmed.push(id); }, persistCompleted: recordMarkers });
    expect(warmed).toEqual(["pool-a"]);
    expect(cfg.codexQuotaAutoRefresh?.[MAIN]).toEqual({ fiveHour: true, weekly: true });
    expect(cfg.codexQuotaAutoRefresh?.["pool-a"]?.lastWeeklyResetAt).toBe(RESET_MILLISECONDS);
    observe(0);
    const calls = installFetch(async () => completedResponse());
    await runCodexQuotaAutoRefresh(cfg, now + 1, { persistCompleted: recordMarkers });
    expect(calls).toEqual([responsesUrl]);
    expect(cfg.codexQuotaAutoRefresh?.[MAIN]).toMatchObject({ lastFiveHourResetAt: RESET_MILLISECONDS, lastWeeklyResetAt: RESET_MILLISECONDS });
    expect(getNativeMainProfileRequestCount()).toBe(0);
  });

  test("an elapsed policy reset admits refresh while retaining the reading", async () => {
    const cfg = config();
    const writer = captureMainQuotaWriter(accountId);
    if (!writer) throw new Error("Expected observed fixture identity");
    setAccountQuotaFromParsed(MAIN, { shortPercent: 99, shortWindowSeconds: 18_000,
      shortResetAt: RESET_SECONDS, weeklyPercent: 0, weeklyResetAt: RESET_SECONDS }, undefined, writer);
    const policy = getMainPolicyQuota();
    expect(getMainAccountHardLockStatus(cfg)).toMatchObject({ state: "unknown", recheck: true });
    const warmed: string[] = [];
    await runCodexQuotaAutoRefresh(cfg, now, { warmAccount: async (_cfg, id) => { warmed.push(id); }, persistCompleted: recordMarkers });
    expect(warmed).toEqual([MAIN]);
    expect(getMainPolicyQuota()).toEqual(policy);
    expect(cfg.codexQuotaAutoRefresh?.[MAIN]).toMatchObject({ lastFiveHourResetAt: RESET_MILLISECONDS, lastWeeklyResetAt: RESET_MILLISECONDS });
  });

  test("policy off preserves main warmup and its existing model fallback", async () => {
    const cfg = config();
    cfg.codexMainAccountHardLock = false;
    observe(99);
    const models: string[] = [];
    const calls = installFetch(async (_url, init) => {
      models.push(JSON.parse(String(init?.body)).model);
      return models.length === 1 ? new Response(null, { status: 400 }) : completedResponse();
    });
    await runCodexQuotaAutoRefresh(cfg, now, { persistCompleted: recordMarkers });
    expect(calls).toEqual([responsesUrl, responsesUrl]);
    expect(models).toEqual(["gpt-6-luna", "gpt-5.6-luna"]);
    expect(cfg.codexQuotaAutoRefresh?.[MAIN]?.lastWeeklyResetAt).toBe(RESET_MILLISECONDS);
    expect(getNativeMainProfileRequestCount()).toBe(0);
  });

  test("expired token refresh precedes shared claim and inference uses the prepared credential", async () => {
    const cfg = config();
    writeMain(bearer(true));
    const fresh = bearer();
    const order: string[] = [];
    const restore = interceptShared(() => { order.push("shared"); });
    const calls = installFetch(async (url, init) => {
      if (url === tokenUrl) {
        order.push("refresh");
        return Response.json({ access_token: fresh, refresh_token: "fixture-rotated", expires_in: 86_400 });
      }
      order.push("inference");
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${fresh}`);
      expect(new Headers(init?.headers).get("chatgpt-account-id")).toBe(accountId);
      return completedResponse();
    });
    try {
      await runCodexQuotaAutoRefresh(cfg, now, { persistCompleted: recordMarkers });
      expect(calls).toEqual([tokenUrl, responsesUrl]);
      expect(order).toEqual(["refresh", "shared", "inference"]);
      expect(cfg.codexQuotaAutoRefresh?.[MAIN]?.lastWeeklyResetAt).toBe(RESET_MILLISECONDS);
      expect(getNativeMainProfileRequestCount()).toBe(0);
    } finally { restore(); }
  });

  test.each(["policy", "pause", "reauth"] as const)("%s during refresh skips inference and completion without delaying later eligibility", async restriction => {
    const cfg = config();
    writeMain(bearer(true));
    const entered = deferred<void>();
    const response = deferred<Response>();
    const fresh = { access_token: bearer(), refresh_token: "fixture-rotated", expires_in: 86_400 };
    const calls = installFetch(async url => {
      if (url !== tokenUrl) return completedResponse();
      entered.resolve();
      return response.promise;
    });
    const run = runCodexQuotaAutoRefresh(cfg, now, { persistCompleted: recordMarkers });
    try {
      await Promise.race([entered.promise, run.then(() => { throw new Error("Token endpoint was never reached"); })]);
      if (restriction === "policy") observe(99);
      else if (restriction === "pause") cfg.pausedCodexAccountIds = [MAIN];
      else markAccountNeedsReauth(MAIN);
      response.resolve(Response.json(fresh));
      await run;
      expect(JSON.parse(readFileSync(join(home, "auth.json"), "utf8")).tokens.access_token).toBe(fresh.access_token);
      expect(calls).toEqual([tokenUrl]);
      expect(cfg.codexQuotaAutoRefresh?.[MAIN]).toEqual({ fiveHour: true, weekly: true });
      expect(getNativeMainProfileRequestCount()).toBe(0);
      if (restriction === "reauth") expect(isAccountNeedsReauth(MAIN)).toBe(true);
      if (restriction === "policy") expect(getMainAccountHardLockStatus(cfg).state).toBe("blocked");
    } finally { response.resolve(Response.json(fresh)); await run; }
    observe(0);
    cfg.pausedCodexAccountIds = [];
    clearAccountNeedsReauth(MAIN);
    await runCodexQuotaAutoRefresh(cfg, now + 1, { persistCompleted: recordMarkers });
    expect(calls).toEqual([tokenUrl, responsesUrl]);
    expect(cfg.codexQuotaAutoRefresh?.[MAIN]?.lastWeeklyResetAt).toBe(RESET_MILLISECONDS);
  });

  test.each(["bearer", "workspace", "missing", "policy", "pause", "reauth"] as const)("%s changing at shared-claim acquisition skips inference and markers", async change => {
    const cfg = config();
    const restore = interceptShared(() => {
      if (change === "bearer") writeMain("fixture-replacement-token");
      else if (change === "workspace") writeMain(bearer(), "fixture-other-workspace");
      else if (change === "missing") writeFileSync(join(home, "auth.json"), "{}");
      else if (change === "policy") observe(99);
      else if (change === "pause") cfg.pausedCodexAccountIds = [MAIN];
      else markAccountNeedsReauth(MAIN);
    });
    const calls = installFetch(async () => completedResponse());
    try {
      await runCodexQuotaAutoRefresh(cfg, now, { persistCompleted: recordMarkers });
      expect(calls).toEqual([]);
      expect(cfg.codexQuotaAutoRefresh?.[MAIN]).toEqual({ fiveHour: true, weekly: true });
      expect(getNativeMainProfileRequestCount()).toBe(0);
    } finally { restore(); }
    writeMain();
    observe(0);
    cfg.pausedCodexAccountIds = [];
    clearAccountNeedsReauth(MAIN);
    await runCodexQuotaAutoRefresh(cfg, now + 1, { persistCompleted: recordMarkers });
    expect(calls).toEqual([responsesUrl]);
    expect(cfg.codexQuotaAutoRefresh?.[MAIN]?.lastWeeklyResetAt).toBe(RESET_MILLISECONDS);
  });
});
