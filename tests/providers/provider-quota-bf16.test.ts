import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * bf16.ai account balance and concurrency probe (`GET /v1/me`).
 */
import {
  clearProviderQuotaCache,
  fetchProviderApiKeyQuotas,
  fetchProviderQuotaReports,
  providerApiKeyQuotaMode,
  setProviderQuotaBeforePublishForTests,
} from "../../src/providers/quota";
import { pickComboTarget } from "../../src/combos";
import { saveConfig } from "../../src/config";
import { clearKeyCooldowns, selectProactiveApiKey } from "../../src/providers/key-failover";
import { isDisplayOnlyQuota } from "../../src/providers/quota-types";
import { keyQuotaReaderForProvider, parseBf16AccountMe } from "../../src/providers/quota/vendor-probes-key";
import { providerRequestPacingStatus, resetProviderRequestPacingForTest, waitForProviderRequestSlot } from "../../src/providers/request-pacing";
import { providerRoutingQuota } from "../../src/server/management/provider-routing-quota";
import { readQuotaPool } from "../../src/quota-pool/assemble";
import { ensureQuotaPoolIdentity } from "../../src/quota-pool/identity";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";

const originalFetch = globalThis.fetch;
const previousOpencodexHome = process.env.OPENCODEX_HOME;
let opencodexHome = "";

beforeEach(() => {
  opencodexHome = mkdtempSync(join(tmpdir(), "ocx-quota-bf16-"));
  process.env.OPENCODEX_HOME = opencodexHome;
  clearProviderQuotaCache();
  setProviderQuotaBeforePublishForTests(null);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetProviderRequestPacingForTest();
  clearProviderQuotaCache();
  setProviderQuotaBeforePublishForTests(null);
  if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousOpencodexHome;
  rmSync(opencodexHome, { recursive: true, force: true });
});

function providerConfig(baseUrl: string): OcxProviderConfig {
  return { adapter: "openai-chat", authMode: "key", baseUrl, apiKey: "sk-bf16-v1-test" } as OcxProviderConfig;
}

function keyQuotaConfig(name: string, baseUrl: string): OcxConfig {
  return { defaultProvider: name, providers: { [name]: providerConfig(baseUrl) } } as OcxConfig;
}

function meResponse(availableUsd: number, inUse = 2, limit = 10): Response {
  return Response.json({
    object: "account",
    balance: { available_usd: availableUsd, reserved_usd: 0 },
    concurrency: { in_use: inUse, limit },
  });
}

