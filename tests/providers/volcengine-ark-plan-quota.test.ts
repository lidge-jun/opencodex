import { afterEach, describe, expect, test } from "bun:test";
import { enrichProviderFromRegistry } from "../../src/providers/derive";
import { keyQuotaReaderForProvider } from "../../src/providers/quota/vendor-probes-key";
import { TERMINAL_QUOTA_FAILURE } from "../../src/providers/quota/report-cache";
import { parseVolcengineAfpQuota, signVolcengineOpenApiRequest, volcengineCanonicalQuery } from "../../src/providers/quota/volcengine";
import { VOLCENGINE_AGENT_PLAN_MODELS, VOLCENGINE_CODING_PLAN_MODELS } from "../../src/providers/registry/model-seeds";
import type { OcxProviderConfig } from "../../src/types";

const ORIGINAL_FETCH = globalThis.fetch;
const SAVED_ENV = {
  VOLCENGINE_ACCESS_KEY_ID: process.env.VOLCENGINE_ACCESS_KEY_ID,
  VOLCENGINE_SECRET_ACCESS_KEY: process.env.VOLCENGINE_SECRET_ACCESS_KEY,
  ARK_ACCESS_KEY_ID: process.env.ARK_ACCESS_KEY_ID,
  ARK_SECRET_ACCESS_KEY: process.env.ARK_SECRET_ACCESS_KEY,
};

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  for (const [key, val] of Object.entries(SAVED_ENV)) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
});

describe("Volcengine Ark custom plan model catalog (magpie a59b145)", () => {
  test("custom provider at Ark Agent Plan or Coding Plan populates static plan catalog and disables liveModels", () => {
    const customAgent: OcxProviderConfig = {
      adapter: "openai-responses",
      baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3",
      apiKey: "ark-plan-key",
    };
    enrichProviderFromRegistry("my-custom-ark-agent", customAgent);
    expect(customAgent.liveModels).toBe(false);
    expect(customAgent.models).toEqual(VOLCENGINE_AGENT_PLAN_MODELS);
    expect(customAgent.defaultModel).toBe("deepseek-v4-flash");

    const regionalChatAgent: OcxProviderConfig = {
      adapter: "openai-chat",
      baseUrl: "https://ark.cn-shanghai.volces.com/api/plan",
      apiKey: "ark-plan-key",
    };
    enrichProviderFromRegistry("shanghai-ark-plan", regionalChatAgent);
    expect(regionalChatAgent.liveModels).toBe(false);
    expect(regionalChatAgent.models).toEqual(VOLCENGINE_AGENT_PLAN_MODELS);

    const customCoding: OcxProviderConfig = {
      adapter: "openai-chat",
      baseUrl: "https://ark.cn-beijing.volces.com/api/coding/v3",
      apiKey: "ark-coding-key",
    };
    enrichProviderFromRegistry("my-custom-ark-coding", customCoding);
    expect(customCoding.liveModels).toBe(false);
    expect(customCoding.models).toEqual(VOLCENGINE_CODING_PLAN_MODELS);
  });

  test("pay-as-you-go Ark (/api/v3) and non-Ark hosts are not treated as plan catalogs", () => {
    const payg: OcxProviderConfig = {
      adapter: "openai-chat",
      baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
      apiKey: "ark-payg-key",
    };
    enrichProviderFromRegistry("my-ark-payg", payg);
    expect(payg.models).toBeUndefined();
    expect(payg.liveModels).toBeUndefined();

    const otherHost: OcxProviderConfig = {
      adapter: "openai-chat",
      baseUrl: "https://proxy.example.com/api/plan/v3",
      apiKey: "other-key",
    };
    enrichProviderFromRegistry("other-plan", otherHost);
    expect(otherHost.models).toBeUndefined();
    expect(otherHost.liveModels).toBeUndefined();
  });
});

