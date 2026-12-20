import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAIN_CODEX_ACCOUNT_ID as MAIN } from "../../src/codex/account-id";
import * as authCollision from "../../src/codex/auth-collision";
import { reconcileMainCodexAccountRuntimeState, resetMainCodexAccountIdentityTrackingForTests } from "../../src/codex/account-lifecycle";
import { clearAccountNeedsReauth, markAccountNeedsReauth } from "../../src/codex/account-runtime-state";
import {
  MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS, MAIN_HARD_LOCK_REFUSAL_READ_INTERVAL_MS, refreshMainCreditsBeforeRefusal,
  refreshMainHardLockBeforeRefusal, readMainHardLockBeforeRefusal, forceMainUsageRead,
  resetMainHardLockRefusalReadForTests,
} from "../../src/codex/auth-api/main-hard-lock-refusal-read";
import { advanceCodexCredentialMutationEpoch } from "../../src/codex/credential-mutation-epoch";
import { isQuotaDispatchCurrent, nextQuotaDispatchSequence, publishQuotaDispatch } from "../../src/codex/auth-api/pool-quota-probe";
import { CodexMainAccountHardLockError, cooldownErrorMessage, cooldownErrorResponse, resolveCodexAuthContext } from "../../src/codex/auth-context";
import { captureMainQuotaWriter, clearMainAccountInfoCache, observeMainQuotaCredential } from "../../src/codex/main-account-cache";
import { getMainAccountHardLockStatus } from "../../src/codex/main-account-hard-lock";
import { setMainAccountPlan } from "../../src/codex/main-account";
import { clearAccountQuota, getAccountQuota, getMainPolicyUsageObservedAt, parseMainPolicyUsageQuota, parseUsageQuota, setAccountQuotaFromParsed } from "../../src/codex/quota";
import { resetQuotaQueryBackoffForTests } from "../../src/codex/quota-query-backoff";
import { clearCodexUpstreamHealth } from "../../src/codex/routing";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import { getNativeMainProfileRequestCount, resetLifecycleDrainStateForTests } from "../../src/server/lifecycle";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

// #8113: a hard-lock refusal reads WHAM once when the reading behind it is older than 60 s.
const accountId = "fixture-refusal-main";
const whamUrl = "https://chatgpt.com/backend-api/wham/usage";
let home: string;
let previousHome: string | undefined;
let previousCodexHome: string | undefined;
let previousFetch: typeof fetch;
let clock: number;
let mainToken: string;

function config(): OcxConfig {
  return { port: 10100, defaultProvider: "openai", providers: { openai: {
    adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex",
    authMode: "forward", codexAccountMode: "pool",
  } }, codexMainAccountHardLock: true, activeCodexAccountId: MAIN, codexAccounts: [] };
}

/** Synthetic unsigned claims for the fixture identity; not a real credential. `holder` keeps two logins of one account distinct. */
function bearer(account = accountId, holder = "stored"): string {
  const payload = Buffer.from(JSON.stringify({
    exp: Math.floor(Date.now() / 1000) + 86_400,
    "https://api.openai.com/auth": { chatgpt_account_id: account },
    fixture_holder: holder,
  })).toString("base64url");
  return `header.${payload}.signature`;
}

/** Seed a blocking 99% short-window reading observed at the current fixture clock. */
function block(account = accountId): void {
  const writer = captureMainQuotaWriter(account);
  if (!writer) throw new Error("fixture identity must be observed");
  setAccountQuotaFromParsed(MAIN, { shortPercent: 99, shortWindowSeconds: 18_000 }, undefined, writer);
}

/** Make `account` the physical main login and block it on a reading observed now. */
function signInMain(account: string): void {
  writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: {
    access_token: bearer(account), refresh_token: "fixture-refresh", account_id: account,
  } }));
  reconcileMainCodexAccountRuntimeState();
  block(account);
}

function usage(percent: number): Response {
  return Response.json({ plan_type: "plus", rate_limit: {
    primary_window: { used_percent: percent, limit_window_seconds: 18_000, reset_at: Math.floor(clock / 1000) + 3_600 },
  } });
}

