import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routedCapacityFromReports } from "../../src/codex/desktop-compatibility/routed-capacity";
import { saveConfig } from "../../src/config";
import { clearKeyCooldowns, selectProactiveApiKey } from "../../src/providers/key-failover";
import { clearProviderQuotaCache, fetchProviderApiKeyQuotas, fetchProviderQuotaReports, providerApiKeyQuotaMode } from "../../src/providers/quota";
import { heldProviderQuotaReports } from "../../src/providers/quota/report-cache";
import { providerQuotaWindows } from "../../src/quota-pool/assemble";
import { providerRoutingQuota } from "../../src/server/management/provider-routing-quota";
import type { OcxConfig } from "../../src/types";

const originalFetch = globalThis.fetch;
const config = (baseUrl = "https://ai-gateway.vercel.sh/v1"): OcxConfig => ({
  port: 0,
  defaultProvider: "vercel-ai-gateway",
  providers: { "vercel-ai-gateway": { adapter: "openai-chat", authMode: "key", baseUrl, apiKey: "vercel-secret" } },
});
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

function respondWith(handler: (...args: Parameters<typeof fetch>) => Promise<Response>) {
  globalThis.fetch = Object.assign(handler, { preconnect: originalFetch.preconnect });
}

async function refresh(body: unknown, status = 200) {
  respondWith(async () => Response.json(body, { status }));
  return (await fetchProviderQuotaReports(config(), true)).reports;
}

test("Vercel AI Gateway maps the token pass to 5h and monthly rows", async () => {
  const seen: Array<{ url: string; authorization: string | null; redirect?: RequestRedirect }> = [];
  respondWith(async (input, init) => {
    seen.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization"), redirect: init?.redirect });
    return Response.json(credits(5));
  });
  const result = await fetchProviderQuotaReports(config("https://ai-gateway.vercel.sh/v1/"), true);
  expect(seen).toEqual([{ url: "https://ai-gateway.vercel.sh/v1/credits", authorization: "Bearer vercel-secret", redirect: "error" }]);
  expect(result.reports[0]?.source).toBe("vercel-ai-gateway:credits");
  expect(result.reports[0]?.quota).toMatchObject({
    fiveHourPercent: 25,
    fiveHourResetAt: Date.parse("2026-12-30T19:00:00.000Z"),
    monthlyPercent: 20,
    monthlyResetAt: Date.parse("2027-01-29T08:00:00.000Z"),
    unknownBudgetWindows: [{ label: "Credit balance ($2.50)" }],
  });
  expect(result.reports[0]?.quota.customWindows).toBeUndefined();

  clearProviderQuotaCache();
  respondWith(async () => Response.json(credits(1)));
  const hourly = await fetchProviderQuotaReports(config("https://ai-gateway.vercel.sh/v1"), true);
  expect(hourly.reports[0]?.quota.fiveHourPercent).toBeUndefined();
  expect(hourly.reports[0]?.quota.customWindows?.[0]).toMatchObject({ label: "Token pass window ($1.00)", percent: 25 });
  expect(hourly.reports[0]?.quota.unknownBudgetWindows).toEqual([{ label: "Credit balance ($2.50)" }]);
});

test("Vercel AI Gateway recognizes an idle five-hour window without inventing a reset", async () => {
  const window = { limit: "4", used: "0", started_at: null, resets_at: null };
  const [idle] = await refresh({ balance: "0", token_pass: { remaining: "15", window } });
  expect(idle?.quota.fiveHourPercent).toBe(0);
  expect(idle?.quota.fiveHourResetAt).toBeUndefined();
  expect(idle?.quota.customWindows).toBeUndefined();
  expect(idle?.quota.monthlyPercent).toBe(25);

  for (const started_at of [undefined, "invalid"]) {
    const [other] = await refresh({ token_pass: { window: { ...window, started_at } } });
    expect(other?.quota.fiveHourPercent).toBeUndefined();
    expect(other?.quota.customWindows).toEqual([{ label: "Token pass window ($4.00)", percent: 0 }]);
  }
});

