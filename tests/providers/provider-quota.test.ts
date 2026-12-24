import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { bindStoredCodexPoolRoutingForTests } from "../helpers/codex-pool-routing";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as authApi from "../../src/codex/auth-api";
import { clearAccountNeedsReauth, markAccountNeedsReauth } from "../../src/codex/account-runtime-state";
import { captureMainAccountIdentityGeneration, clearMainAccountInfoCache } from "../../src/codex/main-account-cache";
import { clearAccountQuota, updateAccountQuota, type StoredAccountQuota } from "../../src/codex/quota";
import { clearCodexUpstreamHealth } from "../../src/codex/routing";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { saveCredential } from "../../src/oauth/store";
import {
  clearProviderQuotaCache,
  fetchProviderApiKeyQuotas,
  fetchProviderQuotaReports,
  isCanonicalAntigravityQuotaUrl,
  parseXaiCreditsResponse,
  QUOTA_RESPONSE_MAX_BYTES,
  readProviderQuotaJsonForTests,
  publishKeyReportForTests,
  setAntigravityAccountQuotaTransportForTests,
  setProviderQuotaBeforePublishForTests,
} from "../../src/providers/quota";
import { cacheKeyWithAggregationState } from "../../src/providers/quota/report-cache";
import { cachedApiKeyQuota, clearProviderApiKeyQuotaCache } from "../../src/providers/quota-key-accounts";
import type { OcxConfig } from "../../src/types";
import { clearComboTargetCooldowns, coolComboTarget, pickComboTarget, pickComboTargetWithWait } from "../../src/combos";
import { routedProviderConfig } from "../../src/router";
import { buildOpenAIChatPassthroughRequest } from "../../src/adapters/openai-chat";
import { PROXY_ENV_KEYS } from "../../src/lib/proxy-env";
import { repoPath } from "../helpers/repo-root";
const proxyKeys = PROXY_ENV_KEYS.flatMap(key => [key, key.toLowerCase()]);
const originalProxyEnv = Object.fromEntries(proxyKeys.map(key => [key, process.env[key]]));
const originalFetch = globalThis.fetch;
const previousOpencodexHome = process.env.OPENCODEX_HOME;
const previousCodexHome = process.env.CODEX_HOME;

let opencodexHome: string;
let codexHome: string;

function testConfig(): OcxConfig {
  return {
    defaultProvider: "openai",
    providers: {
      openai: {
        adapter: "openai-responses",
        authMode: "forward",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        codexAccountMode: "pool",
      },
      xai: {
        adapter: "openai-chat",
        authMode: "oauth",
        baseUrl: "https://api.x.ai/v1",
      },
      anthropic: {
        adapter: "anthropic",
        authMode: "oauth",
        baseUrl: "https://api.anthropic.com/v1",
      },
      cursor: {
        adapter: "cursor",
        authMode: "oauth",
        baseUrl: "https://api2.cursor.sh",
      },
      "google-antigravity": {
        adapter: "google",
        authMode: "oauth",
        baseUrl: "https://daily-cloudcode-pa.googleapis.com",
      },
      kimi: {
        adapter: "openai-chat",
        authMode: "oauth",
        baseUrl: "https://api.kimi.com/coding/v1",
      },
      disabled_xai: {
        adapter: "openai-chat",
        authMode: "oauth",
        baseUrl: "https://api.x.ai/v1",
        disabled: true,
      },
    },
  } as OcxConfig;
}

beforeEach(() => {
  for (const key of proxyKeys) delete process.env[key];
  opencodexHome = mkdtempSync(join(tmpdir(), "ocx-quota-"));
  codexHome = mkdtempSync(join(tmpdir(), "codex-quota-"));
  process.env.OPENCODEX_HOME = opencodexHome;
  bindStoredCodexPoolRoutingForTests();
  process.env.CODEX_HOME = codexHome;
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(join(codexHome, "auth.json"), JSON.stringify({
    tokens: { access_token: "chatgpt-main-access", account_id: "chatgpt-main-account" },
  }));
  clearAccountQuota();
  clearCodexUpstreamHealth();
  clearProviderQuotaCache();
  setProviderQuotaBeforePublishForTests(null);
});

