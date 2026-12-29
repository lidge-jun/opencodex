/** OpenAI API prepaid balance (#10201): honest availability, organization identity, no provider bleed. */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { openAiPrepaidBalanceLine } from "../../src/cli/openai-prepaid-balance-line";
import { handleProviderRuntimeCommand } from "../../src/cli/provider-runtime";
import { quotaLines } from "../../src/cli/quota-table";
import { markPassiveKeyTransparent } from "../../src/lib/passive-key-fetch-proof";
import { clearPassiveKeyLimits, listPassiveKeyOrganizations, passiveKeyPhysicalFetch } from "../../src/providers/passive-key-observation";
import { clearProviderQuotaCache } from "../../src/providers/quota";
import { captureReportOwner, setProviderQuotaReportCache, type ProviderQuotaReport } from "../../src/providers/quota/report-cache";
import { OPENAI_BILLING_OVERVIEW_URL, parseOpenAiPrepaidBalance } from "../../src/providers/quota-unified/openai-prepaid-balance";
import { projectOpenAiPrepaidBalance } from "../../src/providers/quota-unified/openai-prepaid-projection";
import { projectUnifiedQuotas } from "../../src/providers/quota-unified/unified-projection";
import { routedProviderConfig } from "../../src/providers/routed-config";
import { handleManagementAPI } from "../../src/server/management-api";
import { dispatchPassiveManagementRead } from "../../src/server/index/passive-management-read";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";

const API = "openai-apikey";
const NOW = Date.parse("2026-11-01T12:00:00Z");
const RESPONSES_URL = "https://api.openai.com/v1/responses";

afterEach(() => {
  clearProviderQuotaCache();
  clearPassiveKeyLimits();
});

function apiProvider(overrides: Partial<OcxProviderConfig> = {}): OcxProviderConfig {
  return { adapter: "openai-responses", authMode: "key", baseUrl: "https://api.openai.com/v1", apiKey: "sk-first", ...overrides } as OcxProviderConfig;
}
function config(providers: Record<string, OcxProviderConfig>): OcxConfig {
  return { port: 10100, hostname: "127.0.0.1", defaultProvider: Object.keys(providers)[0]!, providers } as OcxConfig;
}
function creditsReport(provider: string, remaining: number, updatedAt = NOW): ProviderQuotaReport {
  return {
    provider, label: provider, source: `${provider}:credits`, updatedAt,
    quota: { creditsUsd: { used: 20, limit: 100, remaining, percent: 20 }, updatedAt },
  };
}
function seed(target: OcxConfig, reports: ProviderQuotaReport[]): void {
  for (const report of reports) captureReportOwner(report.provider, target.providers[report.provider]!)(report);
  setProviderQuotaReportCache({ key: "test-seed", ts: NOW, response: { generatedAt: NOW, reports } });
}

/** One real pass through the per-key observation boundary, as an inference request makes it. */
async function observe(target: OcxConfig, key: string, headers: Record<string, string>, status = 200): Promise<void> {
  const base = target.providers[API]!;
  const entry = base.apiKeyPool?.find(row => row.key === key);
  const routed = routedProviderConfig(API, { ...base, apiKey: key });
  routed._apiKeyAttempt = { ...routed._apiKeyAttempt, reference: key, ...(entry ? { entryId: entry.id } : {}) } as typeof routed._apiKeyAttempt;
  const upstream = markPassiveKeyTransparent((async () => new Response(null, { status, headers })) as unknown as typeof fetch);
  await passiveKeyPhysicalFetch(upstream, target, API, routed)(RESPONSES_URL, {
    method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify({ model: "gpt-6-sol" }),
  });
}
const orgHeaders = (organization: string) => ({
  "openai-organization": organization, "x-ratelimit-limit-requests": "100", "x-ratelimit-remaining-requests": "0",
});