describe("bf16 account quota probe", () => {
  test("a custom-named provider on the canonical host reads /v1/me into custom windows", async () => {
    const seen: Array<{ url: string; authorization: string | null; redirect?: RequestRedirect }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
        redirect: init?.redirect,
      });
      return meResponse(42.5, 2, 10);
    }) as typeof fetch;

    const result = await fetchProviderQuotaReports(keyQuotaConfig("my-bf16", "https://api.bf16.ai/v1"), true);

    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.provider).toBe("my-bf16");
    expect(result.reports[0]?.source).toBe("bf16:account-me");
    expect(result.reports[0]?.quota.customWindows).toEqual([
      { label: "USD balance ($42.50)", percent: 0 },
      { label: "Concurrency (2/10)", percent: 20 },
    ]);
    expect(seen).toEqual([{
      url: "https://api.bf16.ai/v1/me",
      authorization: "Bearer sk-bf16-v1-test",
      redirect: "error",
    }]);
  });

  test("the bare API origin is canonical too", async () => {
    globalThis.fetch = (async () => meResponse(10.25, 0, 10)) as typeof fetch;
    const result = await fetchProviderQuotaReports(keyQuotaConfig("bf16", "https://api.bf16.ai/"), true);
    expect(result.reports[0]?.quota.customWindows).toEqual([
      { label: "USD balance ($10.25)", percent: 0 },
      { label: "Concurrency (0/10)", percent: 0 },
    ]);
  });

  test("only probes eligible key configurations on the canonical host", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return meResponse(10);
    }) as typeof fetch;

    const withUser = new URL("https://api.bf16.ai/v1");
    withUser.username = "fixture";
    for (const baseUrl of [
      "https://api.bf16.ai.attacker.example/v1",
      "http://api.bf16.ai/v1",
      "https://bf16.ai/v1",
      "https://api.bf16.ai:8443/v1",
      "https://api.bf16.ai/v1?x=1",
      "https://api.bf16.ai/v1#fragment",
      withUser.href,
      "https://api.bf16.ai/v2",
    ]) {
      const result = await fetchProviderQuotaReports(keyQuotaConfig("bf16", baseUrl), true);
      expect(result.reports).toEqual([]);
      expect(providerApiKeyQuotaMode("bf16", providerConfig(baseUrl))).toBe("unsupported");
    }
    for (const overrides of [{ disabled: true }, { authMode: "local" as const }, { apiKey: "" }]) {
      const config = keyQuotaConfig("bf16", "https://api.bf16.ai/v1");
      Object.assign(config.providers.bf16!, overrides);
      expect((await fetchProviderQuotaReports(config, true)).reports).toEqual([]);
    }
    expect(seen).toEqual([]);
  });

  test("the probe itself refuses a lookalike host even after the canonical check selected it", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return meResponse(10);
    }) as typeof fetch;
    const reader = keyQuotaReaderForProvider("bf16", providerConfig("https://api.bf16.ai/v1"));
    expect(reader).not.toBeNull();
    // The configuration can change between reader selection and the read; the key must not follow it.
    expect(await reader!("bf16", providerConfig("https://api.bf16.ai.attacker.example/v1"))).toBeNull();
    expect(seen).toEqual([]);
  });

  test("account rows report the canonical key as probe-capable", () => {
    expect(providerApiKeyQuotaMode("bf16", providerConfig("https://api.bf16.ai/v1"))).toBe("probe");
  });

  test("a rejected key drops the last-good row", async () => {
    let rejected = false;
    globalThis.fetch = (async () => rejected
      ? Response.json({ error: { code: "invalid_api_key" } }, { status: 401 })
      : meResponse(25)) as typeof fetch;
    const config = keyQuotaConfig("bf16", "https://api.bf16.ai/v1");

    const valid = await fetchProviderQuotaReports(config, true);
    rejected = true;
    const invalid = await fetchProviderQuotaReports(config, true);

    expect(valid.reports).toHaveLength(1);
    expect(invalid.reports).toEqual([]);
  });

  test.each([408, 429, 503])("a transient %i keeps the last-good row", async (status) => {
    let failing = false;
    globalThis.fetch = (async () => failing
      ? Response.json({ error: { code: "rate_limit_exceeded" } }, { status, headers: { "retry-after": "5" } })
      : meResponse(25)) as typeof fetch;
    const config = keyQuotaConfig("bf16", "https://api.bf16.ai/v1");

    const valid = await fetchProviderQuotaReports(config, true);
    failing = true;
    const retried = await fetchProviderQuotaReports(config, true);

    expect(valid.reports).toHaveLength(1);
    expect(retried.reports).toEqual(valid.reports);
  });

  test("malformed bodies return null while valid zero balances still render", () => {
    expect(parseBf16AccountMe({ balance: { available_usd: 0 } })).toEqual([
      { label: "USD balance ($0.00)", percent: 0 },
    ]);
    expect(parseBf16AccountMe({ balance: { available_usd: -1 } })).toBeNull();
    expect(parseBf16AccountMe({ balance: { available_usd: "not-a-number" } })).toBeNull();
    expect(parseBf16AccountMe({ balance: { available_usd: null } })).toBeNull();
    expect(parseBf16AccountMe({})).toBeNull();
    expect(parseBf16AccountMe(null)).toBeNull();
  });

  test("a malformed successful reply keeps the last-good row", async () => {
    let malformed = false;
    globalThis.fetch = (async () => malformed ? Response.json({ object: "account" }) : meResponse(15)) as typeof fetch;
    const config = keyQuotaConfig("bf16", "https://api.bf16.ai/v1");

    const valid = await fetchProviderQuotaReports(config, true);
    malformed = true;
    const retried = await fetchProviderQuotaReports(config, true);

    expect(retried.reports).toEqual(valid.reports);
  });

  test("a key change during the probe discards the previous account's balance", async () => {
    const previous = process.env.OCX_TEST_BF16_KEY;
    try {
      process.env.OCX_TEST_BF16_KEY = "first-key";
      const config = keyQuotaConfig("bf16", "https://api.bf16.ai/v1");
      config.providers.bf16!.apiKey = "$OCX_TEST_BF16_KEY";
      globalThis.fetch = (async () => meResponse(25)) as typeof fetch;
      setProviderQuotaBeforePublishForTests(() => { process.env.OCX_TEST_BF16_KEY = "second-key"; });
      expect((await fetchProviderQuotaReports(config, true)).reports).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.OCX_TEST_BF16_KEY;
      else process.env.OCX_TEST_BF16_KEY = previous;
    }
  });

  test("invalid optional counts do not invent a concurrency window", () => {
    for (const limit of [0, -1, 0.4, null]) {
      expect(parseBf16AccountMe({ balance: { available_usd: 1 }, concurrency: { in_use: 1, limit } })).toEqual([
        { label: "USD balance ($1.00)", percent: 0 },
      ]);
    }
    for (const inUse of [-1, 0.5, null]) {
      expect(parseBf16AccountMe({ balance: { available_usd: 1 }, concurrency: { in_use: inUse, limit: 4 } })).toEqual([
        { label: "USD balance ($1.00)", percent: 0 },
      ]);
    }
  });

  test("zero balance and full concurrency do not veto the default target or change local pacing", async () => {
    const config = keyQuotaConfig("bf16", "https://api.bf16.ai/v1");
    const provider = config.providers.bf16!;
    config.providers.fallback = providerConfig("https://fallback.example/v1");
    config.combos = { "bf16-test": { strategy: "failover", targets: [
      { provider: "bf16", model: "primary-model" }, { provider: "fallback", model: "fallback-model" },
    ] } };
    const before = structuredClone(config);
    globalThis.fetch = (async () => meResponse(0, 10, 10)) as typeof fetch;
    const { reports } = await fetchProviderQuotaReports(config, true);
    expect(reports[0]?.quota.customWindows).toEqual([
      { label: "USD balance ($0.00)", percent: 0 },
      { label: "Concurrency (10/10)", percent: 100 },
    ]);
    expect(providerRoutingQuota(config, "bf16", Date.now())).toEqual({ state: "unknown" });
    expect(pickComboTarget(config, "bf16-test")?.target.provider).toBe("bf16");
    expect(providerRequestPacingStatus("bf16", provider).enabled).toBe(false);
    expect(config).toEqual(before);

    provider.requestPacing = { enabled: true, maxConcurrentRequests: 1 };
    const first = await waitForProviderRequestSlot("bf16", provider);
    const next = waitForProviderRequestSlot("bf16", provider);
    try {
      expect(providerRequestPacingStatus("bf16", provider)).toMatchObject({ inFlight: 1, queued: 1 });
    } finally {
      first.release();
    }
    (await next).release();
    expect(providerRequestPacingStatus("bf16", provider)).toMatchObject({ inFlight: 0, queued: 0 });
  });

  test("marks balance and concurrency windows display-only so key selection and passive pool ignore them", async () => {
    clearKeyCooldowns();
    const pooled = {
      ...providerConfig("https://api.bf16.ai/v1"),
      apiKey: "missing-active",
      apiKeyPoolStrategy: "quota",
      apiKeyPool: [
        { id: "first", key: "first-key" },
        { id: "second", key: "second-key" },
      ],
    } as const;
    const cfg = { defaultProvider: "bf16", providers: { bf16: pooled } } as unknown as OcxConfig;
    saveConfig(cfg);
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const isFirst = new Headers(init?.headers).get("authorization") === "Bearer first-key";
      return meResponse(isFirst ? 50 : 5, isFirst ? 10 : 0, 10);
    }) as typeof fetch;

    const rows = await fetchProviderApiKeyQuotas(cfg, "bf16", true);
    expect(rows.map(row => row.quota?.customWindows?.[1]?.percent)).toEqual([100, 0]);
    expect(selectProactiveApiKey(cfg, "bf16")?.apiKey).toBe("first-key");

    clearProviderQuotaCache();
    const singleCfg = keyQuotaConfig("bf16", "https://api.bf16.ai/v1");
    globalThis.fetch = (async () => meResponse(42.5, 10, 10)) as typeof fetch;
    const reportResult = await fetchProviderQuotaReports(singleCfg, true);
    const report = reportResult.reports[0]!;
    expect(isDisplayOnlyQuota(report.quota)).toBe(true);
    expect(report.quota.customWindows).toEqual([
      { label: "USD balance ($42.50)", percent: 0 },
      { label: "Concurrency (10/10)", percent: 100 },
    ]);

    ensureQuotaPoolIdentity();
    const poolResult = await readQuotaPool(singleCfg);
    if (!poolResult.ok) throw new Error(poolResult.error);
    expect(poolResult.pool.providers.find(row => row.provider === "bf16")?.pooled).toEqual({ windows: [] });
  });
});
