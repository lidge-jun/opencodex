import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAIN_CODEX_ACCOUNT_ID as MAIN } from "../../src/codex/account-id";
import * as authCollision from "../../src/codex/auth-collision";
import { reconcileMainCodexAccountRuntimeState, resetMainCodexAccountIdentityTrackingForTests } from "../../src/codex/account-lifecycle";
import { clearAccountNeedsReauth, isAccountNeedsReauth, markAccountNeedsReauth } from "../../src/codex/account-runtime-state";
import { setCodexAccountCreditsAfterLimit } from "../../src/codex/account-credit-use";
import {
  MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS,
  MAIN_HARD_LOCK_REFUSAL_READ_INTERVAL_MS,
  forceMainUsageRead,
  resetMainHardLockRefusalReadForTests,
} from "../../src/codex/auth-api/main-hard-lock-refusal-read";
import {
  clearCodexQuotaPrimeState,
  runMainAccountHardLockRecovery,
} from "../../src/codex/auth-api/pool-mode-gate";
import { handleCodexAuthAPI } from "../../src/codex/auth-api/routes";
import {
  CodexMainAccountCreditsOffError,
  CodexMainAccountHardLockError,
  resolveCodexAuthContext,
} from "../../src/codex/auth-context";
import { setMainAccountPlan } from "../../src/codex/main-account";
import {
  captureMainQuotaWriter,
  clearMainAccountInfoCache,
  getObservedMainQuotaIdentityKey,
  observeMainQuotaCredential,
} from "../../src/codex/main-account-cache";
import { getMainAccountHardLockStatus } from "../../src/codex/main-account-hard-lock";
import {
  addMainHardLockOverrides,
  buildMainHardLockOverrides,
  resetMainHardLockOverridesForTests,
} from "../../src/codex/main-account-hard-lock-override";
import {
  applyAccountQuotaFromUpstreamHeaders,
  clearAccountQuota,
  getMainPolicyQuota,
  setAccountQuotaFromParsed,
} from "../../src/codex/quota";
import { CODEX_CREDITS_FRESHNESS_MS, hasSpendableCodexCredits } from "../../src/codex/quota-types";
import { resetQuotaQueryBackoffForTests } from "../../src/codex/quota-query-backoff";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { settleBackgroundWork } from "../../src/lib/background-work";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import { getNativeMainProfileRequestCount, resetLifecycleDrainStateForTests } from "../../src/server/lifecycle";
import { handleMainHardLockUnlockRequest } from "../../src/server/management/main-hard-lock-unlock-route";
import { applyMainHardLockFallbackOverride } from "../../src/server/responses/main-hard-lock-routing";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const accountId = "fixture-unlock-credits-main";
const whamUrl = "https://chatgpt.com/backend-api/wham/usage";
const HOUR = 60 * 60_000;
let home: string;
let previousHome: string | undefined;
let previousCodexHome: string | undefined;
let previousFetch: typeof fetch;
let clock: number;
let mainToken: string;

function bearer(account = accountId, holder = "stored"): string {
  const payload = Buffer.from(JSON.stringify({
    exp: Math.floor(clock / 1000) + 86_400,
    "https://api.openai.com/auth": { chatgpt_account_id: account },
    fixture_holder: holder,
  })).toString("base64url");
  return `header.${payload}.signature`;
}

function baseConfig(overrides: Partial<OcxConfig> = {}): OcxConfig {
  return {
    port: 10100,
    defaultProvider: "openai",
    codexMainAccountHardLock: true,
    activeCodexAccountId: MAIN,
    autoSwitchThreshold: 0,
    providers: {
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
        codexAccountMode: "pool",
      },
      anthropic: {
        adapter: "anthropic",
        baseUrl: "https://api.anthropic.com",
        authMode: "key",
        apiKey: "fixture-anthropic-key",
      },
    },
    codexAccounts: [],
    ...overrides,
  };
}

function writer(account = accountId) {
  const captured = captureMainQuotaWriter(account);
  if (!captured) throw new Error("fixture identity must be observed");
  return captured;
}

