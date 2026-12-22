import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexMainAccountCreditsOffError, resolveCodexAuthContext } from "../../src/codex/auth-context";
import { fetchMainAccountInfoAttempt } from "../../src/codex/auth-api/main-account-probe";
import { resetMainHardLockRefusalReadForTests } from "../../src/codex/auth-api/main-hard-lock-refusal-read";
import { clearCodexQuotaPrimeState, primeCodexPoolQuotas, registerCodexCooldownRecoveryProbeWorker, runMainAccountHardLockRecovery } from "../../src/codex/auth-api/pool-mode-gate";
import { MAIN_CODEX_ACCOUNT_ID as MAIN } from "../../src/codex/account-id";
import { reconcileMainCodexAccountRuntimeState, resetMainCodexAccountIdentityTrackingForTests } from "../../src/codex/account-lifecycle";
import { clearAccountNeedsReauth, isAccountNeedsReauth, markAccountNeedsReauth } from "../../src/codex/account-runtime-state";
import { captureMainQuotaWriter, clearMainAccountInfoCache, getMainAccountCredentialPresence, getMainAccountInfoCache, isMainAccountIdentityGenerationLive, isMainQuotaWriterLive, observeMainQuotaCredential, setMainAccountCredentialPresence, setMainAccountInfoCache } from "../../src/codex/main-account-cache";
import { getObservedMainCodexCollisionIdentity } from "../../src/codex/collision-identity";
import { clearAccountQuota, getAccountQuota, getMainPolicyQuota, setAccountQuotaFromParsed } from "../../src/codex/quota";
import { hasSpendableCodexCredits, type CodexSpendableCredits } from "../../src/codex/quota-types";
import { resetQuotaQueryBackoffForTests } from "../../src/codex/quota-query-backoff";
import { clearCodexUpstreamHealth } from "../../src/codex/routing";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import * as mainAccount from "../../src/codex/main-account";
import * as nativeRefresh from "../../src/codex/native-main-refresh-mode";
import * as sweeper from "../../src/lib/state-store-sweeper";
import * as quotaQueries from "../../src/codex/quota-query-backoff";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import { getNativeMainProfileRequestCount, resetLifecycleDrainStateForTests } from "../../src/server/lifecycle";
import { mapCodexAuthContextErrorToResponse } from "../../src/server/responses/codex-auth-error";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const accountId = "fixture-credit-renewal";
const whamUrl = "https://chatgpt.com/backend-api/wham/usage";
const tokenUrl = "https://auth.openai.com/oauth/token";
const HOUR = 3_600_000;
let home: string;
let now: number;
let previousHome: string | undefined;
let previousCodexHome: string | undefined;
let previousFetch: typeof fetch;
let cfg: OcxConfig;
let calls: string[];

function bearer(id = accountId, expired = false): string {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(now / 1000) + (expired ? -120 : 86_400),
    "https://api.openai.com/auth": { chatgpt_account_id: id } })).toString("base64url");
  return `header.${payload}.signature`;
}

function writeMain(id = accountId, expired = false): void {
  writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: {
    access_token: bearer(id, expired), refresh_token: "fixture-refresh", account_id: id,
  } }));
  reconcileMainCodexAccountRuntimeState();
  observeMainQuotaCredential(bearer(id, expired), id);
}

function seed(credits: CodexSpendableCredits | null | undefined = {
  hasCredits: true, balance: 5, allowed: true, observedAt: now - 180_000,
}): void {
  clearAccountQuota(MAIN);
  setAccountQuotaFromParsed(MAIN, { weeklyPercent: 100, weeklyResetAt: now + HOUR,
    ...(credits !== undefined ? { credits } : {}) }, undefined, captureMainQuotaWriter(accountId));
}

function usage(restriction?: string): Response {
  return Response.json({ plan_type: "plus", rate_limit: {
    ...(restriction === "omitted-refusal" ? { allowed: false } : {}),
    primary_window: { used_percent: 100, limit_window_seconds: 604_800,
      reset_at: Math.floor((now + HOUR) / 1000) },
    secondary_window: null, tertiary_window: null,
  }, ...(["omitted", "omitted-refusal"].includes(restriction ?? "") ? {} : { credits: restriction === "retracted" ? null : {
    has_credits: restriction !== "empty",
    ...(["no-balance", "approximate"].includes(restriction ?? "") ? {} : {
      balance: restriction === "recovered" ? "3000" : ["empty", "zero"].includes(restriction ?? "") ? 0 : 5,
    }),
    ...(restriction === "approximate" ? { approx_local_messages: [100, 200], approx_cloud_messages: [50, 100] } : {}),
    overage_limit_reached: restriction === "overage",
  } }), spend_control: { reached: restriction === "restricted" } });
}