async function readRoute(target: OcxConfig, path: string): Promise<Record<string, any>> {
  const url = new URL(`http://127.0.0.1:10100${path}`);
  const response = await handleManagementAPI(new Request(url, { headers: { Host: url.host } }), url, target, {}, "admin-token", undefined, { trustedLoopback: true });
  expect(response?.status).toBe(200);
  return await response!.json() as Record<string, any>;
}

describe("balance state", () => {
  test("without a balance source the state is unavailable, with a reason, a billing link and no amount", () => {
    const balance = projectOpenAiPrepaidBalance(config({ [API]: apiProvider() }), []);
    expect(balance).toEqual({
      provider: API, status: "unavailable", reason: "no_balance_source",
      billingUrl: "https://platform.openai.com/settings/organization/billing/overview",
    });
    expect(balance).not.toHaveProperty("remaining");
  });

  test("exhausted rate limits never become a balance or a balance timestamp", async () => {
    const target = config({ [API]: apiProvider() });
    await observe(target, "sk-first", orgHeaders("org-a"), 429);
    const snapshot = await projectUnifiedQuotas(target, { now: () => NOW, requestLogs: [] });
    const row = snapshot.providers.find(item => item.provider === API)!;
    expect(row.passiveKeyLimits).toHaveLength(1);
    expect(row.updatedAt).toBeUndefined();
    expect(row.extensions?.openaiPrepaidBalance).toMatchObject({ status: "unavailable", reason: "no_balance_source" });
    expect(row.extensions?.openaiPrepaidBalance).not.toHaveProperty("updatedAt");
  });

  test("a rate-limit observation after a balance read does not move the balance or its timestamp", async () => {
    const target = config({ [API]: apiProvider() });
    seed(target, [creditsReport(API, 12.34, NOW - 120_000)]);
    await observe(target, "sk-first", orgHeaders("org-a"), 429);
    const row = (await projectUnifiedQuotas(target, { now: () => NOW, requestLogs: [] })).providers.find(item => item.provider === API)!;
    expect(row.passiveKeyLimits).toHaveLength(1);
    expect(row.extensions?.openaiPrepaidBalance).toMatchObject({ status: "available", remaining: 12.34, updatedAt: NOW - 120_000, organizationId: "org-a" });
  });

  test("a reported balance keeps its own amount and read time, including a verified zero", () => {
    const target = config({ [API]: apiProvider() });
    expect(projectOpenAiPrepaidBalance(target, [creditsReport(API, 12.34, NOW - 120_000)])).toMatchObject({
      status: "available", currency: "USD", remaining: 12.34, updatedAt: NOW - 120_000, billingUrl: OPENAI_BILLING_OVERVIEW_URL,
    });
    expect(projectOpenAiPrepaidBalance(target, [creditsReport(API, 0)])).toMatchObject({ status: "available", remaining: 0 });
  });

  test("a report without a measured amount is unavailable, never the filler zero", () => {
    const target = config({ [API]: apiProvider() });
    const unlimited = creditsReport(API, 0);
    unlimited.quota.creditsUsd!.unlimited = true;
    const withoutCredits: ProviderQuotaReport = { provider: API, label: API, updatedAt: NOW, quota: { weeklyPercent: 0, updatedAt: NOW } };
    for (const report of [unlimited, withoutCredits, creditsReport(API, Number.NaN), creditsReport(API, 5, 0)]) {
      const balance = projectOpenAiPrepaidBalance(target, [report]);
      expect(balance).toMatchObject({ status: "unavailable", reason: "not_reported" });
      expect(balance).not.toHaveProperty("remaining");
    }
  });

  test("the wire parser rejects malformed amounts and never trusts a wire link", () => {
    const available = { provider: API, status: "available", currency: "USD", remaining: 5, updatedAt: NOW };
    expect(parseOpenAiPrepaidBalance({ ...available, billingUrl: "https://evil.example" })?.billingUrl).toBe(OPENAI_BILLING_OVERVIEW_URL);
    for (const bad of [{ remaining: null }, { remaining: "5" }, { updatedAt: undefined }, { updatedAt: 9e15 }, { currency: "EUR" }, { provider: "openai" }, { status: "ok" }]) {
      expect(parseOpenAiPrepaidBalance({ ...available, ...bad })).toBeUndefined();
    }
  });
});