function unlockWindow(kind: "short" | "long", resetAt: number): void {
  const identityKey = getObservedMainQuotaIdentityKey();
  const period = kind === "short" ? "short" : "weekly";
  const built = buildMainHardLockOverrides([kind], [{ kind, period, resetAt, observed: true }], identityKey, clock);
  if (!built.ok) throw new Error(built.error);
  addMainHardLockOverrides(built.entries);
}

function whamResponse(options: {
  shortPercent?: number;
  weeklyPercent?: number;
  shortResetAt?: number;
  weeklyResetAt?: number;
  credits?: unknown;
  spendControl?: unknown;
} = {}): Response {
  const shortResetAt = options.shortResetAt ?? (clock + 3 * HOUR);
  const weeklyResetAt = options.weeklyResetAt ?? (clock + 48 * HOUR);
  return Response.json({
    plan_type: "plus",
    rate_limit: {
      allowed: (options.shortPercent ?? 100) < 100 && (options.weeklyPercent ?? 20) < 100,
      primary_window: {
        used_percent: options.shortPercent ?? 100,
        limit_window_seconds: 18_000,
        reset_at: Math.floor(shortResetAt / 1000),
      },
      secondary_window: {
        used_percent: options.weeklyPercent ?? 20,
        limit_window_seconds: 604_800,
        reset_at: Math.floor(weeklyResetAt / 1000),
      },
      tertiary_window: null,
    },
    ...(options.credits !== undefined
      ? { credits: options.credits }
      : { credits: { has_credits: true, balance: "42.5", overage_limit_reached: false } }),
    spend_control: options.spendControl ?? { reached: false },
  });
}

function stubWham(
  respond: () => Response | Promise<Response>,
  expectedClaim = true,
): string[] & { authorizations: (string | null)[] } {
  const calls = Object.assign([] as string[], { authorizations: [] as (string | null)[] });
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = String(input);
    calls.push(url);
    calls.authorizations.push(new Headers(init?.headers).get("authorization"));
    expect(url).toBe(whamUrl);
    expect(getNativeMainProfileRequestCount()).toBe(expectedClaim ? 1 : 0);
    return respond();
  }, { preconnect: previousFetch.preconnect });
  return calls;
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  previousCodexHome = process.env.CODEX_HOME;
  previousFetch = globalThis.fetch;
  home = mkdtempSync(join(tmpdir(), "ocx-unlock-credits-"));
  process.env.OPENCODEX_HOME = home;
  process.env.CODEX_HOME = home;
  const aclOk = { success: true, exitCode: 0, timedOut: false, stdout: "" };
  setIcaclsRunnerForTests(() => aclOk);
  setAsyncIcaclsRunnerForTests(async () => aclOk);
  clock = Math.floor(Date.now() / 1000) * 1000;
  spyOn(Date, "now").mockImplementation(() => clock);
  clearAccountQuota();
  clearAccountNeedsReauth(MAIN);
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  clearMainAccountInfoCache();
  clearCodexQuotaPrimeState();
  resetMainCodexAccountIdentityTrackingForTests();
  resetLifecycleDrainStateForTests();
  resetMainHardLockRefusalReadForTests();
  resetMainHardLockOverridesForTests();
  resetQuotaQueryBackoffForTests();
  setMainAccountPlan(null);
  mainToken = bearer();
  writeFileSync(join(home, "auth.json"), JSON.stringify({
    tokens: { access_token: mainToken, refresh_token: "fixture-refresh", account_id: accountId },
  }));
  reconcileMainCodexAccountRuntimeState();
});

