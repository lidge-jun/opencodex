import { afterEach, beforeEach, describe, expect, test, spyOn } from "bun:test";
import { bindCodexPoolRoutingConfigForTests, bindStoredCodexPoolRoutingForTests } from "../helpers/codex-pool-routing";
import { codexAccountFetch, CodexAccountRouteUnavailableError } from "../../src/codex/account-egress-runtime";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  primeCodexPoolQuotas,
  type PrimeCodexPoolQuotasOptions,
  getAccountQuota,
  updateAccountQuota,
  setAccountQuotaFromParsed,
  clearAccountQuota,
  clearCodexQuotaPrimeState,
  clearCodexQuotaPrimeSingleFlightForTests,
  clearMainAccountInfoCache,
  seedCodexAuthAdmissionForTests,
  setCodexPoolQuotaTokenResolverForTests,
} from "../../src/codex/auth-api";
import {
  capturePoolQuotaWriter,
  CodexCredentialGenerationConflictError,
  CodexCredentialRefreshLockTimeoutError,
  readCodexAccountRecord,
  saveCodexAccountCredential,
} from "../../src/codex/account-store";
import { applyAccountQuotaFromUpstreamHeaders } from "../../src/codex/quota";
import { resetMainCodexAccountIdentityTrackingForTests } from "../../src/codex/account-lifecycle";
import { isCodexAccountHeldForCredits } from "../../src/codex/account-credit-use";
import * as sweeper from "../../src/lib/state-store-sweeper";
import { registerCodexCooldownRecoveryProbeWorker } from "../../src/codex/auth-api/pool-mode-gate";
import { MAIN_CODEX_ACCOUNT_ID } from "../../src/codex/main-account";
import {
  completeNativeMainRecovery,
  flushNativeMainStartupReleases,
  initializeNativeMainStartupGate,
} from "../../src/codex/native-profile-startup";
import { handleNativeProfileAPI } from "../../src/codex/native-profile-api";
import type { NativeProfileManager } from "../../src/codex/native-profile-manager";
import { resolveCodexAccountForThread, previewCodexAccountForRequest, clearThreadAccountMap } from "../../src/codex/routing";
import { markAccountNeedsReauth, clearAccountNeedsReauth, isAccountNeedsReauth } from "../../src/codex/account-runtime-state";
import {
  acquireNativeMainProfileDrain,
  getNativeMainProfileRequestCount,
  resetLifecycleDrainStateForTests,
} from "../../src/server/lifecycle";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { flushWindowsSecretAclReapsBeforeRemoval, setIcaclsRunnerForTests, setAsyncIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";

// Phase 20 (260630_wsl-account-autoswitch): startup/lazy quota priming.

let TEST_DIR = "";
let TEST_CODEX_HOME = "";
let previousOpencodexHome: string | undefined;
let previousCodexHome: string | undefined;

function makeConfig(overrides: Partial<OcxConfig> = {}): OcxConfig {
  return {
    port: 10100,
    providers: {
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
        codexAccountMode: "pool",
      },
    },
    defaultProvider: "openai",
    codexAccounts: [],
    ...overrides,
  } as OcxConfig;
}

function seedPoolAccount(config: OcxConfig, id: string, plan?: string): void {
  config.codexAccounts = [
    ...(config.codexAccounts ?? []),
    { id, email: `${id}@example.test`, plan, isMain: false },
  ];
  saveCodexAccountCredential(id, {
    accessToken: `access-${id}`,
    refreshToken: `refresh-${id}`,
    expiresAt: Date.now() + 60 * 60_000,
    chatgptAccountId: `acct-${id}`,
  });
}

function whamResponse(weekly: number) {
  return new Response(JSON.stringify({
    rate_limit: {
      secondary_window: { used_percent: weekly, reset_at: 1782000000 },
    },
  }), { status: 200, headers: { "Content-Type": "application/json" } });
}

function seedMainAccount(accountId = "main-account", accessToken = "main-access"): void {
  writeFileSync(join(TEST_CODEX_HOME, "auth.json"), JSON.stringify({
    tokens: { access_token: accessToken, account_id: accountId },
  }));
}

function switchRequest(): Request {
  return new Request("http://localhost/api/native-main-profiles/switch", {
    method: "POST",
    body: JSON.stringify({ target: "replacement", confirmedStopped: true }),
  });
}

