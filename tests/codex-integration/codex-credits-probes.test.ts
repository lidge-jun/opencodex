import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { activateJevQuotaEvidence, deactivateJevQuotaEvidence } from "../helpers/jev-quota-activation";
import { readLoadedDecisionQuotaPool } from "../../src/lib/decision-quota-sink";
import { bindStoredCodexPoolRoutingForTests } from "../helpers/codex-pool-routing";
import { mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capturePoolQuotaWriter, poolQuotaHistoryIdentity, readCodexAccountRecord, saveCodexAccountCredential } from "../../src/codex/account-store";
import { codexCreditsFor, rememberCodexCredits, resetCodexCreditsForTests } from "../../src/codex/credits";
import { listCodexAuthAccounts, poolAccountDto } from "../../src/codex/auth-api/account-list";
import { fetchMainAccountInfoSnapshot } from "../../src/codex/auth-api/main-account-probe";
import { commitPoolQuotaResponse, fetchFreshPoolAccountQuota } from "../../src/codex/auth-api/pool-quota-probe";
import { isCodexAccountHeldForCredits } from "../../src/codex/account-credit-use";
import { clearMainAccountInfoCache } from "../../src/codex/main-account-cache";
import { getMainAccountPlan, setMainAccountPlan } from "../../src/codex/main-account";
import { resetMainCodexAccountIdentityTrackingForTests } from "../../src/codex/account-lifecycle";
import { applyAccountQuotaFromUpstreamHeaders, clearAccountQuota, getAccountQuota, parseUsageQuota, poolWhamPolicyObservation, type WhamUsageResponse } from "../../src/codex/quota";
import { resetQuotaQueryBackoffForTests } from "../../src/codex/quota-query-backoff";
import { captureConfigGeneration, reconcileStateGeneration } from "../../src/lib/state-store-sweeper";
import { resetLifecycleDrainStateForTests } from "../../src/server/lifecycle";
import type { CodexAccount, OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { workspaceToken } from "../helpers/native-workspace-token";

let testDir: string;
let previousHome: string | undefined;
let previousCodexHome: string | undefined;
let originalFetch: typeof fetch;
const account: CodexAccount = { id: "credits-pool", email: "credits@example.test", isMain: false };
const config = (): OcxConfig => ({ port: 10100, defaultProvider: "openai", providers: {}, codexAccounts: [] });
const groupCreditUsage = {
  credits: { has_credits: true, balance: null },
  spend_control: {
    reached: false,
    individual_limit: { source: "group_based_spend_controls", used_percent: 2.5, remaining: "4875.5" },
  },
};

function writeMain(bearer = "fixture-main-bearer", identity = "fixture-main-identity") {
  writeFileSync(join(process.env.CODEX_HOME!, "auth.json"), JSON.stringify({
    tokens: { access_token: bearer, account_id: identity },
  }));
}
function poolContext() {
  const record = readCodexAccountRecord(account.id)!;
  const credential = record.credential!;
  return { accountId: account.id, existing: null, configuredPlan: undefined,
    generation: record.generation, writerGeneration: captureConfigGeneration(),
    poolWriter: capturePoolQuotaWriter(account.id, { ...credential, generation: record.generation }),
  };
}
function savePool(identity = "fixture-pool-identity") {
  saveCodexAccountCredential(account.id, {
    accessToken: "fixture-pool-bearer", refreshToken: "fixture-pool-refresh",
    chatgptAccountId: identity, expiresAt: Date.now() + 3_600_000,
  });
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  previousCodexHome = process.env.CODEX_HOME;
  originalFetch = globalThis.fetch;
  testDir = mkdtempSync(join(tmpdir(), "ocx-credits-probes-"));
  process.env.OPENCODEX_HOME = testDir;
  bindStoredCodexPoolRoutingForTests();
  process.env.CODEX_HOME = join(testDir, "codex");
  mkdirSync(process.env.CODEX_HOME, { recursive: true });
  globalThis.fetch = (async () => { throw new Error("unexpected fixture network request"); }) as typeof fetch;
  clearMainAccountInfoCache();
  setMainAccountPlan(null);
  clearAccountQuota();
  resetMainCodexAccountIdentityTrackingForTests();
  resetLifecycleDrainStateForTests();
  resetCodexCreditsForTests();
  resetQuotaQueryBackoffForTests();
});
afterEach(() => {
  clearMainAccountInfoCache();
  setMainAccountPlan(null);
  clearAccountQuota();
  resetMainCodexAccountIdentityTrackingForTests();
  resetLifecycleDrainStateForTests();
  resetCodexCreditsForTests();
  resetQuotaQueryBackoffForTests();
  globalThis.fetch = originalFetch;
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  removeTreeWithRetry(testDir);
});

