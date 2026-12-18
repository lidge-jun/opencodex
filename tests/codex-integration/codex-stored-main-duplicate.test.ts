import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { bindStoredCodexPoolRoutingForTests } from "../helpers/codex-pool-routing";
import { readFileSync, mkdirSync, mkdtempSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCodexAccountCredential, readCodexAccountRecord } from "../../src/codex/account-store";
import { codexAccountUnusableReason } from "../../src/codex/account-usability";
import { materializeCodexUpstreamAuth, resolveCodexAuthContext, isCodexAuthContextUsable, CodexPoolAuthenticationError } from "../../src/codex/auth-context";
import { clearAccountNeedsReauth, markAccountNeedsReauth, isAccountNeedsReauth } from "../../src/codex/account-runtime-state";
import { poolAccountDto, listCodexAuthAccounts } from "../../src/codex/auth-api/account-list";
import { observedUltraFastModelsBySelector } from "../../src/codex/catalog/native-ultrafast";
import * as entitlements from "../../src/codex/model-entitlements";
import * as authCollision from "../../src/codex/auth-collision";
import { initializeMainAccountPolicyBinding, reconcileMainCodexAccountRuntimeState, resetMainCodexAccountIdentityTrackingForTests, applyConfirmedMainCodexAccountTransition } from "../../src/codex/account-lifecycle";
import { runPassiveRead } from "../../src/lib/passive-read";
import { clearThreadAccountMap, clearCodexUpstreamHealth } from "../../src/codex/routing";
import { clearAccountQuota } from "../../src/codex/quota";
import { captureMainAccountIdentityGeneration, captureMainQuotaWriter, isMainQuotaWriterLive, clearMainAccountInfoCache } from "../../src/codex/main-account-cache";
import { getMainAccountPlan, getMainAccountCredentialStatus, setMainAccountPlan } from "../../src/codex/main-account";
import { getObservedMainCodexCollisionIdentity, observeMainCodexCollisionIdentity } from "../../src/codex/collision-identity";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

import { workspaceToken } from "../helpers/native-workspace-token";
import { getSignedInCodexIdentity } from "../../src/codex/signed-in-identity";
import { readNativeEnvelopeResult } from "../../src/codex/native-profile-store";
import { registerCodexWebSocket, unregisterCodexWebSocket } from "../../src/codex/websocket-registry";