test("Vercel AI Gateway uses the pass grant before the five-hour limit and shows dollars without either", async () => {
  const { window, resets_at } = credits(5).token_pass;
  const pass = { remaining: "3", resets_at, window };
  const [inferred] = await refresh({ token_pass: pass });
  expect(inferred?.quota.monthlyPercent).toBe(40);
  const [explicit] = await refresh({ token_pass: { ...pass, granted: "12" } });
  expect(explicit?.quota.monthlyPercent).toBe(75);
  const [noWindow] = await refresh({ token_pass: { ...pass, window: null } });
  expect(noWindow?.quota.monthlyPercent).toBeUndefined();
  expect(noWindow?.quota.unknownBudgetWindows).toEqual([{ label: "Monthly Token Pass ($3.00 left)", resetAt: Date.parse(resets_at) }]);
  const [unknown] = await refresh({ token_pass: { ...pass, remaining: null } });
  expect(unknown?.quota.fiveHourPercent).toBe(25);
  expect(unknown?.quota.monthlyPercent).toBeUndefined();
  expect(unknown?.quota.unknownBudgetWindows).toBeUndefined();

  const [mixed] = await refresh({ balance: "2.5", token_pass: { ...pass, window: null } });
  expect(mixed?.quota.unknownBudgetWindows).toEqual([
    { label: "Monthly Token Pass ($3.00 left)", resetAt: Date.parse(resets_at) },
    { label: "Credit balance ($2.50)" },
  ]);
  for (const invalid of [{ granted: "0x10" }, { remaining: "0x01" }]) {
    const [row] = await refresh({ token_pass: { ...pass, ...invalid } });
    expect(row?.quota.monthlyPercent).toBeUndefined();
    expect(row?.quota.fiveHourPercent).toBe(25);
  }
  for (const invalid of [{ limit: "0x10" }, { used: "0x01" }]) {
    const [row] = await refresh({ token_pass: { ...pass, granted: "12", window: { ...window, ...invalid } } });
    expect(row?.quota.fiveHourPercent).toBeUndefined();
    expect(row?.quota.monthlyPercent).toBe(75);
  }
});

test("Vercel AI Gateway clears a paid balance only on confirmed depletion or a hard refusal", async () => {
  const paid = { balance: "2.5", token_pass: null };
  const previous = await refresh(paid);
  expect(previous[0]?.quota.unknownBudgetWindows).toEqual([{ label: "Credit balance ($2.50)" }]);
  expect(previous[0]?.quota.customWindows).toBeUndefined();
  const cfg = config();
  const readKey = async () => (await fetchProviderApiKeyQuotas(cfg, cfg.defaultProvider, true))[0];
  expect((await readKey())?.quota?.unknownBudgetWindows).toEqual(previous[0]?.quota.unknownBudgetWindows);
  for (const body of [
    { token_pass: null }, { balance: "bad", token_pass: null }, { balance: "0" },
    { balance: "0x0", token_pass: null }, { balance: "0x10", token_pass: null },
    { balance: "0", token_pass: false }, { balance: "0", token_pass: { remaining: null } },
  ]) expect(await refresh(body)).toEqual(previous);
  for (const status of [408, 429, 503]) expect(await refresh({}, status)).toEqual(previous);
  expect(await refresh({ balance: "0", token_pass: null })).toEqual([]);
  const empty = await readKey();
  expect(empty?.quota).toBeNull();
  expect(empty?.unavailable).toBeUndefined();
  expect(await refresh(paid)).toHaveLength(1);
  expect(await refresh({ balance: -1, token_pass: null })).toEqual([]);
  expect(await refresh(paid)).toHaveLength(1);
  expect(await refresh({}, 403)).toEqual([]);

  const provider = cfg.providers[cfg.defaultProvider]!;
  respondWith(async () => {
    provider.apiKey = "replacement-key";
    return Response.json(paid);
  });
  expect((await fetchProviderQuotaReports(cfg, true)).reports).toEqual([]);

  const previousKey = process.env.OCX_TEST_VERCEL_QUOTA_KEY;
  try {
    provider.apiKey = "${OCX_TEST_VERCEL_QUOTA_KEY}";
    process.env.OCX_TEST_VERCEL_QUOTA_KEY = "first-key";
    respondWith(async () => Response.json(paid));
    expect((await fetchProviderQuotaReports(cfg, true)).reports).toHaveLength(1);
    expect(heldProviderQuotaReports(cfg).reports).toHaveLength(1);
    process.env.OCX_TEST_VERCEL_QUOTA_KEY = "second-key";
    expect(heldProviderQuotaReports(cfg).reports).toEqual([]);
  } finally {
    if (previousKey === undefined) delete process.env.OCX_TEST_VERCEL_QUOTA_KEY;
    else process.env.OCX_TEST_VERCEL_QUOTA_KEY = previousKey;
  }
});