describe("main credits publication", () => {
  test("main account DTO reports the Business group's remaining credits", async () => {
    writeMain();
    globalThis.fetch = (async () => Response.json({ ...groupCreditUsage, plan_type: "business" })) as typeof fetch;
    const [main] = await listCodexAuthAccounts({ ...config(), showCodexCredits: true }, true);
    expect(main.credits).toEqual({ hasCredits: true, balance: "4875.5" });
    expect(getAccountQuota(main.id)?.credits?.balance).toBe(4875.5);
  });

  test("current credential publishes credits-only usage, omission keeps, null clears", async () => {
    writeMain();
    for (const payload of [{ credits: { balance: "125.725" } }, {}, { credits: null }]) {
      globalThis.fetch = (async () => Response.json(payload)) as typeof fetch;
      await fetchMainAccountInfoSnapshot(true, config());
      expect(codexCreditsFor("__main__", "fixture-main-identity"))
        .toEqual("credits" in payload && payload.credits === null ? undefined : { balance: "125.725" });
    }
  });
  test("a response from a replaced bearer never publishes credits", async () => {
    writeMain();
    globalThis.fetch = (async () => {
      writeMain("fixture-replacement-bearer");
      return Response.json({ credits: { balance: "999" } });
    }) as typeof fetch;
    await fetchMainAccountInfoSnapshot(true, config());
    expect(codexCreditsFor("__main__", "fixture-main-identity")).toBeUndefined();
  });
  test("main account DTO is gated, identity-bound and pruning removes retired pool observations", async () => {
    writeMain();
    globalThis.fetch = (async () => Response.json({ credits: { balance: "24.5" } })) as typeof fetch;
    const cfg = config();
    const off = await listCodexAuthAccounts(cfg, true);
    expect(off[0].credits).toBeUndefined();
    cfg.showCodexCredits = true;
    rememberCodexCredits("removed-pool", "removed-identity", { balance: "11" });
    const on = await listCodexAuthAccounts(cfg);
    expect(on[0].credits).toEqual({ balance: "24.5" });
    expect(codexCreditsFor("removed-pool", "removed-identity")).toBeUndefined();
    writeMain("fixture-new-bearer", "fixture-new-identity");
    globalThis.fetch = (async () => Response.json({})) as typeof fetch;
    expect((await listCodexAuthAccounts(cfg, true))[0].credits).toBeUndefined();
  });

  test("main Team login keeps a filled balance across missing workspace amounts", async () => {
    writeMain();
    const readings = [{ balance: "12.5" }, { balance: null }, {}, { balance: null }, { balance: "12.5" }];
    const paths: string[] = [];
    let index = 0;
    globalThis.fetch = (async (input, init) => {
      const path = new URL(String(input)).pathname;
      paths.push(path);
      if (path.endsWith("/remaining_balance")) {
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-main-bearer");
        expect(new Headers(init?.headers).get("chatgpt-account-id")).toBe("fixture-main-identity");
        expect(init?.redirect).toBe("error");
        return Response.json({ balance: "18.25" });
      }
      const reading = readings[index++]!;
      return Response.json({
        plan_type: "team", account_id: "fixture-main-identity",
        credits: { has_credits: true, unlimited: false, overage_limit_reached: false, ...reading },
        spend_control: { reached: false },
        rate_limit: { allowed: true, limit_reached: false, primary_window: {
          used_percent: 100, limit_window_seconds: 18000, reset_at: Math.floor(Date.now() / 1000) + 3600,
        } },
      });
    }) as typeof fetch;
    const cfg = { ...config(), showCodexCredits: true, creditCodexAccountIds: ["__main__"] };
    for (const [step] of readings.entries()) {
      await fetchMainAccountInfoSnapshot(true, cfg);
      const quota = getAccountQuota("__main__");
      const balance = step === 0 || step === 4 ? 12.5 : 18.25;
      expect(quota?.credits?.balance).toBe(balance);
      expect(codexCreditsFor("__main__", "fixture-main-identity")?.balance).toBe(String(balance));
      expect(isCodexAccountHeldForCredits({}, "__main__", quota, "team", Date.now())).toBe(true);
      expect(isCodexAccountHeldForCredits(cfg, "__main__", quota, "team", Date.now())).toBe(false);
    }
    expect(paths.filter(path => path.endsWith("/wham/usage"))).toHaveLength(5);
    expect(paths.filter(path => path.endsWith("/remaining_balance"))).toHaveLength(3);
  });

  test("main advisory windows retain the WHAM clock while a Team balance is filled", async () => {
    writeMain();
    activateJevQuotaEvidence();
    const observedAt = Date.now(), clock = spyOn(Date, "now").mockReturnValue(observedAt);
    globalThis.fetch = (async input => {
      if (String(input).endsWith("/remaining_balance")) {
        clock.mockReturnValue(observedAt + 2_000);
        return Response.json({ balance: "18.25" });
      }
      return Response.json({ plan_type: "team", account_id: "fixture-main-identity", credits: { has_credits: true },
        rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18_000 } } });
    }) as typeof fetch;
    try {
      await fetchMainAccountInfoSnapshot(true, config());
      expect(getAccountQuota("__main__")?.credits?.balance).toBe(18.25);
      expect(readLoadedDecisionQuotaPool("codex-main")?.[0]?.windows).toContainEqual({ window: "5h", percent: 10, observedAt });
    } finally { clock.mockRestore(); deactivateJevQuotaEvidence(); }
  });

  test("a main workspace balance read after the login changes is not published", async () => {
    writeMain();
    globalThis.fetch = (async input => {
      if (String(input).endsWith("/remaining_balance")) {
        writeMain("fixture-replacement-bearer", "fixture-replacement-identity");
        return Response.json({ balance: "18.25" });
      }
      return Response.json({
        plan_type: "team", account_id: "fixture-main-identity",
        credits: { has_credits: true, unlimited: false, overage_limit_reached: false, balance: null },
        spend_control: { reached: false },
      });
    }) as typeof fetch;
    const snapshot = await fetchMainAccountInfoSnapshot(true, config());
    expect(snapshot.infoUnpublished).toBeUndefined();
    expect(snapshot.info.quota).toBeNull();
    expect(codexCreditsFor("__main__", "fixture-main-identity")).toBeUndefined();
    expect(codexCreditsFor("__main__", "fixture-replacement-identity")).toBeUndefined();
    expect(getAccountQuota("__main__")?.credits?.balance).toBeUndefined();
  });

  test("a config generation change during main balance lookup does not publish a balanceless observation", async () => {
    writeMain();
    globalThis.fetch = (async input => {
      if (String(input).endsWith("/remaining_balance")) {
        reconcileStateGeneration({
          generation: 0,
          providerNames: new Set(["openai"]),
          comboIds: new Set(),
          comboTargets: new Set(),
          codexAccountIds: new Set(["__main__"]),
          oauthAccountKeys: new Set(),
          configRoots: new Set(),
        });
        return Response.json({ balance: "18.25" });
      }
      return Response.json({
        plan_type: "team", account_id: "fixture-main-identity",
        credits: { has_credits: true, unlimited: false, overage_limit_reached: false, balance: null },
        spend_control: { reached: false },
      });
    }) as typeof fetch;
    await fetchMainAccountInfoSnapshot(true, config());
    expect(codexCreditsFor("__main__", "fixture-main-identity")).toBeUndefined();
    expect(getAccountQuota("__main__")).toBeNull();
  });

  test("a slower main balance lookup cannot overwrite a newer published read", async () => {
    writeMain();
    let releaseBalance!: (response: Response) => void;
    const balance = new Promise<Response>(resolve => { releaseBalance = resolve; });
    let balanceStarted!: () => void;
    const started = new Promise<void>(resolve => { balanceStarted = resolve; });
    let whamReads = 0;
    globalThis.fetch = (async input => {
      if (String(input).endsWith("/remaining_balance")) {
        balanceStarted();
        return balance;
      }
      whamReads += 1;
      return Response.json({
        plan_type: "team", account_id: "fixture-main-identity",
        credits: { has_credits: true, unlimited: false, overage_limit_reached: false,
          ...(whamReads === 1 ? { balance: null } : { balance: "30" }) },
        spend_control: { reached: false },
      });
    }) as typeof fetch;
    const older = fetchMainAccountInfoSnapshot(true, config());
    await started;
    await fetchMainAccountInfoSnapshot(true, config());
    expect(codexCreditsFor("__main__", "fixture-main-identity")?.balance).toBe("30");
    releaseBalance(Response.json({ balance: "1" }));
    await older;
    expect(codexCreditsFor("__main__", "fixture-main-identity")?.balance).toBe("30");
    expect(getAccountQuota("__main__")?.credits?.balance).toBe(30);
  });

  test("JWT fallback plan only selects Team lookup and does not suppress weekly quota parsing", async () => {
    const jwtWithPlan = (plan: string) => {
      const payload = Buffer.from(JSON.stringify({
        exp: Math.floor(Date.now() / 1000) + 86_400,
        chatgpt_plan_type: plan,
        "https://api.openai.com/auth": { chatgpt_account_id: "fixture-main-identity" },
      })).toString("base64url");
      return `header.${payload}.signature`;
    };
    // Simulate keyring-only / absent-file startup where getMainAccountPlan() returns no plan.
    expect(getMainAccountPlan()).toBeUndefined();
    writeMain(jwtWithPlan("free"), "fixture-main-identity");
    globalThis.fetch = (async () => Response.json({
      account_id: "fixture-main-identity",
      rate_limit: {
        primary_window: { used_percent: 20, limit_window_seconds: 18_000, reset_at: Math.floor(Date.now() / 1000) + 3_600 },
        secondary_window: { used_percent: 100, limit_window_seconds: 604_800, reset_at: Math.floor(Date.now() / 1000) + 86_400 },
      },
    })) as typeof fetch;
    await fetchMainAccountInfoSnapshot(true, config());
    expect(getAccountQuota("__main__")?.shortPercent).toBe(20);
    expect(getAccountQuota("__main__")?.weeklyPercent).toBe(100);

    // Same setup with a Team JWT claim still fills a missing workspace balance when WHAM omits plan_type.
    clearMainAccountInfoCache();
    setMainAccountPlan(null);
    clearAccountQuota();
    resetCodexCreditsForTests();
    resetQuotaQueryBackoffForTests();
    unlinkSync(join(process.env.CODEX_HOME!, "auth.json"));
    expect(getMainAccountPlan()).toBeUndefined();
    writeMain(jwtWithPlan("team"), "fixture-main-identity");
    const paths: string[] = [];
    globalThis.fetch = (async input => {
      const path = new URL(String(input)).pathname;
      paths.push(path);
      if (path.endsWith("/remaining_balance")) return Response.json({ balance: "18.25" });
      return Response.json({
        account_id: "fixture-main-identity",
        credits: { has_credits: true, unlimited: false, overage_limit_reached: false, balance: null },
        spend_control: { reached: false },
        rate_limit: { primary_window: { used_percent: 100, limit_window_seconds: 18_000, reset_at: Math.floor(Date.now() / 1000) + 3_600 } },
      });
    }) as typeof fetch;
    await fetchMainAccountInfoSnapshot(true, config());
    expect(paths.filter(path => path.endsWith("/remaining_balance"))).toHaveLength(1);
    expect(getAccountQuota("__main__")?.credits?.balance).toBe(18.25);
  });

  test("a verified workspace rollover looks up the Team balance with the current workspace plan", async () => {
    // Absent-file startup leaves no cached plan, so the Team lookup falls back to the token plan.
    expect(getMainAccountPlan()).toBeUndefined();
    // The retained ID token still names the earlier personal workspace; the access token and envelope moved to Team.
    writeFileSync(join(process.env.CODEX_HOME!, "auth.json"), JSON.stringify({ tokens: {
      id_token: workspaceToken("fixture-previous-personal", "plus"),
      access_token: workspaceToken("fixture-main-identity", "team"),
      account_id: "fixture-main-identity",
    } }));
    const requests: Array<{ path: string; account: string | null }> = [];
    globalThis.fetch = (async (input, init) => {
      const path = new URL(String(input)).pathname;
      requests.push({ path, account: new Headers(init?.headers).get("chatgpt-account-id") });
      if (path.endsWith("/remaining_balance")) return Response.json({ balance: "18.25" });
      return Response.json({
        account_id: "fixture-main-identity",
        credits: { has_credits: true, unlimited: false, overage_limit_reached: false, balance: null },
        spend_control: { reached: false },
      });
    }) as typeof fetch;
    await fetchMainAccountInfoSnapshot(true, config());
    expect(requests.filter(request => request.path.endsWith("/remaining_balance"))).toHaveLength(1);
    expect(new Set(requests.map(request => request.account))).toEqual(new Set(["fixture-main-identity"]));
    expect(getAccountQuota("__main__")?.credits?.balance).toBe(18.25);
  });
});