describe("primeCodexPoolQuotas", () => {
  beforeEach(() => {
    previousOpencodexHome = process.env.OPENCODEX_HOME;
    previousCodexHome = process.env.CODEX_HOME;
    TEST_DIR = mkdtempSync(join(tmpdir(), "ocx-quota-prime-"));
    TEST_CODEX_HOME = join(TEST_DIR, "codex");
    // This suite asserts WHAM/selection ownership, not OS permission mutation.
    const aclSuccess = { success: true, exitCode: 0, timedOut: false, stdout: "" };
    setIcaclsRunnerForTests(() => aclSuccess);
    setAsyncIcaclsRunnerForTests(async () => aclSuccess);
    mkdirSync(TEST_CODEX_HOME, { recursive: true });
    process.env.OPENCODEX_HOME = TEST_DIR;
    bindStoredCodexPoolRoutingForTests();
    // Isolate the main-account source: TEST_CODEX_HOME has no auth.json, so the
    // main account is deterministically absent and priming only touches the pool.
    process.env.CODEX_HOME = TEST_CODEX_HOME;
    clearAccountQuota();
    clearThreadAccountMap();
    clearCodexQuotaPrimeState();
    clearMainAccountInfoCache();
    resetMainCodexAccountIdentityTrackingForTests();
    resetLifecycleDrainStateForTests();
  });

  afterEach(async () => {
    clearAccountQuota();
    clearThreadAccountMap();
    clearCodexQuotaPrimeState();
    clearMainAccountInfoCache();
    resetMainCodexAccountIdentityTrackingForTests();
    resetLifecycleDrainStateForTests();
    await flushNativeMainStartupReleases();
    await flushConfigDirHardeningForTests();
    await flushWindowsSecretAclReapsBeforeRemoval(TEST_DIR);
    setIcaclsRunnerForTests(null);
    setAsyncIcaclsRunnerForTests(null);
    if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousOpencodexHome;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
  });

  test("normal background prime renews pool topology independently of fresh usage headers", async () => {
    const config = makeConfig({ codexAccounts: [{ id: "p1", email: "p1@example.test", isMain: false }] });
    const start = Date.now();
    const credential = { accessToken: "access-p1", refreshToken: "refresh-p1", chatgptAccountId: "acct-p1", expiresAt: start + 3600_000 };
    const generation = saveCodexAccountCredential("p1", credential);
    const writer = capturePoolQuotaWriter("p1", { ...credential, generation });
    if (!writer) throw new Error("fixture writer not captured");
    let now = start;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const upstream = spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(String(input)).toContain("/backend-api/wham/usage");
      expect(new Headers(init?.headers).get("chatgpt-account-id")).toBe("acct-p1");
      return Response.json({ rate_limit: { allowed: true,
        primary_window: { used_percent: 30, limit_window_seconds: 604800 }, secondary_window: null } });
    });
    const headers = new Headers({ "x-codex-primary-window-minutes": "10080", "x-codex-primary-used-percent": "31" });
    try {
      await primeCodexPoolQuotas(config, "startup");
      now = start + 4 * 60_000;
      applyAccountQuotaFromUpstreamHeaders("p1", headers, undefined, undefined, { poolWriter: writer, poolResponse: true });
      await primeCodexPoolQuotas(config, "pre-route");
      expect(upstream).toHaveBeenCalledTimes(1);
      now = start + 6 * 60_000;
      applyAccountQuotaFromUpstreamHeaders("p1", headers, undefined, undefined, { poolWriter: writer, poolResponse: true });
      await primeCodexPoolQuotas(config, "pre-route");
      expect(upstream).toHaveBeenCalledTimes(2);
      expect(getAccountQuota("p1")?.weeklyPercent).toBe(30);
    } finally {
      upstream.mockRestore();
      clock.mockRestore();
    }
  });

  test.each([180_000, 360_000])("credit renewal at %d ms reads WHAM despite fresh traffic headers and never touches native main (#7377)", async age => {
    const config = makeConfig({ creditCodexAccountIds: ["p1"] });
    seedPoolAccount(config, "p1", "plus");
    const now = Date.now();
    setAccountQuotaFromParsed("p1", { shortPercent: 100, shortResetAt: now + 3_600_000,
      shortObservedAt: now, credits: { hasCredits: true, balance: 5, allowed: true, observedAt: now - age } });
    expect(isCodexAccountHeldForCredits(config, "p1", getAccountQuota("p1"), "plus", now)).toBe(age > 300_000);
    // A real response header updates usage, not the older credit observation.
    updateAccountQuota("p1", 10);
    const originalFetch = globalThis.fetch;
    const probed: string[] = [];
    try {
      globalThis.fetch = (async (input, init) => {
        expect(String(input)).toContain("/backend-api/wham/usage");
        probed.push(new Headers(init?.headers).get("chatgpt-account-id")!);
        return Response.json({ plan_type: "plus", rate_limit: {
          primary_window: { used_percent: 100, reset_at: Math.floor((now + 3_600_000) / 1000), limit_window_seconds: 18_000 },
        }, credits: { has_credits: true, balance: 5, overage_limit_reached: false }, spend_control: { reached: false } });
      }) as typeof fetch;
      let mainAccesses = 0;
      const noMain = () => { mainAccesses++; throw new Error("credit renewal must not access native main"); };
      await primeCodexPoolQuotas(config, "credit-renewal", { reconcileMainAccount: noMain, readMainTokens: noMain, fetchMainInfo: noMain });
      expect(mainAccesses).toBe(0);
      expect(probed).toEqual(["acct-p1"]);
      expect(getAccountQuota("p1")?.credits?.observedAt).toBeGreaterThanOrEqual(now);
      expect(isCodexAccountHeldForCredits(config, "p1", getAccountQuota("p1"), "plus", Date.now())).toBe(false);
      let afterTick: (() => void) | undefined;
      const registration = spyOn(sweeper, "registerStateSweepAfterTick").mockImplementation(entry => {
        afterTick = entry.afterTick; return () => {};
      });
      try {
        // Stale credit evidence is independently renewable on the existing sweep.
        clearCodexQuotaPrimeState();
        setAccountQuotaFromParsed("p1", { credits: { hasCredits: true, balance: 5, allowed: true, observedAt: now - age } });
        registerCodexCooldownRecoveryProbeWorker(config);
        expect(afterTick).toBeDefined();
        afterTick!();
        await primeCodexPoolQuotas(config, "credit-renewal");
        expect(probed).toHaveLength(2);
        await primeCodexPoolQuotas(config, "credit-renewal");
        expect(probed).toHaveLength(2);
      } finally { registration.mockRestore(); }
    } finally { globalThis.fetch = originalFetch; }
  });

  test("credit renewal excludes non-opted-in, paused, reauth, below-limit and fresh-credit accounts", async () => {
    const config = makeConfig({ creditCodexAccountIds: ["paused", "reauth", "below", "fresh"], pausedCodexAccountIds: ["paused"] });
    const now = Date.now();
    for (const id of ["off", "paused", "reauth", "below", "fresh"]) {
      seedPoolAccount(config, id, "plus");
      setAccountQuotaFromParsed(id, { shortPercent: id === "below" ? 50 : 100, shortResetAt: now + 3_600_000,
        shortObservedAt: now, credits: { hasCredits: true, balance: 5, allowed: true, observedAt: now - (id === "fresh" ? 0 : 180_000) } });
    }
    markAccountNeedsReauth("reauth");
    const originalFetch = globalThis.fetch;
    let calls = 0;
    try {
      globalThis.fetch = (async () => { calls++; throw new Error("no eligible credit renewal"); }) as typeof fetch;
      await primeCodexPoolQuotas(config, "credit-renewal");
      expect(calls).toBe(0);
      expect(isAccountNeedsReauth("reauth")).toBe(true);
    } finally { globalThis.fetch = originalFetch; clearAccountNeedsReauth("reauth"); }
  });

  test("failed credit renewal backs off without making stale credits spendable", async () => {
    const config = makeConfig({ creditCodexAccountIds: ["p1"] });
    seedPoolAccount(config, "p1", "plus");
    const now = Date.now();
    setAccountQuotaFromParsed("p1", { shortPercent: 100, shortResetAt: now + 3_600_000,
      shortObservedAt: now, credits: { hasCredits: true, balance: 5, allowed: true, observedAt: now - 360_000 } });
    const originalFetch = globalThis.fetch;
    let calls = 0;
    try {
      globalThis.fetch = (async () => { calls++; return new Response(null, { status: 503 }); }) as typeof fetch;
      await primeCodexPoolQuotas(config, "credit-renewal");
      await primeCodexPoolQuotas(config, "credit-renewal");
      expect(calls).toBe(1);
      expect(getAccountQuota("p1")?.credits?.observedAt).toBe(now - 360_000);
    } finally { globalThis.fetch = originalFetch; }
  });

  test("credit renewal pacing is per credential generation and coalesces concurrent sweeps (#7290 intake)", async () => {
    const config = makeConfig({ creditCodexAccountIds: ["p1"] });
    seedPoolAccount(config, "p1", "plus");
    const now = Date.now();
    setAccountQuotaFromParsed("p1", { shortPercent: 100, shortResetAt: now + 3_600_000,
      shortObservedAt: now, credits: { hasCredits: true, balance: 5, allowed: true, observedAt: now - 360_000 } });
    const originalFetch = globalThis.fetch;
    const tokens: string[] = [];
    try {
      globalThis.fetch = (async (input, init) => {
        expect(String(input)).toContain("/backend-api/wham/usage");
        expect(init?.method ?? "GET").toBe("GET");
        tokens.push(new Headers(init?.headers).get("authorization") ?? "");
        return new Response(null, { status: 503 });
      }) as typeof fetch;
      // Two sweeps racing on one generation share one metadata read.
      await Promise.all([primeCodexPoolQuotas(config, "credit-renewal"), primeCodexPoolQuotas(config, "credit-renewal")]);
      expect(tokens).toEqual(["Bearer access-p1"]);
      await primeCodexPoolQuotas(config, "credit-renewal");
      expect(tokens).toHaveLength(1);
      // Replacing the credential starts a new generation, which is not bound by the old failure.
      saveCodexAccountCredential("p1", { accessToken: "access-p1-next", refreshToken: "refresh-p1-next",
        expiresAt: Date.now() + 60 * 60_000, chatgptAccountId: "acct-p1" });
      await primeCodexPoolQuotas(config, "credit-renewal");
      expect(tokens).toEqual(["Bearer access-p1", "Bearer access-p1-next"]);
      expect(isCodexAccountHeldForCredits(config, "p1", getAccountQuota("p1"), "plus", Date.now())).toBe(true);
    } finally { globalThis.fetch = originalFetch; }
  });

  test("startup may observe pending account quota without inference or validation", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "pending", "pro");
    saveCodexAccountCredential("pending", readCodexAccountRecord("pending")!.credential!, { validationPending: true });
    const originalFetch = globalThis.fetch;
    let usageReads = 0;
    let modelRequests = 0;
    try {
      globalThis.fetch = async (input: RequestInfo | URL) => {
        if (String(input).includes("/backend-api/wham/usage")) {
          usageReads++;
          return whamResponse(0);
        }
        modelRequests++;
        throw new Error("startup must not send inference for pending validation");
      };
      await primeCodexPoolQuotas(config, "startup");
      expect(usageReads).toBe(1);
      expect(getAccountQuota("pending")?.weeklyPercent).toBe(0);
      expect(modelRequests).toBe(0);
      expect(readCodexAccountRecord("pending")?.codexValidationPending).toBe(true);
      expect(readCodexAccountRecord("pending")?.lastCodexValidatedAt).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("failed main priming keeps shared-claim retries on the ordinary quota key", async () => {
    seedMainAccount();
    const config = makeConfig();
    const originalFetch = globalThis.fetch;
    let calls = 0;
    try {
      globalThis.fetch = (async input => {
        if (!String(input).includes("/backend-api/wham/usage")) throw new Error("unexpected request");
        calls++;
        return new Response(null, { status: 503 });
      }) as typeof fetch;
      await primeCodexPoolQuotas(config, "startup");
      clearCodexQuotaPrimeSingleFlightForTests();
      await primeCodexPoolQuotas(config, "pre-route");
      clearCodexQuotaPrimeSingleFlightForTests();
      await primeCodexPoolQuotas(config, "pre-route");
      expect(calls).toBe(1);
      expect(getAccountQuota(MAIN_CODEX_ACCOUNT_ID)).toBeNull();
    } finally { globalThis.fetch = originalFetch; }
  });

  test("live failback refreshes inactive quota every five minutes, including after failures", async () => {
    const config = makeConfig({ codexAccountPriorityFailback: true });
    seedPoolAccount(config, "p1");
    saveCodexAccountCredential("p1", {
      accessToken: "access-p1", refreshToken: "refresh-p1",
      expiresAt: Date.now() + 86_400_000, chatgptAccountId: "acct-p1",
    });
    const originalFetch = globalThis.fetch;
    let now = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    let calls = 0;
    let fail = false;
    try {
      globalThis.fetch = (async () => {
        calls += 1;
        return fail ? new Response("unavailable", { status: 503 }) : whamResponse(0);
      }) as typeof fetch;
      await primeCodexPoolQuotas(config, "priority-failback");
      expect(calls).toBe(1);
      now += 299_999;
      await primeCodexPoolQuotas(config, "priority-failback");
      expect(calls).toBe(1);
      now += 1;
      fail = true;
      await primeCodexPoolQuotas(config, "priority-failback");
      expect(calls).toBe(2);
      now += 1;
      await primeCodexPoolQuotas(config, "priority-failback");
      expect(calls).toBe(2);
      now += 300_000;
      fail = false;
      await primeCodexPoolQuotas(config, "priority-failback");
      expect(calls).toBe(3);
      expect(getAccountQuota("p1")?.weeklyPercent).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
      clock.mockRestore();
    }
  });

  test("priority failback also refreshes stale native main quota", async () => {
    const config = makeConfig({ codexAccountPriorityFailback: true });
    seedMainAccount();
    updateAccountQuota(MAIN_CODEX_ACCOUNT_ID, 100);
    let now = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    let reads = 0;
    const options: PrimeCodexPoolQuotasOptions = {
      reconcileMainAccount: () => false,
      readMainTokens: () => ({ access_token: "main-access", account_id: "main-account" }),
      fetchMainInfo: async force => { expect(force).toBe(true); reads += 1; return { email: null, plan: null, quota: null }; },
    };
    try {
      await primeCodexPoolQuotas(config, "priority-failback", options);
      expect(reads).toBe(0);
      now += 300_001;
      setAccountQuotaFromParsed(MAIN_CODEX_ACCOUNT_ID, { resetCredits: 1 });
      await primeCodexPoolQuotas(config, "priority-failback", options);
      expect(reads).toBe(1);
    } finally {
      clock.mockRestore();
    }
  });

  test("priority failback refreshes retained stale windows despite a recent credits cache write", async () => {
    const config = makeConfig({ codexAccountPriorityFailback: true, activeCodexAccountId: "p2", codexAccountPriorities: { p1: 1 } });
    seedPoolAccount(config, "p1"); seedPoolAccount(config, "p2");
    let now = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const originalFetch = globalThis.fetch;
    const probed: string[] = [];
    try {
      for (const id of ["p1", "p2"]) saveCodexAccountCredential(id, {
        ...readCodexAccountRecord(id)!.credential!, expiresAt: now + 3_600_000,
      });
      updateAccountQuota("p1", 100); updateAccountQuota("p2", 2);
      expect(resolveCodexAccountForThread("partial-prime", config, now)).toBe("p2");
      config.codexAccountAutoSwitchThresholds = { p1: 0 };
      updateAccountQuota("p1", 10);
      now += 300_001;
      setAccountQuotaFromParsed("p1", { resetCredits: 1 });
      updateAccountQuota("p2", 2);
      globalThis.fetch = (async (_input, init) => {
        probed.push(new Headers(init?.headers).get("chatgpt-account-id") ?? "missing");
        return whamResponse(0);
      }) as typeof fetch;
      await primeCodexPoolQuotas(config, "pre-route");
      expect(probed).toEqual([]);
      expect(previewCodexAccountForRequest("partial-prime", config, now)).toBe("p2");
      await primeCodexPoolQuotas(config, "priority-failback");
      expect(probed).toEqual(["acct-p1"]);
      expect(previewCodexAccountForRequest("partial-prime", config, now)).toBe("p1");
      expect(resolveCodexAccountForThread("partial-prime", config, now)).toBe("p1");
      await primeCodexPoolQuotas(config, "priority-failback");
      expect(probed).toHaveLength(1);
    } finally { globalThis.fetch = originalFetch; clock.mockRestore(); }
  });

  test("passive main failback refresh never clears an inference reauth mark", async () => {
    const config = makeConfig({ codexAccountPriorityFailback: true });
    seedMainAccount();
    const originalFetch = globalThis.fetch;
    let now = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    let calls = 0;
    try {
      globalThis.fetch = (async () => { calls++; return whamResponse(10); }) as typeof fetch;
      await primeCodexPoolQuotas(config, "startup");
      expect(calls).toBe(1);
      markAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
      now += 300_001;
      setAccountQuotaFromParsed(MAIN_CODEX_ACCOUNT_ID, { resetCredits: 1 });
      await primeCodexPoolQuotas(config, "priority-failback");
      expect(calls).toBe(2);
      expect(isAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID)).toBe(true);
    } finally {
      clearAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
      globalThis.fetch = originalFetch; clock.mockRestore();
    }
  });

  test("prime populates stale/unknown pool accounts", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "p1");
    seedPoolAccount(config, "p2");
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (input: RequestInfo | URL) => {
        if (String(input).includes("/backend-api/wham/usage")) return whamResponse(20);
        return originalFetch(input);
      };
      expect(getAccountQuota("p1")).toBeNull();
      await primeCodexPoolQuotas(config, "test");
      expect(getAccountQuota("p1")).not.toBeNull();
      expect(getAccountQuota("p2")).not.toBeNull();
      expect(getAccountQuota("p1")).toMatchObject({ weeklyPercent: 20 });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("in-flight main publication completes before a profile switch mutates state", async () => {
    seedMainAccount();
    const config = makeConfig({ activeCodexAccountId: MAIN_CODEX_ACCOUNT_ID });
    const originalFetch = globalThis.fetch;
    let releaseUsage!: () => void;
    const usageGate = new Promise<void>(resolve => { releaseUsage = resolve; });
    let markUsageStarted!: () => void;
    const usageStarted = new Promise<void>(resolve => { markUsageStarted = resolve; });
    globalThis.fetch = (async (input, init) => {
      if (!String(input).includes("/backend-api/wham/usage")) return originalFetch(input, init);
      markUsageStarted();
      await usageGate;
      return whamResponse(41);
    }) as typeof fetch;
    let switches = 0;
    const manager = {
      switch: async () => {
        switches += 1;
        expect(getAccountQuota(MAIN_CODEX_ACCOUNT_ID)).toMatchObject({ weeklyPercent: 41 });
        clearAccountQuota(MAIN_CODEX_ACCOUNT_ID);
        return { ok: true };
      },
    } as unknown as NativeProfileManager;
    try {
      const prime = primeCodexPoolQuotas(config, "in-flight-switch");
      await usageStarted;
      expect(getNativeMainProfileRequestCount()).toBe(1);
      const switching = handleNativeProfileAPI(
        switchRequest(),
        new URL("http://localhost/api/native-main-profiles/switch"),
        config,
        { manager, drainTimeoutMs: 5_000 },
      );
      await Bun.sleep(20);
      expect(switches).toBe(0);
      releaseUsage();
      await prime;
      expect((await switching)?.status).toBe(200);
      expect(switches).toBe(1);
      expect(getAccountQuota(MAIN_CODEX_ACCOUNT_ID)).toBeNull();
      expect(getNativeMainProfileRequestCount()).toBe(0);
    } finally {
      releaseUsage();
      globalThis.fetch = originalFetch;
    }
  });

  test("main prime retains ownership through identity retry and final publication", async () => {
    seedMainAccount("main-account", "main-access");
    const config = makeConfig({ activeCodexAccountId: MAIN_CODEX_ACCOUNT_ID });
    const originalFetch = globalThis.fetch;
    const requestedAccounts: string[] = [];
    let releaseFirst!: () => void;
    let releaseRetry!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const retryGate = new Promise<void>(resolve => { releaseRetry = resolve; });
    let markFirstStarted!: () => void;
    let markRetryStarted!: () => void;
    const firstStarted = new Promise<void>(resolve => { markFirstStarted = resolve; });
    const retryStarted = new Promise<void>(resolve => { markRetryStarted = resolve; });
    globalThis.fetch = (async (input, init) => {
      if (!String(input).includes("/backend-api/wham/usage")) return originalFetch(input, init);
      const accountId = new Headers(init?.headers).get("ChatGPT-Account-Id") ?? "";
      requestedAccounts.push(accountId);
      if (requestedAccounts.length === 1) {
        markFirstStarted();
        await firstGate;
        return whamResponse(91);
      }
      markRetryStarted();
      await retryGate;
      return whamResponse(12);
    }) as typeof fetch;
    let switches = 0;
    const manager = {
      switch: async () => {
        switches += 1;
        expect(getAccountQuota(MAIN_CODEX_ACCOUNT_ID)).toMatchObject({ weeklyPercent: 12 });
        clearAccountQuota(MAIN_CODEX_ACCOUNT_ID);
        return { ok: true };
      },
    } as unknown as NativeProfileManager;
    try {
      const prime = primeCodexPoolQuotas(config, "identity-retry");
      await firstStarted;
      seedMainAccount("replacement-account", "replacement-access");
      const switching = handleNativeProfileAPI(
        switchRequest(),
        new URL("http://localhost/api/native-main-profiles/switch"),
        config,
        { manager, drainTimeoutMs: 5_000 },
      );
      await Bun.sleep(20);
      expect(switches).toBe(0);
      releaseFirst();
      await retryStarted;
      expect(requestedAccounts).toEqual(["main-account", "replacement-account"]);
      expect(getNativeMainProfileRequestCount()).toBe(1);
      expect(switches).toBe(0);
      releaseRetry();
      await prime;
      expect((await switching)?.status).toBe(200);
      expect(switches).toBe(1);
      expect(getAccountQuota(MAIN_CODEX_ACCOUNT_ID)).toBeNull();
    } finally {
      releaseFirst();
      releaseRetry();
      globalThis.fetch = originalFetch;
    }
  });

  test("startup recovery skips every main operation while pool priming continues", async () => {
    seedMainAccount();
    const config = makeConfig({ activeCodexAccountId: MAIN_CODEX_ACCOUNT_ID });
    seedPoolAccount(config, "p1");
    const homeId = "quota-prime-recovery";
    await initializeNativeMainStartupGate({
      manager: { context: { homeId }, recover: async () => ({}) } as unknown as NativeProfileManager,
      probeRecoveryState: () => "manual",
    });
    const originalFetch = globalThis.fetch;
    let poolFetches = 0;
    let mainOperations = 0;
    globalThis.fetch = (async (input, init) => {
      if (!String(input).includes("/backend-api/wham/usage")) return originalFetch(input, init);
      if (new Headers(init?.headers).get("ChatGPT-Account-Id") === "acct-p1") poolFetches += 1;
      return whamResponse(22);
    }) as typeof fetch;
    try {
      await primeCodexPoolQuotas(config, "startup-recovery", {
        reconcileMainAccount: () => { mainOperations += 1; return false; },
        readMainTokens: () => { mainOperations += 1; return null; },
        fetchMainInfo: async () => {
          mainOperations += 1;
          return { email: null, plan: null, quota: null };
        },
      });
      expect(mainOperations).toBe(0);
      expect(poolFetches).toBe(1);
      expect(getAccountQuota("p1")).toMatchObject({ weeklyPercent: 22 });
      expect(getAccountQuota(MAIN_CODEX_ACCOUNT_ID)).toBeNull();
    } finally {
      completeNativeMainRecovery(homeId);
      globalThis.fetch = originalFetch;
    }
  });

  test("active main drain skips only main priming and preserves pool continuity", async () => {
    seedMainAccount();
    const config = makeConfig({ activeCodexAccountId: "p1" });
    seedPoolAccount(config, "p1");
    const drain = acquireNativeMainProfileDrain("quota-prime-pool-only");
    const originalFetch = globalThis.fetch;
    let poolFetches = 0;
    let mainOperations = 0;
    globalThis.fetch = (async (input, init) => {
      if (!String(input).includes("/backend-api/wham/usage")) return originalFetch(input, init);
      if (new Headers(init?.headers).get("ChatGPT-Account-Id") === "acct-p1") poolFetches += 1;
      return whamResponse(18);
    }) as typeof fetch;
    try {
      await primeCodexPoolQuotas(config, "active-drain", {
        reconcileMainAccount: () => { mainOperations += 1; return false; },
        readMainTokens: () => { mainOperations += 1; return null; },
        fetchMainInfo: async () => {
          mainOperations += 1;
          return { email: null, plan: null, quota: null };
        },
      });
      expect(mainOperations).toBe(0);
      expect(poolFetches).toBe(1);
      expect(getAccountQuota("p1")).toMatchObject({ weeklyPercent: 18 });
      expect(getNativeMainProfileRequestCount()).toBe(0);
    } finally {
      drain?.release();
      globalThis.fetch = originalFetch;
    }
  });

  test("direct, API-only, and disabled OpenAI configurations never prime the Codex pool", async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return whamResponse(20);
    };
    try {
      for (const providers of [
        { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" as const, codexAccountMode: "direct" as const } },
        { "openai-apikey": { adapter: "openai-responses", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test" } },
        { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" as const, codexAccountMode: "pool" as const, disabled: true } },
      ]) {
        const cfg = makeConfig({ providers });
        seedPoolAccount(cfg, `disabled-${calls}-${Object.keys(providers)[0]}`);
        await primeCodexPoolQuotas(cfg, "disabled-test");
      }
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("single-flight coalesces concurrent callers into one pass", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "p1");
    seedPoolAccount(config, "p2");
    const originalFetch = globalThis.fetch;
    let calls = 0;
    try {
      globalThis.fetch = async (input: RequestInfo | URL) => {
        if (String(input).includes("/backend-api/wham/usage")) {
          calls += 1;
          await new Promise(r => setTimeout(r, 5));
          return whamResponse(20);
        }
        return originalFetch(input);
      };
      const a = primeCodexPoolQuotas(config, "test-a");
      const b = primeCodexPoolQuotas(config, "test-b");
      await Promise.all([a, b]);
      expect(calls).toBe(2); // one per pool account, not 2x per account
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("fresh cached quota is skipped (TTL guard)", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "p1");
    updateAccountQuota("p1", 30); // recent updatedAt
    const originalFetch = globalThis.fetch;
    let calls = 0;
    try {
      globalThis.fetch = async (input: RequestInfo | URL) => {
        if (String(input).includes("/backend-api/wham/usage")) { calls += 1; return whamResponse(99); }
        return originalFetch(input);
      };
      await primeCodexPoolQuotas(config, "test");
      expect(calls).toBe(0);
      expect(getAccountQuota("p1")).toMatchObject({ weeklyPercent: 30 });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("credential-less pool accounts are skipped and stay unknown", async () => {
    const config = makeConfig({
      codexAccounts: [{ id: "nocred", email: "nocred@example.test", isMain: false }],
    });
    const originalFetch = globalThis.fetch;
    let calls = 0;
    try {
      globalThis.fetch = async (input: RequestInfo | URL) => {
        if (String(input).includes("/backend-api/wham/usage")) { calls += 1; return whamResponse(20); }
        return originalFetch(input);
      };
      await primeCodexPoolQuotas(config, "test");
      expect(calls).toBe(0);
      expect(getAccountQuota("nocred")).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a failed pool quota fetch is throttled for the rest of the TTL window", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "p1");
    const originalFetch = globalThis.fetch;
    let calls = 0;
    try {
      // Upstream is unavailable, so no quota is ever stored for this account. The
      // account therefore stays "unknown" and, without an attempt record, every
      // later prime re-selects it as stale and re-issues the same failing fetch.
      globalThis.fetch = async (input: RequestInfo | URL) => {
        if (String(input).includes("/backend-api/wham/usage")) {
          calls += 1;
          return new Response("upstream unavailable", { status: 503 });
        }
        return originalFetch(input);
      };
      await primeCodexPoolQuotas(config, "test");
      expect(calls).toBe(1);
      expect(getAccountQuota("p1")).toBeNull();

      // Only the single-flight promise is dropped between passes; the throttle state
      // must survive so a later trigger does not repeat the failing lookup.
      clearCodexQuotaPrimeSingleFlightForTests();
      await primeCodexPoolQuotas(config, "test");
      clearCodexQuotaPrimeSingleFlightForTests();
      await primeCodexPoolQuotas(config, "test");

      // A failed lookup must back off for the same POOL_CACHE_TTL window that a
      // successful one gets, instead of retrying on every prime trigger.
      expect(calls).toBe(1);
      expect(getAccountQuota("p1")).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a real failed pool quota probe becomes eligible after the TTL expires", async () => {
    const originalNow = Date.now;
    let now = 1_800_000_000_000;
    Date.now = () => now;
    const config = makeConfig();
    seedPoolAccount(config, "p1");
    saveCodexAccountCredential("p1", {
      accessToken: "access-p1-long-lived",
      refreshToken: "refresh-p1-long-lived",
      expiresAt: now + 60 * 60_000,
      chatgptAccountId: "acct-p1",
    });
    const originalFetch = globalThis.fetch;
    let calls = 0;
    let upstreamHealthy = false;
    try {
      globalThis.fetch = async (input: RequestInfo | URL) => {
        if (String(input).includes("/backend-api/wham/usage")) {
          calls += 1;
          return upstreamHealthy ? whamResponse(20) : new Response("upstream unavailable", { status: 503 });
        }
        return originalFetch(input);
      };

      await primeCodexPoolQuotas(config, "test");
      expect(calls).toBe(1);

      now += 5 * 60_000 - 1;
      clearCodexQuotaPrimeSingleFlightForTests();
      await primeCodexPoolQuotas(config, "test");
      expect(calls).toBe(1);

      now += 1;
      upstreamHealthy = true;
      clearCodexQuotaPrimeSingleFlightForTests();
      await primeCodexPoolQuotas(config, "test");
      expect(calls).toBe(2);
      expect(getAccountQuota("p1")).toMatchObject({ weeklyPercent: 20 });
    } finally {
      globalThis.fetch = originalFetch;
      Date.now = originalNow;
    }
  });

  test("removing an account from the pool purges its failed-prime backoff", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "p1");
    bindCodexPoolRoutingConfigForTests(config);
    const originalPool = [...(config.codexAccounts ?? [])];
    const originalFetch = globalThis.fetch;
    let calls = 0;
    let upstreamHealthy = false;
    try {
      globalThis.fetch = async (input: RequestInfo | URL) => {
        if (String(input).includes("/backend-api/wham/usage")) {
          calls += 1;
          return upstreamHealthy ? whamResponse(20) : new Response("upstream unavailable", { status: 503 });
        }
        return originalFetch(input);
      };

      await primeCodexPoolQuotas(config, "test");
      expect(calls).toBe(1);

      config.codexAccounts = [];
      clearCodexQuotaPrimeSingleFlightForTests();
      await primeCodexPoolQuotas(config, "removed");
      // A removed account's stored credential is refused at the routing boundary, not sent.
      await expect(codexAccountFetch("p1")("https://chatgpt.com/backend-api/wham/usage")).rejects.toBeInstanceOf(CodexAccountRouteUnavailableError);
      expect(calls).toBe(1);

      config.codexAccounts = originalPool;
      upstreamHealthy = true;
      clearCodexQuotaPrimeSingleFlightForTests();
      await primeCodexPoolQuotas(config, "restored");
      expect(calls).toBe(2);
      expect(getAccountQuota("p1")).toMatchObject({ weeklyPercent: 20 });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("removal purges the backoff even while the provider is disabled", async () => {
    // The prune used to sit AFTER the provider-eligibility early return, so a removal
    // that happened while the provider was disabled (or out of pool mode) left the
    // stale failure marker in place. Restoring the same account id within
    // POOL_CACHE_TTL then read that old failure as current and skipped the retry the
    // restored credential is entitled to.
    const config = makeConfig();
    seedPoolAccount(config, "p1");
    const originalPool = [...(config.codexAccounts ?? [])];
    const originalFetch = globalThis.fetch;
    let calls = 0;
    let upstreamHealthy = false;
    try {
      globalThis.fetch = async (input: RequestInfo | URL) => {
        if (String(input).includes("/backend-api/wham/usage")) {
          calls += 1;
          return upstreamHealthy ? whamResponse(20) : new Response("upstream unavailable", { status: 503 });
        }
        return originalFetch(input);
      };

      // One failed prime records the backoff marker.
      await primeCodexPoolQuotas(config, "test");
      expect(calls).toBe(1);

      // The account is removed while the provider is disabled: the prime returns early,
      // but the marker must still be pruned.
      config.codexAccounts = [];
      config.providers.openai!.disabled = true;
      clearCodexQuotaPrimeSingleFlightForTests();
      await primeCodexPoolQuotas(config, "removed-while-disabled");
      expect(calls).toBe(1);

      // Restored and re-enabled inside the TTL window: the prime must dispatch now.
      config.codexAccounts = originalPool;
      config.providers.openai!.disabled = false;
      upstreamHealthy = true;
      clearCodexQuotaPrimeSingleFlightForTests();
      await primeCodexPoolQuotas(config, "restored");
      expect(calls).toBe(2);
      expect(getAccountQuota("p1")).toMatchObject({ weeklyPercent: 20 });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a late failed probe cannot restore backoff for an account removed in flight", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "p1");
    const originalPool = [...(config.codexAccounts ?? [])];
    const originalFetch = globalThis.fetch;
    let calls = 0;
    let upstreamHealthy = false;
    let releaseFirst!: () => void;
    const firstDispatched = new Promise<void>(resolve => { releaseFirst = resolve; });
    let finishFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { finishFirst = resolve; });
    try {
      globalThis.fetch = async (input: RequestInfo | URL) => {
        if (String(input).includes("/backend-api/wham/usage")) {
          calls += 1;
          if (calls === 1) {
            releaseFirst();
            await firstGate;
            return new Response("upstream unavailable", { status: 503 });
          }
          return upstreamHealthy ? whamResponse(20) : new Response("upstream unavailable", { status: 503 });
        }
        return originalFetch(input);
      };

      const firstPrime = primeCodexPoolQuotas(config, "test");
      await firstDispatched;
      config.codexAccounts = [];
      const removedPrime = primeCodexPoolQuotas(config, "removed");
      finishFirst();
      await Promise.all([firstPrime, removedPrime]);

      config.codexAccounts = originalPool;
      upstreamHealthy = true;
      clearCodexQuotaPrimeSingleFlightForTests();
      await primeCodexPoolQuotas(config, "restored");

      expect(calls).toBe(2);
      expect(getAccountQuota("p1")).toMatchObject({ weeklyPercent: 20 });
    } finally {
      finishFirst();
      globalThis.fetch = originalFetch;
    }
  });

  test("re-authenticating a failed account retries without waiting out the backoff", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "p1");
    const originalFetch = globalThis.fetch;
    let calls = 0;
    let upstreamHealthy = false;
    try {
      globalThis.fetch = async (input: RequestInfo | URL) => {
        if (String(input).includes("/backend-api/wham/usage")) {
          calls += 1;
          return upstreamHealthy ? whamResponse(20) : new Response("down", { status: 503 });
        }
        return originalFetch(input);
      };
      await primeCodexPoolQuotas(config, "test");
      expect(calls).toBe(1);
      expect(getAccountQuota("p1")).toBeNull();

      // Throttled while the same credential keeps failing.
      clearCodexQuotaPrimeSingleFlightForTests();
      await primeCodexPoolQuotas(config, "test");
      expect(calls).toBe(1);

      // A re-authentication bumps the credential generation, which must invalidate the
      // backoff earned by the old credential instead of hiding a now-usable account.
      upstreamHealthy = true;
      saveCodexAccountCredential("p1", {
        accessToken: "access-p1-renewed",
        refreshToken: "refresh-p1-renewed",
        expiresAt: Date.now() + 60 * 60_000,
        chatgptAccountId: "acct-p1",
      });
      clearCodexQuotaPrimeSingleFlightForTests();
      await primeCodexPoolQuotas(config, "test");
      expect(calls).toBe(2);
      expect(getAccountQuota("p1")).toMatchObject({ weeklyPercent: 20 });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("an admission-busy prime does not back off an account it never probed", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "p1");
    const originalFetch = globalThis.fetch;
    const releaseAdmission = seedCodexAuthAdmissionForTests({ quotaFlights: 16 });
    let whamCalls = 0;
    try {
      globalThis.fetch = async (input: RequestInfo | URL) => {
        if (String(input).includes("/backend-api/wham/usage")) {
          whamCalls += 1;
          return whamResponse(20);
        }
        return originalFetch(input);
      };
      await primeCodexPoolQuotas(config, "test");
      expect(whamCalls).toBe(0);
      expect(getAccountQuota("p1")).toBeNull();

      releaseAdmission();
      clearCodexQuotaPrimeSingleFlightForTests();
      await primeCodexPoolQuotas(config, "test");

      expect(whamCalls).toBe(1);
      expect(getAccountQuota("p1")).toMatchObject({ weeklyPercent: 20 });
    } finally {
      releaseAdmission();
      globalThis.fetch = originalFetch;
    }
  });

  test.each([
    ["credential generation conflict", () => new CodexCredentialGenerationConflictError()],
    ["refresh-lock timeout", () => new CodexCredentialRefreshLockTimeoutError()],
  ] as const)("a %s before dispatch does not back off the next prime", async (_label, makeError) => {
    const config = makeConfig();
    seedPoolAccount(config, "p1");
    const originalFetch = globalThis.fetch;
    let tokenAttempts = 0;
    let whamCalls = 0;
    try {
      globalThis.fetch = async (input: RequestInfo | URL) => {
        if (String(input).includes("/backend-api/wham/usage")) {
          whamCalls += 1;
          return whamResponse(20);
        }
        return originalFetch(input);
      };
      const getValidPoolToken = async () => {
        tokenAttempts += 1;
        if (tokenAttempts === 1) throw makeError();
        return {
          accessToken: "access-p1",
          chatgptAccountId: "acct-p1",
          generation: readCodexAccountRecord("p1")!.generation,
        };
      };
      const restoreTokenResolver = setCodexPoolQuotaTokenResolverForTests(getValidPoolToken);

      try {
        await primeCodexPoolQuotas(config, "test");
        clearCodexQuotaPrimeSingleFlightForTests();
        await primeCodexPoolQuotas(config, "test");
      } finally {
        restoreTokenResolver();
      }

      expect(tokenAttempts).toBe(2);
      expect(whamCalls).toBe(1);
      expect(getAccountQuota("p1")).toMatchObject({ weeklyPercent: 20 });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a refreshed credential keeps the backoff earned by its failed WHAM request", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "p1");
    saveCodexAccountCredential("p1", {
      accessToken: "expiring-p1",
      refreshToken: "refresh-p1",
      expiresAt: Date.now() + 30_000,
      chatgptAccountId: "acct-p1",
    });
    const startGeneration = readCodexAccountRecord("p1")?.generation;
    const originalFetch = globalThis.fetch;
    let oauthCalls = 0;
    let whamCalls = 0;
    try {
      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/oauth/token")) {
          oauthCalls += 1;
          return Response.json({
            access_token: "fresh-p1",
            refresh_token: "fresh-refresh-p1",
            expires_in: 3600,
          });
        }
        if (url.includes("/backend-api/wham/usage")) {
          whamCalls += 1;
          return new Response("upstream unavailable", { status: 503 });
        }
        return originalFetch(input);
      };

      await primeCodexPoolQuotas(config, "test");
      expect(oauthCalls).toBe(1);
      expect(whamCalls).toBe(1);
      expect(readCodexAccountRecord("p1")?.generation).toBe((startGeneration ?? 0) + 1);
      expect(getAccountQuota("p1")).toBeNull();

      clearCodexQuotaPrimeSingleFlightForTests();
      await primeCodexPoolQuotas(config, "test");

      expect(oauthCalls).toBe(1);
      expect(whamCalls).toBe(1);
      expect(getAccountQuota("p1")).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a failed 401 replay binds backoff to the replay credential generation", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "p1");
    const originalFetch = globalThis.fetch;
    let oauthCalls = 0;
    let whamCalls = 0;
    try {
      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/oauth/token")) {
          oauthCalls += 1;
          return Response.json({
            access_token: "fresh-p1",
            refresh_token: "fresh-refresh-p1",
            expires_in: 3600,
          });
        }
        if (url.includes("/backend-api/wham/usage")) {
          whamCalls += 1;
          if (whamCalls === 1) {
            return Response.json({ error: { code: "transient_edge_rejection" } }, { status: 401 });
          }
          throw new Error("replay transport unavailable");
        }
        return originalFetch(input);
      };

      await primeCodexPoolQuotas(config, "test");
      expect(oauthCalls).toBe(1);
      expect(whamCalls).toBe(2);
      expect(getAccountQuota("p1")).toBeNull();

      clearCodexQuotaPrimeSingleFlightForTests();
      await primeCodexPoolQuotas(config, "test");

      expect(oauthCalls).toBe(1);
      expect(whamCalls).toBe(2);
      expect(getAccountQuota("p1")).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("one blocked account does not sink the rest", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "ok");
    seedPoolAccount(config, "blocked");
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("/backend-api/wham/usage")) {
          const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
          if (auth.includes("blocked")) throw new Error("network blocked");
          return whamResponse(20);
        }
        return originalFetch(input);
      };
      await primeCodexPoolQuotas(config, "test");
      expect(getAccountQuota("ok")).not.toBeNull();
      expect(getAccountQuota("blocked")).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("priming defuses the Phase 10 all-unknown deadlock", async () => {
    const config = makeConfig({ activeCodexAccountId: "p1", autoSwitchThreshold: 80 });
    seedPoolAccount(config, "p1");
    seedPoolAccount(config, "p2");
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("/backend-api/wham/usage")) {
          const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
          // p1 hot (over threshold), p2 cool -> strict pick should choose p2.
          return auth.includes("p2") ? whamResponse(10) : whamResponse(90);
        }
        return originalFetch(input);
      };
      await primeCodexPoolQuotas(config, "test");
      expect(resolveCodexAccountForThread("primed-thread", config)).toBe("p2");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
