import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearCodexUpstreamHealth,
  clearThreadAccountMap,
  pickLowestUsageCodexAccount,
  previewCodexAccountForRequest,
  recordCodexUpstreamOutcome,
  resolveCodexAccountForThread,
  resolveCodexAccountForThreadDetailed,
} from "../../src/codex/routing";
import { codexAccountBlockReason, pickAlternateCodexAccount } from "../../src/codex/routing/selection";
import {
  codexAccountUsesCreditsAfterLimit,
  forgetCodexAccountCreditUse,
  isCodexUsageLimitReached,
  setAllCodexAccountsCreditsAfterLimit,
  setCodexAccountCreditsAfterLimit,
} from "../../src/codex/account-credit-use";
import { setAccountQuotaFromParsed } from "../../src/codex/quota";
import { clearPoolRotationState } from "../../src/codex/pool-rotation";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearAccountNeedsReauth, clearAccountQuota, updateAccountQuota } from "../../src/codex/auth-api";
import { handleCodexAuthAPI } from "../../src/codex/auth-api/routes";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import type { OcxConfig } from "../../src/types";
import { configSchema } from "../../src/config/schema/config-schema";
import { validateConfigCandidate } from "../../src/config/diagnostics";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const ICACLS_OK = { success: true, exitCode: 0, timedOut: false, stdout: "" };
const ACCOUNT_IDS = ["spender", "saver"];
const DAY_MS = 24 * 60 * 60_000;

let testDir = "";
let previousOpencodexHome: string | undefined;
let previousCodexHome: string | undefined;

/**
 * Threshold 0 is the configuration #6334 came from: usage never moves an account off, so an
 * account that upstream keeps serving from credits stays selected until something else stops it.
 */
function makeConfig(overrides: Partial<OcxConfig> = {}): OcxConfig {
  return {
    providers: {},
    codexAccounts: [
      { id: "spender", email: "spender@test", isMain: false, plan: "pro" },
      { id: "saver", email: "saver@test", isMain: false, plan: "pro" },
    ],
    activeCodexAccountId: "spender",
    autoSwitchThreshold: 0,
    upstreamFailoverThreshold: 3,
    ...overrides,
  } as OcxConfig;
}

function saveTestCredential(id: string): void {
  saveCodexAccountCredential(id, {
    accessToken: `access-${id}`,
    refreshToken: `refresh-${id}`,
    expiresAt: Date.now() + 60 * 60_000,
    chatgptAccountId: `acct-${id}`,
  });
}

function recordWeekly(id: string, percent: number, resetAt?: number): void {
  updateAccountQuota(id, percent, resetAt);
  setAccountQuotaFromParsed(id, { credits: { hasCredits: true, balance: 42.5, observedAt: Date.now() } });
}