/**
 * Stub WHAM. An owned read runs under the native-main claim; a caller-owned read takes none.
 * `authorizations` records the bearer each read sent, so a test can name whose credential it was.
 */
function wham(respond: () => Response, gate?: Promise<void>, claimed = true): string[] & { claims: number[]; authorizations: (string | null)[] } {
  const calls = Object.assign([] as string[], { claims: [] as number[], authorizations: [] as (string | null)[] });
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = String(input);
    calls.push(url);
    // Recorded as well as asserted: a failed assertion here becomes a handled refusal upstream.
    calls.claims.push(getNativeMainProfileRequestCount());
    calls.authorizations.push(new Headers(init?.headers).get("authorization"));
    expect(url).toBe(whamUrl);
    expect(getNativeMainProfileRequestCount()).toBe(claimed ? 1 : 0);
    await gate;
    return respond();
  }, { preconnect: previousFetch.preconnect });
  return calls;
}

const age = (ms: number) => { clock += ms; };

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  previousCodexHome = process.env.CODEX_HOME;
  previousFetch = globalThis.fetch;
  home = mkdtempSync(join(tmpdir(), "ocx-main-refusal-read-"));
  process.env.OPENCODEX_HOME = home;
  process.env.CODEX_HOME = home;
  const aclOk = { success: true, exitCode: 0, timedOut: false, stdout: "" };
  setIcaclsRunnerForTests(() => aclOk);
  setAsyncIcaclsRunnerForTests(async () => aclOk);
  clock = Date.now();
  spyOn(Date, "now").mockImplementation(() => clock);
  clearAccountQuota();
  clearAccountNeedsReauth(MAIN);
  clearCodexUpstreamHealth();
  clearMainAccountInfoCache();
  resetMainCodexAccountIdentityTrackingForTests();
  resetLifecycleDrainStateForTests();
  resetMainHardLockRefusalReadForTests();
  resetQuotaQueryBackoffForTests();
  setMainAccountPlan(null);
  mainToken = bearer();
  writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: {
    access_token: mainToken, refresh_token: "fixture-refresh", account_id: accountId,
  } }));
  reconcileMainCodexAccountRuntimeState();
  block();
});

