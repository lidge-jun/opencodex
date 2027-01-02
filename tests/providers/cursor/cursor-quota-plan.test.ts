import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCredential } from "../../../src/oauth/store";
import {
  clearAccountQuotaCache,
  clearProviderQuotaCache,
  fetchProviderAccountQuotas,
  fetchProviderQuotaReports,
} from "../../../src/providers/quota";
import { fetchCursorQuota } from "../../../src/providers/quota/cursor";
import { projectUnifiedQuotas } from "../../../src/providers/quota-unified/unified-projection";
import { readQuotaPool } from "../../../src/quota-pool/assemble";
import { ensureQuotaPoolIdentity } from "../../../src/quota-pool/identity";
import type { OcxConfig } from "../../../src/types";
import { QuotaPoolSchema } from "../../helpers/quota-pool-schema";

const originalFetch = globalThis.fetch;
const originalHome = process.env.OPENCODEX_HOME;

let tempHome = "";

function cursorConfig(): OcxConfig {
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

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), "ocx-cursor-plan-"));
  process.env.OPENCODEX_HOME = tempHome;
  clearProviderQuotaCache();
  clearAccountQuotaCache("cursor");
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearProviderQuotaCache();
  clearAccountQuotaCache("cursor");
  if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = originalHome;
  if (tempHome) rmSync(tempHome, { recursive: true, force: true });
});