let home: string;
let previousCodexHome: string | undefined;
let previousOcxHome: string | undefined;
let config: OcxConfig;
const poolId = "stored-main-duplicate";
const email = "member@example.test";
function jwt(plan: string, member?: string, userId?: string, accountId = "shared-account"): string {
  return `header.${Buffer.from(JSON.stringify({
    exp: Math.floor(Date.now() / 1000) + 3600,
    chatgpt_account_id: accountId,
    "https://api.openai.com/auth": { chatgpt_plan_type: plan, ...(userId ? { chatgpt_user_id: userId } : {}) },
    ...(member ? { "https://api.openai.com/profile": { email: member } } : {}),
  })).toString("base64url")}.fake`;
}
function native(accountId = "shared-account", plan = "plus", member: string | undefined = email,
  observe = true, userId?: string): void {
  writeFileSync(join(process.env.CODEX_HOME!, "auth.json"), JSON.stringify({
    tokens: { access_token: jwt(plan, member, userId, accountId), account_id: accountId },
  }));
  if (observe) reconcileMainCodexAccountRuntimeState();
}
function dto() {
  return poolAccountDto(config, config.codexAccounts![0]!, { quota: null, needsReauth: false }, true, false, 0, false);
}
function forbidNativeReads() {
  const read = spyOn(authCollision, "readCodexTokensResult").mockImplementation(() => { throw new Error("unexpected native read"); });
  const tokens = spyOn(authCollision, "readCodexTokens").mockImplementation(() => { throw new Error("unexpected native read"); });
  return () => {
    const calls = read.mock.calls.length + tokens.mock.calls.length;
    read.mockRestore();
    tokens.mockRestore();
    expect(calls).toBe(0);
  };
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-stored-main-duplicate-"));
  previousCodexHome = process.env.CODEX_HOME;
  previousOcxHome = process.env.OPENCODEX_HOME;
  process.env.CODEX_HOME = join(home, "codex");
  process.env.OPENCODEX_HOME = join(home, "ocx");
  bindStoredCodexPoolRoutingForTests();
  mkdirSync(process.env.CODEX_HOME, { recursive: true });
  mkdirSync(process.env.OPENCODEX_HOME, { recursive: true });
  config = { port: 10100, providers: {}, defaultProvider: "openai", activeCodexAccountId: poolId,
    codexMainAccountHardLock: false, codexAccounts: [{ id: poolId, email, plan: "plus", isMain: false }] };
  saveCodexAccountCredential(poolId, { accessToken: jwt("plus", email), refreshToken: "fake-refresh",
    chatgptAccountId: "shared-account", expiresAt: Date.now() + 3600_000 });
  clearThreadAccountMap();
  clearCodexUpstreamHealth();
  clearAccountQuota();
  clearMainAccountInfoCache();
  setMainAccountPlan(null);
  resetMainCodexAccountIdentityTrackingForTests();
});
afterEach(() => {
  clearThreadAccountMap();
  clearCodexUpstreamHealth();
  clearAccountQuota();
  clearMainAccountInfoCache();
  setMainAccountPlan(null);
  resetMainCodexAccountIdentityTrackingForTests();
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  if (previousOcxHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousOcxHome;
  removeTreeWithRetry(home);
});

describe("account Ultra Fast display", () => {
  test("maps selector evidence without exposing account ids and leaves unknown accounts absent", () => {
    const projection = spyOn(entitlements, "cachedCodexUltraFastModelsByAccount")
      .mockReturnValue(new Map([["__main__", ["gpt-6.2-sol"]], [poolId, []]]));
    try {
      config.codexAccountNamespaces = { main: "@main", work: poolId, other: "unknown" };
      expect([...observedUltraFastModelsBySelector(config)]).toEqual([["main", ["gpt-6.2-sol"]], ["work", []]]);
    } finally { projection.mockRestore(); }
  });

  test("projects the allowlist and observed models for main and pool without probing", async () => {
    const models = ["gpt-6.2-sol"];
    const projection = spyOn(entitlements, "cachedCodexUltraFastModelsByAccount")
      .mockReturnValue(new Map([["__main__", models], [poolId, []]]));
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(() => { throw new Error("unexpected fetch"); });
    try {
      let rows = await runPassiveRead(() => listCodexAuthAccounts(config));
      expect(rows.map(row => row.ultraFast)).toEqual([{ allowed: true, models }, { allowed: true, models: [] }]);
      expect(rows[0]!.ultraFast!.models).not.toBe(models);
      config.ultraFastAccountIds = [poolId];
      projection.mockReturnValue(new Map());
      rows = await runPassiveRead(() => listCodexAuthAccounts(config));
      expect(rows.map(row => row.ultraFast)).toEqual([{ allowed: false }, { allowed: true }]);
      config.ultraFastAccountIds = [];
      rows = await runPassiveRead(() => listCodexAuthAccounts(config));
      expect(rows.map(row => row.ultraFast?.allowed)).toEqual([false, false]);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally { projection.mockRestore(); fetchSpy.mockRestore(); }
  });
});

describe("stored Pool duplicate of native main", () => {
  test.each([
    { name: "verified same-user rollover", patch: {}, accepted: true },
    { name: "different user", patch: { accessUser: "other-user" }, accepted: false },
    { name: "missing ID-token user", patch: { idUser: "" }, accepted: false },
    { name: "missing access-token user", patch: { accessUser: "" }, accepted: false },
    { name: "different subject", patch: { accessSubject: "other-subject" }, accepted: false },
    { name: "missing subject", patch: { idSubject: " " }, accepted: false },
    { name: "different email", patch: { accessEmail: "other@example.test" }, accepted: false },
    { name: "missing email", patch: { idEmail: "" }, accepted: false },
    { name: "missing current plan", patch: { accessPlan: " " }, accepted: false },
    { name: "conflicting envelope", patch: { envelope: "other-account" }, accepted: false },
    { name: "missing envelope", patch: { envelope: "" }, accepted: false },
    { name: "missing access-token account", patch: { accessAccount: "" }, accepted: false },
  ])("owned collision observation: $name", scenario => {
    native("shared-account", "plus", email, true, "same-user");
    expect(getObservedMainCodexCollisionIdentity()?.userId).toBe("same-user");
    const values = { idUser: "same-user", accessUser: "same-user", idSubject: "same-subject",
      accessSubject: "same-subject", idEmail: email, accessEmail: email, accessPlan: "team",
      accessAccount: "current-workspace", envelope: "current-workspace", ...scenario.patch };
    const token = (account: string, plan: string, user: string, subject: string, member: string) =>
      `header.${Buffer.from(JSON.stringify({ sub: subject,
        "https://api.openai.com/auth": { chatgpt_account_id: account, chatgpt_plan_type: plan, chatgpt_user_id: user },
        "https://api.openai.com/profile": { email: member },
      })).toString("base64url")}.fake`;
    observeMainCodexCollisionIdentity({
      id_token: token("shared-account", "plus", values.idUser, values.idSubject, values.idEmail),
      access_token: token(values.accessAccount, values.accessPlan, values.accessUser, values.accessSubject, values.accessEmail),
      account_id: values.envelope,
    });
    expect(getObservedMainCodexCollisionIdentity()).toMatchObject({
      accountId: scenario.accepted ? "current-workspace" : "shared-account",
      plan: scenario.accepted ? "team" : "plus",
    });
    expect(getObservedMainCodexCollisionIdentity()?.userId).toBe(scenario.accepted ? "same-user" : undefined);
    expect(codexAccountUnusableReason(config, poolId)).toBe(scenario.accepted ? undefined : "duplicate_main");
    if (scenario.accepted) {
      expect(dto().selectionExcludedReason).toBeUndefined();
      config.codexAccounts![0]!.plan = "team";
      saveCodexAccountCredential(poolId, { accessToken: jwt("team", email, "same-user", "current-workspace"),
        refreshToken: "fake-refresh", chatgptAccountId: "current-workspace", expiresAt: Date.now() + 3600_000 });
      expect(codexAccountUnusableReason(config, poolId)).toBe("duplicate_main");
    }
  });
  test("official rows join the same upstream user without exposing identity claims", async () => {
    writeFileSync(join(process.env.OPENCODEX_HOME!, "admin-api-token"), `ocx_admin_${"x".repeat(43)}\n`);
    native("shared-account", "plus", email, true, "same-user");
    saveCodexAccountCredential(poolId, { accessToken: jwt("plus", email, "same-user"),
      refreshToken: "fake-refresh", chatgptAccountId: "shared-account", expiresAt: Date.now() + 3600_000 });
    const rows = await runPassiveRead(() => listCodexAuthAccounts(config));
    const main = rows.find(row => row.id === "__main__")!;
    const pool = rows.find(row => row.id === poolId)!;
    expect(main).toMatchObject({ slotId: "__main__", slotKind: "native-main" });
    expect(pool).toMatchObject({ slotId: poolId, slotKind: "pool" });
    expect(main.upstreamAccountKey).toMatch(/^uai1_[0-9a-f]{64}$/);
    expect(pool.upstreamAccountKey).toBe(main.upstreamAccountKey);
    expect(JSON.stringify(rows)).not.toContain("same-user");
    expect(JSON.stringify(rows)).not.toContain("shared-account");

    saveCodexAccountCredential(poolId, { accessToken: jwt("plus", email, "other-user"),
      refreshToken: "fake-refresh", chatgptAccountId: "shared-account", expiresAt: Date.now() + 3600_000 });
    const changed = await runPassiveRead(() => listCodexAuthAccounts(config));
    expect(changed.find(row => row.id === poolId)?.upstreamAccountKey).toMatch(/^uai1_[0-9a-f]{64}$/);
    expect(changed.find(row => row.id === poolId)?.upstreamAccountKey).not.toBe(main.upstreamAccountKey);
    expect(changed.find(row => row.id === "__main__")?.upstreamAccountKey).toBe(main.upstreamAccountKey);
  });

  test("a missing user claim or local secret preserves separate registered slots", async () => {
    native();
    const noSecret = await runPassiveRead(() => listCodexAuthAccounts(config));
    expect(noSecret.map(row => row.slotKind)).toEqual(["native-main", "pool"]);
    expect(noSecret.every(row => row.upstreamAccountKey === undefined)).toBe(true);
    writeFileSync(join(process.env.OPENCODEX_HOME!, "admin-api-token"), `ocx_admin_${"x".repeat(43)}\n`);
    const noClaim = await runPassiveRead(() => listCodexAuthAccounts(config));
    expect(noClaim.every(row => row.upstreamAccountKey === undefined)).toBe(true);
  });
  test("conflicting native user claims and pool account claims omit join keys", async () => {
    writeFileSync(join(process.env.OPENCODEX_HOME!, "admin-api-token"), `ocx_admin_${"x".repeat(43)}\n`);
    writeFileSync(join(process.env.CODEX_HOME!, "auth.json"), JSON.stringify({ tokens: {
      access_token: jwt("plus", email, "access-user"),
      id_token: jwt("plus", email, "different-user"),
      account_id: "shared-account",
    } }));
    reconcileMainCodexAccountRuntimeState();
    saveCodexAccountCredential(poolId, { accessToken: jwt("plus", email, "access-user", "other-account"),
      refreshToken: "fake-refresh", chatgptAccountId: "shared-account", expiresAt: Date.now() + 3600_000 });
    const rows = await runPassiveRead(() => listCodexAuthAccounts(config));
    expect(rows).toHaveLength(2);
    expect(rows.every(row => row.upstreamAccountKey === undefined)).toBe(true);
    expect(rows.map(row => row.slotId)).toEqual(["__main__", poolId]);
  });
  test("conflicting replacement native claims remove a previously observed join key", async () => {
    writeFileSync(join(process.env.OPENCODEX_HOME!, "admin-api-token"), `ocx_admin_${"x".repeat(43)}\n`);
    native("shared-account", "plus", email, true, "same-user");
    expect((await runPassiveRead(() => listCodexAuthAccounts(config)))[0]?.upstreamAccountKey).toMatch(/^uai1_/);
    observeMainCodexCollisionIdentity({
      access_token: jwt("plus", email, "same-user", "other-account"),
      account_id: "shared-account",
    });
    expect((await runPassiveRead(() => listCodexAuthAccounts(config)))[0]?.upstreamAccountKey).toBeUndefined();
  });
  test("malformed present native ID token suppresses a previously observed join key", async () => {
    writeFileSync(join(process.env.OPENCODEX_HOME!, "admin-api-token"), `ocx_admin_${"x".repeat(43)}\n`);
    native("shared-account", "plus", email, true, "same-user");
    expect((await runPassiveRead(() => listCodexAuthAccounts(config)))[0]?.upstreamAccountKey).toMatch(/^uai1_/);
    observeMainCodexCollisionIdentity({
      access_token: jwt("plus", email, "same-user"),
      id_token: "malformed",
      account_id: "shared-account",
    });
    expect((await runPassiveRead(() => listCodexAuthAccounts(config)))[0]?.upstreamAccountKey).toBeUndefined();
    expect(codexAccountUnusableReason(config, poolId)).toBe("duplicate_main");
  });
  test("existing duplicate is ineligible without deleting its credential or config row", () => {
    native();
    expect(codexAccountUnusableReason(config, poolId)).toBe("duplicate_main");
    expect(readCodexAccountRecord(poolId)?.credential).toBeDefined();
    expect(config.codexAccounts).toHaveLength(1);
  });
  test("reverse native relogin excludes and later releases an existing pool entry", () => {
    native("other-account");
    expect(codexAccountUnusableReason(config, poolId)).toBeUndefined();
    native();
    expect(codexAccountUnusableReason(config, poolId)).toBe("duplicate_main");
    native("other-account");
    expect(codexAccountUnusableReason(config, poolId)).toBeUndefined();
  });
  test("automatic selection cannot fall back to a duplicate when main is excluded", async () => {
    native();
    await expect(resolveCodexAuthContext(new Headers(), config, "pool", {
      excludeAccountId: "__main__", primeCodexPoolQuotas: async () => {},
    })).rejects.toThrow();
  });
  test("an explicit stored-account selector cannot bypass duplicate exclusion", async () => {
    native();
    await expect(resolveCodexAuthContext(new Headers(), config, "pool", {
      accountId: poolId, primeCodexPoolQuotas: async () => {},
    })).rejects.toThrow();
  });
  test("an already-resolved context becomes unusable after native relogin", async () => {
    native("other-account");
    const ctx = await resolveCodexAuthContext(new Headers(), config, "pool", {
      accountId: poolId, primeCodexPoolQuotas: async () => {},
    });
    native();
    expect(isCodexAuthContextUsable(ctx, config)).toBe(false);
  });
  test("account DTO exposes an actionable exclusion independently of reauthentication", () => {
    native();
    const row = dto();
    expect(row.selectionExcludedReason).toBe("duplicate_main");
    expect(row.selectionExcludedAction).toContain("native Codex");
    expect(row.needsReauth).toBe(false);
    expect(row.hasCredential).toBe(true);
  });
  test("DTO follows reverse relogin and recovers without changing the pool", () => {
    native("other-account");
    expect(dto().selectionExcludedReason).toBeUndefined();
    native();
    expect(dto().selectionExcludedReason).toBe("duplicate_main");
    native("other-account");
    expect(dto().selectionExcludedReason).toBeUndefined();
  });
  test.each([
    { name: "normalized matching email", mainEmail: " MEMBER@EXAMPLE.TEST ", poolEmail: email, mainPlan: "pro", poolPlan: "plus", blocked: true },
    { name: "missing native email", mainEmail: "", poolEmail: email, mainPlan: "plus", poolPlan: "plus", blocked: true },
    { name: "missing stored email", mainEmail: email, poolEmail: "", mainPlan: "plus", poolPlan: "plus", blocked: true },
    { name: "same workspace subscription", mainEmail: email, poolEmail: email, mainPlan: "team", poolPlan: "business", blocked: true },
    { name: "distinct workspace members", mainEmail: "other@example.test", poolEmail: email, mainPlan: "team", poolPlan: "team", blocked: false },
    { name: "native workspace and stored personal", mainEmail: email, poolEmail: email, mainPlan: "team", poolPlan: "plus", blocked: false },
    { name: "native personal and stored workspace", mainEmail: email, poolEmail: email, mainPlan: "plus", poolPlan: "team", blocked: false },
  ])("$name", scenario => {
    config.codexAccounts![0]!.email = scenario.poolEmail;
    config.codexAccounts![0]!.plan = scenario.poolPlan;
    native("shared-account", scenario.mainPlan, scenario.mainEmail);
    expect(codexAccountUnusableReason(config, poolId)).toBe(scenario.blocked ? "duplicate_main" : undefined);
  });
  test("no native credential leaves the pool usable", () => {
    expect(codexAccountUnusableReason(config, poolId)).toBeUndefined();
    expect(dto().selectionExcludedReason).toBeUndefined();
  });
  test.each([
    { name: "missing persisted email", storedEmail: "", tokenEmail: email, blocked: true },
    { name: "legacy account-id email", storedEmail: poolId, tokenEmail: email, blocked: true },
    { name: "legacy email with distinct workspace member", storedEmail: poolId, tokenEmail: "colleague@example.test", blocked: false },
  ])("token metadata repairs $name", scenario => {
    config.codexAccounts![0]!.email = scenario.storedEmail;
    delete config.codexAccounts![0]!.plan;
    saveCodexAccountCredential(poolId, { accessToken: jwt("team", scenario.tokenEmail), refreshToken: "fake-refresh",
      chatgptAccountId: "shared-account", expiresAt: Date.now() + 3600_000 });
    native("shared-account", "team");
    expect(codexAccountUnusableReason(config, poolId)).toBe(scenario.blocked ? "duplicate_main" : undefined);
    expect(dto().selectionExcludedReason).toBe(scenario.blocked ? "duplicate_main" : undefined);
  });
  test("known duplicate remains excluded for caller-owned and drain selection without native reads", () => {
    native();
    const restore = forbidNativeReads();
    try {
      expect(codexAccountUnusableReason(config, poolId, { requestOwnedMainCredential: true })).toBe("duplicate_main");
      expect(codexAccountUnusableReason(config, poolId, { nativeMainSelectionOnly: true })).toBe("duplicate_main");
      expect(dto().selectionExcludedReason).toBe("duplicate_main");
    } finally { restore(); }
  });
  test("caller-owned exact selection refuses known duplicate without native reads", async () => {
    native();
    const restore = forbidNativeReads();
    try {
      await expect(resolveCodexAuthContext(new Headers({ authorization: `Bearer ${jwt("plus", email)}` }), config, "pool", {
        accountId: poolId, requestScopedMainCredential: true,
        primeCodexPoolQuotas: async () => {},
      })).rejects.toThrow();
    } finally { restore(); }
  });
  test("draining selection refuses known duplicate without native reads", async () => {
    native();
    const restore = forbidNativeReads();
    try {
      await expect(resolveCodexAuthContext(new Headers(), config, "pool", {
        accountId: poolId, beginCodexAccountSelection: () => ({ mainProfileDraining: true,
          claimMainProfile: () => false, release: () => {} }),
        primeCodexPoolQuotas: async () => {},
      })).rejects.toThrow();
    } finally { restore(); }
  });
  test("passive account list projects known exclusion without native reads", async () => {
    native();
    const restore = forbidNativeReads();
    try {
      const rows = await runPassiveRead(() => listCodexAuthAccounts(config));
      expect(rows.find(row => row.id === poolId)?.selectionExcludedReason).toBe("duplicate_main");
    } finally { restore(); }
  });
  test("post-refresh and context revalidation perform no native reads after selection release", async () => {
    native("other-account");
    saveCodexAccountCredential(poolId, { accessToken: jwt("plus", email), refreshToken: "fake-refresh",
      chatgptAccountId: "shared-account", expiresAt: 0 });
    const fetch = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
      access_token: jwt("plus", email), refresh_token: "fake-new-refresh", expires_in: 3600,
    }));
    let restore: (() => void) | undefined;
    try {
      const ctx = await resolveCodexAuthContext(new Headers(), config, "pool", {
        accountId: poolId, beginCodexAccountSelection: () => ({ mainProfileDraining: false,
          claimMainProfile: () => true, release: () => { restore = forbidNativeReads(); } }),
        primeCodexPoolQuotas: async () => {},
      });
      expect(ctx.kind).toBe("pool");
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(isCodexAuthContextUsable(ctx, config)).toBe(true);
    } finally { fetch.mockRestore(); restore?.(); }
  });
  test("a duplicate observed during refresh refuses without quarantining a healthy pool credential", async () => {
    native("other-account");
    saveCodexAccountCredential(poolId, { accessToken: jwt("plus", email), refreshToken: "fake-refresh",
      chatgptAccountId: "shared-account", expiresAt: 0 });
    let refreshStarted!: () => void;
    const started = new Promise<void>(resolve => { refreshStarted = resolve; });
    let finishRefresh!: (response: Response) => void;
    const response = new Promise<Response>(resolve => { finishRefresh = resolve; });
    const fetch = spyOn(globalThis, "fetch").mockImplementation(async () => {
      refreshStarted();
      return response;
    });
    const pending = resolveCodexAuthContext(new Headers(), config, "pool", {
      accountId: poolId, primeCodexPoolQuotas: async () => {},
    });
    const settled = pending.then(() => undefined, cause => cause);
    try {
      await started;
      native();
      finishRefresh(Response.json({ access_token: jwt("plus", email), refresh_token: "fake-new-refresh", expires_in: 3600 }));
      const refusal = await settled;
      expect(refusal).toBeInstanceOf(Error);
      expect(isAccountNeedsReauth(poolId)).toBe(false);
      expect(refusal).toBeInstanceOf(CodexPoolAuthenticationError);
      expect(codexAccountUnusableReason(config, poolId)).toBe("duplicate_main");
      expect(readCodexAccountRecord(poolId)?.credential?.refreshToken).toBe("fake-new-refresh");
      native("other-account");
      expect(codexAccountUnusableReason(config, poolId)).toBeUndefined();
      const ctx = await resolveCodexAuthContext(new Headers(), config, "pool", {
        accountId: poolId, primeCodexPoolQuotas: async () => {},
      });
      expect(ctx.kind).toBe("pool");
      expect(isCodexAuthContextUsable(ctx, config)).toBe(true);
      expect(isAccountNeedsReauth(poolId)).toBe(false);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      finishRefresh(Response.json({ access_token: jwt("plus", email), expires_in: 3600 }));
      await settled;
      fetch.mockRestore();
    }
  });
  test("external relogin is detected only after the next owned observation", () => {
    native("other-account");
    native("shared-account", "plus", email, false);
    expect(codexAccountUnusableReason(config, poolId)).toBeUndefined();
    reconcileMainCodexAccountRuntimeState();
    expect(codexAccountUnusableReason(config, poolId)).toBe("duplicate_main");
  });
  test("same-id email and plan changes refresh the collision snapshot", () => {
    native();
    native("shared-account", "plus", "other@example.test");
    expect(codexAccountUnusableReason(config, poolId)).toBeUndefined();
    native("shared-account", "team");
    expect(codexAccountUnusableReason(config, poolId)).toBeUndefined();
    native();
    expect(codexAccountUnusableReason(config, poolId)).toBe("duplicate_main");
  });
  test("transient malformed read preserves evidence; confirmed missing clears it", () => {
    native();
    writeFileSync(join(process.env.CODEX_HOME!, "auth.json"), "{");
    reconcileMainCodexAccountRuntimeState();
    expect(codexAccountUnusableReason(config, poolId)).toBe("duplicate_main");
    unlinkSync(join(process.env.CODEX_HOME!, "auth.json"));
    reconcileMainCodexAccountRuntimeState();
    expect(codexAccountUnusableReason(config, poolId)).toBeUndefined();
  });
  test("confirmed transition and identity generation retirement clear collision evidence", () => {
    native();
    applyConfirmedMainCodexAccountTransition("shared-account", "replacement-account");
    expect(codexAccountUnusableReason(config, poolId)).toBeUndefined();
    native();
    clearMainAccountInfoCache();
    expect(codexAccountUnusableReason(config, poolId)).toBeUndefined();
  });
  test("an observation from another home is never reused", () => {
    native();
    const original = process.env.CODEX_HOME;
    try {
      process.env.CODEX_HOME = join(home, "other-home");
      expect(codexAccountUnusableReason(config, poolId)).toBeUndefined();
      expect(dto().selectionExcludedReason).toBeUndefined();
    } finally { process.env.CODEX_HOME = original; }
  });
});