afterEach(async () => {
  globalThis.fetch = previousFetch;
  (Date.now as unknown as { mockRestore(): void }).mockRestore();
  clearAccountQuota();
  clearAccountNeedsReauth(MAIN);
  clearCodexUpstreamHealth();
  clearMainAccountInfoCache();
  resetMainCodexAccountIdentityTrackingForTests();
  resetLifecycleDrainStateForTests();
  resetMainHardLockRefusalReadForTests();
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

test("a reading younger than 60 s refuses without a WHAM read", async () => {
  const calls = wham(() => usage(0));
  age(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS - 1);
  expect(await refreshMainHardLockBeforeRefusal(config())).toBe(false);
  await expect(resolveCodexAuthContext(new Headers(), config(), "pool")).rejects.toBeInstanceOf(CodexMainAccountHardLockError);
  expect(calls).toEqual([]);
});

test("a stale reading is re-read once before refusing, and a reset redeemed elsewhere lifts the lock", async () => {
  const calls = wham(() => usage(0));
  age(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS + 1);
  await expect(resolveCodexAuthContext(new Headers(), config(), "pool"))
    .resolves.toMatchObject({ kind: "main-pool", accountId: MAIN });
  expect(calls).toEqual([whamUrl]);
  // The owned read authenticates as the stored main login.
  expect(calls.authorizations).toEqual([`Bearer ${mainToken}`]);
  expect(getMainAccountHardLockStatus(config()).state).toBe("ready");
});

test("a fresh read that still blocks keeps the refusal", async () => {
  const calls = wham(() => usage(99));
  age(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS + 1);
  const error = await resolveCodexAuthContext(new Headers(), config(), "pool").catch(cause => cause);
  expect(error).toBeInstanceOf(CodexMainAccountHardLockError);
  expect(error.details.recheck).toBe("still-blocked");
  expect(error.details.windows[0].resetAt).toBeGreaterThan(clock);
  expect(cooldownErrorResponse(error, clock).headers.get("retry-after")).toBe("3600");
  expect(calls).toEqual([whamUrl]);
});

test("a partial fresh reading refreshes the refusal but does not claim to confirm the retained blocker", async () => {
  observeMainQuotaCredential(mainToken, accountId);
  setAccountQuotaFromParsed(MAIN, { weeklyPercent: 99, weeklyWindowSeconds: 604_800 }, undefined, captureMainQuotaWriter(accountId));
  age(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS + 1);
  const oldest = getMainPolicyUsageObservedAt();
  const gate = Promise.withResolvers<void>();
  const calls = wham(() => usage(98), gate.promise);
  const outcome = readMainHardLockBeforeRefusal(config());
  while (!calls.length) await Promise.resolve();
  const refusal = resolveCodexAuthContext(new Headers(), config(), "pool").catch(error => error);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  gate.resolve();
  // The 5-hour window was re-measured; the blocking weekly 99% was not, so nothing confirmed it.
  expect(await outcome).toBe("failed");
  const error = await refusal;
  expect(error.details.recheck).toBe("failed");
  expect(error.details.windows.find((window: { kind: string }) => window.kind === "short").resetAt).toBeGreaterThan(clock);
  expect(getMainPolicyUsageObservedAt()).toBe(oldest);
});

test("a read that measures only a non-blocking window leaves the stale blocker unconfirmed", async () => {
  observeMainQuotaCredential(mainToken, accountId);
  setAccountQuotaFromParsed(MAIN, { weeklyPercent: 99, weeklyWindowSeconds: 604_800 }, undefined, captureMainQuotaWriter(accountId));
  age(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS + 1);
  const calls = wham(() => usage(20));
  const error = await resolveCodexAuthContext(new Headers(), config(), "pool").catch(cause => cause);
  expect(error).toBeInstanceOf(CodexMainAccountHardLockError);
  expect(calls).toEqual([whamUrl]);
  expect(error.details.recheck).toBe("failed");
  expect(error.details.windows.map((window: { period: string }) => window.period)).toEqual(["weekly"]);
  const message = cooldownErrorMessage(error);
  expect(message).toContain("could not re-check usage");
  expect(message).not.toContain("A fresh usage check confirmed it.");
});

test("a failed joined read marks a young refusal as failed", async () => {
  observeMainQuotaCredential(mainToken, accountId);
  const gate = Promise.withResolvers<void>();
  const calls = wham(() => new Response("unavailable", { status: 503 }), gate.promise);
  const flight = forceMainUsageRead(config());
  while (!calls.length) await Promise.resolve();
  const outcome = readMainHardLockBeforeRefusal(config());
  const refusal = resolveCodexAuthContext(new Headers(), config(), "pool").catch(error => error);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  gate.resolve();
  await flight;
  expect(await outcome).toBe("failed");
  const error = await refusal;
  expect(error.details.recheck).toBe("failed");
  expect(await cooldownErrorResponse(error, clock).text()).toContain("could not re-check usage just now");
});

test("an unsuccessful own read is failed and a paced retry is skipped", async () => {
  wham(() => new Response("unavailable", { status: 503 }));
  age(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS + 1);
  expect(await readMainHardLockBeforeRefusal(config())).toBe("failed");
  resetQuotaQueryBackoffForTests();
  expect(await readMainHardLockBeforeRefusal(config())).toBe("skipped");
});

test("a failed read keeps the refusal, and the main identity is read at most once a minute", async () => {
  const calls = wham(() => new Response("unavailable", { status: 503 }));
  age(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS + 1);
  expect(await refreshMainHardLockBeforeRefusal(config())).toBe(false);
  expect(calls).toHaveLength(1);
  // The failed read also paces WHAM for minutes; lift that so only the per-identity minute applies.
  resetQuotaQueryBackoffForTests();
  age(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS - 1);
  await expect(resolveCodexAuthContext(new Headers(), config(), "pool")).rejects.toBeInstanceOf(CodexMainAccountHardLockError);
  expect(calls).toHaveLength(1);
  age(1);
  expect(await refreshMainHardLockBeforeRefusal(config())).toBe(false);
  expect(calls).toHaveLength(2);
});

test("concurrent refusals share one in-flight read", async () => {
  const gate = Promise.withResolvers<void>();
  const calls = wham(() => usage(0), gate.promise);
  age(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS + 1);
  const first = refreshMainHardLockBeforeRefusal(config());
  const second = refreshMainHardLockBeforeRefusal(config());
  gate.resolve();
  expect(await Promise.all([first, second])).toEqual([true, true]);
  expect(calls).toEqual([whamUrl]);
});

test("a paused main receives no refusal read", async () => {
  const calls = wham(() => usage(0));
  age(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS + 1);
  expect(await refreshMainHardLockBeforeRefusal({ ...config(), pausedCodexAccountIds: [MAIN] })).toBe(false);
  expect(calls).toEqual([]);
});
test("a caller-owned main bearer refusal gets the same fresh read", async () => {
  const calls = wham(() => usage(0), undefined, false);
  // A caller-owned request may never read the physical main credential, so the read uses its bearer.
  const physicalReads = spyOn(authCollision, "readCodexTokensResult");
  // The caller presents its own login of the main account, so the observed-main lock applies to it;
  // a token distinct from the stored one shows whose bearer the read sends.
  const callerToken = bearer(accountId, "caller");
  expect(callerToken).not.toBe(mainToken);
  observeMainQuotaCredential(callerToken, accountId);
  const headers = new Headers({ authorization: `Bearer ${callerToken}`, "chatgpt-account-id": accountId });
  await expect(resolveCodexAuthContext(headers, config(), "pool", { requestScopedMainCredential: true }))
    .rejects.toBeInstanceOf(CodexMainAccountHardLockError);
  expect(calls).toEqual([]);
  age(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS + 1);
  await expect(resolveCodexAuthContext(headers, config(), "pool", { requestScopedMainCredential: true }))
    .resolves.toMatchObject({ kind: "main" });
  expect(calls).toEqual([whamUrl]);
  expect(calls.authorizations).toEqual([`Bearer ${callerToken}`]);
  expect(physicalReads).not.toHaveBeenCalled();
  physicalReads.mockRestore();
});

test("a cached free plan does not drop the weekly window when WHAM omits its plan", async () => {
  const callerToken = bearer(accountId, "caller");
  observeMainQuotaCredential(callerToken, accountId);
  setMainAccountPlan("free");
  block();
  globalThis.fetch = Object.assign(async () => Response.json({
    account_id: accountId,
    rate_limit: {
      primary_window: { used_percent: 20, limit_window_seconds: 18_000, reset_at: Math.floor(clock / 1000) + 3_600 },
      secondary_window: { used_percent: 100, limit_window_seconds: 604_800, reset_at: Math.floor(clock / 1000) + 86_400 },
    },
  }), { preconnect: previousFetch.preconnect });
  age(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS + 1);
  expect(await refreshMainHardLockBeforeRefusal(config(), undefined, undefined, { bearer: callerToken, accountId })).toBe(false);
  expect(getAccountQuota(MAIN)?.weeklyPercent).toBe(100);
  expect(getAccountQuota(MAIN)?.shortPercent).toBe(20);
  expect(getMainAccountHardLockStatus(config()).state).toBe("blocked");
});
test("a caller-owned refusal read is not stopped by the stored main's pause or quarantine", async () => {
  const calls = wham(() => usage(0), undefined, false);
  const callerToken = bearer(accountId, "caller");
  observeMainQuotaCredential(callerToken, accountId);
  markAccountNeedsReauth(MAIN);
  age(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS + 1);
  // Pause and reauthentication describe the stored login; the caller reads with its own bearer.
  expect(await refreshMainHardLockBeforeRefusal({ ...config(), pausedCodexAccountIds: [MAIN] }, undefined, undefined,
    { bearer: callerToken, accountId })).toBe(true);
  expect(calls.authorizations).toEqual([`Bearer ${callerToken}`]);
});

test.each([false, true])("a null-quota caller read never fences out older reads; contradictory topology=%s revokes proof", async contradictory => {
  observeMainQuotaCredential(mainToken, accountId);
  const writer = captureMainQuotaWriter(accountId)!;
  const complete = { rate_limit: { allowed: true,
    primary_window: { used_percent: 20, limit_window_seconds: 18_000, reset_at: Math.floor(clock / 1000) + 3600 },
    secondary_window: null, tertiary_window: null,
  } };
  setAccountQuotaFromParsed(MAIN, parseUsageQuota(complete), undefined, writer, parseMainPolicyUsageQuota(complete));
  block();
  expect(getAccountQuota(MAIN)?.shortOnlyObservedAt).toBeNumber();
  const observed = getAccountQuota(MAIN)?.shortOnlyObservedAt;
  const olderDispatch = nextQuotaDispatchSequence();
  expect(isQuotaDispatchCurrent(olderDispatch)).toBe(true);
  wham(() => Response.json(contradictory
    ? { rate_limit: { primary_window: { used_percent: "abc", limit_window_seconds: 604800 } } }
    : { rate_limit: {} }), undefined, false);
  age(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS + 1);
  expect(await refreshMainHardLockBeforeRefusal(config(), config(), undefined, { bearer: mainToken, accountId })).toBe(false);
  expect(getAccountQuota(MAIN)?.shortOnlyObservedAt).toBe(contradictory ? undefined : observed);
  // Without a measurement the read must not fence out an older read's measurement.
  expect(isQuotaDispatchCurrent(olderDispatch)).toBe(true);
  if (!contradictory) return;
  // The older read still publishes, but cannot re-establish the proof the newer read withdrew.
  setAccountQuotaFromParsed(MAIN, parseUsageQuota(complete), undefined, writer, parseMainPolicyUsageQuota(complete),
    undefined, false, false, null, { data: complete as never, dispatchSequence: olderDispatch });
  expect(getAccountQuota(MAIN)?.shortOnlyObservedAt).toBeUndefined();
});

test("a credential commit during a caller-owned read keeps the refusal", async () => {
  const gate = Promise.withResolvers<void>();
  const calls = wham(() => usage(0), gate.promise, false);
  observeMainQuotaCredential(mainToken, accountId);
  const headers = new Headers({ authorization: `Bearer ${mainToken}`, "chatgpt-account-id": accountId });
  age(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS + 1);
  const pending = resolveCodexAuthContext(headers, config(), "pool", { requestScopedMainCredential: true });
  while (calls.length === 0) await Promise.resolve();
  // A native refresh or same-account reauthentication commits before the observed HMAC changes.
  advanceCodexCredentialMutationEpoch();
  gate.resolve();
  await expect(pending).rejects.toBeInstanceOf(CodexMainAccountHardLockError);
  expect(calls).toEqual([whamUrl]);
  expect(getMainAccountHardLockStatus(config()).state).toBe("blocked");
});

test("a Direct-mode refusal read records Retry-After, so the next minute does not read again", async () => {
  const direct = { ...config(), providers: { openai: { ...config().providers.openai!, codexAccountMode: "direct" as const } } };
  const calls = wham(() => new Response("slow down", { status: 429, headers: { "retry-after": "600" } }));
  age(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS + 1);
  expect(await refreshMainHardLockBeforeRefusal(direct)).toBe(false);
  age(MAIN_HARD_LOCK_REFUSAL_READ_INTERVAL_MS);
  expect(await refreshMainHardLockBeforeRefusal(direct)).toBe(false);
  expect(calls).toEqual([whamUrl]);
});

test("switching main logins A, B, A inside one minute reads A only once", async () => {
  const calls = wham(() => new Response("unavailable", { status: 503 }));
  const stale = async (): Promise<void> => {
    age(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS + 1);
    expect(await refreshMainHardLockBeforeRefusal(config())).toBe(false);
    // Lift the failed-read pacing so only the per-identity minute decides.
    resetQuotaQueryBackoffForTests();
    clock -= MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS;
  };
  await stale();
  signInMain("fixture-refusal-other");
  await stale();
  signInMain(accountId);
  await stale();
  expect(calls).toHaveLength(2);
});
test("a credits-only update does not make a stale usage reading look fresh", async () => {
  const calls = wham(() => usage(0));
  age(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS - 1_000);
  // Credits carry the previous usage tuple and rewrite the snapshot time, but measure no window.
  setAccountQuotaFromParsed(MAIN, { resetCredits: 2 }, undefined, captureMainQuotaWriter(accountId));
  age(2_000);
  expect(await refreshMainHardLockBeforeRefusal(config())).toBe(true);
  expect(calls).toEqual([whamUrl]);
});

test("a caller-owned response older than a published dispatch does not overwrite it", async () => {
  const gate = Promise.withResolvers<void>();
  const calls = wham(() => usage(0), gate.promise, false);
  observeMainQuotaCredential(mainToken, accountId);
  const headers = new Headers({ authorization: `Bearer ${mainToken}`, "chatgpt-account-id": accountId });
  age(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS + 1);
  const pending = resolveCodexAuthContext(headers, config(), "pool", { requestScopedMainCredential: true });
  while (calls.length === 0) await Promise.resolve();
  // A later main probe publishes a still-blocking reading while the caller's read is in flight.
  publishQuotaDispatch(nextQuotaDispatchSequence());
  gate.resolve();
  await expect(pending).rejects.toBeInstanceOf(CodexMainAccountHardLockError);
  expect(getMainAccountHardLockStatus(config()).state).toBe("blocked");
});

test("a caller-owned Team read fills a missing workspace balance before it publishes", async () => {
  const callerToken = bearer(accountId, "caller");
  observeMainQuotaCredential(callerToken, accountId);
  const paths: string[] = [];
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    if (path.endsWith("/remaining_balance")) {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + callerToken);
      expect(new Headers(init?.headers).get("chatgpt-account-id")).toBe(accountId);
      expect(init?.redirect).toBe("error");
      return Response.json({ balance: "18.25" });
    }
    return Response.json({
      plan_type: "team", account_id: accountId,
      credits: { has_credits: true, unlimited: false, overage_limit_reached: false, balance: null },
      spend_control: { reached: false },
      rate_limit: { primary_window: {
        used_percent: 100, limit_window_seconds: 18_000, reset_at: Math.floor(clock / 1000) + 3_600,
      } },
    });
  }, { preconnect: previousFetch.preconnect });
  age(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS + 1);
  // The 5-hour window stays full, so the lock remains. The published balance is the result.
  expect(await refreshMainHardLockBeforeRefusal(config(), undefined, undefined, { bearer: callerToken, accountId })).toBe(false);
  expect(paths.filter(path => path.endsWith("/wham/usage"))).toEqual(["/backend-api/wham/usage"]);
  expect(paths.filter(path => path.endsWith("/remaining_balance"))).toHaveLength(1);
  expect(getAccountQuota(MAIN)?.credits?.balance).toBe(18.25);
});