describe("pool credits publication", () => {
  test.each([
    ["positive", true, false, false, "42", false],
    ["no credits", false, false, false, "42", true],
    ["overage reached", true, true, false, "42", true],
    ["spend control reached", true, false, true, "42", true],
    ["zero balance", true, false, false, "0", true],
    ["probe failure", true, false, false, "failure", true],
  ])("Team paid credit admission: %s", async (_label, hasCredits, overage, reached, balance, held) => {
    savePool();
    globalThis.fetch = (async input => String(input).endsWith("/remaining_balance")
      ? balance === "failure" ? new Response(null, { status: 503 }) : Response.json({ balance })
      : Response.json({
        plan_type: "team", credits: { has_credits: hasCredits, unlimited: false, overage_limit_reached: overage, balance: null },
        spend_control: { reached }, rate_limit: { allowed: true, limit_reached: false, secondary_window: {
          used_percent: 100, limit_window_seconds: 604800, reset_at: Math.floor(Date.now() / 1000) + 3600,
        } },
      })) as typeof fetch;
    const result = await fetchFreshPoolAccountQuota(account.id, null);
    expect(isCodexAccountHeldForCredits({ creditCodexAccountIds: [account.id] }, account.id, result.quota, "team", Date.now())).toBe(held);
  });

  test.each(["25000.0000000000", "0", "-10.14", "invalid", "unavailable"])(
    "Team quota probe checks a missing workspace balance (%s) without granting consent",
    async balance => {
      savePool();
      const paths: string[] = [];
      globalThis.fetch = (async (input, init) => {
        const path = new URL(String(input)).pathname;
        paths.push(path);
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-pool-bearer");
        expect(new Headers(init?.headers).get("chatgpt-account-id")).toBe("fixture-pool-identity");
        if (path === "/backend-api/wham/usage") return Response.json({
          plan_type: "team",
          credits: { has_credits: true, unlimited: false, overage_limit_reached: false, balance: null },
          spend_control: { reached: false, individual_limit: null },
          rate_limit: { allowed: true, limit_reached: false, primary_window: {
            used_percent: 100, limit_window_seconds: 18000, reset_at: Math.floor(Date.now() / 1000) + 3600,
          } },
        });
        expect(init?.redirect).toBe("error");
        return balance === "unavailable" ? new Response(null, { status: 401 }) : Response.json({ balance });
      }) as typeof fetch;
      const result = await fetchFreshPoolAccountQuota(account.id, null);
      expect(paths).toEqual(["/backend-api/wham/usage", "/backend-api/accounts/fixture-pool-identity/remaining_balance"]);
      expect(result.needsReauth).toBe(false);
      expect(result.quota?.shortPercent).toBe(100);
      const positive = balance === "25000.0000000000";
      expect(result.quota?.credits?.balance).toBe(positive ? 25000 : balance === "0" ? 0 : undefined);
      expect(isCodexAccountHeldForCredits({}, account.id, result.quota, "team", Date.now())).toBe(true);
      expect(isCodexAccountHeldForCredits({ creditCodexAccountIds: [account.id] }, account.id, result.quota, "team", Date.now())).toBe(!positive);
      if (positive) {
        const dto = poolAccountDto({ ...config(), showCodexCredits: true }, account, result, true, false, 0, false);
        expect(dto.credits?.balance).toBe(balance);
      }
    },
  );

  test("the workspace balance cannot override a WHAM spending veto", async () => {
    savePool();
    globalThis.fetch = (async input => String(input).endsWith("/remaining_balance")
      ? Response.json({ balance: "25000" })
      : Response.json({
        plan_type: "team", credits: { has_credits: true, balance: null }, spend_control: { reached: true },
        rate_limit: { primary_window: {
          used_percent: 100, limit_window_seconds: 18000, reset_at: Math.floor(Date.now() / 1000) + 3600,
        } },
      })) as typeof fetch;
    const result = await fetchFreshPoolAccountQuota(account.id, null);
    expect(result.quota?.credits).toMatchObject({ balance: 25000, allowed: false });
    expect(isCodexAccountHeldForCredits({ creditCodexAccountIds: [account.id] }, account.id, result.quota, "team", Date.now())).toBe(true);
  });

  test("a workspace balance from a retired credential is not published", async () => {
    savePool();
    globalThis.fetch = (async input => {
      if (String(input).endsWith("/remaining_balance")) {
        savePool("fixture-replacement-identity");
        return Response.json({ balance: "25000" });
      }
      return Response.json({ plan_type: "team", credits: { has_credits: true, balance: null } });
    }) as typeof fetch;
    const result = await fetchFreshPoolAccountQuota(account.id, null);
    expect(result.freshQuota).toBeUndefined();
    expect(getAccountQuota(account.id)?.credits).toBeUndefined();
  });

  test("pool account DTO reports the Business group's remaining credits using the configured plan fallback", async () => {
    savePool();
    const ctx = { ...poolContext(), configuredPlan: "business" };
    const result = await commitPoolQuotaResponse(Response.json(groupCreditUsage), ctx);
    expect(result.quota?.credits?.balance).toBe(4875.5);
    const dto = poolAccountDto({ ...config(), showCodexCredits: true }, account, result, true, false, 0, false);
    expect(dto.credits).toEqual({ hasCredits: true, balance: "4875.5" });
  });

  test("credits-only response publishes without usage windows and DTO follows the switch", async () => {
    savePool();
    const ctx = poolContext();
    const result = await commitPoolQuotaResponse(Response.json({ credits: { balance: "7.125" } }), ctx);
    expect(result.quota?.credits).toEqual({ balance: 7.125, observedAt: expect.any(Number) });
    for (const window of ["weeklyPercent", "monthlyPercent", "shortPercent", "customWindows"]) {
      expect(result.quota).not.toHaveProperty(window);
    }
    expect(ctx.poolWriter).toBeDefined();
    const cfg = config();
    expect(poolAccountDto(cfg, account, result, true, false, 0, false).credits).toBeUndefined();
    cfg.showCodexCredits = true;
    expect(poolAccountDto(cfg, account, result, true, false, 0, false).credits).toEqual({ balance: "7.125" });
    await commitPoolQuotaResponse(Response.json({}), ctx);
    expect(codexCreditsFor(account.id, poolQuotaHistoryIdentity(account.id)!)).toEqual({ balance: "7.125" });
    await commitPoolQuotaResponse(Response.json({ credits: null }), ctx);
    expect(codexCreditsFor(account.id, poolQuotaHistoryIdentity(account.id)!)).toBeUndefined();
  });
  test("same pool id with a replaced identity hides previous credits and rejects a dead generation", async () => {
    savePool();
    const old = poolContext();
    await commitPoolQuotaResponse(Response.json({ credits: { balance: "5" } }), old);
    savePool("fixture-other-pool-identity");
    expect(poolQuotaHistoryIdentity(account.id)).not.toBe(old.poolWriter!.historyIdentity);
    const dto = poolAccountDto({ ...config(), showCodexCredits: true }, account,
      { quota: null, needsReauth: false }, true, false, 0, false);
    expect(dto.credits).toBeUndefined();
    await commitPoolQuotaResponse(Response.json({ credits: { balance: "9" } }), old);
    expect(codexCreditsFor(account.id, old.poolWriter!.historyIdentity)).toBeUndefined();
  });
  test("a superseded request and a request without a captured writer cannot publish or clear credits", async () => {
    savePool();
    const ctx = poolContext();
    await commitPoolQuotaResponse(Response.json({ credits: { balance: "5" } }), ctx);
    await commitPoolQuotaResponse(Response.json({ credits: null }), { ...ctx, mayPublish: () => false });
    await commitPoolQuotaResponse(Response.json({ credits: { balance: "99" } }), { ...ctx, poolWriter: undefined });
    expect(codexCreditsFor(account.id, ctx.poolWriter!.historyIdentity)).toEqual({ balance: "5" });
  });
  test("with the switch on, the listing bypasses a fresh quota cache once per identity", async () => {
    savePool();
    writeMain();
    const resetAt = Math.floor(Date.now() / 1000) + 3_600;
    const usage = { rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18_000, reset_at: resetAt },
      secondary_window: { used_percent: 20, limit_window_seconds: 604_800, reset_at: resetAt } } };
    // A restart keeps the disk-hydrated quota but loses the process-local credits.
    await commitPoolQuotaResponse(Response.json(usage), poolContext());
    resetCodexCreditsForTests();
    let poolReads = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      if (auth.includes("fixture-pool-bearer")) {
        poolReads += 1;
        return Response.json({ ...usage, credits: { balance: "62498.725" } });
      }
      return Response.json({});
    }) as typeof fetch;
    const cfg: OcxConfig = { ...config(), codexAccounts: [account] };
    expect((await listCodexAuthAccounts(cfg)).find(row => row.id === account.id)?.credits).toBeUndefined();
    expect(poolReads).toBe(0);
    cfg.showCodexCredits = true;
    expect((await listCodexAuthAccounts(cfg)).find(row => row.id === account.id)?.credits).toEqual({ balance: "62498.725" });
    expect(poolReads).toBe(1);
    await listCodexAuthAccounts(cfg);
    expect(poolReads).toBe(1);
  });
});

