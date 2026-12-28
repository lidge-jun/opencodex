import { afterEach, beforeEach, expect, test } from "bun:test";
import { pickComboTarget } from "../../src/combos";
import { clearProviderQuotaCache, fetchProviderApiKeyQuotas, fetchProviderQuotaReports } from "../../src/providers/quota";
import { cachedApiKeyQuota, clearProviderApiKeyQuotaCache } from "../../src/providers/quota-key-accounts";
import type { OcxConfig } from "../../src/types";

const originalFetch = globalThis.fetch;

const synthetic = (): OcxConfig => ({
  defaultProvider: "synthetic",
  providers: {
    synthetic: {
      adapter: "openai-chat", authMode: "key", baseUrl: "https://api.synthetic.new/openai/v1", apiKey: "test-secret",
    },
  },
}) as OcxConfig;

const withFallback = (): OcxConfig => ({
  ...synthetic(),
  providers: {
    ...synthetic().providers,
    fallback: { adapter: "openai-chat", baseUrl: "https://fallback.example/v1", apiKey: "fallback-key" },
  },
  combos: { "quota-scope": { strategy: "failover", targets: [
    { provider: "synthetic", model: "primary-model" }, { provider: "fallback", model: "fallback-model" },
  ] } },
}) as OcxConfig;

beforeEach(() => { clearProviderQuotaCache(); clearProviderApiKeyQuotaCache(); });
afterEach(() => { globalThis.fetch = originalFetch; clearProviderQuotaCache(); clearProviderApiKeyQuotaCache(); });

// The body reported in #10126; only the subscription and search counts are changed.
const body = {
  subscription: { limit: 500, requests: 125, renewsAt: "2026-12-23T00:39:26Z" },
  search: { hourly: { limit: 250, requests: 50, renewsAt: "2026-12-22T20:39:26Z" } },
  planWeeklyLimit: { nextRegenAt: "2026-12-22T20:40:06Z", percentRemaining: 31.18, nextRegenPercent: 2 },
};
const subscription = { label: "Subscription", percent: 25, resetAt: Date.parse("2026-12-23T00:39:26Z") };
const search = { label: "Search hourly", percent: 20, resetAt: Date.parse("2026-12-22T20:39:26Z") };

async function read(response: unknown, config = synthetic()) {
  clearProviderQuotaCache(); // Otherwise an unreadable body returns the last good one.
  globalThis.fetch = (async () => Response.json(response)) as typeof fetch;
  return { config, quota: (await fetchProviderQuotaReports(config, true)).reports[0]?.quota };
}

test("Synthetic maps every window, and never the next regeneration as a reset", async () => {
  for (const response of [body, { data: body }]) {
    const { quota } = await read(response);
    expect(quota?.weeklyPercent).toBeCloseTo(68.82, 10);
    expect(quota).not.toHaveProperty("weeklyResetAt");
    expect(quota).not.toHaveProperty("fiveHourPercent");
    expect(quota?.customWindows).toEqual([subscription, search]);
  }
});

test.each([
  ["zero", { limit: 0, requests: 3 }],
  ["negative", { limit: -5, requests: 3 }],
  ["missing", { requests: 3 }],
  ["null", { limit: null, requests: 3 }],
  ["not a number", { limit: "many", requests: 3 }],
  ["present, but without a count", { limit: 500 }],
  ["present, but with a negative count", { limit: 500, requests: -1 }],
])("Synthetic: a counter whose limit is %s gives no window and keeps the others", async (_name, counter) => {
  const badSubscription = await read({ ...body, subscription: counter });
  expect(badSubscription.quota?.customWindows).toEqual([search]);
  expect(badSubscription.quota?.weeklyPercent).toBeCloseTo(68.82, 10);

  const badSearch = await read({ ...body, search: { hourly: counter } });
  expect(badSearch.quota?.customWindows).toEqual([subscription]);
  expect(badSearch.quota?.weeklyPercent).toBeCloseTo(68.82, 10);

  expect((await read({ subscription: counter, search: { hourly: counter } })).quota).toBeUndefined();
});

test("Synthetic: each window is read on its own", async () => {
  expect((await read({ subscription: body.subscription })).quota?.customWindows).toEqual([subscription]);
  expect((await read({ search: body.search })).quota?.customWindows).toEqual([search]);
  const weekly = await read({ planWeeklyLimit: { percentRemaining: 0 } });
  expect(weekly.quota?.weeklyPercent).toBe(100);
  expect(weekly.quota).not.toHaveProperty("customWindows");
  expect((await read({ planWeeklyLimit: { nextRegenPercent: 2 } })).quota).toBeUndefined();
});

test("Synthetic: an unusable renewsAt keeps the window, and a count over the limit stops at 100", async () => {
  const { quota } = await read({ subscription: { limit: 500, requests: 750, renewsAt: "soon" } });
  expect(quota?.customWindows).toEqual([{ label: "Subscription", percent: 100 }]);
});

test("Synthetic: the older percentages win when a body has both", async () => {
  const { quota } = await read({ ...body, rollingFiveHourLimit: 10, weeklyTokenLimit: 20, search: { hourly: 30 } });
  expect(quota).toMatchObject({ fiveHourPercent: 10, weeklyPercent: 20 });
  expect(quota?.customWindows).toEqual([subscription, { label: "Search hourly", percent: 30 }]);
});

test("Synthetic: routing skips a spent subscription or weekly limit, not a spent search limit", async () => {
  const resetAt = new Date(Date.now() + 3_600_000).toISOString();
  const spent = { limit: 250, requests: 250, renewsAt: resetAt };
  const target = async (response: unknown) => {
    const { config } = await read(response, withFallback());
    return pickComboTarget(config, "quota-scope")?.target.provider;
  };
  expect(await target({ ...body, search: { hourly: spent } })).toBe("synthetic");
  expect(await target({ ...body, subscription: spent })).toBe("fallback");
  expect(await target({ ...body, planWeeklyLimit: { percentRemaining: 0 } })).toBe("fallback");
});

test("Synthetic: per-key cached ranking keeps Subscription counter and excludes counter-shaped Search hourly", async () => {
  globalThis.fetch = (async () => Response.json({
    ...body,
    search: { hourly: { limit: 250, requests: 250, renewsAt: "2026-12-22T20:39:26Z" } },
  })) as typeof fetch;
  const config = synthetic();
  const rows = await fetchProviderApiKeyQuotas(config, "synthetic", true);
  expect(rows[0]?.quota?.customWindows).toEqual([
    subscription,
    { label: "Search hourly", percent: 100, resetAt: Date.parse("2026-12-22T20:39:26Z") },
  ]);
  const selectionQuota = cachedApiKeyQuota("synthetic", config.providers.synthetic!, rows[0]!.keyId, "test-secret");
  expect(selectionQuota?.weeklyPercent).toBeCloseTo(68.82, 10);
  expect(selectionQuota?.customWindows).toEqual([subscription]);
});