describe("Volcengine Ark AFP & Coding Plan backend quota probe (issue #9534 + cc-switch fbfddb8)", () => {
  test("signVolcengineOpenApiRequest builds deterministic V4 HMAC-SHA256 headers with Volcengine fixed header order", () => {
    const query = volcengineCanonicalQuery("GetAFPUsage", "cn-beijing");
    expect(query).toBe("Action=GetAFPUsage&Region=cn-beijing&Version=2024-01-01");
    const signed = signVolcengineOpenApiRequest({
      accessKeyId: "AKLT_DEMO",
      secretAccessKey: "SK_DEMO",
      region: "cn-beijing",
      canonicalQuery: query,
      body: "",
      now: new Date("2026-12-13T10:20:30Z"),
    });
    expect(signed.xDate).toBe("20261213T102030Z");
    expect(signed.xContentSha256).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(signed.authorization).toBe(
      "HMAC-SHA256 Credential=AKLT_DEMO/20261213/cn-beijing/ark/request, SignedHeaders=host;x-date;x-content-sha256;content-type, Signature=fff7ffe4ac55e5e0b0566791dd8a7be756a8b6dcca1640c5b47b15b84abaf97a",
    );
    // Unreadable non-numeric Used must NOT silently become 0%
    expect(parseVolcengineAfpQuota({ Result: { AFPFiveHour: { Quota: 50, Used: "N/A" } } })).toBeUndefined();
    expect(parseVolcengineAfpQuota({ Result: { AFPFiveHour: { Quota: 50, Used: -5 } } })).toBeUndefined();
  });

  test("selects GetAFPUsage for /api/plan and GetCodingPlanUsage for /api/coding with no cross-plan fallback", async () => {
    process.env.VOLCENGINE_ACCESS_KEY_ID = "AKLT_TEST_ID";
    process.env.VOLCENGINE_SECRET_ACCESS_KEY = "SK_TEST_SECRET";

    const calls: Array<{ url: string; headers: Headers }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, headers: new Headers(init?.headers) });
      return Response.json({
        Result: {
          PlanType: "Pro",
          AFPFiveHour: { Quota: 50, Used: 12.5, ResetTime: 1765641600 },
          AFPDaily: { Quota: 200, Used: 50, ResetTime: 1765670400 },
          AFPWeekly: { Quota: 500, Used: 100, ResetTime: 1766188800 },
          AFPMonthly: { Quota: 0, Used: 0 },
        },
      });
    }) as typeof fetch;

    const agentProvider: OcxProviderConfig = {
      adapter: "openai-responses",
      baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3",
      apiKey: "inference-bearer-must-not-be-sent",
    };

    const reader = keyQuotaReaderForProvider("volcengine-agent-plan", agentProvider);
    expect(reader).not.toBeNull();
    const report = await reader!("volcengine-agent-plan", agentProvider);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://open.volcengineapi.com/?Action=GetAFPUsage&Region=cn-beijing&Version=2024-01-01");
    expect(calls[0]!.headers.get("authorization")).toContain("HMAC-SHA256 Credential=AKLT_TEST_ID/");
    expect(calls[0]!.headers.get("authorization")).toContain("SignedHeaders=host;x-date;x-content-sha256;content-type");
    expect(calls[0]!.headers.get("authorization")).not.toContain("inference-bearer-must-not-be-sent");
    expect(report && typeof report === "object" && "quota" in report).toBe(true);
    if (report && typeof report === "object" && "quota" in report) {
      expect(report.source).toBe("volcengine:afp");
      expect(report.quota.fiveHourPercent).toBe(25);
      expect(report.quota.fiveHourResetAt).toBe(1765641600 * 1000);
      expect(report.quota.weeklyPercent).toBe(20);
      expect(report.quota.monthlyPercent).toBeUndefined(); // Quota <= 0 skipped
      expect(report.quota.customWindows?.some(w => w.label === "Daily" && w.percent === 25)).toBe(true);
    }

    // Coding Plan card queries GetCodingPlanUsage ONLY (never GetAFPUsage)
    const codingCalls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      codingCalls.push(url);
      return Response.json({
        Result: {
          QuotaUsage: [
            { Level: "session", Percent: 40, ResetTime: 1765641600 },
            { Level: "weekly", Percent: 15, ResetTime: 1766188800 },
          ],
        },
      });
    }) as typeof fetch;

    const codingProvider: OcxProviderConfig = {
      adapter: "openai-responses",
      baseUrl: "https://ark.cn-shanghai.volces.com/api/coding/v3",
      apiKey: "coding-inference-key",
    };
    const codingReader = keyQuotaReaderForProvider("volcengine-coding-plan", codingProvider);
    expect(codingReader).not.toBeNull();
    const codingReport = await codingReader!("volcengine-coding-plan", codingProvider);
    expect(codingCalls).toEqual(["https://open.volcengineapi.com/?Action=GetCodingPlanUsage&Region=cn-shanghai&Version=2024-01-01"]);
    expect(codingReport && typeof codingReport === "object" && "quota" in codingReport).toBe(true);
    if (codingReport && typeof codingReport === "object" && "quota" in codingReport) {
      expect(codingReport.source).toBe("volcengine:coding-plan");
      expect(codingReport.quota.fiveHourPercent).toBe(40);
      expect(codingReport.quota.weeklyPercent).toBe(15);
    }
  });

  test("returns null (unavailable, never 0%) when AK/SK env credentials are absent, and TERMINAL_QUOTA_FAILURE on auth error", async () => {
    delete process.env.VOLCENGINE_ACCESS_KEY_ID;
    delete process.env.VOLCENGINE_SECRET_ACCESS_KEY;
    delete process.env.ARK_ACCESS_KEY_ID;
    delete process.env.ARK_SECRET_ACCESS_KEY;

    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      return new Response("should not be called", { status: 500 });
    }) as typeof fetch;

    const provider: OcxProviderConfig = {
      adapter: "openai-responses",
      baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3",
      apiKey: "inference-key",
    };
    const reader = keyQuotaReaderForProvider("volcengine-agent-plan", provider);
    expect(reader).not.toBeNull();
    expect(await reader!("volcengine-agent-plan", provider)).toBeNull();
    expect(fetchCount).toBe(0);

    // Hard auth failure from OpenAPI envelope returns TERMINAL_QUOTA_FAILURE
    process.env.VOLCENGINE_ACCESS_KEY_ID = "BAD_AK";
    process.env.VOLCENGINE_SECRET_ACCESS_KEY = "BAD_SK";
    globalThis.fetch = (async () => Response.json({
      ResponseMetadata: {
        Error: { Code: "SignatureDoesNotMatch", Message: "The request signature we calculated does not match." },
      },
    }, { status: 400 })) as typeof fetch;
    expect(await reader!("volcengine-agent-plan", provider)).toBe(TERMINAL_QUOTA_FAILURE);

    // InvalidAccessKeyId (HTTP 400) is also a hard auth failure
    globalThis.fetch = (async () => Response.json({
      ResponseMetadata: {
        Error: { Code: "InvalidAccessKeyId", Message: "The access key id does not exist." },
      },
    }, { status: 400 })) as typeof fetch;
    expect(await reader!("volcengine-agent-plan", provider)).toBe(TERMINAL_QUOTA_FAILURE);

    // Blank VOLCENGINE_* env vars do not shadow valid ARK_* pair, and partial VOLCENGINE_* never mixes with ARK_*
    process.env.VOLCENGINE_ACCESS_KEY_ID = "   ";
    process.env.VOLCENGINE_SECRET_ACCESS_KEY = "";
    process.env.ARK_ACCESS_KEY_ID = "ARK_FALLBACK_ID";
    process.env.ARK_SECRET_ACCESS_KEY = "ARK_FALLBACK_SK";
    const seenAuth: string[] = [];
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      seenAuth.push(new Headers(init?.headers).get("authorization") ?? "");
      return Response.json({ Result: { AFPFiveHour: { Quota: 100, Used: 10 } } });
    }) as typeof fetch;
    const arkReport = await reader!("volcengine-agent-plan", provider);
    expect(seenAuth[0]).toContain("Credential=ARK_FALLBACK_ID/");
    expect(arkReport && typeof arkReport === "object" && "quota" in arkReport).toBe(true);

    // Partial VOLCENGINE_ACCESS_KEY_ID without secret must not mix with ARK_SECRET_ACCESS_KEY
    process.env.VOLCENGINE_ACCESS_KEY_ID = "ONLY_VOLC_ID";
    process.env.VOLCENGINE_SECRET_ACCESS_KEY = "";
    expect(await reader!("volcengine-agent-plan", provider)).toBeNull();

    // Pay-as-you-go Ark has no quota reader
    expect(keyQuotaReaderForProvider("volcengine", {
      adapter: "openai-chat",
      baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
      apiKey: "payg-key",
    })).toBeNull();
  });
});