async function putCredits(config: OcxConfig, body: unknown): Promise<Response> {
  const req = new Request("http://localhost/api/codex-auth/accounts/credits", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
  if (!resp) throw new Error("route not handled");
  return resp;
}

describe("codex credits after the usage limit", () => {
  beforeEach(() => {
    previousOpencodexHome = process.env.OPENCODEX_HOME;
    previousCodexHome = process.env.CODEX_HOME;
    testDir = mkdtempSync(join(tmpdir(), "ocx-credits-after-limit-"));
    setIcaclsRunnerForTests(() => ICACLS_OK);
    setAsyncIcaclsRunnerForTests(async () => ICACLS_OK);
    process.env.OPENCODEX_HOME = testDir;
    process.env.CODEX_HOME = testDir;
    clearThreadAccountMap();
    clearCodexUpstreamHealth();
    clearAccountQuota();
    clearPoolRotationState();
    for (const id of ACCOUNT_IDS) clearAccountNeedsReauth(id);
    for (const id of ACCOUNT_IDS) saveTestCredential(id);
  });

  afterEach(async () => {
    const owned = testDir;
    testDir = "";
    try {
      clearAccountQuota();
      clearCodexUpstreamHealth();
      clearThreadAccountMap();
      clearPoolRotationState();
      for (const id of ACCOUNT_IDS) clearAccountNeedsReauth(id);
      await flushConfigDirHardeningForTests();
    } finally {
      setIcaclsRunnerForTests(null);
      setAsyncIcaclsRunnerForTests(null);
      if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousOpencodexHome;
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
      if (owned) removeTreeWithRetry(owned);
    }
  });

  test("by default an account at 100% is skipped and the pool moves on", () => {
    const config = makeConfig();
    recordWeekly("spender", 100, Date.now() + DAY_MS);
    recordWeekly("saver", 40, Date.now() + DAY_MS);
    expect(codexAccountUsesCreditsAfterLimit(config, "spender")).toBe(false);
    expect(resolveCodexAccountForThread("default", config)).toBe("saver");
    expect(previewCodexAccountForRequest("default", config)).toBe("saver");
    expect(codexAccountBlockReason(config, "spender", Date.now())).toBe("credits_off");
  });

  test.each(["fill-first", "round-robin", "reset-first", "preserve-long-quota", "quota"] as const)(
    "credits last crosses the billing boundary between turns under %s",
    accountPoolStrategy => {
      const now = Date.now() + 1_000;
      const reset = now + DAY_MS;
      const config = makeConfig({ accountPoolStrategy, codexPool: { creditsLast: true },
        codexAccountPriorities: { spender: 2 }, creditCodexAccountIds: ACCOUNT_IDS });
      recordWeekly("spender", 60, reset);
      recordWeekly("saver", 99, reset);
      expect(resolveCodexAccountForThread("billing", config, now)).toBe("spender");

      recordWeekly("spender", 100, now + 60_000);
      expect(previewCodexAccountForRequest("billing", config, now)).toBe("saver");
      expect(resolveCodexAccountForThread("billing", config, now)).toBe("saver");
      expect(previewCodexAccountForRequest(null, config, now)).toBe("saver");

      recordWeekly("saver", 100, reset);
      expect(previewCodexAccountForRequest("billing", config, now)).toBe("saver");
      expect(resolveCodexAccountForThread("billing", config, now)).toBe("saver");
      expect(previewCodexAccountForRequest(null, config, now)).toBe("spender");

      const afterReset = now + 60_000;
      expect(previewCodexAccountForRequest("billing", config, afterReset)).toBe("spender");
      expect(resolveCodexAccountForThread("billing", config, afterReset)).toBe("spender");
    },
  );

  test("credits last remains an ordering preference, not a spending grant or account entitlement", () => {
    const now = Date.now() + 1_000;
    const config = makeConfig({ accountPoolStrategy: "fill-first", codexPool: { creditsLast: true },
      codexAccountPriorities: { spender: 2 }, creditCodexAccountIds: ACCOUNT_IDS });
    recordWeekly("spender", 100, now + DAY_MS);
    recordWeekly("saver", 40, now + DAY_MS);
    expect(previewCodexAccountForRequest(null, config, now)).toBe("saver");
    expect(previewCodexAccountForRequest(null, config, now, undefined, {
      deniedModelAccountIds: new Set(["saver"]),
    })).toBe("spender");
    expect(pickAlternateCodexAccount(config, "saver", now)).toBe("spender");
    recordWeekly("saver", 100, now + DAY_MS);
    expect(previewCodexAccountForRequest(null, { ...config, creditCodexAccountIds: [] }, now)).toBeNull();
  });

  test("credits last does not override a manual pin or break a conversation with account-owned files", () => {
    const now = Date.now() + 1_000;
    const config = makeConfig({ accountPoolStrategy: "fill-first", codexPool: { creditsLast: true },
      codexAccountPriorities: { spender: 2 }, creditCodexAccountIds: ACCOUNT_IDS });
    recordWeekly("spender", 40, now + DAY_MS);
    recordWeekly("saver", 20, now + DAY_MS);
    expect(resolveCodexAccountForThread("with-files", config, now)).toBe("spender");
    recordWeekly("spender", 100, now + DAY_MS);
    const options = { retainAccountForUploadedFiles: true };
    expect(previewCodexAccountForRequest("with-files", config, now, undefined, options)).toBe("spender");
    expect(resolveCodexAccountForThreadDetailed("with-files", config, now, undefined, options)).toMatchObject({
      status: "selected", accountId: "spender",
    });
    expect(previewCodexAccountForRequest(null, { ...config, activeCodexAccountPinned: "spender" }, now)).toBe("spender");
  });

  test("initial Daybreak selection prefers the newest eligible model before included usage", () => {
    const now = Date.now() + 1_000;
    const config = makeConfig({ accountPoolStrategy: "fill-first", activeCodexAccountId: undefined,
      codexPool: { creditsLast: true }, creditCodexAccountIds: ["spender"] });
    const options = { daybreakAccountRanks: new Map([["spender", 0], ["saver", 1]]) };
    recordWeekly("spender", 100, now + DAY_MS);
    recordWeekly("saver", 20, now + DAY_MS);

    expect(previewCodexAccountForRequest("initial-ranked", config, now, undefined, options)).toBe("spender");
    expect(resolveCodexAccountForThreadDetailed("initial-ranked", config, now, undefined, options)).toMatchObject({
      status: "selected", accountId: "spender",
    });
    const noConsent = { ...config, activeCodexAccountId: undefined, creditCodexAccountIds: [] };
    expect(previewCodexAccountForRequest("initial-no-consent", noConsent, now, undefined, options)).toBe("saver");
    expect(resolveCodexAccountForThreadDetailed("initial-no-consent", noConsent, now, undefined, options)).toMatchObject({
      status: "selected", accountId: "saver",
    });
  });

  test("credits last does not downgrade an automatic model selection between turns", () => {
    const now = Date.now() + 1_000;
    const config = makeConfig({ codexPool: { creditsLast: true }, creditCodexAccountIds: ACCOUNT_IDS });
    const options = { daybreakAccountRanks: new Map([["spender", 0], ["saver", 1]]) };
    recordWeekly("spender", 40, now + DAY_MS);
    recordWeekly("saver", 20, now + DAY_MS);
    expect(resolveCodexAccountForThreadDetailed("ranked", config, now, undefined, options)).toMatchObject({
      status: "selected", accountId: "spender",
    });

    recordWeekly("spender", 100, now + DAY_MS);
    expect(previewCodexAccountForRequest(null, config, now, undefined, options)).toBe("spender");
    expect(previewCodexAccountForRequest("ranked", config, now, undefined, options)).toBe("spender");
    expect(resolveCodexAccountForThreadDetailed("ranked", config, now, undefined, options)).toMatchObject({
      status: "selected", accountId: "spender",
    });
  });

  test("a refused account cannot hide a healthy included-usage replacement in a lower tier", () => {
    const now = Date.now() + 1_000;
    const config = makeConfig({ accountPoolStrategy: "fill-first", codexPool: { creditsLast: true },
      codexAccountPriorities: { spender: 3, saver: 2, healthy: 1 }, creditCodexAccountIds: ACCOUNT_IDS });
    config.codexAccounts!.push({ id: "healthy", email: "healthy@test", isMain: false, plan: "pro" });
    saveTestCredential("healthy");
    recordWeekly("spender", 40, now + DAY_MS);
    recordWeekly("saver", 20, now + DAY_MS);
    recordWeekly("healthy", 30, now + DAY_MS);
    expect(resolveCodexAccountForThread("past-refusal", config, now)).toBe("spender");

    recordWeekly("spender", 100, now + DAY_MS);
    recordCodexUpstreamOutcome(config, "saver", 429, {
      now: now - 2 * 60 * 60_000, retryAfter: "1", fixedAccount: true,
    });
    expect(pickAlternateCodexAccount(config, "spender", now)).toBe("saver");
    expect(previewCodexAccountForRequest("past-refusal", config, now)).toBe("healthy");
    expect(resolveCodexAccountForThread("past-refusal", config, now)).toBe("healthy");
  });

  test.each([0, 11 * 60_000])("a transient detour uses its included replacement after %i ms", elapsed => {
    const now = Date.now() + 1_000;
    const start = now - elapsed;
    const config = makeConfig({ accountPoolStrategy: "fill-first", codexPool: { creditsLast: true },
      codexAccountPriorities: { spender: 4, saver: 3, refused: 2, healthy: 1 }, creditCodexAccountIds: ["saver"] });
    for (const id of ["refused", "healthy"]) {
      config.codexAccounts!.push({ id, email: `${id}@test`, isMain: false, plan: "pro" });
      saveTestCredential(id);
      recordWeekly(id, 30, now + DAY_MS);
    }
    recordWeekly("spender", 10, now + DAY_MS);
    recordWeekly("saver", 20, now + DAY_MS);
    expect(resolveCodexAccountForThread("billing-detour", config, start)).toBe("spender");
    for (let i = 0; i < 3; i++) recordCodexUpstreamOutcome(config, "spender", 503, { now: start });
    expect(resolveCodexAccountForThreadDetailed("billing-detour", config, start)).toMatchObject({
      status: "selected", accountId: "saver", affinity: { move: "detour", reason: "transient" },
    });

    recordWeekly("saver", 100, now + DAY_MS);
    recordCodexUpstreamOutcome(config, "refused", 429, {
      now: now - 2 * 60 * 60_000, retryAfter: "1", fixedAccount: true,
    });
    if (elapsed > 0) {
      for (let i = 0; i < 3; i++) recordCodexUpstreamOutcome(config, "spender", 503, { now });
    }
    expect(previewCodexAccountForRequest("billing-detour", config, now)).toBe("healthy");
    expect(resolveCodexAccountForThreadDetailed("billing-detour", config, now)).toMatchObject({
      status: "selected", accountId: "healthy", affinity: elapsed > 0
        ? { move: "rebound", reason: "transient_hold_expired" }
        : { move: "detour", reason: "transient" },
    });
  });

  test("expired model detours fall through to the ordinary binding when its account becomes eligible", () => {
    const now = Date.now() - 11 * 60_000 + 1_000;
    const late = now + 11 * 60_000;
    const thread = "expired-model-detour";
    const model = "fixture-model";
    const config = makeConfig({ accountPoolStrategy: "fill-first", codexPool: { creditsLast: true },
      codexAccountPriorities: { spender: 1, saver: 4, detour: 3, included: 2 }, creditCodexAccountIds: ["detour"] });
    const ordinaryOnly = { ...config, codexAccounts: config.codexAccounts!.filter(account => account.id === "spender") };
    recordWeekly("spender", 20, late + DAY_MS);
    expect(resolveCodexAccountForThread(thread, ordinaryOnly, now, "shared")).toBe("spender");

    for (const id of ["detour", "included"]) {
      config.codexAccounts!.push({ id, email: `${id}@test`, isMain: false, plan: "pro" });
      saveTestCredential(id);
      recordWeekly(id, 30, late + DAY_MS);
    }
    recordWeekly("saver", 20, late + DAY_MS);
    const narrow = { modelEligibleAccountIds: new Set(["saver", "detour", "included"]) };
    expect(resolveCodexAccountForThreadDetailed(thread, config, now, "shared", narrow, model)).toMatchObject({
      status: "selected", accountId: "saver",
    });
    for (let i = 0; i < 3; i++) recordCodexUpstreamOutcome(config, "saver", 503, { now });
    expect(resolveCodexAccountForThreadDetailed(thread, config, now, "shared", narrow, model)).toMatchObject({
      status: "selected", accountId: "detour", affinity: { move: "detour", reason: "transient" },
    });

    recordWeekly("detour", 100, late + DAY_MS);
    for (let i = 0; i < 3; i++) recordCodexUpstreamOutcome(config, "saver", 503, { now: late });
    const expanded = { modelEligibleAccountIds: new Set([...narrow.modelEligibleAccountIds, "spender"]) };
    const preview = previewCodexAccountForRequest(thread, config, late, "shared", expanded, model);
    expect(resolveCodexAccountForThreadDetailed(thread, config, late, "shared", expanded, model)).toMatchObject({
      status: "selected", accountId: "spender", affinity: { move: "reused", reason: "healthy" },
    });
    expect(preview).toBe("spender");
  });

  test("priority failback cannot use a billing-only move to abandon an uploaded file's account", () => {
    const now = Date.now() + 1_000;
    const config = makeConfig({ accountPoolStrategy: "quota", codexPool: { creditsLast: true },
      codexAccountPriorityFailback: true, autoSwitchThreshold: 90,
      codexAccountPriorities: { spender: 2, saver: 1 }, creditCodexAccountIds: ACCOUNT_IDS });
    const options = { retainAccountForUploadedFiles: true };
    recordWeekly("spender", 20, now + DAY_MS);
    recordWeekly("saver", 40, now + DAY_MS);
    expect(resolveCodexAccountForThreadDetailed("file-failback", config, now, undefined, options)).toMatchObject({
      status: "selected", accountId: "spender",
    });

    recordWeekly("spender", 100, now + DAY_MS);
    expect(previewCodexAccountForRequest("file-failback", config, now + 1, undefined, options)).toBe("spender");
    expect(resolveCodexAccountForThreadDetailed("file-failback", config, now + 1, undefined, options)).toMatchObject({
      status: "selected", accountId: "spender", affinity: { move: "reused", reason: "healthy" },
    });
  });

  test("a retry prefers included usage over a higher-priority credit account", () => {
    const now = Date.now() + 1_000;
    const config = makeConfig({ accountPoolStrategy: "fill-first", codexPool: { creditsLast: true },
      codexAccountPriorities: { spender: 2 }, creditCodexAccountIds: ACCOUNT_IDS });
    config.codexAccounts!.push({ id: "refused", email: "refused@test", isMain: false, plan: "pro" });
    saveTestCredential("refused");
    recordWeekly("spender", 100, now + DAY_MS);
    recordWeekly("saver", 99, now + DAY_MS);
    expect(pickAlternateCodexAccount(config, "refused", now)).toBe("saver");
    expect(pickAlternateCodexAccount({ ...config, codexPool: { creditsLast: false } }, "refused", now)).toBe("spender");
    expect(pickAlternateCodexAccount(config, "refused", now, undefined, {
      modelEligibleAccountIds: new Set(["spender"]),
    })).toBe("spender");
  });

  test("quota steering does not move included usage to credits just to satisfy a threshold", () => {
    const now = Date.now() + 1_000;
    const config = makeConfig({ codexPool: { creditsLast: true }, autoSwitchThreshold: 90,
      pool: { cacheAffinity: false }, codexAccountPriorities: { saver: 2 }, creditCodexAccountIds: ACCOUNT_IDS });
    recordWeekly("spender", 99, now + DAY_MS);
    recordWeekly("saver", 100, now + DAY_MS);
    expect(previewCodexAccountForRequest(null, config, now)).toBe("spender");
    expect(resolveCodexAccountForThread("at-threshold", config, now)).toBe("spender");
    expect(resolveCodexAccountForThread("at-threshold", config, now + 1)).toBe("spender");
  });

  test("an account allowed to use credits keeps serving at 100%", () => {
    const config = makeConfig();
    setCodexAccountCreditsAfterLimit(config, "spender", true);
    recordWeekly("spender", 100, Date.now() + DAY_MS);
    recordWeekly("saver", 40, Date.now() + DAY_MS);
    expect(resolveCodexAccountForThread("credits-on", config)).toBe("spender");
    expect(codexAccountBlockReason(config, "spender", Date.now())).toBeUndefined();
  });

  test("a thread already served by the account leaves it once credits are turned off", () => {
    // The active, bound account is served without passing through the eligible list, which is
    // exactly the account that would otherwise keep spending.
    const config = makeConfig();
    setCodexAccountCreditsAfterLimit(config, "spender", true);
    recordWeekly("spender", 100, Date.now() + DAY_MS);
    recordWeekly("saver", 40, Date.now() + DAY_MS);
    expect(resolveCodexAccountForThread("bound", config)).toBe("spender");

    setCodexAccountCreditsAfterLimit(config, "spender", false);

    expect(resolveCodexAccountForThread("bound", config)).toBe("saver");
  });

  test.each([undefined, null, { hasCredits: true, balance: 42.5, observedAt: Date.now() - 300_001 }])(
    "opt-in without fresh credit evidence cannot retain a full account: %j", credits => {
      const config = makeConfig({ creditCodexAccountIds: ["spender"] });
      recordWeekly("saver", 40, Date.now() + DAY_MS);
      setAccountQuotaFromParsed("spender", { weeklyPercent: 100, weeklyResetAt: Date.now() + DAY_MS, credits });
      expect(resolveCodexAccountForThread("no-fresh-credits", config)).toBe("saver");
      expect(previewCodexAccountForRequest("no-fresh-credits", config)).toBe("saver");
    },
  );

  test("below 100% the default changes nothing", () => {
    const config = makeConfig();
    recordWeekly("spender", 99, Date.now() + DAY_MS);
    recordWeekly("saver", 40, Date.now() + DAY_MS);
    expect(resolveCodexAccountForThread("below-limit", config)).toBe("spender");
    expect(codexAccountBlockReason(config, "spender", Date.now())).toBeUndefined();
  });

  test("an elapsed reset releases the account without a new observation", () => {
    // A held account receives no traffic, so nothing else would ever replace the 100% reading.
    const config = makeConfig();
    recordWeekly("spender", 100, Date.now() - 60_000);
    recordWeekly("saver", 40, Date.now() + DAY_MS);
    expect(resolveCodexAccountForThread("after-reset", config)).toBe("spender");
  });

  test("a full reading without a reset time does not hold the account", () => {
    const config = makeConfig();
    recordWeekly("spender", 100);
    recordWeekly("saver", 40, Date.now() + DAY_MS);
    expect(resolveCodexAccountForThread("no-reset", config)).toBe("spender");
  });

  test("automatic routing finds no account rather than spend credits on the last one", () => {
    const config = makeConfig({
      codexAccounts: [{ id: "spender", email: "spender@test", isMain: false, plan: "pro" }],
    } as Partial<OcxConfig>);
    recordWeekly("spender", 100, Date.now() + DAY_MS);
    expect(pickLowestUsageCodexAccount(config)).toBeNull();
    expect(resolveCodexAccountForThread("last-account", config)).toBeNull();
    expect(previewCodexAccountForRequest("last-account", config)).toBeNull();
  });

  test("only the accounts allowed to use credits are stored, the main login included", () => {
    const config = makeConfig();
    setCodexAccountCreditsAfterLimit(config, "spender", true);
    setCodexAccountCreditsAfterLimit(config, "__main__", true);
    expect(config.creditCodexAccountIds).toEqual(["spender", "__main__"]);
    expect(codexAccountUsesCreditsAfterLimit(config, "__main__")).toBe(true);
    expect(codexAccountUsesCreditsAfterLimit(config, "saver")).toBe(false);
    forgetCodexAccountCreditUse(config, "spender");
    expect(config.creditCodexAccountIds).toEqual(["__main__"]);
    setCodexAccountCreditsAfterLimit(config, "__main__", false);
    expect(config.creditCodexAccountIds).toBeUndefined();
  });

  test("the global switch lists every given account and clears them all", () => {
    const config = makeConfig();
    setAllCodexAccountsCreditsAfterLimit(config, ["__main__", "spender", "saver"], true);
    expect(config.creditCodexAccountIds).toEqual(["__main__", "spender", "saver"]);
    setAllCodexAccountsCreditsAfterLimit(config, ["__main__", "spender", "saver"], false);
    expect(config.creditCodexAccountIds).toBeUndefined();
  });

  describe("which windows count as full", () => {
    const now = Date.UTC(2026, 9, 2, 12);
    const future = now + DAY_MS;

    test("the weekly window, with its reset in milliseconds or seconds", () => {
      expect(isCodexUsageLimitReached({ weeklyPercent: 100, weeklyResetAt: future, updatedAt: now }, "pro", now)).toBe(true);
      expect(isCodexUsageLimitReached({ weeklyPercent: 100, weeklyResetAt: Math.floor(future / 1000), updatedAt: now }, "pro", now)).toBe(true);
      expect(isCodexUsageLimitReached({ weeklyPercent: 100, weeklyResetAt: now - 1, updatedAt: now }, "pro", now)).toBe(false);
    });

    test("a thirty-day plan reads its monthly window and ignores a weekly one", () => {
      expect(isCodexUsageLimitReached({ weeklyPercent: 100, weeklyResetAt: future, monthlyPercent: 50, monthlyResetAt: future, updatedAt: now }, "free", now)).toBe(false);
      expect(isCodexUsageLimitReached({ monthlyPercent: 100, monthlyResetAt: future, updatedAt: now }, "free", now)).toBe(true);
    });

    test("a full burst window counts while its reset is ahead", () => {
      expect(isCodexUsageLimitReached({ weeklyPercent: 20, weeklyResetAt: future, shortPercent: 100, shortResetAt: now + 60_000, updatedAt: now }, "pro", now)).toBe(true);
      expect(isCodexUsageLimitReached({ weeklyPercent: 20, weeklyResetAt: future, shortPercent: 100, shortResetAt: now - 60_000, updatedAt: now }, "pro", now)).toBe(false);
    });

    test("no quota is not a full window", () => {
      expect(isCodexUsageLimitReached(null, "pro", now)).toBe(false);
    });
  });

  describe("PUT /api/codex-auth/accounts/credits", () => {
    test("turns credits on and off for a pool account and applies to the next request", async () => {
      const config = makeConfig();
      recordWeekly("spender", 100, Date.now() + DAY_MS);
      recordWeekly("saver", 40, Date.now() + DAY_MS);

      const on = await putCredits(config, { id: "spender", creditsAfterLimit: true });
      expect(on.status).toBe(200);
      expect(await on.json()).toEqual({ ok: true, id: "spender", creditsAfterLimit: true });
      expect(config.creditCodexAccountIds).toEqual(["spender"]);
      expect(resolveCodexAccountForThread("api", config)).toBe("spender");

      const off = await putCredits(config, { id: "spender", creditsAfterLimit: false });
      expect(off.status).toBe(200);
      expect(config.creditCodexAccountIds).toBeUndefined();
      expect(resolveCodexAccountForThread("api", config)).toBe("saver");
    });

    test("accepts the main login", async () => {
      const config = makeConfig();
      const resp = await putCredits(config, { id: "__main__", creditsAfterLimit: true });
      expect(resp.status).toBe(200);
      expect(config.creditCodexAccountIds).toEqual(["__main__"]);
    });

    test("all: true lists the main login and every pool account, all: false clears the list", async () => {
      const config = makeConfig();
      const on = await putCredits(config, { all: true });
      expect(on.status).toBe(200);
      expect(await on.json()).toEqual({ ok: true, all: true, ids: ["__main__", "spender", "saver"] });
      expect(config.creditCodexAccountIds).toEqual(["__main__", "spender", "saver"]);

      const off = await putCredits(config, { all: false });
      expect(off.status).toBe(200);
      expect(config.creditCodexAccountIds).toBeUndefined();
      expect((await putCredits(config, { all: "yes" })).status).toBe(400);
    });

    test("refuses bad ids, unknown accounts and non-boolean values", async () => {
      const config = makeConfig();
      expect((await putCredits(config, { id: "../etc", creditsAfterLimit: true })).status).toBe(400);
      expect((await putCredits(config, { id: "missing", creditsAfterLimit: true })).status).toBe(404);
      expect((await putCredits(config, { id: "spender", creditsAfterLimit: "yes" })).status).toBe(400);
      expect((await putCredits(config, null)).status).toBe(400);
      expect((await putCredits(config, [true])).status).toBe(400);
      expect(config.creditCodexAccountIds).toBeUndefined();
    });
  });
});

describe("creditCodexAccountIds in the config file", () => {
  test("a malformed list on load degrades to no account spending, without failing the parse", () => {
    expect(configSchema.shape.creditCodexAccountIds.parse(["bad id!"])).toBeUndefined();
    expect(configSchema.shape.creditCodexAccountIds.parse("side-pro")).toBeUndefined();
    expect(configSchema.shape.creditCodexAccountIds.parse(["side-pro", "__main__"])).toEqual(["side-pro", "__main__"]);
  });

  test("a write with a malformed list is rejected", () => {
    const result = validateConfigCandidate({ ...makeConfig(), creditCodexAccountIds: ["bad id!"] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("creditCodexAccountIds");
    const valid = validateConfigCandidate({ ...makeConfig(), creditCodexAccountIds: ["spender"] });
    expect(valid.ok ? "" : valid.error).not.toContain("creditCodexAccountIds");
  });
});