test.each(["api_key", "apikey"] as const)("owned API-key-only login (%s) retires the prior ChatGPT collision", authMode => {
  native();
  expect(codexAccountUnusableReason(config, poolId)).toBe("duplicate_main");
  writeFileSync(join(process.env.CODEX_HOME!, "auth.json"), JSON.stringify({
    auth_mode: authMode,
    OPENAI_API_KEY: "fake-native-key",
    tokens: null,
  }));
  reconcileMainCodexAccountRuntimeState();
  expect(codexAccountUnusableReason(config, poolId)).toBeUndefined();
});

test("a verified same-user workspace rollover observes the current workspace, so the earlier workspace's pool entry stays usable", () => {
  // Codex can keep an ID token for the earlier personal workspace after switching the access token
  // to a team workspace. Pool login admits the earlier workspace for this same user, and the owned
  // observation must resolve the native identity the same way, or that new entry is unselectable.
  const token = (account: string, plan: string, user = "same-user", subject = "same-subject") => `header.${Buffer.from(JSON.stringify({
    sub: subject, exp: Math.floor(Date.now() / 1000) + 3600,
    "https://api.openai.com/auth": { chatgpt_account_id: account, chatgpt_user_id: user, user_id: user, chatgpt_plan_type: plan },
    "https://api.openai.com/profile": { email },
  })).toString("base64url")}.fake`;
  const rollover = (idUser = "same-user") => writeFileSync(join(process.env.CODEX_HOME!, "auth.json"), JSON.stringify({ tokens: {
    id_token: token("old-personal", "plus", idUser), access_token: token("current-workspace", "team"), account_id: "current-workspace",
  } }));
  saveCodexAccountCredential(poolId, { accessToken: token("old-personal", "plus"), refreshToken: "fake-refresh",
    chatgptAccountId: "old-personal", expiresAt: Date.now() + 3600_000 });
  // The running proxy first observes native signed into the personal workspace.
  writeFileSync(join(process.env.CODEX_HOME!, "auth.json"), JSON.stringify({ tokens: {
    id_token: token("old-personal", "plus"), access_token: token("old-personal", "plus"), account_id: "old-personal",
  } }));
  reconcileMainCodexAccountRuntimeState();
  expect(codexAccountUnusableReason(config, poolId)).toBe("duplicate_main");
  rollover();
  reconcileMainCodexAccountRuntimeState();
  expect(codexAccountUnusableReason(config, poolId)).not.toBe("duplicate_main");
  // The current workspace for the same member is still the native duplicate.
  saveCodexAccountCredential(poolId, { accessToken: token("current-workspace", "team"), refreshToken: "fake-refresh",
    chatgptAccountId: "current-workspace", expiresAt: Date.now() + 3600_000 });
  config.codexAccounts![0]!.plan = "team";
  expect(codexAccountUnusableReason(config, poolId)).toBe("duplicate_main");
});