describe("organization identity", () => {
  const pool = () => config({ [API]: apiProvider({ apiKeyPool: [
    { id: "a", key: "sk-first" }, { id: "b", key: "sk-second" }, { id: "c", key: "sk-other" }, { id: "d", key: "sk-unseen" },
  ] }) });

  test("keys seen in one organization share one balance row", async () => {
    const target = pool();
    await observe(target, "sk-first", orgHeaders("org-shared"));
    await observe(target, "sk-second", orgHeaders("org-shared"));
    await observe(target, "sk-other", orgHeaders("org-other"));
    const snapshot = await projectUnifiedQuotas(target, { now: () => NOW, requestLogs: [] });
    expect(snapshot.providers.filter(row => row.extensions?.openaiPrepaidBalance)).toHaveLength(1);
    expect(projectOpenAiPrepaidBalance(target, [creditsReport(API, 12.34)])).toMatchObject({
      remaining: 12.34, organizationId: "org-shared", organizationKeyCount: 2,
    });
  });

  test("a paused or replaced key leaves the shared count", async () => {
    const target = pool();
    await observe(target, "sk-first", orgHeaders("org-shared"));
    await observe(target, "sk-second", orgHeaders("org-shared"));
    const rows = target.providers[API]!.apiKeyPool!;
    rows[1]!.disabled = true;
    expect(projectOpenAiPrepaidBalance(target, [])).toMatchObject({ organizationId: "org-shared", organizationKeyCount: 1 });
    delete rows[1]!.disabled;
    rows[1]!.key = "sk-replacement";
    expect(projectOpenAiPrepaidBalance(target, [])).toMatchObject({ organizationKeyCount: 1 });
  });

  test("another key's organization is never attributed to the active key", async () => {
    const target = pool();
    await observe(target, "sk-other", orgHeaders("org-other"));
    expect(projectOpenAiPrepaidBalance(target, [])).not.toHaveProperty("organizationId");
  });

  test("an identifier OpenAI returned is kept whatever its prefix", async () => {
    const target = pool();
    await observe(target, "sk-first", orgHeaders("sk-telecom"));
    expect(projectOpenAiPrepaidBalance(target, [])).toMatchObject({ organizationId: "sk-telecom", organizationKeyCount: 1 });
  });

  test("redirects and malformed identifiers are not evidence", async () => {
    const target = pool();
    await observe(target, "sk-first", orgHeaders("org-redirect"), 302);
    await observe(target, "sk-first", orgHeaders("org <script>"));
    expect(listPassiveKeyOrganizations(target, API).every(row => row.organizationId === undefined)).toBe(true);
  });

  test("a configured header names the organization without claiming shared keys, and observed evidence wins", async () => {
    const target = pool();
    target.providers[API]!.headers = { "OpenAI-Organization": "org-configured" };
    const configured = projectOpenAiPrepaidBalance(target, []);
    expect(configured).toMatchObject({ organizationId: "org-configured" });
    expect(configured).not.toHaveProperty("organizationKeyCount");
    await observe(target, "sk-first", orgHeaders("org-observed"));
    expect(projectOpenAiPrepaidBalance(target, [])).toMatchObject({ organizationId: "org-observed", organizationKeyCount: 1 });
  });
});