test("a caller-owned Team balance lookup that loses the dispatch fence in flight does not publish", async () => {
  const callerToken = bearer(accountId, "caller");
  observeMainQuotaCredential(callerToken, accountId);
  const paths: string[] = [];
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0]) => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    if (path.endsWith("/remaining_balance")) {
      publishQuotaDispatch(nextQuotaDispatchSequence());
      return Response.json({ balance: "18.25" });
    }
    return Response.json({
      plan_type: "team", account_id: accountId,
      credits: { has_credits: true, unlimited: false, overage_limit_reached: false, balance: null },
      spend_control: { reached: false },
      rate_limit: { primary_window: {
        used_percent: 100, limit_window_seconds: 18_000, reset_at: Math.floor(clock / 1000) + 3_600,
      } },
    });
  }, { preconnect: previousFetch.preconnect });
  age(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS + 1);
  expect(await refreshMainHardLockBeforeRefusal(config(), undefined, undefined, { bearer: callerToken, accountId })).toBe(false);
  expect(paths.filter(path => path.endsWith("/remaining_balance"))).toHaveLength(1);
  expect(getAccountQuota(MAIN)?.credits?.balance).toBeUndefined();
});

test("a caller-owned read fills a missing Team balance when WHAM omits the plan", async () => {
  const callerToken = bearer(accountId, "caller");
  observeMainQuotaCredential(callerToken, accountId);
  setMainAccountPlan("team");
  const physicalReads = spyOn(authCollision, "readCodexTokensResult");
  const paths: string[] = [];
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    if (path.endsWith("/remaining_balance")) {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + callerToken);
      expect(new Headers(init?.headers).get("chatgpt-account-id")).toBe(accountId);
      return Response.json({ balance: "18.25" });
    }
    return Response.json({
      account_id: accountId,
      credits: { has_credits: true, unlimited: false, overage_limit_reached: false, balance: null },
      spend_control: { reached: false },
      rate_limit: { primary_window: {
        used_percent: 100, limit_window_seconds: 18_000, reset_at: Math.floor(clock / 1000) + 3_600,
      } },
    });
  }, { preconnect: previousFetch.preconnect });
  age(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS + 1);
  expect(await refreshMainHardLockBeforeRefusal(config(), undefined, undefined, { bearer: callerToken, accountId })).toBe(false);
  expect(paths.filter(path => path.endsWith("/remaining_balance"))).toHaveLength(1);
  expect(getAccountQuota(MAIN)?.credits?.balance).toBe(18.25);
  expect(getMainAccountHardLockStatus(config()).state).toBe("blocked");
  expect(physicalReads).not.toHaveBeenCalled();
  physicalReads.mockRestore();
});

