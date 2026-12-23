/**
 * #9307: Kiro grants bonus pools (e.g. FIRST_UPGRADE_TRIAL) on top of the plan. An account whose
 * plan is spent but whose active bonus is not must stay routable and must not read as 100%.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { cachedProviderQuotaIsExhausted } from "../../../src/combos/resolve";
import { sanitizeKiroQuota } from "../../../src/providers/kiro-account-state-disk";
import { clearKiroAccountUsageState, fetchKiroUsageSnapshot } from "../../../src/providers/kiro-usage";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  clearKiroAccountUsageState();
});

const context = { accountId: "acct-1", access: "tok-1",
  profileArn: "arn:aws:codewhisperer:us-east-1:123456789012:profile/TEST" };
const nowSec = () => Date.now() / 1000;

function stub(payload: unknown): void {
  globalThis.fetch = (async () => new Response(JSON.stringify(payload), {
    status: 200, headers: { "content-type": "application/json" },
  })) as unknown as typeof fetch;
}

function bonus(extra: Record<string, unknown> = {}) {
  return { bonusType: "FIRST_UPGRADE_TRIAL", currentUsage: 238.73, usageLimit: 500, status: "ACTIVE",
    expiresAt: nowSec() + 30 * 86_400, ...extra };
}

/** The shape from the issue: plan 961/961, overage disabled, bonus 238.73/500 still active. */
function payload(bonuses: unknown[], extra: Record<string, unknown> = {}) {
  return {
    nextDateReset: nowSec() + 10 * 86_400,
    overageConfiguration: { overageStatus: "DISABLED" },
    usageBreakdownList: [{
      resourceType: "CREDIT", currentUsage: 961, currentUsageWithPrecision: 961,
      usageLimit: 961, usageLimitWithPrecision: 961, bonuses, ...extra,
    }],
  };
}

describe("#9307 Kiro bonus credits", () => {
  test("a spent plan with an active bonus left is neither exhausted nor 100%", async () => {
    stub(payload([bonus()]));
    const snapshot = await fetchKiroUsageSnapshot(context);
    expect(snapshot?.exhausted).toBe(false);
    expect(snapshot?.quota.monthlyPercent).toBeCloseTo((961 + 238.73) / (961 + 500) * 100, 3);
    expect(snapshot?.quota.kiroCreditPools?.total).toEqual({ used: 1199.73, limit: 1461 });
    expect(snapshot?.quota.kiroCreditPools?.bonus).toEqual({ used: 238.73, limit: 500 });
    expect(snapshot?.quota.kiroCreditsUsed).toBe(961);
    expect(snapshot?.quota.kiroCreditsLimit).toBe(961);
    const window = snapshot?.quota.customWindows?.find(row => row.label === "Bonus credits");
    expect(window?.percent).toBeCloseTo(47.746, 3);
    expect(window?.resetAt).toBeGreaterThan(Date.now());
  });

  test("a nearly spent bonus stays under 100% while any credit remains", async () => {
    stub(payload([bonus({ currentUsage: 499.99 })]));
    const snapshot = await fetchKiroUsageSnapshot(context);
    expect(snapshot?.exhausted).toBe(false);
    expect(snapshot!.quota.monthlyPercent!).toBeLessThan(100);
  });

  test("a fully spent bonus leaves the account exhausted", async () => {
    stub(payload([bonus({ currentUsage: 500 })]));
    const snapshot = await fetchKiroUsageSnapshot(context);
    expect(snapshot?.exhausted).toBe(true);
    expect(snapshot?.quota.monthlyPercent).toBe(100);
  });

  test("a spent bonus does not gate quota routing while plan credits remain", async () => {
    stub(payload([bonus({ currentUsage: 500 })], { currentUsage: 480, currentUsageWithPrecision: 480 }));
    const snapshot = await fetchKiroUsageSnapshot(context);
    expect(snapshot?.exhausted).toBe(false);
    expect(snapshot?.quota.customWindows).toBeUndefined();
    expect(cachedProviderQuotaIsExhausted(snapshot!.quota)).toBe(false);
    stub(payload([bonus()]));
    expect(cachedProviderQuotaIsExhausted((await fetchKiroUsageSnapshot(context))!.quota)).toBe(false);
  });

  test("an expired or inactive bonus does not count", async () => {
    for (const stale of [bonus({ expiresAt: nowSec() - 60 }), bonus({ status: "EXPIRED" }), bonus({ status: undefined })]) {
      stub(payload([stale]));
      const snapshot = await fetchKiroUsageSnapshot(context);
      expect(snapshot?.exhausted).toBe(true);
      expect(snapshot?.quota.monthlyPercent).toBe(100);
      expect(snapshot?.quota.customWindows).toBeUndefined();
    }
  });

  test("several active bonuses pool together and the earliest expiry is the window's reset", async () => {
    const soon = nowSec() + 86_400;
    stub(payload([bonus({ currentUsage: 100, usageLimit: 100, expiresAt: soon }), bonus({ currentUsage: 0, usageLimit: 50 })]));
    const snapshot = await fetchKiroUsageSnapshot(context);
    expect(snapshot?.exhausted).toBe(false);
    const window = snapshot?.quota.customWindows?.find(row => row.label === "Bonus credits");
    expect(window?.percent).toBeCloseTo(100 * 100 / 150, 3);
    expect(window?.resetAt).toBe(Math.round(soon * 1000));
  });

  test("an active free trial with credits left also keeps the account out of exhaustion", async () => {
    stub(payload([], { freeTrialInfo: { freeTrialStatus: "ACTIVE", currentUsage: 10, usageLimit: 500 } }));
    const live = await fetchKiroUsageSnapshot(context);
    expect(live?.exhausted).toBe(false);
    expect(cachedProviderQuotaIsExhausted(live!.quota)).toBe(false);
    stub(payload([], { freeTrialInfo: { freeTrialStatus: "EXPIRED", currentUsage: 10, usageLimit: 500 } }));
    const expired = await fetchKiroUsageSnapshot(context);
    expect(expired?.exhausted).toBe(true);
    expect(cachedProviderQuotaIsExhausted(expired!.quota)).toBe(true);
  });

  test("a spent free trial does not gate quota routing while plan credits remain", async () => {
    stub(payload([], { currentUsage: 100, currentUsageWithPrecision: 100,
      freeTrialInfo: { freeTrialStatus: "ACTIVE", currentUsage: 500, usageLimit: 500 } }));
    const snapshot = await fetchKiroUsageSnapshot(context);
    expect(snapshot?.exhausted).toBe(false);
    expect(cachedProviderQuotaIsExhausted(snapshot!.quota)).toBe(false);
  });

  test("overage still keeps a fully spent account serving", async () => {
    stub({ ...payload([bonus({ currentUsage: 500 })]), overageConfiguration: { overageStatus: "ENABLED" } });
    expect((await fetchKiroUsageSnapshot(context))?.exhausted).toBe(false);
  });

  test("the bonus window survives the persisted-quota sanitizer", async () => {
    stub(payload([bonus()]));
    const snapshot = await fetchKiroUsageSnapshot(context);
    const saved = sanitizeKiroQuota(snapshot!.quota);
    expect(saved.customWindows).toEqual(snapshot!.quota.customWindows);
    expect(saved.kiroCreditPools).toEqual(snapshot!.quota.kiroCreditPools);
    expect(saved.monthlyPercent).toBe(snapshot!.quota.monthlyPercent);
  });
});
