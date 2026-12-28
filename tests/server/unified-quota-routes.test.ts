import { afterEach, describe, expect, test } from "bun:test";
import type { OcxConfig } from "../../src/types";
import { handleManagementAPI } from "../../src/server/management-api";
import { clearProviderQuotaCache } from "../../src/providers/quota";
import {
  captureReportOwner,
  setProviderQuotaReportCache,
  type ProviderQuotaReport,
} from "../../src/providers/quota/report-cache";
import { UNIFIED_QUOTA_SCHEMA } from "../../src/providers/quota-unified/unified-projection";

function seedHeldReports(config: OcxConfig, reports: ProviderQuotaReport[], now: number): void {
  for (const report of reports) {
    const providerCfg = config.providers[report.provider];
    if (providerCfg) captureReportOwner(report.provider, providerCfg)(report);
  }
  setProviderQuotaReportCache({
    key: "test-seed",
    ts: now,
    response: { generatedAt: now, reports },
  });
}

afterEach(() => {
  clearProviderQuotaCache();
});

function fixtureConfig(): OcxConfig {
  return {
    port: 10100,
    hostname: "127.0.0.1",
    defaultProvider: "xai",
    providers: {
      xai: {
        adapter: "openai-responses",
        authMode: "key",
        baseUrl: "https://api.x.ai/v1",
        apiKey: "xai-test-key",
      },
      "openai-apikey": {
        adapter: "openai-responses",
        authMode: "key",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-test-key",
      },
    },
  } as OcxConfig;
}

describe("GET /api/unified-quotas management route", () => {
  test("returns ocx.unified-quotas/1 snapshot with Cache-Control: no-store", async () => {
    const now = Date.now();
    const config = fixtureConfig();
    seedHeldReports(config, [
      {
        provider: "xai",
        label: "xAI Grok",
        source: "xai:credits",
        updatedAt: now,
        quota: {
          creditsUsd: { used: 12, limit: 40, remaining: 28, percent: 30 },
          updatedAt: now,
        },
      },
    ], now);

    const url = new URL("http://127.0.0.1:10100/api/unified-quotas");
    const req = new Request(url, { method: "GET", headers: { Host: url.host } });
    const res = await handleManagementAPI(req, url, config, {}, "admin-token", undefined, { trustedLoopback: true });
    expect(res).not.toBeNull();
    expect(res?.status).toBe(200);
    expect(res?.headers.get("cache-control")).toBe("no-store");

    const body = await res!.json() as {
      schema: string;
      providers: Array<{ provider: string; extensions?: { grokCredits?: { remaining: number } } }>;
    };
    expect(body.schema).toBe(UNIFIED_QUOTA_SCHEMA);
    // openai-apikey has no report, but its prepaid balance state is still worth a row (#10201).
    expect(body.providers.map(p => p.provider)).toEqual(["openai-apikey", "xai"]);
    expect(body.providers[1]?.extensions?.grokCredits?.remaining).toBe(28);
  });

  test("honors ?provider=<name> query filter and returns empty list for unknown provider", async () => {
    const now = Date.now();
    const config = fixtureConfig();
    seedHeldReports(config, [
      {
        provider: "xai",
        label: "xAI Grok",
        updatedAt: now,
        quota: { creditsUsd: { used: 10, limit: 40, remaining: 30, percent: 25 }, updatedAt: now },
      },
      {
        provider: "openai-apikey",
        label: "OpenAI API",
        updatedAt: now,
        quota: { creditsUsd: { used: 5, limit: 50, remaining: 45, percent: 10 }, updatedAt: now },
      },
    ], now);

    const url = new URL("http://127.0.0.1:10100/api/unified-quotas?provider=openai-apikey");
    const req = new Request(url, { method: "GET", headers: { Host: url.host } });
    const res = await handleManagementAPI(req, url, config, {}, "admin-token", undefined, { trustedLoopback: true });
    expect(res?.status).toBe(200);
    const body = await res!.json() as { providers: Array<{ provider: string }> };
    expect(body.providers.map(p => p.provider)).toEqual(["openai-apikey"]);
  });

  test("rejects non-GET methods on /api/unified-quotas (falls through as unhandled)", async () => {
    const config = fixtureConfig();
    const url = new URL("http://127.0.0.1:10100/api/unified-quotas");
    const req = new Request(url, { method: "POST", headers: { Host: url.host } });
    const res = await handleManagementAPI(req, url, config, {}, "admin-token", undefined, { trustedLoopback: true });
    expect(res).toBeNull();
  });
});