test("an explicit non-team plan does not use the observed Team balance lookup", async () => {
  const callerToken = bearer(accountId, "caller");
  observeMainQuotaCredential(callerToken, accountId);
  setMainAccountPlan("team");
  const paths: string[] = [];
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0]) => {
    paths.push(new URL(String(input)).pathname);
    return Response.json({
      plan_type: "plus", account_id: accountId,
      credits: { has_credits: true, unlimited: false, overage_limit_reached: false, balance: null },
      spend_control: { reached: false },
      rate_limit: { primary_window: {
        used_percent: 100, limit_window_seconds: 18_000, reset_at: Math.floor(clock / 1000) + 3_600,
      } },
    });
  }, { preconnect: previousFetch.preconnect });
  age(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS + 1);
  expect(await refreshMainHardLockBeforeRefusal(config(), undefined, undefined, { bearer: callerToken, accountId })).toBe(false);
  expect(paths.filter(path => path.endsWith("/remaining_balance"))).toHaveLength(0);
  expect(getAccountQuota(MAIN)?.credits?.balance).toBeUndefined();
  expect(getMainAccountHardLockStatus(config()).state).toBe("blocked");
});

test("a caller-owned 100% credits-off refusal fills a missing Team workspace balance and releases the hold", async () => {
  const callerToken = bearer(accountId, "caller");
  const writer = observeMainQuotaCredential(callerToken, accountId);
  setAccountQuotaFromParsed(MAIN, {
    shortPercent: 100, shortWindowSeconds: 18_000, shortResetAt: Math.floor(clock / 1000) + 3_600,
  }, undefined, writer);
  const paths: string[] = [];
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0]) => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    if (path.endsWith("/remaining_balance")) return Response.json({ balance: "18.25" });
    return Response.json({
      plan_type: "team", account_id: accountId,
      credits: { has_credits: true, unlimited: false, overage_limit_reached: false, balance: null },
      spend_control: { reached: false },
      rate_limit: { primary_window: {
        used_percent: 100, limit_window_seconds: 18_000, reset_at: Math.floor(clock / 1000) + 3_600,
      } },
    });
  }, { preconnect: previousFetch.preconnect });
  const cfg = { ...config(), codexMainAccountHardLock: false, creditCodexAccountIds: [MAIN] };
  expect(await refreshMainCreditsBeforeRefusal(cfg, cfg, undefined, { bearer: callerToken, accountId }, () => clock)).toBe(true);
  expect(paths.filter(path => path.endsWith("/remaining_balance"))).toHaveLength(1);
  expect(getAccountQuota(MAIN)?.credits?.balance).toBe(18.25);
});