function fetchWith(handler: (url: string, init?: RequestInit) => Promise<Response>): void {
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    expect([whamUrl, tokenUrl]).toContain(url);
    expect(getNativeMainProfileRequestCount()).toBeGreaterThan(0);
    return handler(url, init);
  }, { preconnect: previousFetch.preconnect });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function refused(): Promise<void> {
  const error = await resolveCodexAuthContext(new Headers(), cfg, "pool").catch(error => error);
  expect(error).toBeInstanceOf(CodexMainAccountCreditsOffError);
  const response = mapCodexAuthContextErrorToResponse(error, { now })!;
  expect(response.status).toBe(429);
  expect(isAccountNeedsReauth(MAIN)).toBe(false);
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  previousCodexHome = process.env.CODEX_HOME;
  previousFetch = globalThis.fetch;
  home = mkdtempSync(join(tmpdir(), "ocx-credit-renewal-"));
  process.env.OPENCODEX_HOME = home;
  process.env.CODEX_HOME = home;
  now = Math.floor(Date.now() / 1000) * 1000;
  spyOn(Date, "now").mockImplementation(() => now);
  const aclOk = { success: true, exitCode: 0, timedOut: false, stdout: "" };
  setIcaclsRunnerForTests(() => aclOk);
  setAsyncIcaclsRunnerForTests(async () => aclOk);
  clearAccountQuota();
  clearAccountNeedsReauth(MAIN);
  clearCodexUpstreamHealth();
  clearMainAccountInfoCache();
  resetMainCodexAccountIdentityTrackingForTests();
  resetLifecycleDrainStateForTests();
  resetMainHardLockRefusalReadForTests();
  resetQuotaQueryBackoffForTests();
  mainAccount.setMainAccountPlan(null);
  writeMain();
  calls = [];
  cfg = { port: 10100, defaultProvider: "openai", codexMainAccountHardLock: false,
    activeCodexAccountId: MAIN, creditCodexAccountIds: [MAIN], codexAccounts: [], providers: { openai: {
      adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex",
      authMode: "forward", codexAccountMode: "pool",
    } } };
  seed();
  fetchWith(async () => usage());
});

afterEach(async () => {
  mock.restore();
  nativeRefresh.setNativeMainRefreshResolutionForTests(null);
  clearCodexQuotaPrimeState();
  globalThis.fetch = previousFetch;
  clearAccountQuota();
  clearAccountNeedsReauth(MAIN);
  clearCodexUpstreamHealth();
  clearMainAccountInfoCache();
  resetMainCodexAccountIdentityTrackingForTests();
  resetLifecycleDrainStateForTests();
  resetMainHardLockRefusalReadForTests();
  resetQuotaQueryBackoffForTests();
  mainAccount.setMainAccountPlan(null);
  await flushConfigDirHardeningForTests();
  setIcaclsRunnerForTests(null);
  setAsyncIcaclsRunnerForTests(null);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  removeTreeWithRetry(home);
});

function keyringLogin(id = accountId) {
  rmSync(join(home, "auth.json"));
  nativeRefresh.setNativeMainRefreshResolutionForTests({
    mode: "codex", configured: "auto", reason: "codex-compatible", command: "/fixture/codex", version: "0.162.1",
  });
  return spyOn(nativeRefresh, "requestCodexAuthStatus").mockImplementation(async () => ({
    authMethod: "chatgpt", authToken: bearer(id), requiresOpenaiAuth: true,
  }));
}

test("keyring-only metadata probing discovers the owned credential and publishes quota", async () => {
  clearAccountQuota(MAIN);
  const auth = keyringLogin("fixture-keyring");
  fetchWith(async (_url, init) => {
    const headers = new Headers(init?.headers);
    expect(headers.get("chatgpt-account-id")).toBe("fixture-keyring");
    expect(headers.get("authorization")).toBe(`Bearer ${bearer("fixture-keyring")}`);
    return usage();
  });
  const result = await fetchMainAccountInfoAttempt(true, 1, undefined, false, true, false, cfg);
  expect(result).toMatchObject({ credentialChecked: true, hasCredential: true, quotaRefresh: { status: "ok" } });
  expect(result.info.plan).toBe("plus");
  expect(getMainPolicyQuota()?.weeklyPercent).toBe(100);
  expect(getObservedMainCodexCollisionIdentity()?.accountId).toBe("fixture-keyring");
  expect(auth).toHaveBeenCalledTimes(1);
  expect(calls).toEqual([whamUrl]);
  expect(existsSync(join(home, "auth.json"))).toBe(false);
  expect(getNativeMainProfileRequestCount()).toBe(0);
});

test("keyring-only credit renewal reuses its prepared credential for WHAM", async () => {
  const auth = keyringLogin();
  await runMainAccountHardLockRecovery(cfg);
  expect(calls).toEqual([whamUrl]);
  expect(auth).toHaveBeenCalledTimes(1);
  expect(getMainPolicyQuota()?.credits?.observedAt).toBe(now);
  expect(getNativeMainProfileRequestCount()).toBe(0);
});

