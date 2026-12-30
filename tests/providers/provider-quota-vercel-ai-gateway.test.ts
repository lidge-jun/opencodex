import { afterEach, beforeEach, expect, test } from "bun:test";
import { clearProviderQuotaCache, fetchProviderQuotaReports } from "../../src/providers/quota";
import type { OcxConfig } from "../../src/types";

const originalFetch = globalThis.fetch;
const config = (baseUrl: string): OcxConfig => ({
  defaultProvider: "vercel-ai-gateway",
  providers: { "vercel-ai-gateway": { adapter: "openai-chat", authMode: "key", baseUrl, apiKey: "vercel-secret" } },
}) as OcxConfig;
const credits = (windowHours: number) => ({
  balance: "2.5",
  token_pass: {
    granted: "5",
    remaining: "4",
    resets_at: "2027-01-29T08:00:00.000Z",
    window: {
      limit: "1",
      used: "0.25",
      started_at: "2026-12-30T14:00:00.000Z",
      resets_at: new Date(Date.parse("2026-12-30T14:00:00.000Z") + windowHours * 3_600_000).toISOString(),
    },
  },
  total_used: "1",
});

beforeEach(() => clearProviderQuotaCache());
afterEach(() => { globalThis.fetch = originalFetch; clearProviderQuotaCache(); });

test("Vercel AI Gateway maps the token pass to 5h and monthly rows", async () => {
  const seen: Array<{ url: string; authorization: string | null; redirect?: RequestRedirect }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization"), redirect: init?.redirect });
    return Response.json(credits(5));
  }) as typeof fetch;
  const result = await fetchProviderQuotaReports(config("https://ai-gateway.vercel.sh/v1/"), true);
  expect(seen).toEqual([{ url: "https://ai-gateway.vercel.sh/v1/credits", authorization: "Bearer vercel-secret", redirect: "error" }]);
  expect(result.reports[0]?.source).toBe("vercel-ai-gateway:credits");
  expect(result.reports[0]?.quota).toMatchObject({
    fiveHourPercent: 25,
    fiveHourResetAt: Date.parse("2026-12-30T19:00:00.000Z"),
    monthlyPercent: 20,
    monthlyResetAt: Date.parse("2027-01-29T08:00:00.000Z"),
    customWindows: [{ label: "Credit balance ($2.50)", percent: 0 }],
  });

  clearProviderQuotaCache();
  globalThis.fetch = (async () => Response.json(credits(1))) as typeof fetch;
  const hourly = await fetchProviderQuotaReports(config("https://ai-gateway.vercel.sh/v1"), true);
  expect(hourly.reports[0]?.quota.fiveHourPercent).toBeUndefined();
  expect(hourly.reports[0]?.quota.customWindows?.[0]).toMatchObject({ label: "Token pass window ($1.00)", percent: 25 });
});

test("Vercel AI Gateway never sends the key to a lookalike or non-HTTPS host", async () => {
  const seen: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    seen.push(String(input));
    return Response.json(credits(5));
  }) as typeof fetch;
  for (const url of ["https://ai-gateway.vercel.sh.attacker.example/v1", "http://ai-gateway.vercel.sh/v1", "https://ai-gateway.vercel.sh:444/v1"]) {
    const result = await fetchProviderQuotaReports(config(url), true);
    expect(result.reports).toEqual([]);
  }
  expect(seen).toEqual([]);
});