describe("Cursor GetPlanInfo and legacy SuperGrok subscription probe", () => {
  test("maps INCLUDED_USAGE_PERIOD_WEEKLY to weekly slot and surfaces plan + keptLegacyPlanName + supergrok-heavy", async () => {
    const weeklyReset = 1_771_200_000_000;
    const cycleEnd = 1_773_600_000_000;
    const seen: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      seen.push(url.split("/").at(-1) ?? url);
      expect(init?.redirect).toBe("error");
      if (url.endsWith("GetCurrentPeriodUsage")) {
        return Response.json({
          planUsage: {
            totalPercentUsed: 34.5,
            autoPercentUsed: 12,
            apiPercentUsed: 51,
          },
          billingCycleEnd: String(cycleEnd),
        });
      }
      if (url.endsWith("GetPlanInfo")) {
        return Response.json({
          planInfo: {
            planName: "Ultra",
            price: "$200/mo",
            includedUsagePeriod: "INCLUDED_USAGE_PERIOD_WEEKLY",
            includedUsageResetsAt: String(weeklyReset),
            billingCycleEnd: String(cycleEnd),
            keptLegacyPlanName: "SuperGrok Heavy",
          },
          isMerged: true,
        });
      }
      if (url.endsWith("GetUnificationLegacySuperGrokPlan")) {
        return Response.json({
          plan: "supergrok-heavy",
          legacyTeamSeat: false,
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const result = await fetchCursorQuota("cursor", "cursor-access-token");
    expect(result).not.toBeNull();
    expect(result?.source).toBe("cursor:period-usage");
    expect(result?.reverseEngineered).toBe(true);
    expect(result?.quota.weeklyPercent).toBe(34.5);
    expect(result?.quota.weeklyResetAt).toBe(weeklyReset);
    expect(result?.quota.monthlyPercent).toBeUndefined();
    expect(result?.quota.monthlyResetAt).toBeUndefined();
    expect(result?.quota.customWindows).toEqual([
      { label: "First-party models", percent: 12, resetAt: weeklyReset },
      { label: "API usage", percent: 51, resetAt: weeklyReset },
    ]);
    expect(result?.quota.planLabel).toBe("Ultra (SuperGrok Heavy)");
    expect(result?.quota.cursorPlan).toEqual({
      planName: "Ultra",
      price: "$200/mo",
      includedUsagePeriod: "weekly",
      includedUsageResetsAt: weeklyReset,
      billingCycleEnd: cycleEnd,
      keptLegacyPlanName: "SuperGrok Heavy",
      isMerged: true,
      legacySuperGrokPlan: "supergrok-heavy",
      legacyTeamSeat: false,
    });
    expect(seen).toEqual([
      "GetCurrentPeriodUsage",
      "GetPlanInfo",
      "GetUnificationLegacySuperGrokPlan",
    ]);
  });

  test("keeps INCLUDED_USAGE_PERIOD_MONTHLY in monthly slot and surfaces legacySuperGrokPlan when keptLegacyPlanName is absent", async () => {
    const cycleEnd = 1_773_600_000_000;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("GetCurrentPeriodUsage")) {
        return Response.json({
          planUsage: { totalPercentUsed: 62 },
          billingCycleEnd: String(cycleEnd),
        });
      }
      if (url.endsWith("GetPlanInfo")) {
        return Response.json({
          planInfo: {
            planName: "Pro",
            price: "$20/mo",
            includedUsagePeriod: "INCLUDED_USAGE_PERIOD_MONTHLY",
            billingCycleEnd: String(cycleEnd),
          },
          isMerged: false,
        });
      }
      if (url.endsWith("GetUnificationLegacySuperGrokPlan")) {
        return Response.json({
          plan: "supergrok-heavy",
          legacyTeamSeat: true,
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const result = await fetchCursorQuota("cursor", "cursor-access-token");
    expect(result?.quota.monthlyPercent).toBe(62);
    expect(result?.quota.monthlyResetAt).toBe(cycleEnd);
    expect(result?.quota.weeklyPercent).toBeUndefined();
    expect(result?.quota.planLabel).toBe("Pro (supergrok-heavy)");
    expect(result?.quota.cursorPlan).toEqual({
      planName: "Pro",
      price: "$20/mo",
      includedUsagePeriod: "monthly",
      billingCycleEnd: cycleEnd,
      isMerged: false,
      legacySuperGrokPlan: "supergrok-heavy",
      legacyTeamSeat: true,
    });
  });

  test("degrades gracefully to monthly quota when GetPlanInfo and GetUnificationLegacySuperGrokPlan fail or time out", async () => {
    const cycleEnd = 1_771_077_734_000;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("GetCurrentPeriodUsage")) {
        return Response.json({
          planUsage: { totalPercentUsed: 25 },
          billingCycleEnd: String(cycleEnd),
        });
      }
      if (url.endsWith("GetPlanInfo")) {
        return new Response("upstream error", { status: 503 });
      }
      if (url.endsWith("GetUnificationLegacySuperGrokPlan")) {
        throw new DOMException("timed out", "TimeoutError");
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const result = await fetchCursorQuota("cursor", "cursor-access-token");
    expect(result?.source).toBe("cursor:period-usage");
    expect(result?.quota.monthlyPercent).toBe(25);
    expect(result?.quota.monthlyResetAt).toBe(cycleEnd);
    expect(result?.quota.weeklyPercent).toBeUndefined();
    expect(result?.quota.planLabel).toBeUndefined();
    expect(result?.quota.cursorPlan).toBeUndefined();
  });

  test("preserves distinct legacy labels, sanitizes controls/emails, avoids monthly billingCycleEnd on weekly reset, and catches auth-usage errors", async () => {
    const cycleEnd = 1_773_600_000_000;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("GetCurrentPeriodUsage")) {
        return Response.json({
          planUsage: { totalPercentUsed: 18 },
          billingCycleEnd: String(cycleEnd),
        });
      }
      if (url.endsWith("GetPlanInfo")) {
        return Response.json({
          planInfo: {
            planName: "Ultra\n\u009b[31mPlan\u202e",
            price: "owner@example.com",
            includedUsagePeriod: "INCLUDED_USAGE_PERIOD_WEEKLY",
            billingCycleEnd: String(cycleEnd),
            keptLegacyPlanName: "Pro Legacy",
          },
          isMerged: true,
        });
      }
      if (url.endsWith("GetUnificationLegacySuperGrokPlan")) {
        return Response.json({ plan: "supergrok-heavy", legacyTeamSeat: true });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const weekly = await fetchCursorQuota("cursor", "cursor-access-token");
    expect(weekly?.quota.weeklyPercent).toBe(18);
    expect(weekly?.quota.weeklyResetAt).toBeUndefined();
    expect(weekly?.quota.planLabel).toBe("Ultra [31mPlan (Pro Legacy, supergrok-heavy)");
    expect(weekly?.quota.cursorPlan?.price).toBeUndefined();

    globalThis.fetch = (async () => {
      throw new DOMException("network failed", "AbortError");
    }) as typeof fetch;
    expect(await fetchCursorQuota("cursor", "cursor-access-token")).toBeNull();
  });

  test("projects weekly window and plan label through unified quotas and quota pool", async () => {
    await saveCredential("cursor", {
      access: "cursor-access-secret",
      refresh: "cursor-refresh-secret",
      expires: Date.now() + 3600_000,
      accountId: "acct-weekly",
      email: "weekly@example.com",
    });
    const weeklyReset = Date.now() + 4 * 86_400_000;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("GetCurrentPeriodUsage")) {
        return Response.json({ planUsage: { totalPercentUsed: 41 } });
      }
      if (url.endsWith("GetPlanInfo")) {
        return Response.json({
          planInfo: {
            planName: "Ultra",
            includedUsagePeriod: "INCLUDED_USAGE_PERIOD_WEEKLY",
            includedUsageResetsAt: String(weeklyReset),
            keptLegacyPlanName: "SuperGrok Heavy",
          },
          isMerged: true,
        });
      }
      if (url.endsWith("GetUnificationLegacySuperGrokPlan")) {
        return Response.json({ plan: "supergrok-heavy", legacyTeamSeat: false });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const config = cursorConfig();
    const reports = await fetchProviderQuotaReports(config, true);
    expect(reports.reports[0]?.quota.weeklyPercent).toBe(41);
    expect(reports.reports[0]?.quota.planLabel).toBe("Ultra (SuperGrok Heavy)");

    await fetchProviderAccountQuotas("cursor", true, config.providers.cursor);

    const unified = await projectUnifiedQuotas(config, { provider: "cursor", refresh: false });
    const cursorProvider = unified.providers.find(p => p.provider === "cursor");
    expect(cursorProvider?.windows.some(w => w.kind === "weekly" && w.usedPercent === 41)).toBe(true);
    expect(cursorProvider?.windows.some(w => w.kind === "monthly")).toBe(false);
    expect(cursorProvider?.accounts[0]?.plan).toBe("Ultra (SuperGrok Heavy)");

    await ensureQuotaPoolIdentity();
    const poolResult = await readQuotaPool(config);
    expect(poolResult.ok).toBe(true);
    if (!poolResult.ok) throw new Error(poolResult.error);
    expect(() => QuotaPoolSchema.parse(poolResult.pool)).not.toThrow();
    const poolProvider = poolResult.pool.providers.find(p => p.provider === "cursor");
    const poolAccount = poolProvider?.accounts[0];
    expect(poolAccount?.plan).toBe("Ultra (SuperGrok Heavy)");
    expect(poolAccount?.windows.some(w => w.kind === "weekly" && w.usedPercent === 41)).toBe(true);
  });
});