test("keyring-only Pool priming observes quota before any traffic", async () => {
  clearAccountQuota(MAIN);
  const auth = keyringLogin();
  await primeCodexPoolQuotas(cfg, "startup");
  expect(calls).toEqual([whamUrl]);
  expect(auth).toHaveBeenCalledTimes(1);
  expect(getMainPolicyQuota()?.credits?.observedAt).toBe(now);
  expect(getObservedMainCodexCollisionIdentity()?.accountId).toBe(accountId);
  expect(getNativeMainProfileRequestCount()).toBe(0);
});

test("keyring-only passive metadata preserves traffic quarantine and manual pause", async () => {
  keyringLogin();
  markAccountNeedsReauth(MAIN);
  cfg.pausedCodexAccountIds = [MAIN];
  const result = await fetchMainAccountInfoAttempt(true, 1, undefined, false, true, false, cfg, { passive: true });
  expect(result).toMatchObject({ credentialChecked: true, hasCredential: true, quotaRefresh: { status: "ok" } });
  expect(isAccountNeedsReauth(MAIN)).toBe(true);
  expect(cfg.pausedCodexAccountIds).toEqual([MAIN]);
  expect(getNativeMainProfileRequestCount()).toBe(0);
});

test.each(["copy", "credential-aba", "home"])("keyring-only stale handoff cannot overwrite credential presence (%s)", async change => {
  const auth = keyringLogin();
  const prepared = (await mainAccount.getValidMainAccountToken({ preserveReauth: true }))!;
  expect(mainAccount.mainAccountTokenIsCurrent(prepared)).toBe(true);
  setMainAccountCredentialPresence(true);
  let candidate = prepared;
  if (change === "copy") candidate = { ...prepared };
  if (change === "credential-aba") {
    observeMainQuotaCredential(bearer(accountId, true), accountId);
    observeMainQuotaCredential(prepared.accessToken, prepared.chatgptAccountId);
  }
  if (change === "home") {
    process.env.CODEX_HOME = join(home, "replacement-home");
    mkdirSync(process.env.CODEX_HOME);
  }
  expect(mainAccount.mainAccountTokenIsCurrent(candidate)).toBe(false);
  const before = getMainPolicyQuota();
  const result = await fetchMainAccountInfoAttempt(true, 0, undefined, false, true, false, cfg, { preparedToken: candidate });
  expect(result).toMatchObject({ credentialChecked: false, hasCredential: false });
  expect(getMainAccountCredentialPresence()).toBe(true);
  expect(getMainPolicyQuota()).toEqual(before);
  expect(calls).toEqual([]);
  expect(auth).toHaveBeenCalledTimes(1);
});

test("keyring-only late usage cannot publish or clear a replacement login's quarantine", async () => {
  keyringLogin();
  const entered = deferred<void>(), response = deferred<Response>();
  fetchWith(async () => { entered.resolve(); return response.promise; });
  const pending = fetchMainAccountInfoAttempt(true, 0, undefined, false, true, false, cfg);
  await entered.promise;
  const oldWriter = captureMainQuotaWriter(accountId)!;
  writeMain("fixture-replacement");
  setAccountQuotaFromParsed(MAIN, { weeklyPercent: 7 }, undefined, captureMainQuotaWriter("fixture-replacement"));
  markAccountNeedsReauth(MAIN);
  const before = getMainPolicyQuota();
  response.resolve(usage());
  const result = await pending;
  expect(isMainQuotaWriterLive(oldWriter)).toBe(false);
  expect(result.freshQuota).toBeUndefined();
  expect(result.resetRecoveryProof).toBeUndefined();
  expect(getMainPolicyQuota()).toEqual(before);
  expect(isAccountNeedsReauth(MAIN)).toBe(true);
  expect(getNativeMainProfileRequestCount()).toBe(0);
});

test("keyring-only live bearer treats an unclassified WHAM 401 as transient", async () => {
  keyringLogin();
  fetchWith(async () => Response.json({}, { status: 401 }));
  const result = await fetchMainAccountInfoAttempt(true, 0, undefined, false, false, false, cfg);
  expect(result.quotaRefresh).toMatchObject({ status: "http_error", httpStatus: 401 });
  expect(result.terminalAuthFailure).toBeUndefined();
  expect(isAccountNeedsReauth(MAIN)).toBe(false);
});