describe("configured organization header references", () => {
  const NAME = "OCX_TEST_OPENAI_ORG";
  const previous = process.env[NAME];
  afterEach(() => {
    if (previous === undefined) delete process.env[NAME];
    else process.env[NAME] = previous;
  });

  test.each([
    ["a literal value", "org-example", undefined, "org-example"],
    ["a braced reference", "${OCX_TEST_OPENAI_ORG}", "org-example", "org-example"],
    ["a bare reference", "$OCX_TEST_OPENAI_ORG", "org-example", "org-example"],
    ["an unset reference", "${OCX_TEST_OPENAI_ORG}", undefined, undefined],
    ["a reference to an API key", "${OCX_TEST_OPENAI_ORG}", "sk-proj-fixture", undefined],
    ["a reference to another secret", "${OCX_TEST_OPENAI_ORG}", "ghp_fixture", undefined],
  ] as const)("%s", (_label, header, value, expected) => {
    if (value === undefined) delete process.env[NAME];
    else process.env[NAME] = value;
    const balance = projectOpenAiPrepaidBalance(config({ [API]: apiProvider({ headers: { "openai-organization": header } }) }), [])!;
    expect(balance.organizationId).toBe(expected);
    expect(balance).not.toHaveProperty("organizationKeyCount");
    if (expected === undefined && value) expect(JSON.stringify(balance)).not.toContain(value);
  });
});