test("Vercel AI Gateway pass exhaustion never ranks keys or contributes pool capacity", async () => {
  const previous = process.env.OPENCODEX_HOME;
  const home = mkdtempSync(join(tmpdir(), "ocx-vercel-quota-"));
  process.env.OPENCODEX_HOME = home;
  clearKeyCooldowns();
  try {
    const cfg = config();
    const name = cfg.defaultProvider;
    const provider = cfg.providers[name]!;
    provider.apiKeyPoolStrategy = "quota";
    provider.apiKeyPool = [
      { id: "disabled", key: provider.apiKey!, disabled: true },
      { id: "first", key: "first-key" }, { id: "second", key: "second-key" },
    ];
    saveConfig(cfg);
    const requests: string[] = [];
    respondWith(async (_input, init) => {
      const body = credits(5);
      const authorization = new Headers(init?.headers).get("authorization") ?? "";
      requests.push(authorization);
      if (authorization === "Bearer first-key") body.token_pass.remaining = "0";
      return Response.json(body);
    });
    const paused = provider.apiKeyPool[0]!;
    for (const pool of [[paused], provider.apiKeyPool]) {
      const saved = { ...cfg, providers: { [name]: { ...provider, apiKeyPool: pool } } };
      expect((await fetchProviderQuotaReports(saved, true)).reports).toEqual([]);
    }
    expect(requests).toEqual([]);
    const duplicate = { ...provider, apiKeyPool: [paused, { id: "available", key: paused.key }] };
    expect((await fetchProviderQuotaReports({ ...cfg, providers: { [name]: duplicate } }, true)).reports).toHaveLength(1);
    expect(requests).toEqual(["Bearer vercel-secret"]);
    requests.length = 0;
    clearProviderQuotaCache();
    const rows = await fetchProviderApiKeyQuotas(cfg, name, true);
    expect(rows.map(row => row.quota?.monthlyPercent)).toEqual([undefined, 100, 20]);
    expect(requests.sort()).toEqual(["Bearer first-key", "Bearer second-key"]);
    expect(selectProactiveApiKey(cfg, name)?.apiKey).toBe("first-key");
    const { reports } = await fetchProviderQuotaReports(cfg, true);
    expect(reports[0]?.quota.monthlyPercent).toBe(100);
    expect(providerRoutingQuota(cfg, name, Date.now())).toEqual({ state: "unknown" });
    expect(providerQuotaWindows(reports[0]!.quota, "measured", Date.now())).toEqual([]);

    const active = config().providers[name]!;
    const now = Date.parse("2026-12-30T15:00:00Z");
    const available = await refresh(credits(5));
    const spent = credits(5);
    spent.balance = "0";
    spent.token_pass.remaining = "0";
    spent.token_pass.window.used = "1";
    const exhausted = await refresh(spent);
    expect(exhausted[0]?.quota).toMatchObject({ fiveHourPercent: 100, monthlyPercent: 100 });
    expect(exhausted[0]?.quota.unknownBudgetWindows).toBeUndefined();
    expect(providerRoutingQuota(config(), name, Date.now())).toEqual({ state: "unknown" });
    for (const readings of [[], reports, available, exhausted]) {
      const aliased = readings.map(row => ({ ...row, provider: "gateway" }));
      const capacity = (gateway: typeof active) => routedCapacityFromReports({ providers: { gateway } }, aliased, now);
      expect(capacity(active)).toBe(true);
      expect(capacity({ ...active, disabled: true })).toBe(false);
      expect(capacity({ ...active, apiKey: undefined })).toBe(false);
      expect(capacity({ ...active, apiKey: "${OCX_TEST_MISSING_VERCEL_KEY}" })).toBe(false);
      expect(capacity({ ...active, apiKeyPool: [{ id: "paused", key: active.apiKey!, disabled: true }] })).toBe(false);
    }
    const measured = { ...reports[0]!, quota: { monthlyPercent: 100, updatedAt: now } };
    for (const saved of [active, { ...active, baseUrl: "https://ai-gateway.vercel.sh" }, { ...active, adapter: "openai-responses" as const }]) {
      const builtIn = { providers: { [name]: saved } };
      expect(routedCapacityFromReports(builtIn, [], now)).toBe(true);
      expect(routedCapacityFromReports(builtIn, exhausted, now)).toBe(true);
      expect(routedCapacityFromReports(builtIn, [measured], now)).toBe(false);
      expect(routedCapacityFromReports({ providers: { [name]: { ...saved, apiKey: undefined } } }, [], now)).toBe(false);
    }
  } finally {
    clearKeyCooldowns();
    if (previous === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test("Vercel AI Gateway never sends the key to a lookalike or non-HTTPS host", async () => {
  const seen: string[] = [];
  const withUser = new URL("https://ai-gateway.vercel.sh/v1");
  withUser.username = "fixture";
  respondWith(async input => {
    seen.push(String(input));
    return Response.json(credits(5));
  });
  for (const url of [
    "https://ai-gateway.vercel.sh.attacker.example/v1", "http://ai-gateway.vercel.sh/v1", "https://ai-gateway.vercel.sh:444/v1",
    "https://ai-gateway.vercel.sh/V1", "https://ai-gateway.vercel.sh/v1?x=1", "https://ai-gateway.vercel.sh/v1#fragment",
    withUser.href, "https://ai-gateway.vercel.sh/other/../v1", "https://ai-gateway.vercel.sh/v1//",
  ]) {
    expect(providerApiKeyQuotaMode("gateway", config(url).providers["vercel-ai-gateway"]!)).toBe("unsupported");
    const result = await fetchProviderQuotaReports(config(url), true);
    expect(result.reports).toEqual([]);
  }
  expect(seen).toEqual([]);
  const canonical = config("https://AI-Gateway.Vercel.SH:443/v1/");
  expect(providerApiKeyQuotaMode("gateway", canonical.providers["vercel-ai-gateway"]!)).toBe("probe");
  expect((await fetchProviderQuotaReports(canonical, true)).reports).toHaveLength(1);
  expect(seen).toEqual(["https://ai-gateway.vercel.sh/v1/credits"]);
});