test.each(["unavailable", "refused", "logged-out"])("keyring-only credential observation distinguishes absence from failure (%s)", async outcome => {
  const auth = keyringLogin();
  await mainAccount.getValidMainAccountToken({ preserveReauth: true });
  setMainAccountCredentialPresence(true);
  markAccountNeedsReauth(MAIN);
  const before = getMainPolicyQuota();
  auth.mockImplementation(async () => {
    if (outcome === "unavailable") throw new Error("fixture RPC unavailable");
    return { authMethod: outcome === "refused" ? "chatgpt" : null, authToken: null, requiresOpenaiAuth: true };
  });
  const result = await fetchMainAccountInfoAttempt(true, 0, undefined, false, false, false, cfg, { passive: true });
  expect(result.credentialChecked).toBe(outcome !== "unavailable");
  expect(result.hasCredential).toBe(false);
  expect(getMainAccountCredentialPresence()).toBe(outcome === "unavailable");
  expect(getMainPolicyQuota()).toEqual(before);
  expect(isAccountNeedsReauth(MAIN)).toBe(true);
  expect(calls).toEqual([]);
  expect(getNativeMainProfileRequestCount()).toBe(0);
});

test("without renewal, five-minute credit expiry produces a local 429", async () => {
  seed({ hasCredits: true, balance: 5, observedAt: now });
  await expect(resolveCodexAuthContext(new Headers(), cfg, "pool")).resolves.toMatchObject({ kind: "main-pool" });
  // When WHAM cannot renew the expired balance, admission still fails closed with a local 429.
  fetchWith(async () => new Response("unavailable", { status: 503 }));
  now += 300_001;
  await refused();
  expect(calls).toEqual([whamUrl]);
});

test.each([[false, false], [true, false], [false, true], [true, true]] as const)(
  "plan upgrade retires an exhausted short window without credit consent (hard lock=%j, tertiary null=%j)",
  async (hardLock, tertiaryNull) => {
    cfg.codexMainAccountHardLock = hardLock;
    cfg.creditCodexAccountIds = [];
    clearAccountQuota(MAIN);
    setAccountQuotaFromParsed(MAIN, { shortPercent: 100, shortWindowSeconds: 18_000,
      shortResetAt: Math.floor((now + HOUR) / 1000), weeklyPercent: 20 }, undefined,
      captureMainQuotaWriter(accountId));
    fetchWith(async () => Response.json({ plan_type: "prolite", rate_limit: {
      allowed: true,
      primary_window: { used_percent: 3, limit_window_seconds: 604_800,
        reset_at: Math.floor((now + 7 * 24 * HOUR) / 1000) },
      secondary_window: null,
      ...(tertiaryNull ? { tertiary_window: null } : {}),
    }, credits: { has_credits: false, unlimited: false, balance: "0" } }));
    const result = await fetchMainAccountInfoAttempt(true, 0);
    expect(result.info.plan).toBe("prolite");
    expect(result.info.quota?.weeklyPercent).toBe(3);
    expect(getMainPolicyQuota()?.shortPercent).toBeUndefined();
    await expect(resolveCodexAuthContext(new Headers(), cfg, "pool")).resolves.toMatchObject({ kind: "main-pool" });
    for (const field of ["shortPercent", "shortObservedAt", "shortResetAt", "shortWindowSeconds"] as const) {
      expect(getMainPolicyQuota()?.[field]).toBeUndefined();
      expect(getAccountQuota(MAIN)?.[field]).toBeUndefined();
    }
    expect(calls).toEqual([whamUrl]);
  },
);

test.each([false, true])("delayed plan upgrade cannot retire short usage after credential replacement (tertiary null=%j)", async tertiaryNull => {
  clearAccountQuota(MAIN);
  setAccountQuotaFromParsed(MAIN, { shortPercent: 100, shortWindowSeconds: 18_000,
    shortResetAt: Math.floor((now + HOUR) / 1000), weeklyPercent: 20 }, undefined,
    captureMainQuotaWriter(accountId));
  const policyBefore = getMainPolicyQuota()!;
  const rotationBefore = getAccountQuota(MAIN)!;
  expect(rotationBefore.shortResetAt).toBeGreaterThan(now / 1000);
  const entered = deferred<void>();
  const finish = deferred<Response>();
  fetchWith(async () => { entered.resolve(); return finish.promise; });
  const pending = fetchMainAccountInfoAttempt(true, 0);
  await entered.promise;
  writeMain(accountId, true);
  finish.resolve(Response.json({ plan_type: "prolite", rate_limit: {
    allowed: true, primary_window: { used_percent: 3, limit_window_seconds: 604_800 },
    secondary_window: null, ...(tertiaryNull ? { tertiary_window: null } : {}),
  } }));
  const result = await pending;
  expect(result.infoUnpublished).toBe(true);
  expect(result.info.quota?.weeklyPercent).toBe(3);
  expect(result.freshQuota).toBeUndefined();
  expect(result.resetRecoveryProof).toBeUndefined();
  expect(getMainPolicyQuota()).toEqual(policyBefore);
  expect(getAccountQuota(MAIN)).toEqual(rotationBefore);
  expect(calls).toEqual([whamUrl]);
  expect(getNativeMainProfileRequestCount()).toBe(0);
});

