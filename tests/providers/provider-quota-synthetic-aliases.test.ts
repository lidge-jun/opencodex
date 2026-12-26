import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  clearProviderQuotaCache,
  fetchProviderApiKeyQuotas,
  fetchProviderQuotaReports,
} from "../../src/providers/quota";
import { cachedApiKeyQuota, clearProviderApiKeyQuotaCache } from "../../src/providers/quota-key-accounts";
import type { OcxConfig } from "../../src/types";

const originalFetch = globalThis.fetch;

function keyQuotaConfig(name: string, baseUrl: string, apiKey = `${name}-secret`): OcxConfig {
  return {
    defaultProvider: name,
    providers: {
      [name]: { adapter: "openai-chat", authMode: "key", baseUrl, apiKey },
    },
  } as OcxConfig;
}

beforeEach(() => {
  clearProviderQuotaCache();
  clearProviderApiKeyQuotaCache();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearProviderQuotaCache();
  clearProviderApiKeyQuotaCache();
});

describe("Synthetic quota aliases and key ranking (#10125)", () => {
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
    expect(rows[0]?.quota?.customWindows?.[0]?.percent).toBe(100);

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
    expect(rows[0]?.quota?.customWindows?.[0]?.percent).toBe(100);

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
});