describe("provider separation", () => {
  test("only the OpenAI API key provider at OpenAI has a prepaid balance", async () => {
    const target = config({
      openai: { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex" } as OcxProviderConfig,
      [API]: apiProvider(),
      xai: apiProvider({ baseUrl: "https://api.x.ai/v1", apiKey: "xai-key" }),
      "custom-openai": apiProvider({ apiKey: "sk-custom" }),
    });
    seed(target, [creditsReport(API, 80), creditsReport("xai", 15), creditsReport("custom-openai", 9)]);
    const snapshot = await projectUnifiedQuotas(target, { now: () => NOW, requestLogs: [], codexSnapshot: async () => ({ accounts: [] }) as never });
    const holders = snapshot.providers.filter(row => row.extensions?.openaiPrepaidBalance).map(row => row.provider);
    expect(holders).toEqual([API]);
    expect(snapshot.providers.find(row => row.provider === API)?.extensions?.openaiPrepaidBalance).toMatchObject({ remaining: 80 });
    expect(snapshot.providers.find(row => row.provider === "xai")?.extensions?.grokCredits?.remaining).toBe(15);
  });

  test.each([
    ["a gateway under the same id", { baseUrl: "https://openrouter.ai/api/v1" }],
    ["a lookalike host", { baseUrl: "https://api.openai.com.evil.test/v1" }],
    ["plain http", { baseUrl: "http://api.openai.com/v1" }],
    ["OAuth", { authMode: "oauth" }],
    ["a disabled provider", { disabled: true }],
    ["no stored key", { apiKey: undefined }],
  ] as const)("%s has no OpenAI balance row", (_label, overrides) => {
    const target = config({ [API]: apiProvider(overrides as Partial<OcxProviderConfig>) });
    expect(projectOpenAiPrepaidBalance(target, [creditsReport(API, 80)])).toBeUndefined();
  });
});

describe("management API and CLI", () => {
  test.each([["Remote Link", undefined], ["Hub", {}]] as const)("a %s read gets the state without the organization", async (_label, hubRelay) => {
    const target = config({ [API]: apiProvider({ headers: { "OpenAI-Organization": "org-private" } }) });
    await observe(target, "sk-first", orgHeaders("org-private"));
    expect((await readRoute(target, "/api/provider-quotas")).openaiPrepaidBalance.organizationId).toBe("org-private");
    for (const path of ["/api/provider-quotas", "/api/unified-quotas"]) {
      const relayed = await dispatchPassiveManagementRead("GET", path, target, {}, undefined, hubRelay);
      const body = await relayed.text();
      expect(body).toContain('"status":"unavailable"');
      expect(body).not.toContain("org-private");
      expect(body).not.toContain("organizationKeyCount");
    }
  });

  test("a forced refresh reports the state without contacting OpenAI", async () => {
    const target = config({ [API]: apiProvider() });
    const upstream = spyOn(globalThis, "fetch").mockImplementation((async () => { throw new Error("unexpected upstream request"); }) as unknown as typeof fetch);
    try {
      const quotas = await readRoute(target, "/api/provider-quotas?refresh=1");
      const unified = await readRoute(target, `/api/unified-quotas?provider=${API}&refresh=1`);
      expect(quotas.openaiPrepaidBalance).toMatchObject({ status: "unavailable", reason: "no_balance_source", billingUrl: OPENAI_BILLING_OVERVIEW_URL });
      expect(quotas.reports).toEqual([]);
      expect(unified.providers[0]).toMatchObject({ provider: API, label: "OpenAI API", extensions: { openaiPrepaidBalance: quotas.openaiPrepaidBalance } });
      expect(upstream).not.toHaveBeenCalled();
    } finally { upstream.mockRestore(); }
  });

  test("proxies without the OpenAI API provider send no balance field", async () => {
    const quotas = await readRoute(config({ xai: apiProvider({ baseUrl: "https://api.x.ai/v1", apiKey: "xai-key" }) }), "/api/provider-quotas");
    expect(quotas).not.toHaveProperty("openaiPrepaidBalance");
  });

  test("ocx provider quota --refresh prints the balance and --json passes it through", async () => {
    const balance = { provider: API, status: "available", currency: "USD", remaining: 12.34, updatedAt: NOW,
      organizationId: "org-shared", organizationKeyCount: 2, billingUrl: OPENAI_BILLING_OVERVIEW_URL };
    const paths: string[] = [];
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      const url = new URL(request.url);
      paths.push(url.pathname + url.search);
      return Response.json({ generatedAt: NOW, reports: [], openaiPrepaidBalance: balance });
    } });
    const output = spyOn(console, "log").mockImplementation(() => {});
    try {
      const deps = { baseUrl: `http://127.0.0.1:${server.port}` };
      expect(await handleProviderRuntimeCommand("quota", ["--refresh"], deps)).toBe(0);
      const human = output.mock.calls.flat().join("\n");
      expect(human).toBe(`openai-apikey: prepaid balance $12.34 remaining; updated 2026-11-01T12:00:00.000Z; organization org-shared (shared by 2 keys); billing: ${OPENAI_BILLING_OVERVIEW_URL}`);
      output.mockClear();
      expect(await handleProviderRuntimeCommand("quota", ["--refresh", "--json"], deps)).toBe(0);
      expect(JSON.parse(output.mock.calls.flat().join("\n")).openaiPrepaidBalance).toEqual(balance);
      expect(paths).toEqual(["/api/provider-quotas?refresh=1", "/api/provider-quotas?refresh=1"]);
    } finally { output.mockRestore(); server.stop(true); }
  });

  test("ocx quota shows an unavailable balance as unknown and an available one as an amount", async () => {
    const target = config({ [API]: apiProvider() });
    const row = async () => quotaLines(await projectUnifiedQuotas(target, { now: () => NOW, requestLogs: [] }), { now: NOW }).find(line => line.startsWith(API))!;
    expect(await row()).toMatch(/\(provider\) +- +- +unknown +- +\[unknown\]/);
    expect(await row()).not.toContain("$");
    // Header limits of a key in use add their own row and must not hide the unknown balance.
    await observe(target, "sk-first", orgHeaders("org-a"));
    const lines = quotaLines(await projectUnifiedQuotas(target, { now: () => NOW, requestLogs: [] }), { now: NOW }).filter(line => line.startsWith(API));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/\(provider\) .*unknown/);
    seed(target, [creditsReport(API, 12.34)]);
    expect(await row()).toContain("$12.34 / $20.00");
  });

  test("the unavailable CLI line says UNKNOWN and never prints an amount", () => {
    const line = openAiPrepaidBalanceLine({ provider: API, status: "unavailable", reason: "no_balance_source" })!;
    expect(line).toBe(`openai-apikey: prepaid balance UNKNOWN (no balance source); billing: ${OPENAI_BILLING_OVERVIEW_URL}`);
    expect(line).not.toContain("$");
    expect(openAiPrepaidBalanceLine(undefined)).toBeUndefined();
  });
});