test.each([false, true])("hidden-dashboard sweep renews at three minutes and admits past original expiry (unlimited=%j)", async unlimited => {
  const original = now;
  seed({ hasCredits: true, ...(unlimited ? { unlimited: true } : { balance: 5 }), observedAt: now });
  let worker: (() => void) | undefined;
  spyOn(sweeper, "registerStateSweepAfterTick").mockImplementation(registration => { worker = registration.afterTick; });
  registerCodexCooldownRecoveryProbeWorker(cfg);
  now += 179_999;
  await runMainAccountHardLockRecovery(cfg);
  expect(calls).toEqual([]);
  now++;
  expect(worker).toBeDefined();
  worker!(); // No account-list/dashboard request is made.
  await runMainAccountHardLockRecovery(cfg); // Join the already scheduled sweep.
  expect(calls).toEqual([whamUrl]);
  expect(getMainPolicyQuota()?.credits?.observedAt).toBe(now);
  now = original + 300_001;
  await expect(resolveCodexAuthContext(new Headers(), cfg, "pool")).resolves.toMatchObject({ kind: "main-pool" });
  expect(getNativeMainProfileRequestCount()).toBe(0);
});

test.each([503, 401, 403])("failed renewal HTTP %s preserves evidence and eventual refusal", async status => {
  seed({ hasCredits: true, balance: 5, observedAt: now - 240_000 });
  const observation = getMainPolicyQuota()!.credits!.observedAt;
  fetchWith(async () => Response.json({ detail: { code: "invalid_workspace_selected" } }, { status }));
  await runMainAccountHardLockRecovery(cfg);
  expect(calls).toEqual([whamUrl]);
  expect(getMainPolicyQuota()?.credits?.observedAt).toBe(observation);
  expect(isAccountNeedsReauth(MAIN)).toBe(false);
  now += 120_001;
  await refused();
});

test.each(["empty", "zero", "restricted", "overage", "retracted", "omitted", "omitted-refusal", "no-balance", "approximate"])("renewal with %s credits stays refused and discovers later funds after backoff", async restriction => {
  let recovered = false;
  const freshExplicitNegative = ["empty", "zero", "restricted", "overage"].includes(restriction);
  fetchWith(async () => usage(recovered ? "recovered" : restriction));
  await runMainAccountHardLockRecovery(cfg);
  expect(calls).toEqual([whamUrl]);
  if (restriction === "omitted-refusal" || restriction === "retracted") expect(getMainPolicyQuota()?.credits).toBeNull();
  if (freshExplicitNegative) await refused();
  else if (restriction !== "omitted") expect(hasSpendableCodexCredits(getMainPolicyQuota(), now)).toBe(false);
  now += 120_001;
  // Fresh explicit negatives (< 5 min) refuse locally with zero extra WHAM calls; unavailable/omitted
  // states stay unspendable while the background sweep waits out its 5-minute backoff.
  if (freshExplicitNegative) await refused();
  else expect(hasSpendableCodexCredits(getMainPolicyQuota(), now)).toBe(false);
  await runMainAccountHardLockRecovery(cfg);
  expect(calls).toEqual([whamUrl]);
  now += 179_999; // First successful-but-blocked observation waits five minutes.
  await runMainAccountHardLockRecovery(cfg);
  expect(calls).toEqual([whamUrl, whamUrl]);
  if (freshExplicitNegative) await refused();
  else expect(hasSpendableCodexCredits(getMainPolicyQuota(), now)).toBe(false);
  recovered = true;
  now += 599_999; // Continued unavailability doubles the recovery backoff.
  await runMainAccountHardLockRecovery(cfg);
  expect(calls).toHaveLength(2);
  expect(hasSpendableCodexCredits(getMainPolicyQuota(), now)).toBe(false);
  now++;
  await runMainAccountHardLockRecovery(cfg);
  expect(calls).toEqual([whamUrl, whamUrl, whamUrl]);
  expect(getMainPolicyQuota()?.credits).toMatchObject({ hasCredits: true, balance: 3000, observedAt: now });
  await expect(resolveCodexAuthContext(new Headers(), cfg, "pool")).resolves.toMatchObject({ kind: "main-pool" });
  expect(getNativeMainProfileRequestCount()).toBe(0);
});