afterEach(() => {
  setSystemTime();
  clearComboTargetCooldowns();
  for (const key of proxyKeys) {
    if (originalProxyEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalProxyEnv[key];
  }
  globalThis.fetch = originalFetch;
  clearAccountQuota();
  clearProviderQuotaCache();
  setProviderQuotaBeforePublishForTests(null);
  setAntigravityAccountQuotaTransportForTests(null);
  if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousOpencodexHome;
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  removeTreeWithRetry(opencodexHome);
  removeTreeWithRetry(codexHome);
});

describe("fetchProviderQuotaReports", () => {
  test("direct main omits unpublished usage but reports a published snapshot", async () => {
    const config = testConfig();
    config.providers = { openai: { ...config.providers.openai!, codexAccountMode: "direct" } };
    const info = { email: null, plan: "plus", quota: { weeklyPercent: 64 } };
    const snapshot = { info, mainIdentityGeneration: captureMainAccountIdentityGeneration() };
    const probe = spyOn(authApi, "fetchMainAccountInfoSnapshot")
      .mockImplementation(async () => snapshot);
    try {
      const published = await fetchProviderQuotaReports(config, true);
      expect(published.reports.find(row => row.provider === "openai")?.quota.weeklyPercent).toBe(64);
      probe.mockImplementation(async () => ({ ...snapshot, infoUnpublished: true as const }));
      const stale = await fetchProviderQuotaReports(config, true);
      expect(stale.reports.find(row => row.provider === "openai")).toBeUndefined();
      probe.mockImplementation(async () => snapshot);
      const refreshed = await fetchProviderQuotaReports(config, true);
      expect(refreshed.reports.find(row => row.provider === "openai")?.quota.weeklyPercent).toBe(64);
    } finally {
      probe.mockRestore();
    }
  });

  test("provider quota probes have no direct Response.json calls", () => {
    // Probes live in leaves now; the facade alone no longer holds one.
    for (const p of ["quota.ts", "quota/vendor-probes-key.ts", "quota/vendor-probes-oauth.ts", "quota/antigravity.ts"]) expect(readFileSync(repoPath(`src/providers/${p}`), "utf8")).not.toMatch(/\.\s*json\s*\(/);
  });

  test("quota JSON reading cancels a body that stalls before its first byte", async () => {
    let cancelCalls = 0;
    const response = new Response(new ReadableStream<Uint8Array>({
      cancel() { cancelCalls += 1; },
    }));

    expect(await readProviderQuotaJsonForTests(response, 10)).toBeNull();
    expect(cancelCalls).toBe(1);
  });

  test.each(["direct", "pool"] as const)("%s rejects Spark-only cached capacity and preserves mixed windows", async mode => {
    const config = testConfig();
    config.providers = { openai: { ...config.providers.openai!, codexAccountMode: mode } };
    globalThis.fetch = (async () => Response.json({
      plan_type: "plus", rate_limit: { primary_window: { used_percent: 11 } },
    })) as typeof fetch;
    clearMainAccountInfoCache();
    const main = await authApi.fetchMainAccountInfoSnapshot(true);
    const pool = await authApi.listCodexAuthAccountsSnapshot(config, true);
    const retired = [{ label: "GPT-5.3-Codex-Spark Weekly", percent: 100 }];
    let quota: StoredAccountQuota = { updatedAt: Date.now(), customWindows: retired };
    const directSpy = spyOn(authApi, "fetchMainAccountInfoSnapshot").mockImplementation(async () => ({
      ...main, info: { ...main.info, quota },
    }));
    const poolSpy = spyOn(authApi, "listCodexAuthAccountsSnapshot").mockImplementation(async () => ({
      ...pool, accounts: pool.accounts.map(account => ({ ...account, quota })),
    }));
    try {
      const empty = await fetchProviderQuotaReports(config, true);
      if (mode === "direct") expect(empty.reports).toEqual([]);
      else {
        expect(empty.reports[0]?.aggregation).toMatchObject({
          presentation: "coverage-only", includedAccounts: 0,
        });
        expect(empty.reports[0]?.aggregation?.currentAccount?.quota).toBeNull();
      }
      quota = { updatedAt: Date.now(), customWindows: retired, resetCredits: 2 };
      const creditsOnly = await fetchProviderQuotaReports(config, true);
      if (mode === "direct") expect(creditsOnly.reports).toEqual([]);
      else expect(creditsOnly.reports[0]?.aggregation).toMatchObject({
        presentation: "coverage-only", includedAccounts: 0,
      });
      quota = { updatedAt: Date.now(), customWindows: [...retired, { label: "Custom weekly", percent: 40 }] };
      const mixed = await fetchProviderQuotaReports(config, true);
      expect(mixed.reports[0]?.quota.customWindows).toEqual([
        { label: "Custom weekly", percent: 40 },
      ]);
      if (mode === "pool") expect(mixed.reports[0]?.aggregation?.includedAccounts).toBe(1);
    } finally {
      directSpy.mockRestore();
      poolSpy.mockRestore();
    }
  });

  test("Codex report exposes primary and weekly windows, and omits retired Spark", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      expect(String(input)).toBe("https://chatgpt.com/backend-api/wham/usage");
      return Response.json({
        plan_type: "plus",
        rate_limit: {
          primary_window: { used_percent: 11, reset_at: 1, limit_window_seconds: 5 * 60 * 60 },
          secondary_window: { used_percent: 22, reset_at: 2, limit_window_seconds: 7 * 24 * 60 * 60 },
        },
        additional_rate_limits: [{
          limit_name: "GPT-5.3-Codex-Spark",
          metered_feature: "codex_bengalfox",
          rate_limit: {
            primary_window: { used_percent: 33, reset_at: 3, limit_window_seconds: 7 * 24 * 60 * 60 },
          },
        }],
      });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports({
      defaultProvider: "openai",
      providers: {
        openai: {
          adapter: "openai-responses",
          authMode: "forward",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          codexAccountMode: "direct",
        },
      },
    } as OcxConfig, true);

    expect(result.reports[0]?.quota).toMatchObject({
      fiveHourPercent: 11,
      fiveHourResetAt: 1,
      weeklyPercent: 22,
      weeklyResetAt: 2,
    });
    // Retired additional limits must never become account capacity.
    expect(result.reports[0]?.quota?.customWindows).toBeUndefined();
  });

  test("Anthropic report exposes the canonical Fable window from direct and limits payloads", async () => {
    await saveCredential("anthropic", { access: "claude-access-secret", refresh: "claude-refresh-secret", expires: Date.now() + 3600_000 });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      expect(String(input)).toBe("https://api.anthropic.com/api/oauth/usage");
      return Response.json({
        five_hour: { utilization: 11, resets_at: "2026-07-05T12:00:00Z" },
        seven_day: { utilization: 22, resets_at: "2026-07-11T12:00:00Z" },
        seven_day_fable: null,
        limits: [
          { kind: "session", percent: 44, resets_at: "2026-07-13T12:00:00Z" },
          { kind: "weekly_all", percent: 55, resets_at: "2026-07-14T12:00:00Z" },
          {
            kind: "weekly_scoped",
            scope: { model: { display_name: "Claude Fable 5" } },
            percent: 33,
            resets_at: "2026-07-12T12:00:00Z",
          },
        ],
      });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports({
      defaultProvider: "anthropic",
      providers: { anthropic: { adapter: "anthropic", authMode: "oauth", baseUrl: "https://api.anthropic.com/v1" } },
    } as OcxConfig, true);

    expect(result.reports[0]?.quota).toMatchObject({
      fiveHourPercent: 44,
      weeklyPercent: 55,
      customWindows: [{ label: "Fable", percent: 33, resetAt: Date.parse("2026-07-12T12:00:00Z") }],
    });
    expect(result.reports[0]?.quota.customWindows).toHaveLength(1);
  });

  test("returns active provider quota rows without leaking credentials or raw upstream payloads", async () => {
    await saveCredential("xai", { access: "xai-access-secret", refresh: "xai-refresh-secret", expires: Date.now() + 3600_000 });
    await saveCredential("anthropic", { access: "claude-access-secret", refresh: "claude-refresh-secret", expires: Date.now() + 3600_000 });
    await saveCredential("cursor", { access: "cursor-access-secret", refresh: "cursor-refresh-secret", expires: Date.now() + 3600_000 });
    await saveCredential("google-antigravity", { access: "agy-access-secret", refresh: "agy-refresh-secret", expires: Date.now() + 3600_000, projectId: "agy-project-secret" });
    await saveCredential("kimi", { access: "kimi-access-secret", refresh: "kimi-refresh-secret", expires: Date.now() + 3600_000 });

    const seen: { url: string; authorization?: string; body?: string }[] = [];
    // Both Antigravity accounting requests use the pinned transport. Keep the
    // summary unavailable so this fixture still exercises the models fallback.
    setAntigravityAccountQuotaTransportForTests({
      resolveAddresses: async () => ({ hostname: "daily-cloudcode-pa.googleapis.com", addresses: [{ address: "142.250.0.1", family: 4 }], privateNetwork: false }),
      pinnedPost: async (url, _pinned, body, _signal, options) => {
        seen.push({ url, authorization: new Headers(options?.headers).get("authorization") ?? undefined, body });
        if (url === "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels") {
          return new Response(JSON.stringify({
            models: {
              "gemini-3.6-flash-medium": {
                displayName: "Gemini 3.6 Flash (Medium)",
                quotaInfo: { remainingFraction: 0.64, resetTime: "2026-07-05T14:00:00Z" },
              },
              "claude-sonnet-4.6": {
                displayName: "Claude Sonnet",
                quotaInfoByTier: {
                  sonnet: { remainingFraction: 0.21, resetTime: "2026-07-05T15:00:00Z" },
                },
              },
              autocomplete: {
                displayName: "Autocomplete",
                quotaInfo: { remainingFraction: 0.01, resetTime: "2026-07-05T16:00:00Z" },
              },
            },
            rawProject: "agy-project-secret",
            rawToken: "agy-access-secret",
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response("not found", { status: 404 });
      },
    });

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = init?.headers as Record<string, string> | undefined;
      seen.push({ url, authorization: headers?.Authorization, body: typeof init?.body === "string" ? init.body : undefined });
      if (url === "https://chatgpt.com/backend-api/wham/usage") {
        return new Response(JSON.stringify({
          email: "person@example.com",
          plan_type: "plus",
          rate_limit: {
            secondary_window: { used_percent: 34, reset_at: 1_789_000_000 },
            tertiary_window: { used_percent: 56, reset_at: 1_790_000_000 },
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url === "https://cli-chat-proxy.grok.com/v1/billing") {
        return new Response(JSON.stringify({
          config: {
            monthlyLimit: { val: 10_000 },
            used: { val: 2_500 },
            billingPeriodEnd: "2026-07-31T00:00:00Z",
            raw_secret_should_not_escape: "xai-access-secret",
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url === "https://api.anthropic.com/api/oauth/usage") {
        return new Response(JSON.stringify({
          five_hour: { utilization: 41.5, resets_at: "2026-07-05T12:00:00Z" },
          seven_day: { utilization: 72, resets_at: "2026-07-11T12:00:00Z" },
          seven_day_opus: { utilization: 88 },
          seven_day_sonnet: { utilization: 19 },
          access_token: "claude-access-secret",
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url === "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage") {
        return new Response(JSON.stringify({
          planUsage: {
            limit: 10000,
            remaining: 7000,
            includedSpend: 3000,
            autoPercentUsed: 12.5,
            apiPercentUsed: 58,
            totalPercentUsed: 30,
          },
          billingCycleEnd: "2026-08-01T00:00:00.000Z",
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url === "https://api.kimi.com/coding/v1/usages") {
        return new Response(JSON.stringify({
          user: { userId: "kimi-user-secret", businessId: "kimi-business-secret" },
          usage: { limit: "100", used: "15", remaining: "85", resetTime: "2026-07-24T12:20:50.442060Z" },
          limits: [{
            window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
            detail: { limit: "100", remaining: "100", resetTime: "2026-07-18T03:20:50.442060Z" },
          }],
          totalQuota: { limit: "100", remaining: "99" },
          subType: "TYPE_PURCHASE",
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(testConfig(), true);
    const byProvider = Object.fromEntries(result.reports.map(report => [report.provider, report]));

    expect(Object.keys(byProvider).sort()).toEqual(["anthropic", "cursor", "google-antigravity", "kimi", "openai", "xai"]);
    expect(byProvider.openai?.quota.weeklyPercent).toBe(34);
    expect(byProvider.xai?.quota.monthlyPercent).toBe(25);
    expect(byProvider.anthropic?.quota.weeklyPercent).toBe(72);
    // Claude's 5-hour window is reported in the canonical fields (like the Codex login rows),
    // so only the model-specific windows remain as custom entries.
    expect(byProvider.anthropic?.quota.fiveHourPercent).toBe(41.5);
    expect(byProvider.anthropic?.quota.fiveHourResetAt).toBe(Date.parse("2026-07-05T12:00:00Z"));
    expect(byProvider.anthropic?.quota.customWindows).toEqual([
      { label: "Opus", scope: "model", percent: 88 },
      { label: "Sonnet", scope: "model", percent: 19 },
    ]);
    expect(byProvider["google-antigravity"]?.quota.customWindows).toEqual([
      { label: "Gem", percent: 36, resetAt: Date.parse("2026-07-05T14:00:00Z") },
      { label: "Cla", percent: 79, resetAt: Date.parse("2026-07-05T15:00:00Z") },
      { label: "gemini-3.6-flash-medium", modelId: "gemini-3.6-flash-medium", percent: 36, resetAt: Date.parse("2026-07-05T14:00:00Z") },
      { label: "claude-sonnet-4.6 · sonnet", modelId: "claude-sonnet-4.6", percent: 79, resetAt: Date.parse("2026-07-05T15:00:00Z") },
      { label: "autocomplete", modelId: "autocomplete", percent: 99, resetAt: Date.parse("2026-07-05T16:00:00Z") },
    ]);
    expect(byProvider.cursor?.source).toBe("cursor:period-usage");
    expect(byProvider.cursor?.reverseEngineered).toBe(true);
    expect(byProvider.cursor?.quota.monthlyPercent).toBe(30);
    expect(byProvider.cursor?.quota.monthlyResetAt).toBe(Date.parse("2026-08-01T00:00:00.000Z"));
    expect(byProvider.cursor?.quota.customWindows).toEqual([
      { label: "First-party models", percent: 12.5, resetAt: Date.parse("2026-08-01T00:00:00.000Z") },
      { label: "API usage", percent: 58, resetAt: Date.parse("2026-08-01T00:00:00.000Z") },
    ]);
    expect(byProvider.kimi?.source).toBe("kimi:usages");
    expect(byProvider.kimi?.quota).toEqual({
      fiveHourPercent: 0,
      fiveHourResetAt: Date.parse("2026-07-18T03:20:50.442060Z"),
      weeklyPercent: 15,
      weeklyResetAt: Date.parse("2026-07-24T12:20:50.442060Z"),
      customWindows: [{ label: "Total subscription credits", percent: 1 }],
      updatedAt: expect.any(Number),
    });
    expect(byProvider.kimi?.quota.monthlyPercent).toBeUndefined();

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("access-secret");
    expect(serialized).not.toContain("refresh-secret");
    expect(serialized).not.toContain("person@example.com");
    expect(serialized).not.toContain("agy-project-secret");
    expect(serialized).not.toContain("kimi-user-secret");
    expect(serialized).not.toContain("kimi-business-secret");
    expect(serialized).not.toContain("TYPE_PURCHASE");
    expect(seen.find(row => row.url.includes("grok.com"))?.authorization).toBe("Bearer xai-access-secret");
    expect(seen.find(row => row.url.includes("anthropic.com"))?.authorization).toBe("Bearer claude-access-secret");
    expect(seen.find(row => row.url.includes("cloudcode-pa.googleapis.com"))?.authorization).toBe("Bearer agy-access-secret");
    expect(seen.find(row => row.url.includes("cloudcode-pa.googleapis.com"))?.body).toBe(JSON.stringify({ project: "agy-project-secret" }));
    expect(seen.find(row => row.url === "https://api.kimi.com/coding/v1/usages")?.authorization).toBe("Bearer kimi-access-secret");
  });

  function kimiOnlyConfig(baseUrl = "https://api.kimi.com/coding/v1"): OcxConfig {
    return {
      defaultProvider: "kimi",
      providers: { kimi: { adapter: "openai-chat", authMode: "oauth", baseUrl } },
    } as OcxConfig;
  }

  function a6apiOnlyConfig(baseUrl = "https://api.a6api.com/v1"): OcxConfig {
    return {
      defaultProvider: "a6api",
      providers: {
        a6api: { adapter: "openai-chat", authMode: "key", baseUrl, apiKey: "a6api-secret" },
      },
    } as OcxConfig;
  }

  test("A6API quota converts provider units to USD and exposes a displayable credit window", async () => {
    const seen: Array<{ url: string; authorization?: string; redirect?: RequestRedirect }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = init?.headers as Record<string, string> | undefined;
      seen.push({ url, authorization: headers?.Authorization, redirect: init?.redirect });
      if (url.endsWith("/dashboard/billing/subscription")) {
        return new Response(JSON.stringify({ data: { hard_limit_usd: "20" } }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: {
        total_granted: "20000000",
        total_used: "5000000",
        total_available: "15000000",
        expires_at: "2026-08-01T00:00:00Z",
      } }), { status: 200 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(a6apiOnlyConfig(), true);

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.source).toBe("a6api:billing");
    expect(result.reports[0]?.quota.customWindows).toEqual([{
      label: "API credits ($15.00 of $20.00 remaining)",
      percent: 25,
    }]);
    expect(result.reports[0]?.quota.creditsUsd).toEqual({
      used: 5,
      limit: 20,
      remaining: 15,
      percent: 25,
      expiresAt: Date.parse("2026-08-01T00:00:00Z"),
    });
    expect(seen.map(row => row.url).sort()).toEqual([
      "https://api.a6api.com/api/usage/token/",
      "https://api.a6api.com/dashboard/billing/subscription",
    ]);
    expect(seen.every(row => row.authorization === "Bearer a6api-secret")).toBe(true);
    expect(seen.every(row => row.redirect === "error")).toBe(true);
  });

  test("A6API unlimited keys remain visible even when all finite credit totals are zero", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => new Response(JSON.stringify(
      String(input).includes("subscription")
        ? { data: { hard_limit_usd: 100_000_000 } }
        : { data: {
          total_granted: 0,
          total_used: 0,
          total_available: 0,
          unlimited_quota: true,
          expires_at: "2027-01-01T00:00:00Z",
        } },
    ), { status: 200 })) as typeof fetch;

    const result = await fetchProviderQuotaReports(a6apiOnlyConfig(), true);

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.quota.creditsUsd).toEqual({
      used: 0,
      limit: 0,
      remaining: 0,
      percent: 0,
      unlimited: true,
      expiresAt: Date.parse("2027-01-01T00:00:00Z"),
    });
    expect(result.reports[0]?.quota.customWindows).toEqual([{
      label: "Unlimited API credits",
      percent: 0,
    }]);
  });

  test("A6API quota never sends API keys to a non-canonical base URL", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(a6apiOnlyConfig("https://attacker.example/v1"), true);

    expect(result.reports).toEqual([]);
    expect(seen).toEqual([]);
  });

  test("A6API quota drops incomplete or zero-limit billing payloads", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      return new Response(JSON.stringify(url.includes("subscription")
        ? { data: { hard_limit_usd: 0 } }
        : { data: { total_granted: 100, total_used: 20, total_available: 80 } }), { status: 200 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(a6apiOnlyConfig(), true);

    expect(result.reports).toEqual([]);
  });

  test.each([
    { total_used: -1, total_available: 101 },
    { total_used: 1, total_available: -1 },
    { total_used: 80, total_available: 80 },
    { total_used: 20, total_available: 70 },
  ])("A6API quota drops malformed usage totals", async usage => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      return new Response(JSON.stringify(url.includes("subscription")
        ? { data: { hard_limit_usd: 10 } }
        : { data: { total_granted: 100, ...usage } }), { status: 200 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(a6apiOnlyConfig(), true);

    expect(result.reports).toEqual([]);
  });

  test("A6API quota applies reconciliation tolerance relative to sub-unit grants", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => new Response(JSON.stringify(
      String(input).includes("subscription")
        ? { data: { hard_limit_usd: 10 } }
        : { data: { total_granted: 0.1, total_used: 0.05, total_available: 0.0500000005 } },
    ), { status: 200 })) as typeof fetch;

    const result = await fetchProviderQuotaReports(a6apiOnlyConfig(), true);

    expect(result.reports).toEqual([]);
  });

  test("A6API quota accepts equivalent canonical HTTPS URLs only", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response(JSON.stringify(String(input).includes("subscription")
        ? { data: { hard_limit_usd: 10 } }
        : { data: { total_granted: 100, total_used: 25, total_available: 75 } }), { status: 200 });
    }) as typeof fetch;

    const canonicalUrls = [
      "https://api.a6api.com",
      "https://api.a6api.com/v1",
      "https://API.A6API.COM:443/v1/",
    ];
    for (const baseUrl of canonicalUrls) {
      const result = await fetchProviderQuotaReports(a6apiOnlyConfig(baseUrl), true);
      expect(result.reports).toHaveLength(1);
    }
    const credentialedUrl = "https://user" + "@api.a6api.com/v1";
    const credentialed = await fetchProviderQuotaReports(a6apiOnlyConfig(credentialedUrl), true);

    expect(credentialed.reports).toEqual([]);
    expect(seen).toHaveLength(canonicalUrls.length * 2);
  });

  test("malformed API-key fields do not break unrelated quota reports", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => new Response(JSON.stringify(
      String(input).includes("subscription")
        ? { data: { hard_limit_usd: 10 } }
        : { data: { total_granted: 100, total_used: 25, total_available: 75 } },
    ), { status: 200 })) as typeof fetch;
    const config = a6apiOnlyConfig();
    config.providers.broken = {
      adapter: "openai-chat",
      authMode: "key",
      baseUrl: "https://example.com/v1",
      apiKey: 42,
    } as unknown as OcxConfig["providers"][string];

    const result = await fetchProviderQuotaReports(config, true);

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.provider).toBe("a6api");
  });

  test("A6API quota is detected by canonical base URL for custom provider names", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => new Response(JSON.stringify(
      String(input).includes("subscription")
        ? { data: { hard_limit_usd: 10 } }
        : { data: { total_granted: 100, total_used: 25, total_available: 75 } },
    ), { status: 200 })) as typeof fetch;
    const config = a6apiOnlyConfig();
    config.defaultProvider = "my-a6";
    config.providers = { "my-a6": config.providers.a6api! };

    const result = await fetchProviderQuotaReports(config, true);

    expect(result.reports[0]?.provider).toBe("my-a6");
    expect(result.reports[0]?.quota.customWindows?.[0]?.percent).toBe(25);
  });

  test("A6API quota cache follows the active API key", async () => {
    const authorizations: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string> | undefined;
      authorizations.push(headers?.Authorization ?? "");
      const secondAccount = headers?.Authorization === "Bearer second-account-key";
      return new Response(JSON.stringify(String(input).includes("subscription")
        ? { data: { hard_limit_usd: secondAccount ? 30 : 10 } }
        : { data: { total_granted: 100, total_used: 20, total_available: 80 } }), { status: 200 });
    }) as typeof fetch;
    const config = a6apiOnlyConfig();

    const first = await fetchProviderQuotaReports(config);
    config.providers.a6api!.apiKey = "second-account-key";
    const second = await fetchProviderQuotaReports(config);

    expect(first.reports[0]?.quota.customWindows?.[0]?.label).toContain("of $10.00 remaining");
    expect(second.reports[0]?.quota.customWindows?.[0]?.label).toContain("of $30.00 remaining");
    expect(authorizations).toContain("Bearer second-account-key");
  });

  test("A6API quota drops a last-good row after a terminal-invalid refresh", async () => {
    let malformed = false;
    globalThis.fetch = (async (input: RequestInfo | URL) => new Response(JSON.stringify(
      String(input).includes("subscription")
        ? { data: { hard_limit_usd: 10 } }
        : { data: malformed
          ? { total_granted: 100, total_used: 20, total_available: 70 }
          : { total_granted: 100, total_used: 20, total_available: 80 } },
    ), { status: 200 })) as typeof fetch;
    const config = a6apiOnlyConfig();

    const valid = await fetchProviderQuotaReports(config, true);
    malformed = true;
    const invalid = await fetchProviderQuotaReports(config, true);

    expect(valid.reports).toHaveLength(1);
    expect(invalid.reports).toEqual([]);
  });

  test("A6API quota preserves a last-good row after a transient server failure", async () => {
    let unavailable = false;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (unavailable) return new Response("unavailable", { status: 503 });
      return new Response(JSON.stringify(String(input).includes("subscription")
        ? { data: { hard_limit_usd: 10 } }
        : { data: { total_granted: 100, total_used: 20, total_available: 80 } }), { status: 200 });
    }) as typeof fetch;
    const config = a6apiOnlyConfig();

    const valid = await fetchProviderQuotaReports(config, true);
    unavailable = true;
    const transientFailure = await fetchProviderQuotaReports(config, true);

    expect(transientFailure.reports).toEqual(valid.reports);
  });

  test("A6API quota preserves a last-good row after an oversized successful response", async () => {
    let oversized = false;
    let cancelCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const subscription = String(input).includes("subscription");
      if (oversized && subscription) {
        return declaredOversizeQuotaResponse(() => { cancelCalls += 1; });
      }
      return Response.json(subscription
        ? { data: { hard_limit_usd: 10 } }
        : { data: { total_granted: 10_000_000, total_used: 2_000_000, total_available: 8_000_000 } });
    }) as typeof fetch;

    const valid = await fetchProviderQuotaReports(a6apiOnlyConfig(), true);
    oversized = true;
    const preserved = await fetchProviderQuotaReports(a6apiOnlyConfig(), true);

    expect(preserved.reports).toEqual(valid.reports);
    expect(cancelCalls).toBe(1);
  });

  test("A6API quota treats a throttled 429 refresh as transient and keeps the last-good row", async () => {
    let throttled = false;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (throttled) return new Response("rate limited", { status: 429 });
      return new Response(JSON.stringify(String(input).includes("subscription")
        ? { data: { hard_limit_usd: 10 } }
        : { data: { total_granted: 100, total_used: 20, total_available: 80 } }), { status: 200 });
    }) as typeof fetch;
    const config = a6apiOnlyConfig();

    const valid = await fetchProviderQuotaReports(config, true);
    throttled = true;
    const throttledRefresh = await fetchProviderQuotaReports(config, true);

    expect(throttledRefresh.reports).toEqual(valid.reports);
  });

  test("A6API quota treats a timed-out 408 refresh as transient and keeps the last-good row", async () => {
    let timedOut = false;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (timedOut) return new Response("request timeout", { status: 408 });
      return new Response(JSON.stringify(String(input).includes("subscription")
        ? { data: { hard_limit_usd: 10 } }
        : { data: { total_granted: 100, total_used: 20, total_available: 80 } }), { status: 200 });
    }) as typeof fetch;
    const config = a6apiOnlyConfig();

    const valid = await fetchProviderQuotaReports(config, true);
    const validUpdatedAt = valid.reports[0]?.quota.updatedAt;
    timedOut = true;
    const timedOutRefresh = await fetchProviderQuotaReports(config, true);

    expect(timedOutRefresh.reports).toEqual(valid.reports);
    expect(timedOutRefresh.reports[0]?.quota.updatedAt).toBe(validUpdatedAt);
  });

  test("A6API quota drops the last-good row after a credential 401 refresh", async () => {
    let rejected = false;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (rejected) return new Response("unauthorized", { status: 401 });
      return new Response(JSON.stringify(String(input).includes("subscription")
        ? { data: { hard_limit_usd: 10 } }
        : { data: { total_granted: 100, total_used: 20, total_available: 80 } }), { status: 200 });
    }) as typeof fetch;
    const config = a6apiOnlyConfig();

    const valid = await fetchProviderQuotaReports(config, true);
    rejected = true;
    const rejectedRefresh = await fetchProviderQuotaReports(config, true);

    expect(valid.reports).toHaveLength(1);
    expect(rejectedRefresh.reports).toEqual([]);
  });

  function keyQuotaConfig(name: string, baseUrl: string, apiKey = `${name}-secret`): OcxConfig {
    return {
      defaultProvider: name,
      providers: {
        [name]: { adapter: "openai-chat", authMode: "key", baseUrl, apiKey },
      },
    } as OcxConfig;
  }

  function quotaCombo(config: OcxConfig): OcxConfig {
    const provider = config.defaultProvider;
    return {
      ...config,
      providers: {
        ...config.providers,
        fallback: { adapter: "openai-chat", baseUrl: "https://fallback.example/v1", apiKey: "fallback-key" },
      },
      combos: { "quota-scope": { strategy: "failover", targets: [
        { provider, model: "primary-model" }, { provider: "fallback", model: "fallback-model" },
      ] } },
    };
  }

  test("routing quota scope keeps Synthetic search exhaustion out of model selection", async () => {
    globalThis.fetch = (async () => Response.json({
      data: { rollingFiveHourLimit: 20, weeklyTokenLimit: 30, search: { hourly: 100 } },
    })) as typeof fetch;
    const config = quotaCombo(keyQuotaConfig("synthetic", "https://api.synthetic.new/v2"));
    const reports = await fetchProviderQuotaReports(config, true);
    expect(reports.reports[0]?.quota.customWindows?.[0]?.percent).toBe(100);
    expect(pickComboTarget(config, "quota-scope")?.target.provider).toBe("synthetic");
  });

  test("routing quota scope keeps ZAI legacy MCP exhaustion out of model selection", async () => {
    globalThis.fetch = (async () => Response.json({
      success: true, data: { fiveHourPercent: 20, weeklyPercent: 30, monthlyMCPUsage: 100 },
    })) as typeof fetch;
    const config = quotaCombo(keyQuotaConfig("zai", "https://api.z.ai/api/coding/paas/v4"));
    const reports = await fetchProviderQuotaReports(config, true);
    expect(reports.reports[0]?.quota.monthlyPercent).toBe(100);
    expect(pickComboTarget(config, "quota-scope")?.target.provider).toBe("zai");
  });

  test("routing quota scope keeps a key-bound display-only report out of model selection", async () => {
    // MiniMax publishes its Token Plan windows through the display-only path. The provider
    // is single-key `key` auth, so ownership alone would resolve a routing binding; without
    // an inference projection the exhausted row must still not rank or veto the target.
    globalThis.fetch = (async () => Response.json({
      base_resp: { status_code: 0 }, model_remains: [{ model_name: "general", current_interval_remaining_percent: 0 }],
    })) as typeof fetch;
    const config = quotaCombo(keyQuotaConfig("minimax", "https://api.minimax.io/v1"));
    const reports = await fetchProviderQuotaReports(config, true);
    expect(reports.reports[0]?.quota.customWindows?.[0]?.percent).toBe(100);
    expect(pickComboTarget(config, "quota-scope")?.target.provider).toBe("minimax");
  });

  test("routing quota scope retains the OpenRouter single-key spending cap", async () => {
    globalThis.fetch = (async () => Response.json({ data: { limit: 20, limit_remaining: 0 } })) as typeof fetch;
    const config = quotaCombo(keyQuotaConfig("openrouter", "https://openrouter.ai/api/v1"));
    await fetchProviderQuotaReports(config, true);
    expect(pickComboTarget(config, "quota-scope")?.target.provider).toBe("fallback");
  });

  test("keyReport publishes routing evidence only for an explicit inference projection", () => {
    // The MiniMax case above rides the display-only `report()` path, so it would still pass if
    // `keyReport`'s projection were quietly defaulted back to the display quota. This drives the
    // credential-bound helper directly: the binding resolves for BOTH calls (same single-key
    // provider and probed credential), so the only variable left is the projection itself.
    const provider = keyQuotaConfig("openrouter", "https://openrouter.ai/api/v1").providers.openrouter!;
    const exhausted = { monthlyPercent: 100, updatedAt: Date.now() };

    const omitted = publishKeyReportForTests("openrouter", "openrouter:key-info", exhausted, provider, "openrouter-secret");
    expect(omitted.report?.quota.monthlyPercent).toBe(100);
    expect(omitted.routing).toBeUndefined();

    const projected = { monthlyPercent: 100, updatedAt: Date.now() };
    const explicit = publishKeyReportForTests(
      "openrouter", "openrouter:key-info", exhausted, provider, "openrouter-secret", projected,
    );
    expect(explicit.routing?.quota).toBe(projected);
    expect(typeof explicit.routing?.binding).toBe("string");
  });

  test("routing quota scope does not apply a probed key cap to an Authorization override", async () => {
    const probeAuth: Array<string | null> = [];
    globalThis.fetch = (async (_input, init) => {
      probeAuth.push(new Headers(init?.headers).get("authorization"));
      return Response.json({ data: { limit: 20, limit_remaining: 0 } });
    }) as typeof fetch;
    const config = quotaCombo(keyQuotaConfig("openrouter", "https://openrouter.ai/api/v1", "spent-A"));
    config.providers.openrouter!.headers = { Authorization: "Bearer live-B" };
    await fetchProviderQuotaReports(config, true);
    const request = buildOpenAIChatPassthroughRequest(routedProviderConfig("openrouter", config.providers.openrouter!), {
      messages: [{ role: "user", content: "synthetic" }],
    }, "primary-model", false);
    expect(probeAuth).toEqual(["Bearer spent-A"]);
    expect(new Headers(request.headers).get("authorization")).toBe("Bearer live-B");
    expect(pickComboTarget(config, "quota-scope")?.target.provider).toBe("openrouter");

    delete config.providers.openrouter!.headers;
    await fetchProviderQuotaReports(config, true);
    expect(pickComboTarget(config, "quota-scope")?.target.provider).toBe("fallback");
  });

  test("routing quota scope rechecks an Authorization override added after publication", async () => {
    globalThis.fetch = (async () => Response.json({ data: { limit: 20, limit_remaining: 0 } })) as typeof fetch;
    const config = quotaCombo(keyQuotaConfig("openrouter", "https://openrouter.ai/api/v1", "spent-A"));
    await fetchProviderQuotaReports(config, true);
    expect(pickComboTarget(config, "quota-scope")?.target.provider).toBe("fallback");
    config.providers.openrouter!.headers = { aUtHoRiZaTiOn: "Bearer live-B" };
    expect(pickComboTarget(config, "quota-scope")?.target.provider).toBe("openrouter");
    delete config.providers.openrouter!.headers;
    expect(pickComboTarget(config, "quota-scope")?.target.provider).toBe("fallback");
  });

  test("routing quota scope does not apply a probed key cap to an Anthropic x-api-key override", async () => {
    const probeAuth: Array<string | null> = [];
    globalThis.fetch = (async (_input, init) => {
      probeAuth.push(new Headers(init?.headers).get("authorization"));
      return Response.json({ usage: { limit: "100", used: "100" } });
    }) as typeof fetch;
    const config = quotaCombo(keyQuotaConfig("kimi-code", "https://api.kimi.com/coding/v1", "spent-A"));
    config.providers["kimi-code"]!.adapter = "anthropic";
    config.providers["kimi-code"]!.headers = { "x-api-key": "live-B" };
    await fetchProviderQuotaReports(config, true);
    expect(probeAuth).toEqual(["Bearer spent-A"]);
    expect(pickComboTarget(config, "quota-scope")?.target.provider).toBe("kimi-code");
    delete config.providers["kimi-code"]!.headers;
    await fetchProviderQuotaReports(config, true);
    expect(pickComboTarget(config, "quota-scope")?.target.provider).toBe("fallback");
  });

  test.each(["key", "omitted", "custom-key"])("routing quota scope follows effective Kimi authentication: %s", async mode => {
    globalThis.fetch = (async () => Response.json({ usage: { limit: "100", used: "100" } })) as typeof fetch;
    const name = mode === "custom-key" ? "kimi-code" : "kimi";
    const config = quotaCombo(keyQuotaConfig(name, "https://api.kimi.com/coding/v1", "spent-A"));
    if (mode === "omitted") delete config.providers[name]!.authMode;
    expect(routedProviderConfig(name, config.providers[name]!).authMode).toBe(mode === "custom-key" ? "key" : "oauth");
    const report = await fetchProviderQuotaReports(config, true);
    expect(report.reports[0]?.quota.weeklyPercent).toBe(100);
    expect(pickComboTarget(config, "quota-scope")?.target.provider).toBe(mode === "custom-key" ? "fallback" : "kimi");
  });

  test("routing quota scope keeps an exhausted Gemini group from vetoing an Antigravity Claude target", async () => {
    await saveCredential("google-antigravity", {
      access: "synthetic-agy-access", refresh: "synthetic-agy-refresh",
      expires: Date.now() + 3600_000, projectId: "synthetic-project",
    });
    const resetTime = new Date(Date.now() + 3600_000).toISOString();
    setAntigravityAccountQuotaTransportForTests({
      resolveAddresses: async () => ({ hostname: "daily-cloudcode-pa.googleapis.com", addresses: [{ address: "142.250.0.1", family: 4 }], privateNetwork: false }),
      pinnedPost: async url => {
        expect(url.endsWith("retrieveUserQuotaSummary")).toBe(true);
        return Response.json({ groups: [
          { displayName: "Gemini Models", buckets: [{ window: "5h", remainingFraction: 0, resetTime }] },
          { displayName: "Claude and GPT models", buckets: [{ window: "5h", remainingFraction: 1, resetTime }] },
        ] });
      },
    });
    const config = quotaCombo({ defaultProvider: "google-antigravity", providers: {
      "google-antigravity": { adapter: "google", authMode: "oauth", baseUrl: "https://daily-cloudcode-pa.googleapis.com" },
    } } as OcxConfig);
    config.combos!["quota-scope"]!.targets[0]!.model = "claude-sonnet-4.6";
    const report = await fetchProviderQuotaReports(config, true);
    expect(report.reports[0]?.quota.customWindows).toEqual([
      { label: "Gem", percent: 100, resetAt: Date.parse(resetTime) },
      { label: "Cla", percent: 0, resetAt: Date.parse(resetTime) },
    ]);
    expect(pickComboTarget(config, "quota-scope")?.target).toMatchObject({ provider: "google-antigravity", model: "claude-sonnet-4.6" });
  });

  test("routing quota scope keeps an active Anthropic account report out of whole-provider selection", async () => {
    await saveCredential("anthropic", {
      access: "synthetic-claude-access", refresh: "synthetic-claude-refresh", expires: Date.now() + 3600_000,
    });
    globalThis.fetch = (async input => {
      expect(String(input)).toBe("https://api.anthropic.com/api/oauth/usage");
      return Response.json({ five_hour: { utilization: 100, resets_at: new Date(Date.now() + 3600_000).toISOString() } });
    }) as typeof fetch;
    const config = quotaCombo({ defaultProvider: "anthropic", providers: {
      anthropic: { adapter: "anthropic", authMode: "oauth", baseUrl: "https://api.anthropic.com/v1" },
    } } as OcxConfig);
    const report = await fetchProviderQuotaReports(config, true);
    expect(report.reports[0]?.quota.fiveHourPercent).toBe(100);
    // Account selection and its exhaustion rules still decide whether this route can dispatch.
    expect(pickComboTarget(config, "quota-scope")?.target.provider).toBe("anthropic");
    config.providers.fallback!.disabled = true;
    const now = Date.now();
    const waits: number[] = [];
    coolComboTarget("quota-scope", config.combos!["quota-scope"]!.targets[0]!, { now, cooldownMs: 1_000 });
    const afterWait = await pickComboTargetWithWait(config, "quota-scope", {
      now, waitForCooldownMs: 1_000, sleep: async ms => { waits.push(ms); },
    });
    expect(waits).toEqual([1_000]);
    expect(afterWait?.target.provider).toBe("anthropic");
  });

  test("routing quota scope retains a verified cap through a transient refresh failure", async () => {
    let transient = false;
    globalThis.fetch = (async () => transient
      ? new Response("unavailable", { status: 503 })
      : Response.json({ data: { limit: 20, limit_remaining: 0 } })) as typeof fetch;
    const config = quotaCombo(keyQuotaConfig("openrouter", "https://openrouter.ai/api/v1"));
    await fetchProviderQuotaReports(config, true);
    expect(pickComboTarget(config, "quota-scope")?.target.provider).toBe("fallback");
    transient = true;
    await fetchProviderQuotaReports(config, true);
    expect(pickComboTarget(config, "quota-scope")?.target.provider).toBe("fallback");
  });

  test("routing quota scope stops vetoing the provider when a second key is added", async () => {
    globalThis.fetch = (async () => Response.json({ data: { limit: 20, limit_remaining: 0 } })) as typeof fetch;
    const config = quotaCombo(keyQuotaConfig("openrouter", "https://openrouter.ai/api/v1"));
    await fetchProviderQuotaReports(config, true);
    expect(pickComboTarget(config, "quota-scope")?.target.provider).toBe("fallback");
    config.providers.openrouter!.apiKeyPool = [
      { id: "old", key: "openrouter-secret" }, { id: "new", key: "second-key" },
    ];
    expect(pickComboTarget(config, "quota-scope")?.target.provider).toBe("openrouter");
  });

  test("routing quota scope rejects a cached cap after the active key changes", async () => {
    globalThis.fetch = (async () => Response.json({ data: { limit: 20, limit_remaining: 0 } })) as typeof fetch;
    const config = quotaCombo(keyQuotaConfig("openrouter", "https://openrouter.ai/api/v1"));
    await fetchProviderQuotaReports(config, true);
    config.providers.openrouter!.apiKey = "replacement-key";
    expect(pickComboTarget(config, "quota-scope")?.target.provider).toBe("openrouter");
  });

  test("routing quota scope rejects a cached cap after an env key resolves differently", async () => {
    const previous = process.env.OCX_TEST_ROUTING_QUOTA_KEY;
    try {
      process.env.OCX_TEST_ROUTING_QUOTA_KEY = "first-key";
      globalThis.fetch = (async () => Response.json({ data: { limit: 20, limit_remaining: 0 } })) as typeof fetch;
      const config = quotaCombo(keyQuotaConfig("openrouter", "https://openrouter.ai/api/v1", "$OCX_TEST_ROUTING_QUOTA_KEY"));
      await fetchProviderQuotaReports(config, true);
      process.env.OCX_TEST_ROUTING_QUOTA_KEY = "replacement-key";
      expect(pickComboTarget(config, "quota-scope")?.target.provider).toBe("openrouter");
    } finally {
      if (previous === undefined) delete process.env.OCX_TEST_ROUTING_QUOTA_KEY;
      else process.env.OCX_TEST_ROUTING_QUOTA_KEY = previous;
    }
  });

  test("OpenRouter quota renders a credit window against the per-key cap", async () => {
    const seen: Array<{ url: string; authorization?: string; redirect?: RequestRedirect }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = init?.headers as Record<string, string> | undefined;
      seen.push({ url, authorization: headers?.Authorization, redirect: init?.redirect });
      return new Response(JSON.stringify({
        data: { label: "openrouter", usage: 5, limit: 20, limit_remaining: 15, is_free_tier: false },
      }), { status: 200 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(keyQuotaConfig("openrouter", "https://openrouter.ai/api/v1"), true);

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.source).toBe("openrouter:key-info");
    expect(result.reports[0]?.quota.customWindows).toEqual([{
      label: "API credits ($15.00 of $20.00 remaining)",
      percent: 25,
    }]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://openrouter.ai/api/v1/key");
    expect(seen[0]?.authorization).toBe("Bearer openrouter-secret");
    expect(seen[0]?.redirect).toBe("error");
  });

  test("OpenRouter quota never sends the key to a non-canonical base URL", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(
      keyQuotaConfig("openrouter", "https://attacker.example/api/v1"),
      true,
    );

    expect(result.reports).toEqual([]);
    expect(seen).toEqual([]);
  });

  test("OpenRouter quota drops a key with no spending cap (terminal, not transient)", async () => {
    // A successful no-cap response is a DELIBERATE cap removal — the old
    // capped row must be suppressed, not preserved as a last-good transient.
    let capped = true;
    globalThis.fetch = (async () => new Response(JSON.stringify(
      capped
        ? { data: { usage: 5, limit: 20, limit_remaining: 15 } }
        : { data: { usage: 3, is_free_tier: false } },
    ), { status: 200 })) as typeof fetch;
    const config = keyQuotaConfig("openrouter", "https://openrouter.ai/api/v1");

    const valid = await fetchProviderQuotaReports(config, true);
    capped = false;
    const uncapped = await fetchProviderQuotaReports(config, true);

    expect(valid.reports).toHaveLength(1);
    expect(uncapped.reports).toEqual([]);
  });

  test("OpenRouter quota prefers limit_remaining over accumulated usage for reset keys", async () => {
    // A reset key can report large accumulated `usage` while most of the
    // current cap remains; utilization must come from limit_remaining.
    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: { usage: 90, limit: 20, limit_remaining: 18 },
    }), { status: 200 })) as typeof fetch;

    const result = await fetchProviderQuotaReports(keyQuotaConfig("openrouter", "https://openrouter.ai/api/v1"), true);

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.quota.customWindows?.[0]).toEqual({
      label: "API credits ($18.00 of $20.00 remaining)",
      percent: 10,
    });
  });

  test("OpenRouter quota reports zero consumption for a capped key with usage 0", async () => {
    // A valid capped response with `usage: 0` and no limit_remaining must
    // still render: 0% consumed, full cap remaining.
    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: { usage: 0, limit: 20 },
    }), { status: 200 })) as typeof fetch;

    const result = await fetchProviderQuotaReports(keyQuotaConfig("openrouter", "https://openrouter.ai/api/v1"), true);

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.quota.customWindows?.[0]).toEqual({
      label: "API credits ($20.00 of $20.00 remaining)",
      percent: 0,
    });
  });

  test("OpenRouter quota treats a terminal 401 as invalid (drops last-good)", async () => {
    let rejected = false;
    globalThis.fetch = (async () => {
      if (rejected) return new Response("unauthorized", { status: 401 });
      return new Response(JSON.stringify({
        data: { usage: 5, limit: 20, limit_remaining: 15 },
      }), { status: 200 });
    }) as typeof fetch;
    const config = keyQuotaConfig("openrouter", "https://openrouter.ai/api/v1");

    const valid = await fetchProviderQuotaReports(config, true);
    rejected = true;
    const invalid = await fetchProviderQuotaReports(config, true);

    expect(valid.reports).toHaveLength(1);
    expect(invalid.reports).toEqual([]);
  });

  test("OpenRouter quota keeps the last-good row on a transient 429", async () => {
    let throttled = false;
    globalThis.fetch = (async () => {
      if (throttled) return new Response("rate limited", { status: 429 });
      return new Response(JSON.stringify({
        data: { usage: 5, limit: 20, limit_remaining: 15 },
      }), { status: 200 });
    }) as typeof fetch;
    const config = keyQuotaConfig("openrouter", "https://openrouter.ai/api/v1");

    const valid = await fetchProviderQuotaReports(config, true);
    throttled = true;
    const throttledRefresh = await fetchProviderQuotaReports(config, true);

    expect(throttledRefresh.reports).toEqual(valid.reports);
  });

  test("DeepSeek quota renders a balance-only window from balance_infos", async () => {
    const seen: Array<{ url: string; authorization?: string; redirect?: RequestRedirect }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = init?.headers as Record<string, string> | undefined;
      seen.push({ url, authorization: headers?.Authorization, redirect: init?.redirect });
      return new Response(JSON.stringify({
        is_available: true,
        // The real payload nests balances per currency inside balance_infos.
        balance_infos: [{ currency: "CNY", total_balance: "6", granted_balance: "4", topped_up_balance: "2" }],
      }), { status: 200 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(keyQuotaConfig("deepseek", "https://api.deepseek.com"), true);

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.source).toBe("deepseek:balance");
    expect(result.reports[0]?.quota.customWindows).toEqual([{
      label: "API balance (¥6.00 total, ¥4.00 granted)",
      percent: 0,
    }]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://api.deepseek.com/user/balance");
    expect(seen[0]?.authorization).toBe("Bearer deepseek-secret");
    expect(seen[0]?.redirect).toBe("error");
  });

  test("DeepSeek quota never sends the key to a non-canonical base URL", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(
      keyQuotaConfig("deepseek", "https://attacker.example"),
      true,
    );

    expect(result.reports).toEqual([]);
    expect(seen).toEqual([]);
  });

  test("DeepSeek quota accepts the canonical /v1 base URL and probes the root endpoint", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response(JSON.stringify({
        is_available: true,
        balance_infos: [{ currency: "CNY", total_balance: "6" }],
      }), { status: 200 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(keyQuotaConfig("deepseek", "https://api.deepseek.com/v1"), true);

    expect(result.reports).toHaveLength(1);
    expect(seen[0]).toBe("https://api.deepseek.com/user/balance");
  });

  test("DeepSeek quota drops a payload with no balance_infos rows", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      is_available: true,
      total_balance: "50",
      granted_balance: "0",
    }), { status: 200 })) as typeof fetch;

    const result = await fetchProviderQuotaReports(keyQuotaConfig("deepseek", "https://api.deepseek.com"), true);

    expect(result.reports).toEqual([]);
  });

  test("DeepSeek quota treats a terminal 401 as invalid (drops last-good)", async () => {
    let rejected = false;
    globalThis.fetch = (async () => {
      if (rejected) return new Response("unauthorized", { status: 401 });
      return new Response(JSON.stringify({
        is_available: true,
        balance_infos: [{ currency: "CNY", total_balance: "6", granted_balance: "4" }],
      }), { status: 200 });
    }) as typeof fetch;
    const config = keyQuotaConfig("deepseek", "https://api.deepseek.com");

    const valid = await fetchProviderQuotaReports(config, true);
    rejected = true;
    const invalid = await fetchProviderQuotaReports(config, true);

    expect(valid.reports).toHaveLength(1);
    expect(invalid.reports).toEqual([]);
  });

  test("ClinePass quota maps five-hour/weekly/monthly utilization windows", async () => {
    const seen: Array<{ url: string; authorization?: string; redirect?: RequestRedirect }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = init?.headers as Record<string, string> | undefined;
      seen.push({ url, authorization: headers?.Authorization, redirect: init?.redirect });
      return new Response(JSON.stringify({
        success: true,
        data: { limits: [
          { type: "five_hour", percentUsed: 40.5 },
          { type: "weekly", percentUsed: 52, resetsAt: "2026-08-09T00:00:00Z" },
          { type: "monthly", percentUsed: 12.3 },
        ] },
      }), { status: 200 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(keyQuotaConfig("cline-pass", "https://api.cline.bot/api/v1"), true);

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.source).toBe("cline:plan-usage-limits");
    expect(result.reports[0]?.quota).toMatchObject({
      fiveHourPercent: 40.5,
      weeklyPercent: 52,
      monthlyPercent: 12.3,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://api.cline.bot/api/v1/users/me/plan/usage-limits");
    expect(seen[0]?.authorization).toBe("Bearer cline-pass-secret");
    expect(seen[0]?.redirect).toBe("error");
  });

  test("ClinePass quota treats a 404 (no active plan) as a no-report, not terminal", async () => {
    globalThis.fetch = (async () => new Response("no plan", { status: 404 })) as typeof fetch;
    const config = keyQuotaConfig("cline-pass", "https://api.cline.bot/api/v1");

    const result = await fetchProviderQuotaReports(config, true);

    expect(result.reports).toEqual([]);
  });

  test("ClinePass quota never sends the key to a non-canonical base URL", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(
      keyQuotaConfig("cline-pass", "https://attacker.example/api/v1"),
      true,
    );

    expect(result.reports).toEqual([]);
    expect(seen).toEqual([]);
  });

  test("Z.AI quota sends the key as a Bearer token and maps plan windows", async () => {
    const seen: Array<{ url: string; authorization?: string; redirect?: RequestRedirect }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = init?.headers as Record<string, string> | undefined;
      seen.push({ url, authorization: headers?.Authorization, redirect: init?.redirect });
      return new Response(JSON.stringify({
        success: true,
        data: {
          limits: [
            { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 40.5, currentValue: 405, usage: 1000, nextResetTime: 1789000000000 },
            { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 52, nextResetTime: 1789600000000 },
            { type: "TIME_LIMIT", percentage: 12.3, nextResetTime: 1789000000000 },
          ],
        },
      }), { status: 200 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(keyQuotaConfig("zai", "https://api.z.ai"), true);

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.source).toBe("zai:quota-limit");
    expect(result.reports[0]?.quota).toMatchObject({
      fiveHourPercent: 40.5,
      fiveHourResetAt: 1789000000000,
      weeklyPercent: 52,
      weeklyResetAt: 1789600000000,
    });
    // The TIME_LIMIT row is the MCP call allowance, not a model-token window, so it
    // must not surface as monthly model quota (issue #1168).
    expect(result.reports[0]?.quota.monthlyPercent).toBeUndefined();
    expect(result.reports[0]?.quota.monthlyResetAt).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://api.z.ai/api/monitor/usage/quota/limit");
    expect(seen[0]?.authorization).toBe("Bearer zai-secret");
    expect(seen[0]?.redirect).toBe("error");
  });

  test.each([
    ["https://api.z.ai/api/anthropic", "anthropic"],
    ["https://api.z.ai/api/v1", "openai-responses"],
    ["https://API.Z.AI/api/anthropic/", "anthropic"],
    ["https://api.z.ai/api/v1/", "openai-responses"],
  ] as const)("Z.AI quota uses the international monitor for %s (%s)", async (baseUrl, adapter) => {
    const seen: Array<{ url: string; authorization: string | null; redirect?: RequestRedirect }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization"), redirect: init?.redirect });
      return Response.json({ success: true, data: { limits: [
        { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 25 },
      ] } });
    }) as typeof fetch;
    const config = keyQuotaConfig("zai", baseUrl);
    config.providers.zai!.adapter = adapter;

    const result = await fetchProviderQuotaReports(config, true);

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.source).toBe("zai:quota-limit");
    expect(result.reports[0]?.quota.fiveHourPercent).toBe(25);
    expect(seen).toEqual([{
      url: "https://api.z.ai/api/monitor/usage/quota/limit",
      authorization: "Bearer zai-secret",
      redirect: "error",
    }]);
  });

  test.each([
    "https://api.z.ai.example/api/anthropic",
    "http://api.z.ai/api/anthropic",
    "https://api.z.ai:8443/api/v1",
    "https://api.z.ai/api/anthropic?region=cn",
    "https://api.z.ai/api/v1#fragment",
    "https://api.z.ai/api/anthropic/v1/messages",
    "https://api.z.ai/api/v1/responses",
    "https://api.z.ai/api/paas/v4",
    "https://open.bigmodel.cn/api/anthropic",
  ])("Z.AI quota does not probe unsupported base %s", async baseUrl => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    expect((await fetchProviderQuotaReports(keyQuotaConfig("zai", baseUrl), true)).reports).toEqual([]);
    expect(calls).toBe(0);
  });

  test.each(["username", "password"] as const)("Z.AI quota rejects URL %s before probing", async field => {
    // Construct dummy userinfo instead of embedding an email-shaped fixture in source.
    // Keep this distinct from host/path rejection: the monitor host would otherwise match.
    const url = new URL("https://api.z.ai/api/anthropic");
    url[field] = "fixture";
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    expect((await fetchProviderQuotaReports(keyQuotaConfig("zai", url.href), true)).reports).toEqual([]);
    expect(calls).toBe(0);
  });

  test("Z.AI quota probes the BigModel region from the provider's own host", async () => {
    const seen: Array<{ url: string; authorization?: string; redirect?: RequestRedirect }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = init?.headers as Record<string, string> | undefined;
      seen.push({ url, authorization: headers?.Authorization, redirect: init?.redirect });
      // Weekly row omits `percentage`: the fallback derives it from currentValue/usage.
      return new Response(JSON.stringify({
        success: true,
        data: {
          limits: [
            { type: "CREDIT_LIMIT", unit: 3, number: 5, percentage: 20, currentValue: 200, usage: 1000, nextResetTime: 1789000000000 },
            { type: "TOKENS_LIMIT", unit: 6, number: 1, currentValue: 156, usage: 300, nextResetTime: 1789600000000 },
            { type: "TIME_LIMIT", percentage: 7.5, nextResetTime: 1789000000000 },
          ],
        },
      }), { status: 200 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(
      keyQuotaConfig("zhipu-bigmodel-coding", "https://open.bigmodel.cn/api/coding/paas/v4", "zai-secret"),
      true,
    );

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.source).toBe("zai:quota-limit");
    expect(result.reports[0]?.quota).toMatchObject({
      fiveHourPercent: 20,
      weeklyPercent: 52,
    });
    expect(result.reports[0]?.quota.monthlyPercent).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://open.bigmodel.cn/api/monitor/usage/quota/limit");
    // BigModel takes the raw key; a Bearer prefix is rejected upstream (issue #1168).
    expect(seen[0]?.authorization).toBe("zai-secret");
    expect(seen[0]?.redirect).toBe("error");
  });

  test("Z.AI quota falls back to legacy field-name payloads", async () => {
    const seen: Array<{ url: string; authorization?: string }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = init?.headers as Record<string, string> | undefined;
      seen.push({ url, authorization: headers?.Authorization });
      return new Response(JSON.stringify({
        success: true,
        data: { fiveHourPercent: 40.5, weeklyPercent: 52, monthlyMCPUsage: 12.3 },
      }), { status: 200 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(keyQuotaConfig("zai", "https://api.z.ai/api/coding/paas/v4"), true);

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.source).toBe("zai:quota-limit");
    expect(result.reports[0]?.quota).toMatchObject({
      fiveHourPercent: 40.5,
      weeklyPercent: 52,
      monthlyPercent: 12.3,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://api.z.ai/api/monitor/usage/quota/limit");
  });

  test("Z.AI quota probes the BigModel Responses endpoint at /api/v1", async () => {
    const seen: Array<{ url: string; authorization?: string }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = init?.headers as Record<string, string> | undefined;
      seen.push({ url, authorization: headers?.Authorization });
      return new Response(JSON.stringify({
        success: true,
        data: {
          limits: [
            { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 30, currentValue: 300, usage: 1000, nextResetTime: 1789000000000 },
            { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 60, nextResetTime: 1789600000000 },
            { type: "TIME_LIMIT", percentage: 9.5, nextResetTime: 1789000000000 },
          ],
        },
      }), { status: 200 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(
      keyQuotaConfig("zhipu-bigmodel-coding", "https://open.bigmodel.cn/api/v1", "zai-secret"),
      true,
    );

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.source).toBe("zai:quota-limit");
    expect(result.reports[0]?.quota).toMatchObject({
      fiveHourPercent: 30,
      weeklyPercent: 60,
    });
    expect(result.reports[0]?.quota.monthlyPercent).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://open.bigmodel.cn/api/monitor/usage/quota/limit");
    expect(seen[0]?.authorization).toBe("zai-secret");
  });

  test("Z.AI quota treats an unsuccessful payload as a no-report", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      code: 1001, success: false, msg: "Authentication parameter not received",
    }), { status: 200 })) as typeof fetch;

    const result = await fetchProviderQuotaReports(keyQuotaConfig("zai", "https://api.z.ai/api/coding/paas/v4"), true);

    expect(result.reports).toEqual([]);
  });

  test("Z.AI quota never sends the token to a non-canonical base URL", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(
      keyQuotaConfig("zai", "https://attacker.example/api/coding/paas/v4"),
      true,
    );

    expect(result.reports).toEqual([]);
    expect(seen).toEqual([]);
  });

  test("Z.AI quota never probes the BigModel pay-as-you-go endpoint", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(
      keyQuotaConfig("zhipu-bigmodel-coding", "https://open.bigmodel.cn/api/paas/v4"),
      true,
    );

    expect(result.reports).toEqual([]);
    expect(seen).toEqual([]);
  });

  test("Z.AI quota reports nothing when only unmatched token rows and an MCP row remain", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      success: true,
      data: {
        limits: [
          { type: "TOKENS_LIMIT", unit: 3, number: 2, percentage: 40, nextResetTime: 1789000000000 },
          { type: "TOKENS_LIMIT", unit: 6, number: 2, percentage: 52, nextResetTime: 1789600000000 },
          { type: "TIME_LIMIT", percentage: 12.3, nextResetTime: 1789000000000 },
        ],
      },
    }), { status: 200 })) as typeof fetch;

    const result = await fetchProviderQuotaReports(keyQuotaConfig("zai", "https://api.z.ai/api/coding/paas/v4"), true);

    // Neither token row matches a known window length and the TIME_LIMIT row is the MCP
    // allowance, so there is no model-quota evidence at all. Reporting no quota is the
    // honest outcome; previously the MCP row alone produced a monthly model bar.
    expect(result.reports).toEqual([]);
  });

  test("Z.AI quota does not fall back to legacy fields when limits is present but empty", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      success: true,
      data: { limits: [], fiveHourPercent: 40.5, weeklyPercent: 52, monthlyMCPUsage: 12.3 },
    }), { status: 200 })) as typeof fetch;

    const result = await fetchProviderQuotaReports(keyQuotaConfig("zai", "https://api.z.ai/api/coding/paas/v4"), true);

    expect(result.reports).toEqual([]);
  });

  test("Z.AI quota ignores the monthly MCP TIME_LIMIT row in a real v2 response", async () => {
    // Sanitized live response captured from the /api/monitor/usage/quota/limit probe
    // (level=max, v2 protocol): the TIME_LIMIT row is the 30-day MCP tool budget
    // (search-prime / web-reader / zread), independent of the token windows.
    const v2Response = {
      limits: [
        { type: "TIME_LIMIT", unit: 5, number: 1, usage: 4000, currentValue: 0, remaining: 4000, percentage: 0, nextResetTime: 1788073095998,
          usageDetails: [{ modelCode: "search-prime", usage: 0 }, { modelCode: "web-reader", usage: 0 }, { modelCode: "zread", usage: 0 }] },
        { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 100, nextResetTime: 1787056863927 },
        { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 20, nextResetTime: 1787641095989 },
      ],
      level: "max",
    };
    globalThis.fetch = (async () => new Response(JSON.stringify({ success: true, data: v2Response }), { status: 200 })) as typeof fetch;

    const result = await fetchProviderQuotaReports(keyQuotaConfig("zai", "https://api.z.ai/api/coding/paas/v4"), true);

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.quota).toMatchObject({
      fiveHourPercent: 100,
      fiveHourResetAt: 1787056863927,
      weeklyPercent: 20,
      weeklyResetAt: 1787641095989,
    });
    // The MCP allowance is untouched here (percentage 0) while the five-hour model
    // window is fully consumed. Reporting the MCP row as monthly model quota is what
    // issue #1168 removes: headroomOf() takes the MAX across windows, so an exhausted
    // MCP budget would otherwise be read as exhausted model capacity.
    expect(result.reports[0]?.quota.monthlyPercent).toBeUndefined();
    expect(result.reports[0]?.quota.monthlyResetAt).toBeUndefined();
  });

  test("a later MCP-only refresh clears the cached Z.AI model windows", async () => {
    // Sequential forced refreshes. The first returns real token windows, so a last-good row
    // exists; the second is a SUCCESSFUL response that authoritatively reports no model
    // windows. Treating that as a transient failure would preserve the stale token windows
    // for up to 30 minutes, so the dashboard and quota-aware routing would keep acting on a
    // report the provider has already superseded.
    let call = 0;
    globalThis.fetch = (async () => {
      call += 1;
      const limits = call === 1
        ? [
          { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 40, nextResetTime: 1789000000000 },
          { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 52, nextResetTime: 1789600000000 },
        ]
        : [
          { type: "TIME_LIMIT", unit: 5, number: 1, usage: 100, currentValue: 20, remaining: 80, percentage: 20, nextResetTime: 1788921262994 },
        ];
      return new Response(JSON.stringify({ success: true, data: { limits, level: "lite" } }), { status: 200 });
    }) as typeof fetch;

    const cfg = keyQuotaConfig("zhipu-bigmodel-coding", "https://open.bigmodel.cn/api/coding/paas/v4", "zai-secret");

    const first = await fetchProviderQuotaReports(cfg, true);
    expect(first.reports).toHaveLength(1);
    expect(first.reports[0]?.quota).toMatchObject({ fiveHourPercent: 40, weeklyPercent: 52 });

    const second = await fetchProviderQuotaReports(cfg, true);
    expect(second.reports).toEqual([]);
  });

  test("Z.AI quota reports no model window when the payload carries only an MCP TIME_LIMIT row", async () => {
    // A BigModel V1 Lite plan whose MCP allowance is fully spent but whose model tokens
    // are untouched. Before issue #1168 this produced monthlyPercent: 100, and because
    // headroomOf() in src/oauth/account-quota-rank.ts takes the MAX across every window,
    // the account ranked as having ZERO model headroom — a healthy account demoted, or
    // skipped, over a spent web-search budget.
    globalThis.fetch = (async () => new Response(JSON.stringify({
      success: true,
      data: {
        limits: [
          { type: "TIME_LIMIT", unit: 5, number: 1, usage: 100, currentValue: 100, remaining: 0, percentage: 100, nextResetTime: 1788921262994,
            usageDetails: [{ modelCode: "search-prime", usage: 60 }, { modelCode: "web-reader", usage: 40 }, { modelCode: "zread", usage: 0 }] },
        ],
        level: "lite",
      },
    }), { status: 200 })) as typeof fetch;

    const result = await fetchProviderQuotaReports(
      keyQuotaConfig("zhipu-bigmodel-coding", "https://open.bigmodel.cn/api/coding/paas/v4", "zai-secret"),
      true,
    );

    expect(result.reports).toEqual([]);
  });

  test("Z.AI quota omits absent windows rather than reporting them as zero", async () => {
    // Real V1 Lite shape from issue #1168: one five-hour token window plus the MCP row.
    // Weekly and monthly must be ABSENT, not 0 — a synthesized 0 would draw a
    // full-capacity weekly bar for a plan that never reported one.
    globalThis.fetch = (async () => new Response(JSON.stringify({
      code: 200,
      msg: "操作成功",
      success: true,
      data: {
        limits: [
          { type: "TIME_LIMIT", unit: 5, number: 1, usage: 100, currentValue: 0, remaining: 100, percentage: 0, nextResetTime: 1788921262994,
            usageDetails: [{ modelCode: "search-prime", usage: 0 }, { modelCode: "web-reader", usage: 0 }, { modelCode: "zread", usage: 0 }] },
          { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 1, nextResetTime: 1786626122911 },
        ],
        level: "lite",
      },
    }), { status: 200 })) as typeof fetch;

    const result = await fetchProviderQuotaReports(
      keyQuotaConfig("zhipu-bigmodel-coding", "https://open.bigmodel.cn/api/coding/paas/v4", "zai-secret"),
      true,
    );

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.quota).toMatchObject({ fiveHourPercent: 1, fiveHourResetAt: 1786626122911 });
    expect(result.reports[0]?.quota.weeklyPercent).toBeUndefined();
    expect(result.reports[0]?.quota.weeklyResetAt).toBeUndefined();
    expect(result.reports[0]?.quota.monthlyPercent).toBeUndefined();
    expect(result.reports[0]?.quota.monthlyResetAt).toBeUndefined();
  });

  test("Z.AI quota renders a real new-protocol response without the monthly MCP row", async () => {
    // Sanitized live response (level=pro, newer protocol): CREDIT_LIMIT rows only,
    // no TIME_LIMIT row — the monthly MCP bar must not render.
    const newProtocolResponse = {
      limits: [
        { type: "CREDIT_LIMIT", unit: 3, number: 5, usage: 12000, currentValue: 0, remaining: 12000, percentage: 0 },
        { type: "CREDIT_LIMIT", unit: 6, number: 1, usage: 60000, currentValue: 0, remaining: 60000, percentage: 0, nextResetTime: 1787649214999 },
      ],
      level: "pro",
    };
    globalThis.fetch = (async () => new Response(JSON.stringify({ success: true, data: newProtocolResponse }), { status: 200 })) as typeof fetch;

    const result = await fetchProviderQuotaReports(keyQuotaConfig("zai", "https://api.z.ai/api/coding/paas/v4"), true);

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.quota).toMatchObject({
      fiveHourPercent: 0,
      weeklyPercent: 0,
    });
    expect(result.reports[0]?.quota.monthlyPercent).toBeUndefined();
  });

  test("MiniMax quota never sends the key to a non-canonical base URL", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(
      keyQuotaConfig("minimax", "https://attacker.example/v1"),
      true,
    );

    expect(result.reports).toEqual([]);
    expect(seen).toEqual([]);
  });

  test("Moonshot quota renders a balance-only window from the account balance", async () => {
    const seen: Array<{ url: string; authorization?: string; redirect?: RequestRedirect }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = init?.headers as Record<string, string> | undefined;
      seen.push({ url, authorization: headers?.Authorization, redirect: init?.redirect });
      return new Response(JSON.stringify({
        data: { available_balance: 8, voucher_balance: 2, cash_balance: 6 },
      }), { status: 200 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(keyQuotaConfig("moonshot", "https://api.moonshot.ai/v1"), true);

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.source).toBe("moonshot:balance");
    // Balance-only: no fabricated utilization percentage.
    expect(result.reports[0]?.quota.customWindows?.[0]).toMatchObject({
      label: "Balance ($8.00 USD available, $2.00 voucher)",
      percent: 0,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://api.moonshot.ai/v1/users/me/balance");
    expect(seen[0]?.authorization).toBe("Bearer moonshot-secret");
    expect(seen[0]?.redirect).toBe("error");
  });

  test("Moonshot quota probes the CN host for a China-region base URL", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response(JSON.stringify({
        data: { available_balance: 5, voucher_balance: 0, cash_balance: 5 },
      }), { status: 200 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(keyQuotaConfig("moonshot", "https://api.moonshot.cn/v1"), true);

    expect(result.reports).toHaveLength(1);
    expect(seen[0]).toBe("https://api.moonshot.cn/v1/users/me/balance");
    // China platform balance is CNY, not USD — do not mislabel ¥ amounts with $.
    expect(result.reports[0]?.quota.customWindows?.[0]).toMatchObject({
      label: "Balance (¥5.00 CNY available, ¥0.00 voucher)",
      percent: 0,
    });
  });

  test("Moonshot quota never sends the key to a non-canonical base URL", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(
      keyQuotaConfig("moonshot", "https://attacker.example/v1"),
      true,
    );

    expect(result.reports).toEqual([]);
    expect(seen).toEqual([]);
  });

  test("Venice quota renders a DIEM epoch allocation window when present", async () => {
    const seen: Array<{ url: string; authorization?: string; redirect?: RequestRedirect }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = init?.headers as Record<string, string> | undefined;
      seen.push({ url, authorization: headers?.Authorization, redirect: init?.redirect });
      return new Response(JSON.stringify({
        data: { balance: 250, diem_epoch_used: 30, diem_epoch_allocated: 100 },
      }), { status: 200 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(keyQuotaConfig("venice", "https://api.venice.ai/api/v1"), true);

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.source).toBe("venice:billing-balance");
    expect(result.reports[0]?.quota.customWindows?.[0]?.label).toContain("DIEM balance (250.00)");
    expect(result.reports[0]?.quota.customWindows?.[0]?.percent).toBe(30);
    expect(seen[0]?.url).toBe("https://api.venice.ai/api/v1/billing/balance");
    expect(seen[0]?.authorization).toBe("Bearer venice-secret");
  });

  test("Venice quota supports custom aliases and rate_limits USD/DIEM balances", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      seen.push(url);
      if (url.endsWith("/billing/balance")) {
        return new Response(JSON.stringify({ error: "admin key required" }), { status: 403 });
      }
      return new Response(JSON.stringify({
        data: { balances: { USD: 25, DIEM: 90.5 } },
      }), { status: 200 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(keyQuotaConfig("venice-custom", "https://api.venice.ai/api/v1"), true);

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.provider).toBe("venice-custom");
    expect(result.reports[0]?.source).toBe("venice:rate-limits");
    expect(result.reports[0]?.quota.customWindows).toEqual([
      { label: "DIEM balance (90.50)", percent: 0 },
      { label: "USD balance ($25.00)", percent: 0 },
    ]);
    expect(seen).toEqual([
      "https://api.venice.ai/api/v1/billing/balance",
      "https://api.venice.ai/api/v1/api_keys/rate_limits",
    ]);
  });

  test("Synthetic quota maps rolling 5-hour and weekly token lanes", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: { rollingFiveHourLimit: 40.5, weeklyTokenLimit: 52, search: { hourly: 12 } },
    }), { status: 200 })) as typeof fetch;

    const result = await fetchProviderQuotaReports(keyQuotaConfig("synthetic", "https://api.synthetic.new/v2"), true);

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.source).toBe("synthetic:quotas");
    expect(result.reports[0]?.quota).toMatchObject({
      fiveHourPercent: 40.5,
      weeklyPercent: 52,
    });
    expect(result.reports[0]?.quota.customWindows?.[0]).toMatchObject({ label: "Search hourly", percent: 12 });
  });

  test("Synthetic quota accepts the preset /openai/v1 base URL", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response(JSON.stringify({
        data: { rollingFiveHourLimit: 10, weeklyTokenLimit: 20 },
      }), { status: 200 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(keyQuotaConfig("synthetic", "https://api.synthetic.new/openai/v1"), true);

    expect(result.reports).toHaveLength(1);
    expect(seen[0]).toBe("https://api.synthetic.new/v2/quotas");
  });

  test("Synthetic quota accepts a custom provider alias with the canonical base URL", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response(JSON.stringify({
        data: { rollingFiveHourLimit: 10, weeklyTokenLimit: 20 },
      }), { status: 200 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(
      keyQuotaConfig("synthetic-go-1", "https://api.synthetic.new/openai/v1"),
      true,
    );

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.source).toBe("synthetic:quotas");
    expect(seen[0]).toBe("https://api.synthetic.new/v2/quotas");
  });

  test("Synthetic quota discards a report when the alias credential changes mid-probe", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    globalThis.fetch = (async () => {
      await gate;
      return Response.json({ data: { rollingFiveHourLimit: 10, weeklyTokenLimit: 20 } });
    }) as typeof fetch;

    const config = keyQuotaConfig("synthetic-go-1", "https://api.synthetic.new/openai/v1", "synthetic-key-a");
    const pending = fetchProviderQuotaReports(config, true);
    config.providers["synthetic-go-1"]!.apiKey = "synthetic-key-b";
    release!();

    const result = await pending;
    expect(result.reports).toHaveLength(0);
  });

  test("per-key Synthetic quota keeps Search usage out of cached key ranking", async () => {
    clearProviderApiKeyQuotaCache();
    globalThis.fetch = (async () => Response.json({
      data: { rollingFiveHourLimit: 20, weeklyTokenLimit: 30, search: { hourly: 100 } },
    })) as typeof fetch;

    const config = keyQuotaConfig("synthetic-go-1", "https://api.synthetic.new/openai/v1", "synthetic-key-a");
    const rows = await fetchProviderApiKeyQuotas(config, "synthetic-go-1", true);
    expect(rows[0]?.quota.customWindows?.[0]?.percent).toBe(100);

    const selectionQuota = cachedApiKeyQuota(
      "synthetic-go-1",
      config.providers["synthetic-go-1"]!,
      rows[0]!.keyId,
      "synthetic-key-a",
    );
    expect(selectionQuota?.fiveHourPercent).toBe(20);
    expect(selectionQuota?.weeklyPercent).toBe(30);
    expect(selectionQuota?.customWindows).toBeUndefined();
  });

  test("per-key Synthetic alias keeps Search out of ranking with a static auth header", async () => {
    clearProviderApiKeyQuotaCache();
    globalThis.fetch = (async () => Response.json({
      data: { rollingFiveHourLimit: 20, weeklyTokenLimit: 30, search: { hourly: 100 } },
    })) as typeof fetch;

    const config = keyQuotaConfig("synthetic-go-1", "https://api.synthetic.new/openai/v1", "synthetic-key-static");
    config.providers["synthetic-go-1"]!.headers = { Authorization: "Bearer static-key" };
    const rows = await fetchProviderApiKeyQuotas(config, "synthetic-go-1", true);
    expect(rows[0]?.quota.customWindows?.[0]?.percent).toBe(100);

    const selectionQuota = cachedApiKeyQuota(
      "synthetic-go-1",
      config.providers["synthetic-go-1"]!,
      rows[0]!.keyId,
      "synthetic-key-static",
    );
    expect(selectionQuota?.fiveHourPercent).toBe(20);
    expect(selectionQuota?.weeklyPercent).toBe(30);
    expect(selectionQuota?.customWindows).toBeUndefined();
  });

  test("Synthetic quota never sends the key to a non-canonical base URL", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(
      keyQuotaConfig("synthetic", "https://attacker.example/v2"),
      true,
    );

    expect(result.reports).toEqual([]);
    expect(seen).toEqual([]);
  });

  test("DeepInfra quota renders a billing-cycle spend window when a limit is set", async () => {
    const seen: Array<{ url: string; authorization?: string; redirect?: RequestRedirect }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = init?.headers as Record<string, string> | undefined;
      seen.push({ url, authorization: headers?.Authorization, redirect: init?.redirect });
      return new Response(JSON.stringify({
        stripe_balance: -10, spending_limit: 50, total_amount_due: 5,
      }), { status: 200 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(keyQuotaConfig("deepinfra", "https://api.deepinfra.com/v1/openai"), true);

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.source).toBe("deepinfra:billing-checklist");
    expect(result.reports[0]?.quota.customWindows?.[0]?.label).toContain("$5.00 of $50.00");
    expect(seen[0]?.url).toContain("/payment/checklist");
    expect(seen[0]?.authorization).toBe("Bearer deepinfra-secret");
  });

  test("DeepInfra quota never sends the key to a non-canonical base URL", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(
      keyQuotaConfig("deepinfra", "https://attacker.example/v1/openai"),
      true,
    );

    expect(result.reports).toEqual([]);
    expect(seen).toEqual([]);
  });

  test("DeepInfra quota accepts the root base URL and probes the payment checklist", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response(JSON.stringify({ stripe_balance: -10, spending_limit: 50, total_amount_due: 5 }), { status: 200 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(keyQuotaConfig("deepinfra", "https://api.deepinfra.com"), true);

    expect(result.reports).toHaveLength(1);
    expect(seen[0]).toBe("https://api.deepinfra.com/payment/checklist?compute_owed=true");
  });

  test("Neuralwatt quota renders subscription kWh + prepaid credits windows", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: {
        subscription: { kwh_used: 5, kwh_included: 20, current_period_end: "2026-08-31T00:00:00Z" },
        balance: { total_credits_usd: 10, credits_remaining_usd: 7 },
      },
    }), { status: 200 })) as typeof fetch;

    const result = await fetchProviderQuotaReports(keyQuotaConfig("neuralwatt", "https://api.neuralwatt.com/v1"), true);

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.source).toBe("neuralwatt:quota");
    expect(result.reports[0]?.quota.fiveHourPercent).toBe(25);
    // Utilization is CONSUMED credits: (10 − 7) / 10 = 30%, not the 70% remaining.
    expect(result.reports[0]?.quota.customWindows?.[0]).toMatchObject({ label: "Prepaid credits", percent: 30 });
  });

  test("Neuralwatt quota never sends the key to a non-canonical base URL", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(
      keyQuotaConfig("neuralwatt", "https://attacker.example/v1"),
      true,
    );

    expect(result.reports).toEqual([]);
    expect(seen).toEqual([]);
  });

  test("Kimi quota never sends OAuth credentials to a non-canonical base URL", async () => {
    await saveCredential("kimi", { access: "kimi-access-secret", refresh: "kimi-refresh-secret", expires: Date.now() + 3600_000 });
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(kimiOnlyConfig("https://attacker.example/coding/v1"), true);

    expect(result.reports).toEqual([]);
    expect(seen).toEqual([]);
  });

  test("Kimi quota refreshes an expired OAuth token before calling usages", async () => {
    await saveCredential("kimi", { access: "expired-kimi-access", refresh: "kimi-refresh-secret", expires: Date.now() - 1 });
    const seen: Array<{ url: string; authorization?: string }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = init?.headers as Record<string, string> | undefined;
      seen.push({ url, authorization: headers?.Authorization });
      if (url === "https://auth.kimi.com/api/oauth/token") {
        return new Response(JSON.stringify({
          access_token: "fresh-kimi-access",
          refresh_token: "fresh-kimi-refresh",
          expires_in: 3600,
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url === "https://api.kimi.com/coding/v1/usages") {
        return new Response(JSON.stringify({ usage: { limit: "100", remaining: "75" } }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(kimiOnlyConfig(), true);

    expect(result.reports[0]?.quota.weeklyPercent).toBe(25);
    expect(seen.find(row => row.url.endsWith("/coding/v1/usages"))?.authorization).toBe("Bearer fresh-kimi-access");
  });

  test("Kimi quota skips usages when OAuth refresh fails", async () => {
    await saveCredential("kimi", { access: "expired-kimi-access", refresh: "kimi-refresh-secret", expires: Date.now() - 1 });
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response("refresh rejected", { status: 500 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(kimiOnlyConfig(), true);

    expect(result.reports).toEqual([]);
    expect(seen).toContain("https://auth.kimi.com/api/oauth/token");
    expect(seen).not.toContain("https://api.kimi.com/coding/v1/usages");
  });

  test("Kimi quota ignores malformed and zero-limit payloads", async () => {
    await saveCredential("kimi", { access: "kimi-access-secret", refresh: "kimi-refresh-secret", expires: Date.now() + 3600_000 });
    globalThis.fetch = (async () => new Response(JSON.stringify({
      usage: { limit: "0", used: "1" },
      limits: [{ window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: "nope", remaining: "1" } }],
      totalQuota: { remaining: "99" },
    }), { status: 200 })) as typeof fetch;

    const result = await fetchProviderQuotaReports(kimiOnlyConfig(), true);

    expect(result.reports).toEqual([]);
  });

  test("Kimi quota recognizes a 5h label when window metadata is absent", async () => {
    await saveCredential("kimi", { access: "kimi-access-secret", refresh: "kimi-refresh-secret", expires: Date.now() + 3600_000 });
    globalThis.fetch = (async () => new Response(JSON.stringify({
      limits: [{ name: "5h quota", detail: { limit: "200", used: "50", resetAt: "2026-07-18T08:00:00Z" } }],
    }), { status: 200 })) as typeof fetch;

    const result = await fetchProviderQuotaReports(kimiOnlyConfig(), true);

    expect(result.reports[0]?.quota.fiveHourPercent).toBe(25);
    expect(result.reports[0]?.quota.fiveHourResetAt).toBe(Date.parse("2026-07-18T08:00:00Z"));
  });

  test("Kimi quota unwraps a data envelope and maps weekly from limits when usage is absent", async () => {
    await saveCredential("kimi", { access: "kimi-access-secret", refresh: "kimi-refresh-secret", expires: Date.now() + 3600_000 });
    globalThis.fetch = (async () => new Response(JSON.stringify({
      data: {
        limits: [
          {
            window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
            detail: { limit: "100", remaining: "80", resetTime: "2026-07-18T08:00:00Z" },
          },
          {
            name: "Weekly limit",
            window: { duration: 7, timeUnit: "TIME_UNIT_DAY" },
            detail: { limit: "200", used: "50", resetTime: "2026-07-24T12:00:00Z" },
          },
        ],
        totalQuota: { limit: "100", remaining: "90" },
      },
    }), { status: 200 })) as typeof fetch;

    const result = await fetchProviderQuotaReports(kimiOnlyConfig(), true);

    expect(result.reports[0]?.source).toBe("kimi:usages");
    expect(result.reports[0]?.quota.fiveHourPercent).toBe(20);
    expect(result.reports[0]?.quota.weeklyPercent).toBe(25);
    expect(result.reports[0]?.quota.weeklyResetAt).toBe(Date.parse("2026-07-24T12:00:00Z"));
    expect(result.reports[0]?.quota.customWindows).toEqual([{ label: "Total subscription credits", percent: 10 }]);
  });

  test("Kimi Code API-key providers on the canonical host receive usages probes", async () => {
    const seen: Array<{ url: string; authorization?: string }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string> | undefined;
      seen.push({ url: String(input), authorization: headers?.Authorization });
      return new Response(JSON.stringify({ usage: { limit: "100", used: "40" } }), { status: 200 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports({
      defaultProvider: "kimi-code",
      providers: {
        "kimi-code": {
          adapter: "openai-chat",
          authMode: "key",
          baseUrl: "https://api.kimi.com/coding/v1",
          apiKey: "sk-kimi-quota-secret",
        },
      },
    } as OcxConfig, true);

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.provider).toBe("kimi-code");
    expect(result.reports[0]?.source).toBe("kimi:usages");
    expect(result.reports[0]?.quota.weeklyPercent).toBe(40);
    expect(seen).toEqual([{
      url: "https://api.kimi.com/coding/v1/usages",
      authorization: "Bearer sk-kimi-quota-secret",
    }]);
  });

  test("Kimi key providers never send credentials to a non-canonical base URL", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports({
      defaultProvider: "kimi-code",
      providers: {
        "kimi-code": {
          adapter: "openai-chat",
          authMode: "key",
          baseUrl: "https://attacker.example/coding/v1",
          apiKey: "sk-kimi-quota-secret",
        },
      },
    } as OcxConfig, true);

    expect(result.reports).toEqual([]);
    expect(seen).toEqual([]);
  });

  test("an unresolved active env key never falls back to the pool (wrong-account meter)", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response(JSON.stringify({ usage: { limit: "100", used: "40" } }), { status: 200 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports({
      defaultProvider: "kimi-code",
      providers: {
        "kimi-code": {
          adapter: "openai-chat",
          authMode: "key",
          baseUrl: "https://api.kimi.com/coding/v1",
          apiKey: "${OCX_TEST_MISSING_KIMI_KEY}",
          apiKeyPool: [{ key: "sk-pool-other-account" }],
        },
      },
    } as OcxConfig, true);

    // No probe at all: attributing the pool key's quota to the active slot would lie.
    expect(result.reports).toEqual([]);
    expect(seen).toEqual([]);
  });

  test("forward/local auth modes on the canonical Kimi host are not probed", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response(JSON.stringify({ usage: { limit: "100", used: "40" } }), { status: 200 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports({
      defaultProvider: "kimi-fwd",
      providers: {
        "kimi-fwd": {
          adapter: "openai-chat",
          authMode: "forward",
          baseUrl: "https://api.kimi.com/coding/v1",
        },
      },
    } as OcxConfig, true);

    expect(result.reports).toEqual([]);
    expect(seen).toEqual([]);
  });

  test("a null outer usage placeholder still unwraps the data envelope", async () => {
    await saveCredential("kimi", { access: "kimi-access-secret", refresh: "kimi-refresh-secret", expires: Date.now() + 3600_000 });
    globalThis.fetch = (async () => new Response(JSON.stringify({
      usage: null, // placeholder — must not mask the nested payload
      data: { usage: { limit: "200", used: "50" } },
    }), { status: 200 })) as typeof fetch;

    const result = await fetchProviderQuotaReports(kimiOnlyConfig(), true);

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.quota.weeklyPercent).toBe(25);
  });

  test("Kimi quota preserves a last-good row after 401 only within the shared age bound", async () => {
    await saveCredential("kimi", { access: "kimi-access-secret", refresh: "kimi-refresh-secret", expires: Date.now() + 3600_000 });
    let authorized = true;
    globalThis.fetch = (async () => authorized
      ? new Response(JSON.stringify({ usage: { limit: "100", used: "35" } }), { status: 200 })
      : new Response("unauthorized", { status: 401 })) as typeof fetch;

    const good = await fetchProviderQuotaReports(kimiOnlyConfig(), true);
    expect(good.reports[0]?.quota.weeklyPercent).toBe(35);
    const originalUpdatedAt = good.reports[0]!.updatedAt;

    authorized = false;
    const preserved = await fetchProviderQuotaReports(kimiOnlyConfig(), true);
    expect(preserved.reports[0]?.quota.weeklyPercent).toBe(35);
    expect(preserved.reports[0]?.updatedAt).toBe(originalUpdatedAt);

    preserved.reports[0]!.updatedAt = Date.now() - 31 * 60_000;
    preserved.reports[0]!.quota.updatedAt = Date.now() - 31 * 60_000;
    const expired = await fetchProviderQuotaReports(kimiOnlyConfig(), true);
    expect(expired.reports).toEqual([]);
  });

  test("pool mode reports a weighted estimate while preserving the effective account raw quota", async () => {
    saveCodexAccountCredential("added", {
      accessToken: "added-access",
      refreshToken: "added-refresh",
      expiresAt: Date.now() + 3600_000,
      chatgptAccountId: "added-chatgpt-id",
    });
    const config = testConfig();
    config.codexAccounts = [{ id: "added", email: "a@example.test", plan: "prolite", isMain: false }];
    config.activeCodexAccountId = "added";
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string> | undefined;
      const percent = headers?.["ChatGPT-Account-Id"] === "added-chatgpt-id" ? 77 : 11;
      return new Response(JSON.stringify({
        plan_type: headers?.["ChatGPT-Account-Id"] === "added-chatgpt-id" ? "prolite" : "plus",
        rate_limit: { secondary_window: { used_percent: percent, reset_at: 1_789_000_000 } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(config, true);
    const openai = result.reports.find(row => row.provider === "openai");
    expect(openai?.quota.weeklyPercent).toBeCloseTo(71, 8);
    expect(openai?.aggregation).toMatchObject({
      includedAccounts: 2,
      excludedAccounts: 0,
      incomplete: false,
      currentAccount: { plan: "prolite", quota: { weeklyPercent: 77 } },
    });
    expect(JSON.stringify(openai?.aggregation)).not.toMatch(/(?:total|consumed|remaining)Weight|projectedUsedPercent/i);
  });

  // #3155 (PR #3198) changed what "tolerate" means here: an uncalibrated plan is counted at
  // the baseline seat weight instead of being excluded (rationale on
  // CODEX_DEFAULT_CAPACITY_WEIGHT in src/providers/codex-capacity.ts). Two distinct inputs
  // converge on that weight by different routes: an unlisted plan NAME normalizes to a defined
  // key that fails the weight-map lookup, while a malformed non-string like the
  // `{ tier: "pro" }` below never reaches the aggregation at all — poolAccountDto strips it via
  // codexPlanValue, so the aggregate sees an ABSENT plan. This test pins the second route end
  // to end: baseline weight, `unknownPlanAccounts` flagged, and the malformed value kept out of
  // the public report shape.
  test("pool reports count a malformed persisted plan at baseline and keep it out of the public shape", async () => {
    saveCodexAccountCredential("added", {
      accessToken: "added-access",
      refreshToken: "added-refresh",
      expiresAt: Date.now() + 3600_000,
      chatgptAccountId: "added-chatgpt-id",
    });
    const config = testConfig();
    config.providers = { openai: config.providers.openai };
    config.codexAccounts = [{
      id: "added",
      email: "a@example.test",
      plan: { tier: "pro" } as never,
      isMain: false,
    }];
    config.activeCodexAccountId = "added";
    let calls = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      const added = (init?.headers as Record<string, string> | undefined)?.["ChatGPT-Account-Id"] === "added-chatgpt-id";
      return new Response(JSON.stringify({
        // Load-bearing: a fetched plan_type outranks the persisted plan (auth-api.ts freshPlan),
        // so this mock must stay non-string too — a string here would recalibrate the weight and
        // change every aggregate value asserted below.
        plan_type: added ? { tier: "pro" } : "plus",
        rate_limit: { secondary_window: { used_percent: added ? 77 : 11, reset_at: 1_999_000_000 } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const refreshed = await fetchProviderQuotaReports(config, true);
    const openai = refreshed.reports.find(row => row.provider === "openai");
    // The blend leans on CODEX_DEFAULT_CAPACITY_WEIGHT equalling the calibrated "plus" weight
    // (both 1 today), so 77 and 11 land at 44 — not the 11 the old exclusion contract produced.
    expect(openai?.quota.weeklyPercent).toBe(44);
    expect(openai?.aggregation).toMatchObject({
      includedAccounts: 2,
      excludedAccounts: 0,
      unknownPlanAccounts: 1,
      incomplete: false,
      // The per-window flags are what the dashboard renders per bar; #3155 flipped them
      // together with the top-level flag, so pin both.
      weekly: { includedAccounts: 2, excludedAccounts: 0, incomplete: false },
      currentAccount: { quota: { weeklyPercent: 77 } },
    });
    expect(openai?.aggregation?.currentAccount).not.toHaveProperty("plan");
    // The malformed value must not escape into the public report shape anywhere, and the
    // internal weight fields must not either (same guard as the sibling test above).
    expect(JSON.stringify(refreshed)).not.toContain("tier");
    expect(JSON.stringify(openai?.aggregation)).not.toMatch(/(?:total|consumed|remaining)Weight|projectedUsedPercent/i);
    expect(calls).toBe(2);

    // The unforced path returns the cached response BY IDENTITY (no clone, no recompute), so
    // re-asserting its fields would only re-read the object checked above. Pin the identity
    // contract itself plus the call count; content is covered once, honestly, up there.
    const cached = await fetchProviderQuotaReports(config);
    expect(cached.reports[0]?.aggregation).toBe(openai?.aggregation);
    expect(calls).toBe(2);
  });

  test("one forced Pool refresh probes each account once", async () => {
    saveCodexAccountCredential("added", {
      accessToken: "added-access", refreshToken: "added-refresh",
      expiresAt: Date.now() + 3600_000, chatgptAccountId: "added-chatgpt-id",
    });
    const config = testConfig();
    config.providers = { openai: config.providers.openai };
    config.codexAccounts = [{ id: "added", email: "a@example.test", plan: "prolite", isMain: false }];
    const calls = new Map<string, number>();
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const accountId = (init?.headers as Record<string, string> | undefined)?.["ChatGPT-Account-Id"] ?? "main";
      calls.set(accountId, (calls.get(accountId) ?? 0) + 1);
      return new Response(JSON.stringify({
        plan_type: accountId === "added-chatgpt-id" ? "prolite" : "plus",
        rate_limit: { secondary_window: { used_percent: 25, reset_at: 1_999_000_000 } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    await fetchProviderQuotaReports(config, true);

    expect(calls).toEqual(new Map([["chatgpt-main-account", 1], ["added-chatgpt-id", 1]]));
  });

  test("one non-forced Pool refresh shares its probe snapshot before the commit recheck", async () => {
    saveCodexAccountCredential("added", {
      accessToken: "added-access", refreshToken: "added-refresh",
      expiresAt: Date.now() + 3600_000, chatgptAccountId: "added-chatgpt-id",
    });
    const config = testConfig();
    config.providers = { openai: config.providers.openai };
    config.codexAccounts = [{ id: "added", email: "a@example.test", plan: "prolite", isMain: false }];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const accountId = (init?.headers as Record<string, string> | undefined)?.["ChatGPT-Account-Id"];
      return new Response(JSON.stringify({
        plan_type: accountId === "added-chatgpt-id" ? "prolite" : "plus",
        rate_limit: { secondary_window: { used_percent: 25, reset_at: 1_999_000_000 } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const snapshotSpy = spyOn(authApi, "listCodexAuthAccountsSnapshot");
    try {
      await fetchProviderQuotaReports(config);

      // The cache-key and provider phases share call 1; call 2 is the intentional
      // post-probe commit-key recheck. Before the fix there were 3 calls.
      expect(snapshotSpy).toHaveBeenCalledTimes(2);
      expect(snapshotSpy.mock.calls.map(call => call[1] ?? false)).toEqual([false, false]);
    } finally {
      snapshotSpy.mockRestore();
    }
  });

  test("all-excluded pool still returns a coverage-only OpenAI report", async () => {
    rmSync(join(codexHome, "auth.json"), { force: true });
    clearMainAccountInfoCache();
    const config = testConfig();
    config.providers = { openai: config.providers.openai };
    config.codexAccounts = [{ id: "missing", email: "missing@example.test", plan: "plus", isMain: false }];

    const result = await fetchProviderQuotaReports(config);
    const openai = result.reports.find(row => row.provider === "openai");
    expect(openai).toBeDefined();
    expect(openai?.quota).toEqual({ updatedAt: openai?.updatedAt });
    expect(openai?.aggregation).toMatchObject({
      presentation: "coverage-only",
      includedAccounts: 0,
      excludedAccounts: 2,
      reauthAccounts: 2,
      incomplete: true,
    });
  });

  test("stale effective-account quota becomes coverage-only and is never restamped as numeric fallback", async () => {
    saveCodexAccountCredential("added", {
      accessToken: "added-access", refreshToken: "added-refresh",
      expiresAt: Date.now() + 3600_000, chatgptAccountId: "added-chatgpt-id",
    });
    const config = testConfig();
    config.providers = { openai: config.providers.openai };
    config.codexAccounts = [{ id: "added", email: "a@example.test", plan: "prolite", isMain: false }];
    config.activeCodexAccountId = "added";
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const added = (init?.headers as Record<string, string> | undefined)?.["ChatGPT-Account-Id"] === "added-chatgpt-id";
      return new Response(JSON.stringify({
        plan_type: added ? "prolite" : "plus",
        rate_limit: { secondary_window: { used_percent: added ? 77 : 11, reset_at: 1_999_000_000 } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    await fetchProviderQuotaReports(config, true);
    clearProviderQuotaCache();

    const realDateNow = Date.now;
    const future = realDateNow() + 31 * 60_000;
    try {
      Date.now = () => future;
      globalThis.fetch = (async () => new Response("unavailable", { status: 500 })) as typeof fetch;
      const expired = await fetchProviderQuotaReports(config);
      const openai = expired.reports.find(row => row.provider === "openai");
      expect(openai?.aggregation).toMatchObject({
        presentation: "coverage-only",
        includedAccounts: 0,
        staleQuotaAccounts: 1,
        missingQuotaAccounts: 1,
        unknownPlanAccounts: 0, // A failed main read retains its previously observed Plus plan.
        incomplete: true,
        currentAccount: { plan: "prolite", quota: null },
      });
      expect(openai?.quota).toEqual({ updatedAt: future });
      expect(openai?.quota).not.toHaveProperty("weeklyPercent");
      const cached = await fetchProviderQuotaReports(config);
      expect(cached.reports[0]?.quota).not.toHaveProperty("weeklyPercent");
    } finally {
      Date.now = realDateNow;
    }
  });

  test("ordinary fetch reflects pausing a non-active pool account", async () => {
    saveCodexAccountCredential("added", {
      accessToken: "added-access", refreshToken: "added-refresh",
      expiresAt: Date.now() + 3600_000, chatgptAccountId: "added-chatgpt-id",
    });
    const config = testConfig();
    config.providers = { openai: config.providers.openai };
    config.codexAccounts = [{ id: "added", email: "a@example.test", plan: "prolite", isMain: false }];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const added = (init?.headers as Record<string, string> | undefined)?.["ChatGPT-Account-Id"] === "added-chatgpt-id";
      return new Response(JSON.stringify({
        plan_type: added ? "prolite" : "plus",
        rate_limit: { secondary_window: { used_percent: added ? 77 : 11, reset_at: 1_999_000_000 } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    expect((await fetchProviderQuotaReports(config, true)).reports[0]?.quota.weeklyPercent).toBeCloseTo(71, 8);
    config.pausedCodexAccountIds = ["added"];
    const paused = (await fetchProviderQuotaReports(config)).reports[0];
    expect(paused?.quota.weeklyPercent).toBe(11);
    expect(paused?.aggregation).toMatchObject({ includedAccounts: 1, excludedAccounts: 1, incomplete: true });
  });

  test("ordinary fetch separates plan, quota, and effective-account cache states", async () => {
    saveCodexAccountCredential("added", {
      accessToken: "added-access", refreshToken: "added-refresh",
      expiresAt: Date.now() + 3600_000, chatgptAccountId: "added-chatgpt-id",
    });
    const config = testConfig();
    config.providers = { openai: config.providers.openai };
    config.codexAccounts = [{ id: "added", email: "a@example.test", plan: "prolite", isMain: false }];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const added = (init?.headers as Record<string, string> | undefined)?.["ChatGPT-Account-Id"] === "added-chatgpt-id";
      return new Response(JSON.stringify({
        plan_type: added ? "prolite" : "plus",
        rate_limit: { secondary_window: { used_percent: added ? 77 : 11, reset_at: 1_999_000_000 } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    await fetchProviderQuotaReports(config, true);
    config.codexAccounts[0]!.plan = "pro";
    expect((await fetchProviderQuotaReports(config)).reports[0]?.aggregation?.weekly?.usedPercent).toBeCloseTo((20 * 77 + 11) / 21, 8);
    config.activeCodexAccountId = "added";
    expect((await fetchProviderQuotaReports(config)).reports[0]?.aggregation?.currentAccount).toMatchObject({ plan: "pro", quota: { weeklyPercent: 77 } });
    updateAccountQuota("added", 20, 1_999_000_000);
    expect((await fetchProviderQuotaReports(config)).reports[0]?.aggregation?.weekly?.usedPercent).toBeCloseTo((20 * 20 + 11) / 21, 8);
  });

  test("restamped pool observations keep the report cache and last-good rows (#7956)", async () => {
    await saveCredential("anthropic", { access: "synthetic-claude-access", refresh: "synthetic-claude-refresh", expires: Date.now() + 3600_000 });
    saveCodexAccountCredential("added", {
      accessToken: "added-access", refreshToken: "added-refresh",
      expiresAt: Date.now() + 3600_000, chatgptAccountId: "added-chatgpt-id",
    });
    const config = testConfig();
    config.providers = { openai: config.providers.openai, anthropic: config.providers.anthropic };
    config.codexAccounts = [{ id: "added", email: "a@example.test", plan: "pro", isMain: false }];
    let anthropicCalls = 0;
    let anthropicDown = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "https://api.anthropic.com/api/oauth/usage") {
        anthropicCalls += 1;
        if (anthropicDown) return new Response("unavailable", { status: 503 });
        return Response.json({ five_hour: { utilization: 41, resets_at: new Date(Date.now() + 3600_000).toISOString() } });
      }
      const added = (init?.headers as Record<string, string> | undefined)?.["ChatGPT-Account-Id"] === "added-chatgpt-id";
      return Response.json({ plan_type: added ? "pro" : "plus",
        rate_limit: { secondary_window: { used_percent: added ? 30 : 11, reset_at: 1_999_000_000 } } });
    }) as typeof fetch;

    await fetchProviderQuotaReports(config, true);
    expect(anthropicCalls).toBe(1);
    // A proxied Codex response re-observes unchanged values with a new timestamp.
    setSystemTime(new Date(Date.now() + 1_000));
    updateAccountQuota("added", 30, 1_999_000_000);
    const cached = await fetchProviderQuotaReports(config);
    expect(anthropicCalls).toBe(1);
    expect(cached.reports.map(report => report.provider).sort()).toEqual(["anthropic", "openai"]);

    // A transient Anthropic failure on the next probe keeps its bounded last-good row.
    anthropicDown = true;
    setSystemTime(new Date(Date.now() + 1_000));
    updateAccountQuota("added", 30, 1_999_000_000);
    const refreshed = await fetchProviderQuotaReports(config, true);
    expect(anthropicCalls).toBe(2);
    expect(refreshed.reports.find(report => report.provider === "anthropic")?.quota.fiveHourPercent).toBe(41);
  });

  test("a restamp during an outstanding probe still lets that probe commit (#7956)", async () => {
    await saveCredential("anthropic", { access: "synthetic-claude-access", refresh: "synthetic-claude-refresh", expires: Date.now() + 3600_000 });
    saveCodexAccountCredential("added", {
      accessToken: "added-access", refreshToken: "added-refresh",
      expiresAt: Date.now() + 3600_000, chatgptAccountId: "added-chatgpt-id",
    });
    const config = testConfig();
    config.providers = { openai: config.providers.openai, anthropic: config.providers.anthropic };
    config.codexAccounts = [{ id: "added", email: "a@example.test", plan: "pro", isMain: false }];
    let anthropicCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let probing!: () => void;
    const started = new Promise<void>(resolve => { probing = resolve; });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "https://api.anthropic.com/api/oauth/usage") {
        anthropicCalls += 1;
        probing();
        await gate;
        return Response.json({ five_hour: { utilization: 41, resets_at: new Date(Date.now() + 3600_000).toISOString() } });
      }
      const added = (init?.headers as Record<string, string> | undefined)?.["ChatGPT-Account-Id"] === "added-chatgpt-id";
      return Response.json({ plan_type: added ? "pro" : "plus",
        rate_limit: { secondary_window: { used_percent: added ? 30 : 11, reset_at: 1_999_000_000 } } });
    }) as typeof fetch;

    const first = fetchProviderQuotaReports(config, true);
    await started;
    setSystemTime(new Date(Date.now() + 1_000));
    updateAccountQuota("added", 30, 1_999_000_000);
    release();
    await first;
    const next = await fetchProviderQuotaReports(config);
    expect(anthropicCalls).toBe(1);
    expect(next.reports.map(report => report.provider).sort()).toEqual(["anthropic", "openai"]);
  });

  test("only an exhausted reset-less short window keeps its observation clock in the key (#7956)", async () => {
    const config = testConfig();
    config.providers = { openai: config.providers.openai };
    let quota: Partial<StoredAccountQuota> = {};
    const poolSpy = spyOn(authApi, "listCodexAuthAccountsSnapshot").mockImplementation(async () => ({
      mainIdentityGeneration: captureMainAccountIdentityGeneration(),
      accounts: [{ id: "__main__", isMain: true, paused: false, plan: "plus", quota }],
    } as unknown as Awaited<ReturnType<typeof authApi.listCodexAuthAccountsSnapshot>>));
    const keyFor = async (next: Partial<StoredAccountQuota>) => { quota = next; return await cacheKeyWithAggregationState(config); };
    try {
      const now = Date.now();
      const withReset = { weeklyPercent: 20, shortPercent: 100, shortResetAt: Math.floor(now / 1000) + 3600 };
      expect(await keyFor({ ...withReset, shortObservedAt: now, updatedAt: now }))
        .toBe(await keyFor({ ...withReset, shortObservedAt: now + 5, updatedAt: now + 5 }));
      const resetless = { weeklyPercent: 20, shortPercent: 100 };
      expect(await keyFor({ ...resetless, shortObservedAt: now, updatedAt: now }))
        .not.toBe(await keyFor({ ...resetless, shortObservedAt: now + 5, updatedAt: now + 5 }));
    } finally {
      poolSpy.mockRestore();
    }
  });

  test("ordinary fetch reflects runtime reauthentication state", async () => {
    saveCodexAccountCredential("added", {
      accessToken: "added-access", refreshToken: "added-refresh",
      expiresAt: Date.now() + 3600_000, chatgptAccountId: "added-chatgpt-id",
    });
    const config = testConfig();
    config.providers = { openai: config.providers.openai };
    config.codexAccounts = [{ id: "added", email: "a@example.test", plan: "prolite", isMain: false }];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const added = (init?.headers as Record<string, string> | undefined)?.["ChatGPT-Account-Id"] === "added-chatgpt-id";
      return new Response(JSON.stringify({
        plan_type: added ? "prolite" : "plus",
        rate_limit: { secondary_window: { used_percent: added ? 77 : 11, reset_at: 1_999_000_000 } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    await fetchProviderQuotaReports(config, true);
    markAccountNeedsReauth("added");
    const reauth = (await fetchProviderQuotaReports(config)).reports[0];
    expect(reauth?.aggregation).toMatchObject({ includedAccounts: 1, reauthAccounts: 1, incomplete: true });
    clearAccountNeedsReauth("added");
  });

  test("ordinary fetch reflects pool account add and remove", async () => {
    saveCodexAccountCredential("added", {
      accessToken: "added-access", refreshToken: "added-refresh",
      expiresAt: Date.now() + 3600_000, chatgptAccountId: "added-chatgpt-id",
    });
    const config = testConfig();
    config.providers = { openai: config.providers.openai };
    config.codexAccounts = [{ id: "added", email: "a@example.test", plan: "prolite", isMain: false }];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const id = (init?.headers as Record<string, string> | undefined)?.["ChatGPT-Account-Id"];
      const plan = id === "added-chatgpt-id" ? "prolite" : id === "second-chatgpt-id" ? "business" : "plus";
      const percent = id === "added-chatgpt-id" ? 77 : id === "second-chatgpt-id" ? 33 : 11;
      return new Response(JSON.stringify({
        plan_type: plan,
        rate_limit: { secondary_window: { used_percent: percent, reset_at: 1_999_000_000 } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    expect((await fetchProviderQuotaReports(config, true)).reports[0]?.aggregation?.includedAccounts).toBe(2);
    saveCodexAccountCredential("second", {
      accessToken: "second-access", refreshToken: "second-refresh",
      expiresAt: Date.now() + 3600_000, chatgptAccountId: "second-chatgpt-id",
    });
    config.codexAccounts.push({ id: "second", email: "b@example.test", plan: "business", isMain: false });
    expect((await fetchProviderQuotaReports(config)).reports[0]?.aggregation?.includedAccounts).toBe(3);
    config.codexAccounts = config.codexAccounts.filter(account => account.id !== "second");
    expect((await fetchProviderQuotaReports(config)).reports[0]?.aggregation?.includedAccounts).toBe(2);
  });

  test("direct mode reports main without reading or repairing the added-account store", async () => {
    const accountStore = join(opencodexHome, "codex-accounts.json");
    writeFileSync(accountStore, "invalid-added-account-store");
    const config = testConfig();
    config.providers.openai.codexAccountMode = "direct";
    config.codexAccounts = [{ id: "added", email: "a@example.test", isMain: false }];
    config.activeCodexAccountId = "added";
    globalThis.fetch = (async () => new Response(JSON.stringify({
      rate_limit: { secondary_window: { used_percent: 12, reset_at: 1_789_000_000 } },
    }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;

    const result = await fetchProviderQuotaReports(config, true);
    expect(result.reports.find(row => row.provider === "openai")?.quota.weeklyPercent).toBe(12);
    expect(readFileSync(accountStore, "utf8")).toBe("invalid-added-account-store");
    expect(existsSync(`${accountStore}.invalid`)).toBe(false);
  });

  test("expired Anthropic token attempts a refresh and never calls the usage endpoint on failure", async () => {
    await saveCredential("anthropic", { access: "expired-claude-access", refresh: "expired-claude-refresh", expires: Date.now() - 1 });
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      // Refresh fails -> quota must bail without touching the usage endpoint.
      return new Response("refresh rejected", { status: 500 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports({
      defaultProvider: "anthropic",
      providers: {
        anthropic: {
          adapter: "anthropic",
          authMode: "oauth",
          baseUrl: "https://api.anthropic.com/v1",
        },
      },
    } as OcxConfig, true);

    expect(result.reports).toEqual([]);
    expect(seen.some(url => url.includes("/v1/oauth/token"))).toBe(true);
    expect(seen.some(url => url.includes("/api/oauth/usage"))).toBe(false);
  });

  function cursorOnlyConfig(): OcxConfig {
    return {
      defaultProvider: "cursor",
      providers: {
        cursor: {
          adapter: "cursor",
          authMode: "oauth",
          baseUrl: "https://api2.cursor.sh",
        },
      },
    } as OcxConfig;
  }

  function declaredOversizeQuotaResponse(onCancel: () => void): Response {
    return new Response(new ReadableStream<Uint8Array>({
      cancel() { onCancel(); },
    }), {
      status: 200,
      headers: { "content-length": String(QUOTA_RESPONSE_MAX_BYTES + 1) },
    });
  }

  function chunkedOversizeQuotaResponse(onCancel: () => void, json = "{}"): Response {
    const encoded = new TextEncoder().encode(json);
    if (encoded.byteLength > QUOTA_RESPONSE_MAX_BYTES) throw new Error("test JSON exceeds quota response cap");
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoded);
        controller.enqueue(new Uint8Array(QUOTA_RESPONSE_MAX_BYTES - encoded.byteLength).fill(0x20));
        controller.enqueue(new Uint8Array([0x20]));
      },
      cancel() { onCancel(); },
    }), { status: 200 });
  }

  test("cursor bounds a declared-oversize period response before falling back to summary", async () => {
    await saveCredential("cursor", { access: "cursor-access-secret", refresh: "cursor-refresh-secret", expires: Date.now() + 3600_000 });
    let cancelCalls = 0;
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      seen.push(url);
      if (url.endsWith("GetCurrentPeriodUsage")) {
        return declaredOversizeQuotaResponse(() => { cancelCalls += 1; });
      }
      if (url.endsWith("/api/usage/summary")) {
        return Response.json({ individualUsage: { plan: { totalPercentUsed: 42 } } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(cursorOnlyConfig(), true);
    expect(result.reports[0]?.source).toBe("cursor:usage-summary");
    expect(result.reports[0]?.quota.monthlyPercent).toBe(42);
    expect(seen.map(url => url.split("/").at(-1))).toEqual([
      "GetCurrentPeriodUsage",
      "summary",
    ]);
    expect(cancelCalls).toBe(1);
  });

  test("cursor bounds a chunked summary response after malformed period JSON and falls back to auth usage", async () => {
    await saveCredential("cursor", { access: "cursor-access-secret", refresh: "cursor-refresh-secret", expires: Date.now() + 3600_000 });
    let cancelCalls = 0;
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      seen.push(url);
      if (url.endsWith("GetCurrentPeriodUsage")) return new Response("{", { status: 200 });
      if (url.endsWith("/api/usage/summary")) {
        return chunkedOversizeQuotaResponse(
          () => { cancelCalls += 1; },
          JSON.stringify({ individualUsage: { plan: { totalPercentUsed: 91 } } }),
        );
      }
      if (url.endsWith("/auth/usage")) {
        return Response.json({ "gpt-4": { numRequests: 1, maxRequestUsage: 4 } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(cursorOnlyConfig(), true);
    expect(result.reports[0]?.source).toBe("cursor:auth-usage");
    expect(result.reports[0]?.quota.monthlyPercent).toBe(25);
    expect(seen.map(url => url.split("/").at(-1))).toEqual([
      "GetCurrentPeriodUsage",
      "summary",
      "usage",
    ]);
    expect(cancelCalls).toBe(1);
  });

  test("cursor treats malformed under-cap period and summary JSON as fallback conditions", async () => {
    await saveCredential("cursor", { access: "cursor-access-secret", refresh: "cursor-refresh-secret", expires: Date.now() + 3600_000 });
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      seen.push(url);
      if (url.endsWith("GetCurrentPeriodUsage") || url.endsWith("/api/usage/summary")) {
        return new Response("{", { status: 200 });
      }
      if (url.endsWith("/auth/usage")) {
        return Response.json({ "gpt-4": { numRequests: 3, maxRequestUsage: 10 } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(cursorOnlyConfig(), true);
    expect(result.reports[0]?.source).toBe("cursor:auth-usage");
    expect(result.reports[0]?.quota.monthlyPercent).toBe(30);
    expect(seen.map(url => url.split("/").at(-1))).toEqual([
      "GetCurrentPeriodUsage",
      "summary",
      "usage",
    ]);
  });

  test("cursor preserves its last-good row when the final quota response exceeds the JSON budget", async () => {
    await saveCredential("cursor", { access: "cursor-access-secret", refresh: "cursor-refresh-secret", expires: Date.now() + 3600_000 });
    let mode: "good" | "oversize" = "good";
    let cancelCalls = 0;
    let fetchCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetchCalls += 1;
      const url = String(input);
      if (mode === "good" && url.endsWith("GetCurrentPeriodUsage")) {
        return Response.json({ planUsage: { totalPercentUsed: 55 } });
      }
      if (url.endsWith("GetCurrentPeriodUsage") || url.endsWith("/api/usage/summary")) {
        return Response.json({});
      }
      if (url.endsWith("/auth/usage")) {
        return chunkedOversizeQuotaResponse(
          () => { cancelCalls += 1; },
          JSON.stringify({ "gpt-4": { numRequests: 91, maxRequestUsage: 100 } }),
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const good = await fetchProviderQuotaReports(cursorOnlyConfig(), true);
    const goodUpdatedAt = good.reports[0]?.updatedAt;
    const goodQuotaUpdatedAt = good.reports[0]?.quota.updatedAt;
    mode = "oversize";
    const preserved = await fetchProviderQuotaReports(cursorOnlyConfig(), true);
    const callsAfterRefresh = fetchCalls;
    const cached = await fetchProviderQuotaReports(cursorOnlyConfig(), false);

    expect(preserved.reports[0]?.quota.monthlyPercent).toBe(55);
    expect(preserved.reports[0]?.updatedAt).toBe(goodUpdatedAt);
    expect(preserved.reports[0]?.quota.updatedAt).toBe(goodQuotaUpdatedAt);
    expect(cached.reports[0]?.quota.monthlyPercent).toBe(55);
    expect(fetchCalls).toBe(callsAfterRefresh);
    expect(cancelCalls).toBe(1);
  });

  test("cursor falls back to usage-summary when period-usage fails", async () => {
    await saveCredential("cursor", { access: "cursor-access-secret", refresh: "cursor-refresh-secret", expires: Date.now() + 3600_000 });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("GetCurrentPeriodUsage")) return new Response("nope", { status: 500 });
      if (url.endsWith("/api/usage/summary")) {
        return new Response(JSON.stringify({
          individualUsage: { plan: { used: 42, limit: 100, totalPercentUsed: 42 } },
          billingCycleEnd: "2026-08-01T00:00:00.000Z",
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(cursorOnlyConfig(), true);
    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.source).toBe("cursor:usage-summary");
    expect(result.reports[0]?.quota.monthlyPercent).toBe(42);
    expect(result.reports[0]?.quota.monthlyResetAt).toBe(Date.parse("2026-08-01T00:00:00.000Z"));
  });

  test("cursor period-usage keeps totalPercentUsed as monthly while retaining auto/API pool windows", async () => {
    await saveCredential("cursor", { access: "cursor-access-secret", refresh: "cursor-refresh-secret", expires: Date.now() + 3600_000 });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("GetCurrentPeriodUsage")) {
        return new Response(JSON.stringify({
          planUsage: {
            includedSpend: 23222,
            remaining: 16778,
            limit: 40000,
            autoPercentUsed: 0,
            apiPercentUsed: 46.444,
            totalPercentUsed: 15.48,
          },
          // Connect RPC shape: unix ms as a decimal string (Date.parse would fail).
          billingCycleEnd: "1771077734000",
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(cursorOnlyConfig(), true);
    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.source).toBe("cursor:period-usage");
    expect(result.reports[0]?.quota.monthlyPercent).toBe(15.48);
    expect(result.reports[0]?.quota.monthlyResetAt).toBe(1_771_077_734_000);
    expect(result.reports[0]?.quota.customWindows).toEqual([
      { label: "First-party models", percent: 0, resetAt: 1_771_077_734_000 },
      { label: "API usage", percent: 46.444, resetAt: 1_771_077_734_000 },
    ]);
  });

  test("cursor falls back to auth-usage with a UTC month rollover when the richer endpoints fail", async () => {
    await saveCredential("cursor", { access: "cursor-access-secret", refresh: "cursor-refresh-secret", expires: Date.now() + 3600_000 });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("GetCurrentPeriodUsage")) return new Response("nope", { status: 500 });
      if (url.endsWith("/api/usage/summary")) return new Response("nope", { status: 404 });
      if (url.endsWith("/auth/usage")) {
        return new Response(JSON.stringify({
          "gpt-4": { numRequests: 150, maxRequestUsage: 500 },
          // Dec 31 pins the UTC year+month rollover: next reset must be Jan 31 UTC, not a
          // local-timezone-shifted date.
          startOfMonth: "2026-12-31T00:00:00.000Z",
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(cursorOnlyConfig(), true);
    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.source).toBe("cursor:auth-usage");
    expect(result.reports[0]?.quota.monthlyPercent).toBe(30);
    expect(result.reports[0]?.quota.monthlyResetAt).toBe(Date.UTC(2027, 0, 31));
  });

  test("main identity invalidation drops the stale report without negative-caching the new identity", async () => {
    const full = testConfig();
    const config = {
      ...full,
      providers: {
        openai: full.providers.openai!,
      },
    } as OcxConfig;
    globalThis.fetch = (async () => Response.json({
      plan_type: "plus",
      rate_limit: { secondary_window: { used_percent: 61 } },
    })) as typeof fetch;
    setProviderQuotaBeforePublishForTests(() => {
      clearMainAccountInfoCache();
      setProviderQuotaBeforePublishForTests(null);
    });

    const response = await fetchProviderQuotaReports(config, true);
    expect(response.reports.some(item => item.provider === "openai")).toBe(false);

    const retried = await fetchProviderQuotaReports(config, false);
    expect(retried.reports.some(item => item.provider === "openai")).toBe(true);
  });

  test("clearing the cache mid-flight revokes commit authority", async () => {
    await saveCredential("cursor", { access: "cursor-access-secret", refresh: "cursor-refresh-secret", expires: Date.now() + 3600_000 });
    let release: (() => void) | undefined;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("GetCurrentPeriodUsage")) {
        calls += 1;
        await gate;
        return new Response(JSON.stringify({
          planUsage: { totalPercentUsed: 11 },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const first = fetchProviderQuotaReports(cursorOnlyConfig(), true);
    // Invalidate while the probe is still in flight.
    clearProviderQuotaCache();
    release!();
    await first;

    // A NON-forced call must hit upstream again: if the revoked probe had committed to the
    // cache, this call would be served from cache and `calls` would stay at 1.
    await fetchProviderQuotaReports(cursorOnlyConfig(), false);
    expect(calls).toBe(2);
  });

  test("a forced call starts its own upstream probe instead of joining a non-forced inflight", async () => {
    await saveCredential("cursor", { access: "cursor-access-secret", refresh: "cursor-refresh-secret", expires: Date.now() + 3600_000 });
    let release: (() => void) | undefined;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("GetCurrentPeriodUsage")) {
        calls += 1;
        if (calls === 1) await gate;
        return new Response(JSON.stringify({ planUsage: { totalPercentUsed: 20 } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const config = cursorOnlyConfig();
    const nonForced = fetchProviderQuotaReports(config, false);
    await fetchProviderQuotaReports(config, true);
    expect(calls).toBe(2);
    release!();
    await nonForced;
  });


  test("parseXaiCreditsResponse maps weekly credits and rejects non-weekly periods", () => {
    expect(parseXaiCreditsResponse({
      config: {
        creditUsagePercent: 57.4,
        currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2026-08-15T13:05:52.277209Z" },
      },
    })).toEqual({
      percent: 57.4,
      resetAt: Date.parse("2026-08-15T13:05:52.277209Z"),
    });
    expect(parseXaiCreditsResponse({
      config: {
        currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2026-08-15T13:05:52.277209Z" },
      },
    })).toEqual({
      percent: 0,
      resetAt: Date.parse("2026-08-15T13:05:52.277209Z"),
    });
    expect(parseXaiCreditsResponse({
      config: {
        creditUsagePercent: 42,
        currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: 1e20 },
      },
    })).toEqual({ percent: 42 });
    expect(parseXaiCreditsResponse({
      config: {
        creditUsagePercent: 10,
        currentPeriod: { type: "USAGE_PERIOD_TYPE_MONTHLY", end: "2026-08-15T13:05:52.277209Z" },
      },
    })).toBeNull();
  });

  test("xAI OAuth quota prefers weekly credits and falls back to monthly when weekly fails", async () => {
    await saveCredential("xai", {
      access: "xai-access-secret",
      refresh: "xai-refresh-secret",
      expires: Date.now() + 3600_000,
      accountId: "xai-user-1",
    });
    const seen: { url: string; headers: Record<string, string> }[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      seen.push({ url, headers });
      if (url === "https://cli-chat-proxy.grok.com/v1/billing?format=credits") {
        return new Response(JSON.stringify({
          config: {
            creditUsagePercent: 31,
            currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2026-08-15T00:00:00Z" },
            raw_secret_should_not_escape: "xai-access-secret",
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url === "https://cli-chat-proxy.grok.com/v1/billing") {
        return new Response(JSON.stringify({
          config: {
            monthlyLimit: { val: 10_000 },
            used: { val: 2_500 },
            billingPeriodEnd: "2026-08-31T00:00:00Z",
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const weekly = await fetchProviderQuotaReports({
      defaultProvider: "xai",
      providers: { xai: { adapter: "openai-chat", authMode: "oauth", baseUrl: "https://api.x.ai/v1" } },
    } as OcxConfig, true);
    expect(weekly.reports).toHaveLength(1);
    expect(weekly.reports[0]?.source).toBe("xai:grok-billing-credits");
    expect(weekly.reports[0]?.quota).toMatchObject({
      weeklyPercent: 31,
      weeklyResetAt: Date.parse("2026-08-15T00:00:00Z"),
    });
    expect(weekly.reports[0]?.quota.monthlyPercent).toBeUndefined();
    const creditsCall = seen.find(row => row.url.endsWith("format=credits"));
    expect(creditsCall?.headers.authorization).toBe("Bearer xai-access-secret");
    expect(creditsCall?.headers["x-userid"]).toBe("xai-user-1");
    expect(creditsCall?.headers["x-xai-token-auth"]).toBe("xai-grok-cli");
    expect(creditsCall?.headers["x-authenticateresponse"]).toBe("authenticate-response");
    expect(creditsCall?.headers["x-grok-client-version"]).toBeTruthy();
    expect(JSON.stringify(weekly)).not.toContain("xai-access-secret");
    expect(JSON.stringify(weekly)).not.toContain("xai-user-1");

    // Weekly non-2xx falls back to monthly.
    seen.length = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      seen.push({ url, headers });
      if (url.endsWith("format=credits")) {
        return new Response("nope", { status: 503 });
      }
      if (url === "https://cli-chat-proxy.grok.com/v1/billing") {
        return new Response(JSON.stringify({
          config: {
            monthlyLimit: { val: 10_000 },
            used: { val: 2_500 },
            billingPeriodEnd: "2026-08-31T00:00:00Z",
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    const monthly = await fetchProviderQuotaReports({
      defaultProvider: "xai",
      providers: { xai: { adapter: "openai-chat", authMode: "oauth", baseUrl: "https://api.x.ai/v1" } },
    } as OcxConfig, true);
    expect(monthly.reports[0]?.source).toBe("xai:grok-billing");
    expect(monthly.reports[0]?.quota.monthlyPercent).toBe(25);
    expect(monthly.reports[0]?.quota.weeklyPercent).toBeUndefined();
    expect(seen.some(row => row.url.endsWith("format=credits"))).toBe(true);
    expect(seen.some(row => row.url === "https://cli-chat-proxy.grok.com/v1/billing")).toBe(true);
  });

  test("xAI OAuth quota skips weekly when identity is absent and keeps monthly", async () => {
    await saveCredential("xai", {
      access: "xai-access-secret",
      refresh: "xai-refresh-secret",
      expires: Date.now() + 3600_000,
    });
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      seen.push(url);
      if (url === "https://cli-chat-proxy.grok.com/v1/billing") {
        return new Response(JSON.stringify({
          config: {
            monthlyLimit: { val: 10_000 },
            used: { val: 2_500 },
            billingPeriodEnd: "2026-08-31T00:00:00Z",
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    const result = await fetchProviderQuotaReports({
      defaultProvider: "xai",
      providers: { xai: { adapter: "openai-chat", authMode: "oauth", baseUrl: "https://api.x.ai/v1" } },
    } as OcxConfig, true);
    expect(seen.some(url => url.includes("format=credits"))).toBe(false);
    expect(result.reports[0]?.source).toBe("xai:grok-billing");
    expect(result.reports[0]?.quota.monthlyPercent).toBe(25);
  });

  test("interleaved configs keep independent inflight entries (A → B → A joins the first A)", async () => {
    await saveCredential("cursor", { access: "cursor-access-secret", refresh: "cursor-refresh-secret", expires: Date.now() + 3600_000 });
    await saveCredential("xai", { access: "xai-access-secret", refresh: "xai-refresh-secret", expires: Date.now() + 3600_000 });
    let releaseCursor: (() => void) | undefined;
    const cursorGate = new Promise<void>(resolve => { releaseCursor = resolve; });
    let cursorCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("GetCurrentPeriodUsage")) {
        cursorCalls += 1;
        await cursorGate;
        return new Response(JSON.stringify({ planUsage: { totalPercentUsed: 33 } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("grok.com")) {
        return new Response(JSON.stringify({ config: { monthlyLimit: { val: 100 }, used: { val: 1 } } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const configA = cursorOnlyConfig();
    const configB = {
      defaultProvider: "xai",
      providers: { xai: { adapter: "openai-chat", authMode: "oauth", baseUrl: "https://api.x.ai/v1" } },
    } as OcxConfig;

    const a1 = fetchProviderQuotaReports(configA, false); // A inflight opens
    await fetchProviderQuotaReports(configB, false); // B must not evict A's inflight entry
    const a2 = fetchProviderQuotaReports(configA, false); // must JOIN a1, not re-probe
    releaseCursor!();
    await Promise.all([a1, a2]);
    expect(cursorCalls).toBe(1);
  });

  test("an older non-forced probe cannot overwrite a newer forced result", async () => {
    await saveCredential("cursor", { access: "cursor-access-secret", refresh: "cursor-refresh-secret", expires: Date.now() + 3600_000 });
    let releaseSlow: (() => void) | undefined;
    const slowGate = new Promise<void>(resolve => { releaseSlow = resolve; });
    let call = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("GetCurrentPeriodUsage")) {
        call += 1;
        const mine = call;
        if (mine === 1) await slowGate; // non-forced probe A hangs
        return new Response(JSON.stringify({
          planUsage: { totalPercentUsed: mine === 1 ? 10 : 90 },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const config = cursorOnlyConfig();
    const slow = fetchProviderQuotaReports(config, false); // probe A (non-forced)
    const forced = await fetchProviderQuotaReports(config, true); // probe B commits 90
    expect(forced.reports[0]?.quota.monthlyPercent).toBe(90);

    releaseSlow!();
    await slow; // A completes AFTER B — must not overwrite B's cache

    const cached = await fetchProviderQuotaReports(config, false);
    expect(cached.reports[0]?.quota.monthlyPercent).toBe(90);
  });

  test("effective-account change during a pool probe cannot cache under the new signature", async () => {
    saveCodexAccountCredential("added", {
      accessToken: "added-access", refreshToken: "added-refresh",
      expiresAt: Date.now() + 3600_000, chatgptAccountId: "added-chatgpt-id",
    });
    const config = testConfig();
    config.providers = { openai: config.providers.openai };
    config.codexAccounts = [{ id: "added", email: "a@example.test", plan: "prolite", isMain: false }];
    const responseFor = (init?: RequestInit) => {
      const added = (init?.headers as Record<string, string> | undefined)?.["ChatGPT-Account-Id"] === "added-chatgpt-id";
      return new Response(JSON.stringify({
        plan_type: added ? "prolite" : "plus",
        rate_limit: { secondary_window: { used_percent: added ? 77 : 11, reset_at: 1_999_000_000 } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => responseFor(init)) as typeof fetch;
    await fetchProviderQuotaReports(config, true);
    clearProviderQuotaCache();

    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let startedResolve!: () => void;
    const started = new Promise<void>(resolve => { startedResolve = resolve; });
    let startedProbe = false;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (!startedProbe) {
        startedProbe = true;
        startedResolve();
      }
      await gate;
      return responseFor(init);
    }) as typeof fetch;

    const racing = fetchProviderQuotaReports(config, true);
    await started;
    config.activeCodexAccountId = "added";
    release();
    const racedResponse = await racing;
    const next = await fetchProviderQuotaReports(config);
    expect(next).not.toBe(racedResponse);
    expect(next.reports[0]?.aggregation?.currentAccount).toMatchObject({ plan: "prolite", quota: { weeklyPercent: 77 } });
  });

  test("last-good rows survive a transient failure with original timestamps, are replaced by fresh rows, expire past the cap, and a disabled provider yields no rows", async () => {
    await saveCredential("cursor", { access: "cursor-access-secret", refresh: "cursor-refresh-secret", expires: Date.now() + 3600_000 });
    let mode: "ok" | "fail" = "ok";
    let percent = 55;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("GetCurrentPeriodUsage") && mode === "ok") {
        return new Response(JSON.stringify({
          planUsage: { totalPercentUsed: percent },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("down", { status: 500 });
    }) as typeof fetch;

    const config = cursorOnlyConfig();
    const good = await fetchProviderQuotaReports(config, true);
    const goodUpdatedAt = good.reports[0]?.updatedAt;
    const goodQuotaUpdatedAt = good.reports[0]?.quota.updatedAt;
    expect(good.reports[0]?.quota.monthlyPercent).toBe(55);

    // Transient failure: the previous row is preserved with its ORIGINAL timestamp.
    mode = "fail";
    const preserved = await fetchProviderQuotaReports(config, true);
    expect(preserved.reports).toHaveLength(1);
    expect(preserved.reports[0]?.quota.monthlyPercent).toBe(55);
    expect(preserved.reports[0]?.updatedAt).toBe(goodUpdatedAt!);
    expect(preserved.reports[0]?.quota.updatedAt).toBe(goodQuotaUpdatedAt!);

    // A fresh successful probe REPLACES the preserved row (changed percent proves replacement).
    mode = "ok";
    percent = 77;
    const replaced = await fetchProviderQuotaReports(config, true);
    expect(replaced.reports[0]?.quota.monthlyPercent).toBe(77);
    // Same-millisecond runs are possible; the changed percent above proves replacement.
    expect(replaced.reports[0]?.updatedAt).toBeGreaterThanOrEqual(goodUpdatedAt!);

    // Rows older than the last-good cap are dropped.
    mode = "fail";
    replaced.reports[0]!.updatedAt = Date.now() - 31 * 60_000;
    replaced.reports[0]!.quota.updatedAt = Date.now() - 31 * 60_000;
    const expired = await fetchProviderQuotaReports(config, true);
    expect(expired.reports).toEqual([]);

    // Disabling the provider changes the cache key, so no previous rows carry over and the
    // disabled provider is skipped by the probe dispatch: no rows at all.
    mode = "ok";
    const refreshed = await fetchProviderQuotaReports(config, true);
    expect(refreshed.reports).toHaveLength(1);
    const disabledConfig = {
      ...cursorOnlyConfig(),
      providers: { cursor: { ...cursorOnlyConfig().providers.cursor, disabled: true } },
    } as OcxConfig;
    const pruned = await fetchProviderQuotaReports(disabledConfig, true);
    expect(pruned.reports).toEqual([]);
  });

  test("Google Antigravity maps 5-hour and weekly quota from retrieveUserQuotaSummary", async () => {
    await saveCredential("google-antigravity", {
      access: "agy-summary-access",
      refresh: "agy-summary-refresh",
      expires: Date.now() + 3600_000,
      projectId: "agy-summary-project",
    });

    const seen: Array<{ url: string; auth?: string; body?: string }> = [];
    globalThis.fetch = (async () => { throw new Error("plain fetch must not be used for account bearers"); }) as typeof fetch;
    setAntigravityAccountQuotaTransportForTests({
      resolveAddresses: async () => ({ hostname: "daily-cloudcode-pa.googleapis.com", addresses: [{ address: "142.250.0.1", family: 4 }], privateNetwork: false }),
      pinnedPost: async (url, _pinned, body, _signal, requestOptions) => {
        const auth = new Headers(requestOptions?.headers).get("authorization") ?? undefined;
        seen.push({ url, auth, body: typeof body === "string" ? body : undefined });
        if (!url.endsWith("retrieveUserQuotaSummary")) return new Response("not found", { status: 404 });
        return new Response(JSON.stringify({
          groups: [
            {
              displayName: "Gemini Models",
              description: "Models within this group: Gemini Flash, Gemini Pro",
              buckets: [
                {
                  bucketId: "gemini-weekly",
                  displayName: "Weekly Limit Remaining",
                  window: "weekly",
                  resetTime: "2026-09-11T02:25:41Z",
                  remainingFraction: 0.88,
                },
                {
                  bucketId: "gemini-5h",
                  displayName: "Five Hour Limit Remaining",
                  window: "5h",
                  resetTime: "2026-09-04T12:25:41Z",
                  remainingFraction: 0.75,
                },
              ],
            },
            {
              displayName: "Claude and GPT models",
              description: "Models within this group: Claude Opus, Claude Sonnet, GPT-OSS",
              buckets: [
                {
                  bucketId: "3p-weekly",
                  displayName: "Weekly Limit Remaining",
                  window: "weekly",
                  resetTime: "2026-09-04T10:57:22Z",
                  remainingFraction: 0.95,
                },
                {
                  bucketId: "3p-5h",
                  displayName: "Five Hour Limit Remaining",
                  window: "5h",
                  resetTime: "2026-09-04T12:54:45Z",
                  remainingFraction: 1.0,
                },
              ],
            },
          ],
        }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });

    const config = {
      defaultProvider: "google-antigravity",
      providers: {
        "google-antigravity": {
          adapter: "google",
          authMode: "oauth",
          baseUrl: "https://daily-cloudcode-pa.googleapis.com",
        },
      },
    } as unknown as OcxConfig;

    const result = await fetchProviderQuotaReports(config, true);
    expect(result.reports).toHaveLength(1);
    const report = result.reports[0]!;
    expect(report.provider).toBe("google-antigravity");
    expect(report.source).toBe("google-antigravity:retrieveUserQuotaSummary");
    expect(report.quota.customWindows).toEqual([
      { label: "Gem", percent: 25, resetAt: Date.parse("2026-09-04T12:25:41Z") },
      { label: "Gem (Weekly)", percent: 12, resetAt: Date.parse("2026-09-11T02:25:41Z") },
      { label: "Cla", percent: 0, resetAt: Date.parse("2026-09-04T12:54:45Z") },
      { label: "Cla (Weekly)", percent: 5, resetAt: Date.parse("2026-09-04T10:57:22Z") },
    ]);
    expect(seen[0]?.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary");
    expect(seen[0]?.auth).toBe("Bearer agy-summary-access");
    expect(seen[0]?.body).toBe(JSON.stringify({ project: "agy-summary-project" }));
  });

  test("Google Antigravity supports nested remaining object and deduplicates custom windows", async () => {
    await saveCredential("google-antigravity", {
      access: "agy-nested-access",
      refresh: "agy-nested-refresh",
      expires: Date.now() + 3600_000,
      projectId: "agy-nested-project",
    });

    globalThis.fetch = (async () => { throw new Error("plain fetch must not be used for account bearers"); }) as typeof fetch;
    setAntigravityAccountQuotaTransportForTests({
      resolveAddresses: async () => ({ hostname: "daily-cloudcode-pa.googleapis.com", addresses: [{ address: "142.250.0.1", family: 4 }], privateNetwork: false }),
      pinnedPost: async (url) => {
        if (!url.endsWith("retrieveUserQuotaSummary")) return new Response("not found", { status: 404 });
        return new Response(JSON.stringify({
          groups: [
            {
              displayName: "Gemini Models",
              buckets: [
                {
                  bucketId: "gemini-weekly",
                  window: "weekly",
                  resetTime: "2026-09-11T00:00:00Z",
                  remaining: { remainingFraction: 0.70 },
                },
                {
                  bucketId: "gemini-5h",
                  window: "5h",
                  resetTime: "2026-09-04T08:00:00Z",
                  remaining: { remainingFraction: 0.60 },
                },
              ],
            },
            {
              displayName: "Claude and GPT models",
              buckets: [
                {
                  bucketId: "claude-3p-5h-1",
                  displayName: "Claude 5 Hour Limit",
                  window: "5h",
                  resetTime: "2026-09-04T09:00:00Z",
                  remaining: { remainingFraction: 0.90 },
                },
                {
                  bucketId: "claude-3p-5h-duplicate",
                  displayName: "GPT 5 Hour Limit",
                  window: "5h",
                  resetTime: "2026-09-04T09:30:00Z",
                  remaining: { remainingFraction: 0.50 },
                },
                {
                  bucketId: "claude-3p-weekly",
                  displayName: "Claude Weekly Limit",
                  window: "weekly",
                  resetTime: "2026-09-11T09:00:00Z",
                  remaining: { remainingFraction: 0.85 },
                },
              ],
            },
          ],
        }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });

    const config = {
      defaultProvider: "google-antigravity",
      providers: {
        "google-antigravity": {
          adapter: "google",
          authMode: "oauth",
          baseUrl: "https://daily-cloudcode-pa.googleapis.com",
        },
      },
    } as unknown as OcxConfig;

    const result = await fetchProviderQuotaReports(config, true);
    expect(result.reports).toHaveLength(1);
    const report = result.reports[0]!;
    expect(report.quota.customWindows).toEqual([
      { label: "Gem", percent: 40, resetAt: Date.parse("2026-09-04T08:00:00Z") },
      { label: "Gem (Weekly)", percent: 30, resetAt: Date.parse("2026-09-11T00:00:00Z") },
      { label: "Cla", percent: 10, resetAt: Date.parse("2026-09-04T09:00:00Z") },
      { label: "Cla (Weekly)", percent: 15, resetAt: Date.parse("2026-09-11T09:00:00Z") },
    ]);
  });

  // The provider-level Antigravity probe carries the stored account bearer. A configured
  // `baseUrl` is a routing choice for model requests, not a second source of Google's
  // accounting, so the summary probe stays pinned to Google's own host — the same guarantee
  // `fetchAntigravityUsageQuota` already makes for the per-account path.
  test("Google Antigravity does not send the account bearer to a configured baseUrl", async () => {
    await saveCredential("google-antigravity", {
      access: "agy-pinned-access",
      refresh: "agy-pinned-refresh",
      expires: Date.now() + 3600_000,
      projectId: "agy-pinned-project",
    });

    const plainFetchUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      plainFetchUrls.push(String(input));
      throw new Error("plain fetch must not be used for account bearers");
    }) as typeof fetch;

    const seen: Array<{ url: string; auth?: string; hostname: string }> = [];
    setAntigravityAccountQuotaTransportForTests({
      resolveAddresses: async (url: string) => {
        seen.push({ url, hostname: new URL(url).hostname });
        return { hostname: new URL(url).hostname, addresses: [{ address: "142.250.0.1", family: 4 }], privateNetwork: false };
      },
      pinnedPost: async (url, _pinned, _body, _signal, requestOptions) => {
        seen.push({ url, auth: new Headers(requestOptions?.headers).get("authorization") ?? undefined, hostname: new URL(url).hostname });
        if (!url.endsWith("retrieveUserQuotaSummary")) return new Response("not found", { status: 404 });
        return new Response(JSON.stringify({
          groups: [{
            displayName: "Gemini Models",
            buckets: [{ bucketId: "gemini-5h", window: "5h", resetTime: "2026-09-04T08:00:00Z", remainingFraction: 0.6 }],
          }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });

    const result = await fetchProviderQuotaReports({
      defaultProvider: "google-antigravity",
      providers: {
        "google-antigravity": {
          adapter: "google",
          authMode: "oauth",
          baseUrl: "http://127.0.0.1:1/",
        },
      },
    } as unknown as OcxConfig, true);

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]!.source).toBe("google-antigravity:retrieveUserQuotaSummary");
    // Every bearer-carrying request went to Google's own host, not the configured loopback base.
    expect(seen.map(entry => entry.hostname)).toEqual(["daily-cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com"]);
    expect(seen.find(entry => entry.auth)?.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary");
    expect(seen.find(entry => entry.auth)?.auth).toBe("Bearer agy-pinned-access");
    expect(plainFetchUrls).toEqual([]);
  });

  test("Google Antigravity refuses a redirected summary response", async () => {
    await saveCredential("google-antigravity", {
      access: "agy-redirect-access",
      refresh: "agy-redirect-refresh",
      expires: Date.now() + 3600_000,
      projectId: "agy-redirect-project",
    });
    globalThis.fetch = (async () => { throw new Error("plain fetch must not be used for account bearers"); }) as typeof fetch;

    const posted: string[] = [];
    setAntigravityAccountQuotaTransportForTests({
      resolveAddresses: async () => ({ hostname: "daily-cloudcode-pa.googleapis.com", addresses: [{ address: "142.250.0.1", family: 4 }], privateNetwork: false }),
      pinnedPost: async (url) => {
        posted.push(url);
        return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/" } });
      },
    });

    const result = await fetchProviderQuotaReports({
      defaultProvider: "google-antigravity",
      providers: {
        "google-antigravity": {
          adapter: "google",
          authMode: "oauth",
          baseUrl: "https://daily-cloudcode-pa.googleapis.com",
        },
      },
    } as unknown as OcxConfig, true);

    expect(result.reports).toEqual([]);
    // The redirect short-circuits the summary probe; the redirect target is never fetched.
    expect(posted).toEqual(["https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary"]);
  });

  describe("Google Antigravity canonical quota transport (#3781)", () => {
    const summaryUrl = "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary";
    const modelsUrl = "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels";
    const summaryBody = JSON.stringify({ groups: [{ displayName: "Gemini", buckets: [{ window: "5h", remainingFraction: 0.6 }] }] });
    const modelsBody = JSON.stringify({ models: { gemini: { quotaInfo: { remainingFraction: 0.75 } } } });
    const publicAddress = { hostname: "daily-cloudcode-pa.googleapis.com", addresses: [{ address: "142.250.0.1", family: 4 }], privateNetwork: false };
    let plainFetchCalls: string[];

    function config(baseUrl = "https://daily-cloudcode-pa.googleapis.com"): OcxConfig {
      return {
        defaultProvider: "google-antigravity",
        providers: { "google-antigravity": { adapter: "google", authMode: "oauth", baseUrl, allowPrivateNetwork: true } },
      } as OcxConfig;
    }

    beforeEach(async () => {
      await saveCredential("google-antigravity", {
        access: "agy-canonical-access", refresh: "agy-canonical-refresh", expires: Date.now() + 3600_000, projectId: "agy-canonical-project",
      });
      plainFetchCalls = [];
      globalThis.fetch = (async (input) => {
        plainFetchCalls.push(String(input));
        throw new Error("unexpected quota-owned raw fetch");
      }) as typeof fetch;
    });

    test("canonical proof accepts only the two exact Google accounting URLs", () => {
      for (const url of [summaryUrl, modelsUrl]) {
        expect(isCanonicalAntigravityQuotaUrl("google-antigravity", url)).toBe(true);
        expect(isCanonicalAntigravityQuotaUrl("custom", url)).toBe(false);
        for (const candidate of [
          "", "not a URL", url.replace("https:", "http:"),
          url.replace(".googleapis.com", ".googleapis.com.evil.example"),
          url.replace("daily-cloudcode-pa", "cloudcode-pa"),
          url.replace("https://", "https://user:pass@"),
          url.replace(".com/", ".com:443/"), url.replace(".com/", ".com:8443/"),
          url.replace("https://", "HTTPS://"), `${url}/`, `${url}/extra`,
          `${url}?token=secret`, `${url}#fragment`, ` ${url}`,
          url.replace("v1internal:", "v1internal%3A"),
          url.replace("v1internal:", "prefix/v1internal:"),
          "https://daily-cloudcode-pa.googleapis.com/v1internal:other",
          "https://198.18.0.1/v1internal:fetchAvailableModels",
          "https://127.0.0.1/v1internal:fetchAvailableModels",
          "https://169.254.169.254/v1internal:fetchAvailableModels",
        ]) expect(isCanonicalAntigravityQuotaUrl("google-antigravity", candidate)).toBe(false);
      }
    });

    for (const fallback of [false, true]) {
      test(`production proof survives reset for Fake-IP ${fallback ? "fallback" : "summary"}`, async () => {
        const resolved: Array<{ url: string; benchmark?: boolean; private?: boolean; mihomo?: boolean }> = [];
        const posted: Array<{ url: string; address: string; tls?: boolean; auth: string | null; body: string; signal: boolean }> = [];
        setAntigravityAccountQuotaTransportForTests({ isCanonicalUrl: () => false });
        setAntigravityAccountQuotaTransportForTests(null);
        // Resolver/pinned-only overrides must retain the production canonical proof.
        setAntigravityAccountQuotaTransportForTests({
          resolveAddresses: async (url, options) => {
            const policy = typeof options === "object" ? options : undefined;
            resolved.push({ url, benchmark: policy?.allowBenchmarkAddresses, private: policy?.allowPrivateNetwork, mihomo: policy?.allowMihomoIpv6FakeIp });
            if (!policy?.allowBenchmarkAddresses) throw new Error("benchmark address rejected");
            return { ...publicAddress, addresses: [{ address: "198.18.56.214", family: 4 }] };
          },
          pinnedPost: async (url, pinned, body, signal, options) => {
            posted.push({ url, address: pinned.address, tls: options?.rejectUnauthorized, auth: new Headers(options?.headers).get("authorization"), body, signal: signal instanceof AbortSignal });
            if (url === summaryUrl && fallback) return new Response(null, { status: 404 });
            return new Response(url === summaryUrl ? summaryBody : modelsBody);
          },
        });
        const result = await fetchProviderQuotaReports(config(), true);
        const urls = fallback ? [summaryUrl, modelsUrl] : [summaryUrl];
        expect(resolved).toEqual(urls.map(url => ({ url, benchmark: true, private: false, mihomo: true })));
        expect(posted).toEqual(urls.map(url => ({ url, address: "198.18.56.214", tls: true, auth: "Bearer agy-canonical-access", body: JSON.stringify({ project: "agy-canonical-project" }), signal: true })));
        expect(result.reports[0]?.source).toBe(fallback ? "google-antigravity:fetchAvailableModels" : "google-antigravity:retrieveUserQuotaSummary");
        expect(result.reports[0]?.quota.customWindows).toEqual([
          { label: "Gem", percent: fallback ? 25 : 40 },
          ...(fallback ? [{ label: "gemini", modelId: "gemini", percent: 25 }] : []),
        ]);
        expect(plainFetchCalls).toEqual([]);
      });
    }

    for (const baseUrl of ["https://custom.example/v1", "http://127.0.0.1:1/", "https://169.254.169.254/", "https://daily-cloudcode-pa.googleapis.com.evil.example/"]) {
      test(`models fallback ignores configured destination ${baseUrl}`, async () => {
        const resolved: Array<{ url: string; private?: boolean }> = [];
        const posted: string[] = [];
        setAntigravityAccountQuotaTransportForTests({
          resolveAddresses: async (url, options) => {
            resolved.push({ url, private: typeof options === "object" ? options?.allowPrivateNetwork : undefined });
            return publicAddress;
          },
          pinnedPost: async (url) => {
            posted.push(url);
            return url === summaryUrl ? new Response(null, { status: 404 }) : new Response(modelsBody);
          },
        });
        const result = await fetchProviderQuotaReports(config(baseUrl), true);
        expect(result.reports[0]?.quota.customWindows).toEqual([
          { label: "Gem", percent: 25 },
          { label: "gemini", modelId: "gemini", percent: 25 },
        ]);
        expect(resolved).toEqual([{ url: summaryUrl, private: false }, { url: modelsUrl, private: false }]);
        expect(posted).toEqual([summaryUrl, modelsUrl]);
        expect(plainFetchCalls).toEqual([]);
      });
    }

    for (const noProxy of ["daily-cloudcode-pa.googleapis.com", "*"]) {
      test(`NO_PROXY ${noProxy} keeps benchmark DNS blocked`, async () => {
        process.env.NO_PROXY = noProxy;
        const admitted: Array<boolean | undefined> = [];
        let posted = 0;
        setAntigravityAccountQuotaTransportForTests({
          resolveAddresses: async (_url, options) => {
            const allow = typeof options === "object" ? options?.allowBenchmarkAddresses : undefined;
            admitted.push(allow);
            if (!allow) throw new Error("benchmark address rejected");
            return publicAddress;
          },
          pinnedPost: async () => { posted += 1; return new Response(summaryBody); },
        });
        expect((await fetchProviderQuotaReports(config(), true)).reports).toEqual([]);
        expect(admitted).toEqual([false, false]);
        expect(posted).toBe(0);
        expect(plainFetchCalls).toEqual([]);
      });
    }

    test("resolved-address policy rejection cannot escape to raw fallback fetch", async () => {
      // The real classifier's mixed-address cases live in destination-policy-resolved.test.ts;
      // this checks that quota cannot bypass its rejection through a second transport.
      const resolved: string[] = [];
      let posted = 0;
      setAntigravityAccountQuotaTransportForTests({
        resolveAddresses: async url => { resolved.push(url); throw new Error("provider URL resolves to metadata"); },
        pinnedPost: async () => { posted += 1; return new Response(modelsBody); },
      });
      expect((await fetchProviderQuotaReports(config("https://custom.example"), true)).reports).toEqual([]);
      expect(resolved).toEqual([summaryUrl, modelsUrl]);
      expect(posted).toBe(0);
      expect(plainFetchCalls).toEqual([]);
    });

    for (const summary of ["{}", "invalid JSON"]) {
      test(`unusable summary ${summary} falls back through the fixed models transport`, async () => {
        const posted: string[] = [];
        setAntigravityAccountQuotaTransportForTests({
          resolveAddresses: async () => publicAddress,
          pinnedPost: async url => {
            posted.push(url);
            return new Response(url === summaryUrl ? summary : modelsBody);
          },
        });
        const result = await fetchProviderQuotaReports(config(), true);
        expect(result.reports[0]?.quota.customWindows).toEqual([
          { label: "Gem", percent: 25 },
          { label: "gemini", modelId: "gemini", percent: 25 },
        ]);
        expect(posted).toEqual([summaryUrl, modelsUrl]);
        expect(plainFetchCalls).toEqual([]);
      });
    }

    for (const status of [200, 500]) {
      test(`unusable models payload with HTTP ${status} produces no fabricated quota`, async () => {
        const posted: string[] = [];
        setAntigravityAccountQuotaTransportForTests({
          resolveAddresses: async () => publicAddress,
          pinnedPost: async url => {
            posted.push(url);
            return url === summaryUrl ? new Response(null, { status: 404 }) : new Response("invalid JSON", { status });
          },
        });
        expect((await fetchProviderQuotaReports(config(), true)).reports).toEqual([]);
        expect(posted).toEqual([summaryUrl, modelsUrl]);
        expect(plainFetchCalls).toEqual([]);
      });
    }

    for (const status of [302, 307, 308, 401, 403]) {
      test(`summary ${status} terminates without a models request`, async () => {
        const posted: string[] = [];
        setAntigravityAccountQuotaTransportForTests({
          resolveAddresses: async () => publicAddress,
          pinnedPost: async url => { posted.push(url); return new Response(null, { status, headers: { location: modelsUrl } }); },
        });
        expect((await fetchProviderQuotaReports(config(), true)).reports).toEqual([]);
        expect(posted).toEqual(status === 403 ? [summaryUrl, summaryUrl] : [summaryUrl]);
        expect(plainFetchCalls).toEqual([]);
      });
    }

    for (const status of [302, 307, 308]) {
      test(`models ${status} does not follow even a same-host redirect`, async () => {
        const posted: string[] = [];
        setAntigravityAccountQuotaTransportForTests({
          resolveAddresses: async () => publicAddress,
          pinnedPost: async url => {
            posted.push(url);
            return url === summaryUrl ? new Response(null, { status: 404 }) : new Response(null, { status, headers: { location: summaryUrl } });
          },
        });
        expect((await fetchProviderQuotaReports(config(), true)).reports).toEqual([]);
        expect(posted).toEqual([summaryUrl, modelsUrl]);
        expect(plainFetchCalls).toEqual([]);
      });
    }
  });

});