test("startup, profiles, request headers and reconciliation agree across a native rollover", async () => {
  const path = join(process.env.CODEX_HOME!, "auth.json");
  const previous = workspaceToken("personal", "plus");
  const access = workspaceToken("work", "team");
  const envelope = (id: string, bearer: string, workspace: string) => JSON.stringify({ auth_mode: "chatgpt",
    tokens: { id_token: id, access_token: bearer, account_id: workspace, refresh_token: "fixture-refresh" } });
  const raw = envelope(previous, access, "work");
  writeFileSync(path, raw);
  expect(initializeMainAccountPolicyBinding(path)).toBe(true);
  const writer = captureMainQuotaWriter("work");
  expect(writer).toBeDefined();
  expect(captureMainQuotaWriter("personal")).toBeUndefined();
  expect(getSignedInCodexIdentity()).toEqual({ accountId: "work", email: "main@example.test" });
  expect(authCollision.getMainChatgptAccountId()).toBe("work");
  expect(getMainAccountPlan()).toBe("team");
  expect(readNativeEnvelopeResult(path)).toMatchObject({ status: "ok", envelope: { accountId: "work" } });
  const ctx = await resolveCodexAuthContext(new Headers(), config, "pool", { accountId: "__main__" });
  expect(ctx.kind).toBe("main-pool");
  expect(materializeCodexUpstreamAuth(new Headers(), ctx, { config }).get("chatgpt-account-id")).toBe("work");
  const generation = captureMainAccountIdentityGeneration();
  let closures = 0;
  const socket = { data: { authContext: ctx }, close: () => { closures++; } } as unknown as Parameters<typeof registerCodexWebSocket>[0];
  registerCodexWebSocket(socket);
  markAccountNeedsReauth("__main__");
  try {
    for (let read = 0; read < 3; read++) {
      getMainAccountCredentialStatus();
      expect(reconcileMainCodexAccountRuntimeState()).toBe(false);
      expect(captureMainAccountIdentityGeneration()).toBe(generation);
      expect(isMainQuotaWriterLive(writer!)).toBe(true);
      expect(isAccountNeedsReauth("__main__")).toBe(true);
      expect(closures).toBe(0);
    }
    expect(readFileSync(path, "utf8")).toBe(raw);
    const mismatch = workspaceToken("personal", "plus", "other-user");
    writeFileSync(path, envelope(mismatch, access, "work"));
    expect(initializeMainAccountPolicyBinding(path)).toBe(false);
    expect(readNativeEnvelopeResult(path).status).toBe("invalid");
    expect(authCollision.getMainChatgptAccountId()).toBe("personal");
    expect(getSignedInCodexIdentity()?.accountId).toBe("work");
    expect(isMainQuotaWriterLive(writer!)).toBe(true);
    // A cross-user file is not a confirmed switch: reads keep the prior identity and its safety state.
    getMainAccountCredentialStatus();
    expect(reconcileMainCodexAccountRuntimeState()).toBe(false);
    expect(captureMainAccountIdentityGeneration()).toBe(generation);
    expect(isAccountNeedsReauth("__main__")).toBe(true);
    expect(closures).toBe(0);
    expect(getObservedMainCodexCollisionIdentity()).toMatchObject({ accountId: "work", plan: "team" });
    writeFileSync(path, envelope(previous, previous, "personal"));
    expect(reconcileMainCodexAccountRuntimeState()).toBe(true);
    expect(isMainQuotaWriterLive(writer!)).toBe(false);
    expect(isAccountNeedsReauth("__main__")).toBe(false);
    expect(closures).toBe(1);
  } finally {
    unregisterCodexWebSocket(socket);
    clearAccountNeedsReauth("__main__");
  }
});