test.each(["missing", "retracted", "zero", "negative", "invalid-balance", "no-flags", "no-balance", "has-false", "restricted", "overage", "future", "invalid-time", "negative-time"])("%s initial credit evidence stays refused until recovery observes spendable funds", async condition => {
  const credits: CodexSpendableCredits = { hasCredits: true, balance: 5, observedAt: now - 180_000 };
  if (condition === "zero") credits.balance = 0;
  if (condition === "negative") credits.balance = -1;
  if (condition === "invalid-balance") credits.balance = Number.NaN;
  if (condition === "no-flags") delete credits.hasCredits;
  if (condition === "no-balance") delete credits.balance;
  if (condition === "has-false") { credits.hasCredits = false; credits.unlimited = true; }
  if (condition === "restricted") credits.allowed = false;
  if (condition === "overage") credits.overageLimitReached = true;
  if (condition === "future") credits.observedAt = now + 1;
  if (condition === "invalid-time") credits.observedAt = Number.NaN;
  if (condition === "negative-time") credits.observedAt = -1;
  seed(condition === "retracted" ? null : credits);
  if (condition === "missing") { clearAccountQuota(MAIN); setAccountQuotaFromParsed(MAIN,
    { weeklyPercent: 100, weeklyResetAt: now + HOUR }, undefined, captureMainQuotaWriter(accountId)); }
  fetchWith(async () => new Response("unavailable", { status: 503 }));
  await refused();
  calls = [];
  resetMainHardLockRefusalReadForTests();
  resetQuotaQueryBackoffForTests();
  fetchWith(async () => usage("recovered"));
  await runMainAccountHardLockRecovery(cfg);
  expect(calls).toEqual([whamUrl]);
  expect(getMainPolicyQuota()?.credits).toMatchObject({ balance: 3000, observedAt: now });
  await expect(resolveCodexAuthContext(new Headers(), cfg, "pool")).resolves.toMatchObject({ kind: "main-pool" });
  expect(getNativeMainProfileRequestCount()).toBe(0);
});

test.each([null, { hasCredits: true, balance: 5 }])("exclusion gates also apply to unavailable credits (%j)", async evidence => {
  for (const condition of ["no-consent", "paused", "reauth"]) {
    cfg.creditCodexAccountIds = condition === "no-consent" ? [] : [MAIN];
    cfg.pausedCodexAccountIds = condition === "paused" ? [MAIN] : [];
    clearAccountNeedsReauth(MAIN);
    if (condition === "reauth") markAccountNeedsReauth(MAIN);
    seed(evidence === null ? null : { ...evidence, observedAt: now - 180_000 });
    await runMainAccountHardLockRecovery(cfg);
    expect(calls).toEqual([]);
  }
});

test.each(["no-consent", "paused", "reauth", "fresh", "reset", "hard-lock", "identity"])("credit recovery eligibility with %s", async condition => {
  if (condition === "no-consent") cfg.creditCodexAccountIds = [];
  if (condition === "paused") cfg.pausedCodexAccountIds = [MAIN];
  if (condition === "reauth") markAccountNeedsReauth(MAIN);
  if (condition === "fresh") seed({ hasCredits: true, balance: 5, observedAt: now });
  if (condition === "reset") setAccountQuotaFromParsed(MAIN, { weeklyPercent: 0 }, undefined, captureMainQuotaWriter(accountId));
  if (condition === "hard-lock") cfg.codexMainAccountHardLock = true;
  if (condition === "identity") writeMain("fixture-replacement");
  await runMainAccountHardLockRecovery(cfg);
  expect(calls).toEqual(condition === "hard-lock" ? [whamUrl] : []);
});