afterEach(async () => {
  await settleBackgroundWork({ timeoutMs: 1000 });
  globalThis.fetch = previousFetch;
  (Date.now as unknown as { mockRestore(): void }).mockRestore();
  clearAccountQuota();
  clearAccountNeedsReauth(MAIN);
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  clearMainAccountInfoCache();
  clearCodexQuotaPrimeState();
  resetMainCodexAccountIdentityTrackingForTests();
  resetLifecycleDrainStateForTests();
  resetMainHardLockRefusalReadForTests();
  resetMainHardLockOverridesForTests();
  resetQuotaQueryBackoffForTests();
  setMainAccountPlan(null);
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

describe("refusal-time credit refresh after unlocking or disabling 98% hard lock", () => {
  test("unlocked 98% lock reaching 100% via headers with missing credits refreshes WHAM once and admits", async () => {
    const cfg = baseConfig();
    setCodexAccountCreditsAfterLimit(cfg, MAIN, true);
    const resetAt = clock + 3 * HOUR;
    // Usage reached 99% then unlocked, then live upstream headers pushed shortPercent to 100% without credits.
    setAccountQuotaFromParsed(MAIN, { shortPercent: 99, shortResetAt: resetAt, shortWindowSeconds: 18_000, weeklyPercent: 20 }, undefined, writer());
    unlockWindow("short", resetAt);
    applyAccountQuotaFromUpstreamHeaders(MAIN, new Headers({
      "x-codex-primary-used-percent": "100",
      "x-codex-primary-reset-at": String(Math.floor(resetAt / 1000)),
      "x-codex-primary-window-minutes": "300",
    }), undefined, writer());
    expect(getMainAccountHardLockStatus(cfg, clock).state).toBe("ready");
    expect(getMainPolicyQuota()?.credits).toBeUndefined();

    const calls = stubWham(() => whamResponse({ shortPercent: 100, shortResetAt: resetAt }));
    await expect(resolveCodexAuthContext(new Headers(), cfg, "pool"))
      .resolves.toMatchObject({ kind: "main-pool", accountId: MAIN });
    expect(calls).toEqual([whamUrl]);
    expect(hasSpendableCodexCredits(getMainPolicyQuota(), clock)).toBe(true);
  });

  test("unlocked 98% lock reaching 100% with >5 min stale credits refreshes WHAM once and admits", async () => {
    const cfg = baseConfig();
    setCodexAccountCreditsAfterLimit(cfg, MAIN, true);
    const resetAt = clock + 3 * HOUR;
    setAccountQuotaFromParsed(MAIN, {
      shortPercent: 100,
      shortResetAt: resetAt,
      shortWindowSeconds: 18_000,
      weeklyPercent: 20,
      credits: { hasCredits: true, balance: 15, observedAt: clock - CODEX_CREDITS_FRESHNESS_MS - 1 },
    }, undefined, writer());
    unlockWindow("short", resetAt);

    const calls = stubWham(() => whamResponse({ shortPercent: 100, shortResetAt: resetAt }));
    await expect(resolveCodexAuthContext(new Headers(), cfg, "pool"))
      .resolves.toMatchObject({ kind: "main-pool", accountId: MAIN });
    expect(calls).toEqual([whamUrl]);
  });

  test("disabled 98% lock at 100% with stale credits refreshes WHAM once and admits", async () => {
    const cfg = baseConfig({ codexMainAccountHardLock: false });
    setCodexAccountCreditsAfterLimit(cfg, MAIN, true);
    const resetAt = clock + 3 * HOUR;
    setAccountQuotaFromParsed(MAIN, {
      shortPercent: 100,
      shortResetAt: resetAt,
      shortWindowSeconds: 18_000,
      credits: { hasCredits: true, balance: 15, observedAt: clock - CODEX_CREDITS_FRESHNESS_MS - 1 },
    }, undefined, writer());

    const calls = stubWham(() => whamResponse({ shortPercent: 100, shortResetAt: resetAt }));
    await expect(resolveCodexAuthContext(new Headers(), cfg, "pool"))
      .resolves.toMatchObject({ kind: "main-pool", accountId: MAIN });
    expect(calls).toEqual([whamUrl]);
  });

  test("caller-owned Direct main with unlocked 98% lock refreshes credits with caller bearer without reading auth.json", async () => {
    const cfg = baseConfig({
      providers: {
        openai: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          authMode: "forward",
          codexAccountMode: "direct",
        },
      },
    });
    setCodexAccountCreditsAfterLimit(cfg, MAIN, true);
    const callerToken = bearer(accountId, "caller");
    observeMainQuotaCredential(callerToken, accountId);
    const resetAt = clock + 3 * HOUR;
    setAccountQuotaFromParsed(MAIN, {
      shortPercent: 100,
      shortResetAt: resetAt,
      shortWindowSeconds: 18_000,
    }, undefined, writer());
    unlockWindow("short", resetAt);
    markAccountNeedsReauth(MAIN);
    cfg.pausedCodexAccountIds = [MAIN];

    const physicalReads = spyOn(authCollision, "readCodexTokensResult");
    const calls = stubWham(() => whamResponse({ shortPercent: 100, shortResetAt: resetAt }), false);
    const headers = new Headers({ authorization: `Bearer ${callerToken}`, "chatgpt-account-id": accountId });
    try {
      await expect(resolveCodexAuthContext(headers, cfg, "direct"))
        .resolves.toMatchObject({ kind: "main", accountId: null });
      expect(calls).toEqual([whamUrl]);
      expect(calls.authorizations).toEqual([`Bearer ${callerToken}`]);
      expect(physicalReads).not.toHaveBeenCalled();
    } finally {
      physicalReads.mockRestore();
    }
  });

  test("credits OFF never triggers a refusal-time WHAM read on CodexMainAccountCreditsOffError", async () => {
    const cfg = baseConfig({ codexMainAccountHardLock: false });
    const resetAt = clock + 3 * HOUR;
    setAccountQuotaFromParsed(MAIN, { shortPercent: 100, shortResetAt: resetAt, shortWindowSeconds: 18_000 }, undefined, writer());

    const calls = stubWham(() => whamResponse({ shortPercent: 100, shortResetAt: resetAt }));
    await expect(resolveCodexAuthContext(new Headers(), cfg, "pool"))
      .rejects.toBeInstanceOf(CodexMainAccountCreditsOffError);
    expect(calls).toEqual([]);
  });

  test("fresh negative credits do not hammer WHAM, while stale negative credits re-check once after 5 min", async () => {
    const cfg = baseConfig({ codexMainAccountHardLock: false });
    setCodexAccountCreditsAfterLimit(cfg, MAIN, true);
    const resetAt = clock + 3 * HOUR;
    setAccountQuotaFromParsed(MAIN, {
      shortPercent: 100,
      shortResetAt: resetAt,
      shortWindowSeconds: 18_000,
      credits: { hasCredits: true, balance: 0, observedAt: clock },
    }, undefined, writer());

    const calls = stubWham(() => whamResponse({ shortPercent: 100, shortResetAt: resetAt }));
    await expect(resolveCodexAuthContext(new Headers(), cfg, "pool"))
      .rejects.toBeInstanceOf(CodexMainAccountCreditsOffError);
    expect(calls).toEqual([]);

    // User buys credits >5 min later; stale negative evidence re-checks once and admits.
    clock += CODEX_CREDITS_FRESHNESS_MS + 1;
    await expect(resolveCodexAuthContext(new Headers(), cfg, "pool"))
      .resolves.toMatchObject({ kind: "main-pool", accountId: MAIN });
    expect(calls).toEqual([whamUrl]);
  });

  test("concurrent credits-off refusals share one WHAM read and failed reads respect 60s pacing without quarantine", async () => {
    const cfg = baseConfig({ codexMainAccountHardLock: false });
    setCodexAccountCreditsAfterLimit(cfg, MAIN, true);
    const resetAt = clock + 3 * HOUR;
    setAccountQuotaFromParsed(MAIN, { shortPercent: 100, shortResetAt: resetAt, shortWindowSeconds: 18_000 }, undefined, writer());

    const gate = Promise.withResolvers<void>();
    let fail = true;
    const calls = stubWham(async () => {
      await gate.promise;
      return fail ? new Response("unavailable", { status: 503 }) : whamResponse({ shortPercent: 100, shortResetAt: resetAt });
    });
    const first = resolveCodexAuthContext(new Headers(), cfg, "pool").catch(error => error);
    const second = resolveCodexAuthContext(new Headers(), cfg, "pool").catch(error => error);
    gate.resolve();
    const [firstErr, secondErr] = await Promise.all([first, second]);
    expect(firstErr).toBeInstanceOf(CodexMainAccountCreditsOffError);
    expect(secondErr).toBeInstanceOf(CodexMainAccountCreditsOffError);
    expect(calls).toEqual([whamUrl]);
    expect(isAccountNeedsReauth(MAIN)).toBe(false);

    // Within 60s interval (even after lifting error backoff), per-identity pacing skips another read.
    resetQuotaQueryBackoffForTests();
    fail = false;
    clock += MAIN_HARD_LOCK_REFUSAL_READ_INTERVAL_MS - 1;
    await expect(resolveCodexAuthContext(new Headers(), cfg, "pool"))
      .rejects.toBeInstanceOf(CodexMainAccountCreditsOffError);
    expect(calls).toHaveLength(1);

    clock += 1;
    await expect(resolveCodexAuthContext(new Headers(), cfg, "pool"))
      .resolves.toMatchObject({ kind: "main-pool", accountId: MAIN });
    expect(calls).toHaveLength(2);
  });

  test("hard-lock refusal with fresh header usage (<60s) still refreshes missing credits when opted in, and prevents fallback reroute", async () => {
    const cfg = baseConfig({
      codexMainAccountHardLockFallback: { enabled: true, model: "anthropic/claude-sonnet-4-5" },
    });
    setCodexAccountCreditsAfterLimit(cfg, MAIN, true);
    const resetAt = clock + 3 * HOUR;
    // Usage is 1s old from upstream headers, while credits were never observed.
    applyAccountQuotaFromUpstreamHeaders(MAIN, new Headers({
      "x-codex-primary-used-percent": "100",
      "x-codex-primary-reset-at": String(Math.floor(resetAt / 1000)),
      "x-codex-primary-window-minutes": "300",
    }), undefined, writer());
    clock += 1_000;
    expect(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS).toBeGreaterThan(1_000);
    expect(getMainAccountHardLockStatus(cfg, clock).state).toBe("blocked");

    const calls = stubWham(() => whamResponse({ shortPercent: 100, shortResetAt: resetAt }));
    const body = { model: "gpt-5.4" };
    // Hard-lock fallback checks refreshMainHardLockBeforeRefusal: fresh spendable credits release the lock instead of rerouting.
    expect(await applyMainHardLockFallbackOverride(body, cfg, clock)).toBeNull();
    expect(body.model).toBe("gpt-5.4");
    expect(calls).toEqual([whamUrl]);
    expect(getMainAccountHardLockStatus(cfg, clock).state).toBe("ready");
    await expect(resolveCodexAuthContext(new Headers(), cfg, "pool"))
      .resolves.toMatchObject({ kind: "main-pool", accountId: MAIN });
  });

  test("hard-lock refusal with fresh header usage (<60s) directly in resolveCodexAuthContext refreshes stale credits and admits", async () => {
    const cfg = baseConfig();
    setCodexAccountCreditsAfterLimit(cfg, MAIN, true);
    const resetAt = clock + 3 * HOUR;
    setAccountQuotaFromParsed(MAIN, {
      shortPercent: 99,
      shortResetAt: resetAt,
      shortWindowSeconds: 18_000,
      credits: { hasCredits: true, balance: 25, observedAt: clock - CODEX_CREDITS_FRESHNESS_MS - 1 },
    }, undefined, writer());
    clock += 1_000;
    expect(getMainAccountHardLockStatus(cfg, clock).state).toBe("blocked");

    const calls = stubWham(() => whamResponse({ shortPercent: 99, shortResetAt: resetAt }));
    await expect(resolveCodexAuthContext(new Headers(), cfg, "pool"))
      .resolves.toMatchObject({ kind: "main-pool", accountId: MAIN });
    expect(calls).toEqual([whamUrl]);
  });

  test("credits-off refusal joins an already in-flight main usage read instead of double-fetching", async () => {
    const cfg = baseConfig({ codexMainAccountHardLock: false });
    setCodexAccountCreditsAfterLimit(cfg, MAIN, true);
    const resetAt = clock + 3 * HOUR;
    setAccountQuotaFromParsed(MAIN, { shortPercent: 100, shortResetAt: resetAt, shortWindowSeconds: 18_000 }, undefined, writer());

    const gate = Promise.withResolvers<void>();
    const calls = stubWham(async () => {
      await gate.promise;
      return whamResponse({ shortPercent: 100, shortResetAt: resetAt });
    });
    const inFlight = forceMainUsageRead(cfg);
    while (calls.length === 0) await Promise.resolve();
    const resolvePromise = resolveCodexAuthContext(new Headers(), cfg, "pool");
    for (let i = 0; i < 10; i++) await Promise.resolve();
    gate.resolve();
    await inFlight;
    await expect(resolvePromise).resolves.toMatchObject({ kind: "main-pool", accountId: MAIN });
    expect(calls).toEqual([whamUrl]);
  });
});

describe("unlock route, credits toggle, and background credit renewal interactions", () => {
  test("unlocking 98% lock with known reset refreshes missing/stale credits when opted in on __main__", async () => {
    const cfg = baseConfig();
    setCodexAccountCreditsAfterLimit(cfg, MAIN, true);
    const resetAt = clock + 3 * HOUR;
    setAccountQuotaFromParsed(MAIN, {
      shortPercent: 99,
      shortResetAt: resetAt,
      shortWindowSeconds: 18_000,
    }, undefined, writer());

    let reads = 0;
    const response = await handleMainHardLockUnlockRequest(
      { codexMainAccountHardLockUnlock: "short" },
      cfg,
      undefined,
      async () => {
        reads += 1;
        setAccountQuotaFromParsed(MAIN, {
          shortPercent: 99,
          shortResetAt: resetAt,
          shortWindowSeconds: 18_000,
          credits: { hasCredits: true, balance: 30, observedAt: clock },
        }, undefined, writer());
      },
    );
    expect(response.status).toBe(200);
    expect(reads).toBe(1);
    expect(hasSpendableCodexCredits(getMainPolicyQuota(), clock)).toBe(true);
  });

  test("unlocking 98% lock with already-fresh spendable credits does not trigger an extra read", async () => {
    const cfg = baseConfig();
    setCodexAccountCreditsAfterLimit(cfg, MAIN, true);
    const resetAt = clock + 3 * HOUR;
    setAccountQuotaFromParsed(MAIN, {
      shortPercent: 99,
      shortResetAt: resetAt,
      shortWindowSeconds: 18_000,
      credits: { hasCredits: true, balance: 30, observedAt: clock },
    }, undefined, writer());

    let reads = 0;
    const response = await handleMainHardLockUnlockRequest(
      { codexMainAccountHardLockUnlock: "short" },
      cfg,
      undefined,
      async () => { reads += 1; },
    );
    expect(response.status).toBe(200);
    expect(reads).toBe(0);
  });

  test("enabling creditsAfterLimit on __main__ kicks a background credit refresh when main is at limit with stale/missing credits", async () => {
    const cfg = baseConfig({ codexMainAccountHardLock: false });
    const resetAt = clock + 3 * HOUR;
    setAccountQuotaFromParsed(MAIN, {
      shortPercent: 100,
      shortResetAt: resetAt,
      shortWindowSeconds: 18_000,
    }, undefined, writer());
    const calls = stubWham(() => whamResponse({ shortPercent: 100, shortResetAt: resetAt }));

    const req = new Request("http://localhost/api/codex-auth/accounts/credits", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: MAIN, creditsAfterLimit: true }),
    });
    const res = await handleCodexAuthAPI(req, new URL(req.url), cfg);
    expect(res?.status).toBe(200);
    await settleBackgroundWork({ timeoutMs: 1000 });
    expect(calls).toEqual([whamUrl]);
    expect(hasSpendableCodexCredits(getMainPolicyQuota(), clock)).toBe(true);
  });

  test("background renewal does not wait 5 min behind armMainResetHold when hard lock is on and credits are opted in", async () => {
    const cfg = baseConfig({ codexMainAccountHardLock: true });
    setCodexAccountCreditsAfterLimit(cfg, MAIN, true);
    const resetAt = clock + 3 * HOUR;
    setAccountQuotaFromParsed(MAIN, {
      shortPercent: 100,
      shortResetAt: resetAt,
      shortWindowSeconds: 18_000,
    }, undefined, writer());
    expect(getMainAccountHardLockStatus(cfg, clock).state).toBe("blocked");

    const calls = stubWham(() => whamResponse({ shortPercent: 100, shortResetAt: resetAt }));
    await runMainAccountHardLockRecovery(cfg);
    expect(calls).toEqual([whamUrl]);
    expect(hasSpendableCodexCredits(getMainPolicyQuota(), clock)).toBe(true);
    expect(getMainAccountHardLockStatus(cfg, clock).state).toBe("ready");
  });

  test("background renewal renews credits at 3 min for 99% hard-lock bypass so lock never slams shut at 5 min", async () => {
    const cfg = baseConfig({ codexMainAccountHardLock: true });
    setCodexAccountCreditsAfterLimit(cfg, MAIN, true);
    const resetAt = clock + 3 * HOUR;
    setAccountQuotaFromParsed(MAIN, {
      shortPercent: 99,
      shortResetAt: resetAt,
      shortWindowSeconds: 18_000,
      credits: { hasCredits: true, balance: 25, observedAt: clock },
    }, undefined, writer());
    expect(getMainAccountHardLockStatus(cfg, clock).windows[0]).toMatchObject({ state: "unlocked", unlockedBy: "credits" });

    const calls = stubWham(() => whamResponse({ shortPercent: 99, shortResetAt: resetAt }));
    clock += 180_000;
    await runMainAccountHardLockRecovery(cfg);
    expect(calls).toEqual([whamUrl]);
    expect(getMainPolicyQuota()?.credits?.observedAt).toBe(clock);
  });

  test("prior non-credit hard-lock backoff does not stall credit discovery after enabling creditsAfterLimit", async () => {
    const cfg = baseConfig({ codexMainAccountHardLock: true });
    const resetAt = clock + 3 * HOUR;
    setAccountQuotaFromParsed(MAIN, {
      shortPercent: 100,
      shortResetAt: resetAt,
      shortWindowSeconds: 18_000,
    }, undefined, writer());

    // First sweep arms reset hold; 5 min later runs non-credit hard-lock check and arms 5m/10m backoff.
    let giveCredits = false;
    const calls = stubWham(() => whamResponse({
      shortPercent: 100,
      shortResetAt: resetAt,
      credits: giveCredits ? { has_credits: true, balance: "50", overage_limit_reached: false } : { has_credits: false, balance: "0" },
    }));
    await runMainAccountHardLockRecovery(cfg);
    expect(calls).toHaveLength(0);
    clock += 300_000;
    await runMainAccountHardLockRecovery(cfg);
    expect(calls).toHaveLength(1);

    // Operator now enables creditsAfterLimit 10s later: old non-credit hard-lock backoff must not block credit discovery.
    clock += 10_000;
    giveCredits = true;
    setCodexAccountCreditsAfterLimit(cfg, MAIN, true);
    await runMainAccountHardLockRecovery(cfg);
    expect(calls).toHaveLength(2);
    expect(hasSpendableCodexCredits(getMainPolicyQuota(), clock)).toBe(true);
  });

  test("blocked hard-lock credit discovery stays passive on terminal WHAM 401/403", async () => {
    const cfg = baseConfig({ codexMainAccountHardLock: true });
    setCodexAccountCreditsAfterLimit(cfg, MAIN, true);
    const resetAt = clock + 3 * HOUR;
    setAccountQuotaFromParsed(MAIN, {
      shortPercent: 100,
      shortResetAt: resetAt,
      shortWindowSeconds: 18_000,
    }, undefined, writer());
    expect(getMainAccountHardLockStatus(cfg, clock).state).toBe("blocked");

    const calls = stubWham(() => Response.json({ detail: { code: "invalid_workspace_selected" } }, { status: 403 }));
    await runMainAccountHardLockRecovery(cfg);
    expect(calls).toEqual([whamUrl]);
    expect(isAccountNeedsReauth(MAIN)).toBe(false);
  });

  test("credits-off refusal refresh updates resetAt and surfaces a newly revealed hard-lock block", async () => {
    const cfg = baseConfig({ codexMainAccountHardLock: false });
    setCodexAccountCreditsAfterLimit(cfg, MAIN, true);
    const oldResetAt = clock + 3 * HOUR;
    const soonerResetAt = clock + 45_000;
    setAccountQuotaFromParsed(MAIN, {
      shortPercent: 100,
      shortResetAt: oldResetAt,
      shortWindowSeconds: 18_000,
    }, undefined, writer());

    const calls = stubWham(() => whamResponse({
      shortPercent: 100,
      shortResetAt: soonerResetAt,
      credits: { has_credits: true, balance: "0", overage_limit_reached: false },
    }));
    const error = await resolveCodexAuthContext(new Headers(), cfg, "pool").catch(cause => cause);
    expect(error).toBeInstanceOf(CodexMainAccountCreditsOffError);
    expect((error as CodexMainAccountCreditsOffError).resetAt).toBe(soonerResetAt);
    expect(calls).toEqual([whamUrl]);

    // With hard lock unlocked on short only, if WHAM reveals weekly at 99% (with balance 0),
    // rechecking policy surfaces CodexMainAccountHardLockError instead of stale CreditsOffError.
    resetMainHardLockRefusalReadForTests();
    const lockCfg = baseConfig({ codexMainAccountHardLock: true });
    setCodexAccountCreditsAfterLimit(lockCfg, MAIN, true);
    clearAccountQuota(MAIN);
    setAccountQuotaFromParsed(MAIN, {
      shortPercent: 100,
      shortResetAt: oldResetAt,
      shortWindowSeconds: 18_000,
      weeklyPercent: 20,
    }, undefined, writer());
    unlockWindow("short", oldResetAt);
    const lockCalls = stubWham(() => whamResponse({
      shortPercent: 100,
      shortResetAt: oldResetAt,
      weeklyPercent: 99,
      credits: { has_credits: true, balance: "0", overage_limit_reached: false },
    }));
    const lockError = await resolveCodexAuthContext(new Headers(), lockCfg, "pool").catch(cause => cause);
    expect(lockError).toBeInstanceOf(CodexMainAccountHardLockError);
    expect(lockCalls).toEqual([whamUrl]);
  });

  test("same-millisecond fresh-header hard-lock credit check reports still-blocked and pre-aborted signal makes no WHAM call", async () => {
    const cfg = baseConfig({ codexMainAccountHardLock: true });
    setCodexAccountCreditsAfterLimit(cfg, MAIN, true);
    const resetAt = clock + 3 * HOUR;
    setAccountQuotaFromParsed(MAIN, {
      shortPercent: 99,
      shortResetAt: resetAt,
      shortWindowSeconds: 18_000,
    }, undefined, writer());

    const calls = stubWham(() => whamResponse({
      shortPercent: 99,
      shortResetAt: resetAt,
      credits: { has_credits: true, balance: "0", overage_limit_reached: false },
    }));
    const aborted = new AbortController();
    aborted.abort(new DOMException("aborted", "AbortError"));
    await expect(resolveCodexAuthContext(new Headers(), cfg, "pool", { signal: aborted.signal }))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toEqual([]);

    const error = await resolveCodexAuthContext(new Headers(), cfg, "pool").catch(cause => cause);
    expect(error).toBeInstanceOf(CodexMainAccountHardLockError);
    expect((error as CodexMainAccountHardLockError).details.recheck).toBe("still-blocked");
    expect(calls).toEqual([whamUrl]);
  });
});