test("unlock-time forceMainUsageRead fills a missing Team workspace balance on the main login", async () => {
  const paths: string[] = [];
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0]) => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    if (path.endsWith("/remaining_balance")) return Response.json({ balance: "18.25" });
    return Response.json({
      plan_type: "team", account_id: accountId,
      credits: { has_credits: true, unlimited: false, overage_limit_reached: false, balance: null },
      spend_control: { reached: false },
      rate_limit: { primary_window: {
        used_percent: 99, limit_window_seconds: 18_000, reset_at: Math.floor(clock / 1000) + 3_600,
      } },
    });
  }, { preconnect: previousFetch.preconnect });
  const cfg = { ...config(), creditCodexAccountIds: [MAIN] };
  await forceMainUsageRead(cfg, { now: () => clock });
  expect(paths.filter(path => path.endsWith("/remaining_balance"))).toHaveLength(1);
  expect(getAccountQuota(MAIN)?.credits?.balance).toBe(18.25);
  expect(getMainAccountHardLockStatus(cfg, clock).state).toBe("ready");
});

test("an explicit stored-main selection reads through the owned probe whatever bearer arrives", async () => {
  const calls = wham(() => usage(0));
  age(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS + 1);
  const unrelated = new Headers({ authorization: `Bearer ${bearer("fixture-unrelated")}`, "chatgpt-account-id": "fixture-unrelated" });
  const direct = { ...config(), providers: { openai: { ...config().providers.openai!, codexAccountMode: "direct" as const } } };
  // Stored main serves the request once the owned probe's fresh reading lifts the lock.
  await expect(resolveCodexAuthContext(unrelated, direct, "direct", { accountId: MAIN }))
    .resolves.toMatchObject({ accountId: MAIN });
  expect(calls).toEqual([whamUrl]);
  // Only the owned probe holds the native-main claim while it reads.
  expect(calls.claims).toEqual([1]);
  // The owned probe sends the stored main bearer, never the unrelated one the request carried.
  expect(calls.authorizations).toEqual([`Bearer ${mainToken}`]);
});
test.each([
  ["reset metadata alone", { shortResetAt: 1_900_000_000 }],
  ["a reading of another window", { weeklyPercent: 10 }],
] as const)("%s does not renew the retained blocking window's age", async (_label, partial) => {
  const calls = wham(() => usage(0));
  age(MAIN_HARD_LOCK_REFUSAL_READ_AGE_MS + 1);
  setAccountQuotaFromParsed(MAIN, partial, undefined, captureMainQuotaWriter(accountId));
  expect(getMainAccountHardLockStatus(config()).state).toBe("blocked");
  expect(await refreshMainHardLockBeforeRefusal(config())).toBe(true);
  expect(calls).toEqual([whamUrl]);
});

test("a writer-free invalidation drops the measurement times with the policy reading", () => {
  setAccountQuotaFromParsed(MAIN, { shortPercent: 5 }, undefined, undefined);
  setAccountQuotaFromParsed(MAIN, { resetCredits: 1 }, undefined, captureMainQuotaWriter(accountId));
  expect(getMainPolicyUsageObservedAt()).toBeUndefined();
});

test("an older quota dispatch cannot move the publication fence backwards", () => {
  const newer = nextQuotaDispatchSequence();
  const older = newer - 1;
  publishQuotaDispatch(newer);
  expect(isQuotaDispatchCurrent(newer)).toBe(true);
  expect(isQuotaDispatchCurrent(older)).toBe(false);
  publishQuotaDispatch(older);
  expect(isQuotaDispatchCurrent(older)).toBe(false);
  expect(isQuotaDispatchCurrent(newer)).toBe(true);
});