test("expired access token is refreshed before credit WHAM", async () => {
  writeMain(accountId, true);
  seed();
  fetchWith(async (url, init) => {
    if (url === tokenUrl) return Response.json({ access_token: bearer(), refresh_token: "fixture-rotated", expires_in: 86_400 });
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${bearer()}`);
    return usage();
  });
  await runMainAccountHardLockRecovery(cfg);
  expect(calls).toEqual([tokenUrl, whamUrl]);
  expect(getMainPolicyQuota()?.credits?.observedAt).toBe(now);
  now += 120_001;
  await expect(resolveCodexAuthContext(new Headers(), cfg, "pool")).resolves.toMatchObject({ kind: "main-pool" });
});

test("failed refresh leaves stale-credit refusal and never calls WHAM", async () => {
  writeMain(accountId, true);
  seed();
  fetchWith(async () => Response.json({ error: "invalid_grant" }, { status: 400 }));
  await runMainAccountHardLockRecovery(cfg);
  expect(calls).toEqual([tokenUrl]);
  expect(isAccountNeedsReauth(MAIN)).toBe(false);
  now += 120_001;
  await refused();
});

test.each(["consent", "pause", "fresh-credits", "reauth", "identity", "hard-lock"])("credit recovery rechecks %s after token preparation", async change => {
  const original = mainAccount.getValidMainAccountToken;
  spyOn(mainAccount, "getValidMainAccountToken").mockImplementation(async options => {
    const token = await original(options);
    if (change === "consent") cfg.creditCodexAccountIds = [];
    if (change === "pause") cfg.pausedCodexAccountIds = [MAIN];
    if (change === "fresh-credits") seed({ hasCredits: true, balance: 5, observedAt: now });
    if (change === "reauth") markAccountNeedsReauth(MAIN);
    if (change === "identity") writeMain("fixture-replacement");
    if (change === "hard-lock") cfg.codexMainAccountHardLock = true;
    return token;
  });
  await runMainAccountHardLockRecovery(cfg);
  expect(calls).toEqual(change === "hard-lock" ? [whamUrl] : []);
});

test("retraction during token preparation still permits a fenced recovery observation", async () => {
  const original = mainAccount.getValidMainAccountToken;
  spyOn(mainAccount, "getValidMainAccountToken").mockImplementationOnce(async options => {
    const token = await original(options);
    seed(null);
    return token;
  });
  fetchWith(async () => usage("recovered"));
  await runMainAccountHardLockRecovery(cfg);
  expect(calls).toEqual([whamUrl]);
  await expect(resolveCodexAuthContext(new Headers(), cfg, "pool")).resolves.toMatchObject({ kind: "main-pool" });
});

test.each([false, true])("credit-evidence refusal bounds Retry-After only with consent=%j", async consent => {
  cfg.creditCodexAccountIds = consent ? [MAIN] : [];
  const resetAt = now + 6 * 24 * HOUR;
  setAccountQuotaFromParsed(MAIN, { weeklyPercent: 100, weeklyResetAt: resetAt, credits: null },
    undefined, captureMainQuotaWriter(accountId));
  const error = await resolveCodexAuthContext(new Headers(), cfg, "pool").catch(error => error);
  expect(error).toBeInstanceOf(CodexMainAccountCreditsOffError);
  expect(error.resetAt).toBe(resetAt);
  const response = mapCodexAuthContextErrorToResponse(error, { now })!;
  expect(response.status).toBe(429);
  expect(response.headers.get("Retry-After")).toBe(consent ? "300" : String(6 * 24 * HOUR / 1000));
  expect(calls).toEqual([]);
});

test("consented refusal preserves a sooner included-quota reset", async () => {
  setAccountQuotaFromParsed(MAIN, { weeklyPercent: 100, weeklyResetAt: now + 90_000, credits: null },
    undefined, captureMainQuotaWriter(accountId));
  const error = await resolveCodexAuthContext(new Headers(), cfg, "pool").catch(error => error);
  expect(error).toBeInstanceOf(CodexMainAccountCreditsOffError);
  expect(mapCodexAuthContextErrorToResponse(error, { now })!.headers.get("Retry-After")).toBe("90");
});

test("overlapping sweeps share one credit renewal and release ownership", async () => {
  const entered = deferred<void>();
  const finish = deferred<Response>();
  fetchWith(async () => { entered.resolve(); return finish.promise; });
  const first = runMainAccountHardLockRecovery(cfg);
  await entered.promise;
  const others = [runMainAccountHardLockRecovery(cfg), runMainAccountHardLockRecovery(cfg)];
  expect(calls).toEqual([whamUrl]);
  finish.resolve(usage());
  await Promise.all([first, ...others]);
  expect(getNativeMainProfileRequestCount()).toBe(0);
  expect(getMainPolicyQuota()?.credits?.observedAt).toBe(now);
});

test("upstream Retry-After paces credit renewal until its deadline", async () => {
  let reads = 0;
  fetchWith(async () => ++reads === 1 ? new Response("{}", { status: 429, headers: { "Retry-After": "900" } }) : usage());
  await runMainAccountHardLockRecovery(cfg);
  now += 899_999;
  await runMainAccountHardLockRecovery(cfg);
  expect(calls).toEqual([whamUrl]);
  expect(hasSpendableCodexCredits(getMainPolicyQuota())).toBe(false);
  now++;
  await runMainAccountHardLockRecovery(cfg);
  expect(calls).toEqual([whamUrl, whamUrl]);
  expect(hasSpendableCodexCredits(getMainPolicyQuota())).toBe(true);
});


test.each([401, 403])("passive option survives identity retry for terminal WHAM %s", async status => {
  fetchWith(async () => {
    if (calls.length === 1) { writeMain("fixture-replacement"); return usage(); }
    return Response.json({ detail: { code: "invalid_workspace_selected" } }, { status });
  });
  const result = await fetchMainAccountInfoAttempt(true, 1, undefined, false, true, false, cfg, { passive: true });
  expect(calls).toEqual([whamUrl, whamUrl]);
  expect(result.terminalAuthFailure).toBe(true);
  expect(isAccountNeedsReauth(MAIN)).toBe(false);
});

test.each([true, false])("passive successful probe retains reauth marked in flight (identity retry=%j)", async retry => {
  fetchWith(async () => {
    if (retry && calls.length === 1) { writeMain("fixture-replacement"); return usage(); }
    markAccountNeedsReauth(MAIN);
    return usage();
  });
  await fetchMainAccountInfoAttempt(true, 1, undefined, false, true, false, cfg, { passive: true });
  expect(calls).toHaveLength(retry ? 2 : 1);
  expect(isAccountNeedsReauth(MAIN)).toBe(true);
});


test.each([401, 403])("terminal passive WHAM %s retains recovery backoff without quarantine", async status => {
  fetchWith(async () => Response.json({ detail: { code: "invalid_workspace_selected" } }, { status }));
  await runMainAccountHardLockRecovery(cfg);
  now += 60_000;
  await runMainAccountHardLockRecovery(cfg);
  expect(calls).toEqual([whamUrl]);
  expect(isAccountNeedsReauth(MAIN)).toBe(false);
  now += 240_000;
  await runMainAccountHardLockRecovery(cfg);
  expect(calls).toEqual([whamUrl, whamUrl]);
  expect(isAccountNeedsReauth(MAIN)).toBe(false);
});

test.each([401, 403])("missing credit evidence with WHAM %s still waits for recovery pacing", async status => {
  seed(null); // Eligibility no longer needs prior spendable evidence, so pacing must hold alone.
  fetchWith(async () => Response.json({ detail: { code: "invalid_workspace_selected" } }, { status }));
  await runMainAccountHardLockRecovery(cfg);
  for (let tick = 0; tick < 4; tick++) {
    now += 60_000;
    await runMainAccountHardLockRecovery(cfg);
  }
  expect(calls).toEqual([whamUrl]);
  now += 60_001;
  await runMainAccountHardLockRecovery(cfg);
  expect(calls).toEqual([whamUrl, whamUrl]);
  expect(isAccountNeedsReauth(MAIN)).toBe(false);
});


async function joinPassiveRenewal(explicitRefresh: boolean) {
  const entered = deferred<void>();
  const joined = deferred<void>();
  const finish = deferred<Response>();
  const originalQuery = quotaQueries.fetchCodexUsage;
  let queries = 0;
  spyOn(quotaQueries, "fetchCodexUsage").mockImplementation(<T>(...args: Parameters<typeof originalQuery>) => {
    const read = originalQuery<T>(...args);
    if (++queries === 2) joined.resolve();
    return read;
  });
  fetchWith(async () => { entered.resolve(); return finish.promise; });
  const renewal = runMainAccountHardLockRecovery(cfg);
  await entered.promise;
  const caller = fetchMainAccountInfoAttempt(true, 1, undefined, false, explicitRefresh, false, cfg);
  await joined.promise; // The real single-flight join is pending before releasing WHAM.
  expect(calls).toEqual([whamUrl]);
  expect(isAccountNeedsReauth(MAIN)).toBe(false);
  return { renewal, caller, finish };
}

test.each([
  { status: 401, explicitRefresh: true }, { status: 403, explicitRefresh: true },
  { status: 401, explicitRefresh: false }, { status: 403, explicitRefresh: false },
])("ordinary caller joining passive renewal quarantines terminal WHAM %j", async ({ status, explicitRefresh }) => {
  const { renewal, caller, finish } = await joinPassiveRenewal(explicitRefresh);
  setMainAccountInfoCache({ email: null, plan: "plus", quota: null, ts: now });
  finish.resolve(Response.json({ detail: { code: "invalid_workspace_selected" } }, { status }));
  const [, result] = await Promise.all([renewal, caller]);
  expect(calls).toEqual([whamUrl]);
  expect(result.terminalAuthFailure).toBe(true);
  expect(result.quotaRefresh).toEqual({ status: "http_error", httpStatus: status, code: "invalid_workspace_selected" });
  expect(isAccountNeedsReauth(MAIN)).toBe(true);
  expect(getMainAccountInfoCache()).toBeNull();
  expect(isMainAccountIdentityGenerationLive(result.quotaRefreshGeneration!)).toBe(true);
  expect(getNativeMainProfileRequestCount()).toBe(0);
});

test.each([true, false])("successful caller joining passive renewal clears quarantine only for explicit refresh=%j", async explicitRefresh => {
  const { renewal, caller, finish } = await joinPassiveRenewal(explicitRefresh);
  markAccountNeedsReauth(MAIN);
  finish.resolve(usage());
  const [, result] = await Promise.all([renewal, caller]);
  expect(calls).toEqual([whamUrl]);
  expect(result.quotaRefresh?.status).toBe("ok");
  expect(isAccountNeedsReauth(MAIN)).toBe(!explicitRefresh);
  expect(getNativeMainProfileRequestCount()).toBe(0);
});

test.each(["credential", "configuration"])("joined terminal-auth evidence cannot quarantine after %s changes", async fence => {
  const { renewal, caller, finish } = await joinPassiveRenewal(true);
  if (fence === "credential") writeMain(accountId, true);
  else {
    const generation = sweeper.captureConfigGeneration();
    spyOn(sweeper, "captureConfigGeneration").mockReturnValue(generation + 1);
  }
  finish.resolve(Response.json({ detail: { code: "invalid_workspace_selected" } }, { status: 403 }));
  const [, result] = await Promise.all([renewal, caller]);
  expect(calls).toEqual([whamUrl]);
  expect(result.terminalAuthFailure).toBeUndefined();
  expect(isAccountNeedsReauth(MAIN)).toBe(false);
  expect(getNativeMainProfileRequestCount()).toBe(0);
});