describe("pool WHAM short-window retirement", () => {
  const now = () => Math.floor(Date.now() / 1000);
  const short = () => ({ used_percent: 100, limit_window_seconds: 18_000, reset_at: now() + 3600 });
  const weekly = () => ({ used_percent: 0, limit_window_seconds: 604_800, reset_at: now() + 604_800 });
  const observe = (primary: unknown, secondary: unknown, extra = {}) => Response.json({
    plan_type: "pro", rate_limit: { allowed: true, primary_window: primary, secondary_window: secondary }, ...extra,
  });

  test("complete weekly-only probe retires the carried short tuple", async () => {
    savePool();
    const ctx = poolContext();
    await commitPoolQuotaResponse(observe(short(), weekly()), ctx);
    const result = await commitPoolQuotaResponse(observe(weekly(), null), ctx);
    expect(result.quota?.shortPercent).toBeUndefined();
    expect(result.quota?.shortResetAt).toBeUndefined();
    expect(result.quota?.weeklyPercent).toBe(0);
  });

  test("a Plus-style five-hour window remains present", async () => {
    savePool();
    const ctx = poolContext();
    const result = await commitPoolQuotaResponse(observe(short(), weekly(), { plan_type: "plus" }), ctx);
    expect(result.quota?.shortPercent).toBe(100);
    expect(result.quota?.shortResetAt).toBeDefined();
  });

  test("partial and invalid WHAM observations retain the carried tuple", async () => {
    savePool();
    const ctx = poolContext();
    await commitPoolQuotaResponse(observe(short(), weekly()), ctx);
    const partial = await commitPoolQuotaResponse(Response.json({ rate_limit: { primary_window: weekly() } }), ctx);
    expect(partial.quota?.shortPercent).toBe(100);
    const invalid = await commitPoolQuotaResponse(observe(weekly(), null, {
      additional_rate_limits: [{ rate_limit: { primary_window: { used_percent: 101 } } }],
    }), ctx);
    expect(invalid.quota?.shortPercent).toBe(100);
  });
  test("partial response headers do not retire a carried short window", async () => {
    savePool();
    await commitPoolQuotaResponse(observe(short(), weekly()), poolContext());
    applyAccountQuotaFromUpstreamHeaders(account.id, new Headers({ "x-codex-primary-used-percent": "12" }));
    expect(getAccountQuota(account.id)?.shortPercent).toBe(100);
  });

  test("monthly-only pool plans keep their monthly observation", async () => {
    savePool();
    const ctx = poolContext();
    await commitPoolQuotaResponse(observe(short(), weekly()), ctx);
    const monthly = { used_percent: 14, limit_window_seconds: 2_592_000, reset_at: now() + 2_592_000 };
    const result = await commitPoolQuotaResponse(observe(monthly, null, { plan_type: "go" }), ctx);
    expect(result.quota?.shortPercent).toBeUndefined();
    expect(result.quota?.monthlyPercent).toBe(14);
  });

  test("a probe without a live writer for this account retains the carried tuple", async () => {
    savePool();
    await commitPoolQuotaResponse(observe(short(), weekly()), poolContext());
    const missing = await commitPoolQuotaResponse(observe(weekly(), null), { ...poolContext(), poolWriter: undefined });
    expect(missing.quota?.shortPercent).toBe(100);
    const live = poolContext().poolWriter!;
    const stale = { ...live, historyIdentity: "00000000-0000-4000-8000-000000000000" };
    expect((await commitPoolQuotaResponse(observe(weekly(), null), { ...poolContext(), poolWriter: stale })).quota?.shortPercent).toBe(100);
    const other = { ...live, accountId: "other-pool" };
    expect((await commitPoolQuotaResponse(observe(weekly(), null), { ...poolContext(), poolWriter: other })).quota?.shortPercent).toBe(100);
    expect((await commitPoolQuotaResponse(observe(weekly(), null), poolContext())).quota?.shortPercent).toBeUndefined();
  });
  test("an explicit upstream denial never retires the carried tuple", async () => {
    savePool();
    const ctx = poolContext();
    await commitPoolQuotaResponse(observe(short(), weekly()), ctx);
    const denied = await commitPoolQuotaResponse(Response.json({ plan_type: "pro", rate_limit: {
      allowed: false, primary_window: weekly(), secondary_window: null, tertiary_window: null,
    } }), ctx);
    expect(denied.quota?.shortPercent).toBe(100);
  });

  test("pool policy evidence marks absence only for a valid, allowed, complete topology", () => {
    const evidence = (data: WhamUsageResponse) => poolWhamPolicyObservation(data, parseUsageQuota(data));
    const weeklyOnly = { rate_limit: { allowed: true, primary_window: weekly(), secondary_window: null } };
    expect(evidence(weeklyOnly)?.shortWindowAbsent).toBe(true);
    expect(evidence({ rate_limit: { ...weeklyOnly.rate_limit, allowed: false, tertiary_window: null } })?.shortWindowAbsent).toBeUndefined();
    expect(evidence({ rate_limit: { allowed: true, primary_window: short(), secondary_window: weekly() } })?.shortWindowAbsent).toBeUndefined();
    expect(evidence({ rate_limit: { primary_window: weekly() } })?.shortWindowAbsent).toBeUndefined();
    expect(evidence({ ...weeklyOnly, additional_rate_limits: [{ rate_limit: { primary_window: { used_percent: 101 } } }] })).toBeNull();
  });

  test("a malformed usage reading keeps the carried tuple and its reset", async () => {
    savePool();
    const ctx = poolContext();
    const first = await commitPoolQuotaResponse(observe(short(), weekly()), ctx);
    for (const used_percent of ["unreadable", true, {}]) {
      const result = await commitPoolQuotaResponse(observe(weekly(), null, {
        additional_rate_limits: [{ rate_limit: { primary_window: { used_percent, limit_window_seconds: 604_800 } } }],
      }), ctx);
      expect(result.quota?.shortPercent).toBe(100);
      expect(result.quota?.shortResetAt).toBe(first.quota?.shortResetAt);
    }
  });

  test("a writer captured before a credential rollover cannot retire the tuple", async () => {
    savePool();
    await commitPoolQuotaResponse(observe(short(), weekly()), poolContext());
    const before = poolContext().poolWriter!;
    savePool();
    const after = poolContext();
    expect(after.generation).not.toBe(before.credentialGeneration);
    const replay = await commitPoolQuotaResponse(observe(weekly(), null), { ...after, poolWriter: before });
    expect(replay.quota?.shortPercent).toBe(100);
  });
});
