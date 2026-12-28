import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { initializeConfigOwnership } from "../../src/lib/config-ownership";
import { startServer } from "../../src/server";
import {
  AdmissionModelDeniedError,
  admissionModelDeniedBody,
  earliestReopeningRefusal,
  intersectAdmissionModelScopes,
  KEY_BUDGET_EXCEEDED,
  KEY_BUDGET_USAGE_UNAVAILABLE,
  resolveAdmissionModelScope,
  routeAllowedByScope,
  type AdmissionModelScope,
} from "../../src/server/admission-model-scope";
import {
  ForwardAdmissionCredentialError,
  isProxyAdmissionSecret,
  resolveDataPlaneAdmissionSecret,
  validateForwardAdmissionCredential,
} from "../../src/server/auth-cors";
import { initializeManagementAuthState } from "../../src/server/management-auth";
import {
  registerAdvisorAdmissionPolicy,
  SIDECAR_ADMISSION_POLICY_HEADER,
  SIDECAR_INTERNAL_CAPABILITY_HEADER,
} from "../../src/server/advisor-admission-scope";
import { captureAdmissionPolicy } from "../../src/server/capture-admission-policy";
import { internalCallCapability } from "../../src/lib/local-internal-call-capability";
import {
  apiKeyStatus,
  budgetModelKey,
  budgetProviderKey,
  budgetCoversDestination,
  budgetPeriodBounds,
  parseBudgetsInput,
  parseExpiresAtInput,
} from "../../src/server/api-key-budgets/policy";
import {
  apiKeyBudgetExclusions,
  apiKeyBudgetHistoryState,
  apiKeyBudgetStatuses,
  carryApiKeyBudgetUsage,
  recordApiKeyUsage,
  resetApiKeyBudgetRuntime,
  usageIncrements,
  waitForApiKeyBudgetImportForTests,
} from "../../src/server/api-key-budgets/runtime";
import { API_KEY_BUDGETS_DB_FILENAME, ApiKeyBudgetStore } from "../../src/server/api-key-budgets/store";
import { clearApiKeyUsageCacheForTests } from "../../src/server/management/api-key-usage";
import {
  appendUsageEntry, currentUsageLogRevision, readUsageEntries, usageLogIdentityKey, usageLogPath,
  type PersistedUsageAttempt, type PersistedUsageEntry,
} from "../../src/usage/log";
import { computeEntryCost } from "../../src/usage/summary";
import { projectAlibabaRegionMigration } from "../../src/providers/alibaba-region-migration";
import { runAlibabaRegionStartupMigration } from "../../src/providers/alibaba-region-startup";
import { providerConfigSeed } from "../../src/providers/derive";
import { runDevinProviderMergeStartupMigration } from "../../src/providers/devin-provider-merge-migration";
import { MODEL_RENAMES, projectModelRenames } from "../../src/providers/model-rename-migration";
import { runModelRenameStartupMigration } from "../../src/providers/model-rename-startup";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import { OPENAI_API_PROVIDER_ID } from "../../src/providers/openai-tiers";
import { XAI_OAUTH_FAST_MODELS } from "../../src/providers/xai-fast-model";
import { applyOpenAiVirtualModel } from "../../src/providers/openai-virtual-models";
import type { RequestLogContext } from "../../src/server/request-log";
import { addFinalRequestLog } from "../../src/server/request-log";
import type { RouteResult } from "../../src/router";
import type { OcxParsedRequest } from "../../src/types";
import type { OcxApiKeyEntry, OcxConfig } from "../../src/types";
import { chatStream, chatSuccess } from "../helpers/combo-failover-upstream";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const ADMIN_TOKEN = "admin-secret-for-key-policies";
const KEY = "ocx_data_policiesone";
const previousHome = process.env.OPENCODEX_HOME;
const previousAdminToken = process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
const previousDataToken = process.env.OPENCODEX_API_AUTH_TOKEN;
let testHome = "";

function key(overrides: Partial<OcxApiKeyEntry> = {}): OcxApiKeyEntry {
  return { id: "key-one", name: "friend", key: KEY, createdAt: "2026-12-01T00:00:00.000Z", ...overrides };
}

function remoteConfig(entry: OcxApiKeyEntry = key()): OcxConfig {
  return {
    port: 0,
    hostname: "0.0.0.0",
    defaultProvider: "test",
    providers: {
      test: { adapter: "openai-chat", baseUrl: "https://example.test/v1", disabled: true, models: ["gpt-test", "gpt-other"] },
    },
    apiKeys: [entry],
  };
}

function row(overrides: Partial<PersistedUsageEntry> = {}): PersistedUsageEntry {
  return {
    requestId: "ocx-" + Math.random().toString(16).slice(2),
    timestamp: Date.now(),
    provider: "test",
    model: "gpt-test",
    status: 200,
    durationMs: 10,
    usageStatus: "reported",
    usage: { inputTokens: 100, outputTokens: 20 },
    apiKeyId: "key-one",
    admissionKind: "configured",
    ...overrides,
  } as PersistedUsageEntry;
}

async function management(server: { url: URL }, method: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(new URL("/api/keys", server.url), {
    method,
    headers: { "content-type": "application/json", "x-opencodex-api-key": ADMIN_TOKEN },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, json: await res.json() as Record<string, unknown> };
}

type Attempt = NonNullable<PersistedUsageEntry["attempts"]>[number];

function attempt(model: string, ordinal: number, overrides: Partial<Attempt> = {}): Attempt {
  return {
    ordinal, provider: "test", model, adapter: "openai-chat", status: 200, durationMs: 10, sendCount: 1,
    recoveryKinds: [], usageStatus: "reported", usage: { inputTokens: 100, outputTokens: 20 }, ...overrides,
  };
}

/** A Chat Completions upstream on loopback that answers every model and records which it was asked for. */
function chatUpstream(): { server: ReturnType<typeof Bun.serve>; baseUrl: string; models: string[] } {
  const models: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async req => {
      const body = (await req.json()) as { model: string; stream?: boolean };
      models.push(body.model);
      return body.stream === true ? chatStream("ok") : chatSuccess("ok", body.model);
    },
  });
  return { server, baseUrl: server.url.toString().replace(/\/$/, "") + "/v1", models };
}

async function chat(server: { url: URL }, secret: string, model: string): Promise<Response> {
  const res = await fetch(new URL("/v1/chat/completions", server.url), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + secret },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
  });
  await res.text();
  return res;
}

/** Polls on the monotonic clock, so a test that freezes `Date` still gets its deadline. */
async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = performance.now() + 5_000;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error("condition not reached");
    await Bun.sleep(10);
  }
}

beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), "ocx-key-policies-"));
  process.env.OPENCODEX_HOME = testHome;
  process.env.OPENCODEX_ADMIN_AUTH_TOKEN = ADMIN_TOKEN;
  delete process.env.OPENCODEX_API_AUTH_TOKEN;
  resetApiKeyBudgetRuntime();
  clearApiKeyUsageCacheForTests();
});

afterEach(async () => {
  await waitForApiKeyBudgetImportForTests();
  resetApiKeyBudgetRuntime();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (previousAdminToken === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
  else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = previousAdminToken;
  if (previousDataToken === undefined) delete process.env.OPENCODEX_API_AUTH_TOKEN;
  else process.env.OPENCODEX_API_AUTH_TOKEN = previousDataToken;
  if (testHome) removeTreeWithRetry(testHome);
  testHome = "";
});

describe("API key policy", () => {
  test("status follows disabled and expiry, and an unreadable expiry fails closed", () => {
    const now = Date.parse("2026-12-11T12:00:00.000Z");
    expect(apiKeyStatus({}, now)).toBe("active");
    expect(apiKeyStatus({ disabled: true }, now)).toBe("disabled");
    expect(apiKeyStatus({ expiresAt: "2026-12-11T11:59:59.000Z" }, now)).toBe("expired");
    expect(apiKeyStatus({ expiresAt: "2026-12-12T00:00:00.000Z" }, now)).toBe("active");
    expect(apiKeyStatus({ expiresAt: "not a date" }, now)).toBe("expired");
  });

  test("periods are UTC calendar periods and weeks start on Monday", () => {
    // Thursday 2026-12-10, late in the UTC day.
    const now = Date.parse("2026-12-10T23:30:00.000Z");
    expect(budgetPeriodBounds("day", now)).toEqual({
      start: Date.parse("2026-12-10T00:00:00.000Z"), resetsAt: Date.parse("2026-12-11T00:00:00.000Z"),
    });
    expect(budgetPeriodBounds("week", now)).toEqual({
      start: Date.parse("2026-12-07T00:00:00.000Z"), resetsAt: Date.parse("2026-12-14T00:00:00.000Z"),
    });
    expect(budgetPeriodBounds("month", now)).toEqual({
      start: Date.parse("2026-12-01T00:00:00.000Z"), resetsAt: Date.parse("2027-01-01T00:00:00.000Z"),
    });
    expect(budgetPeriodBounds("total", now)).toEqual({ start: null, resetsAt: null });
  });

  test("a budget covers a bare model, a provider-qualified model, or a provider", () => {
    expect(budgetCoversDestination({ model: "GPT-Test" }, "test", "gpt-test")).toBe(true);
    expect(budgetCoversDestination({ model: "test/gpt-test" }, "test", "gpt-test")).toBe(true);
    expect(budgetCoversDestination({ model: "other/gpt-test" }, "test", "gpt-test")).toBe(false);
    expect(budgetCoversDestination({ provider: "test" }, "test", "anything")).toBe(true);
    expect(budgetCoversDestination({ provider: "other" }, "test", "anything")).toBe(false);
    // Provider aliases fold whatever their case: a budget on CHATGPT counts openai usage.
    expect(budgetCoversDestination({ provider: "CHATGPT" }, "openai", "gpt-5.5")).toBe(true);
    expect(budgetCoversDestination({ provider: "chatgpt" }, "OpenAI", "gpt-5.5")).toBe(true);
    // An account-label suffix is recognized only as written, so these two configured providers stay apart.
    expect(budgetCoversDestination({ provider: "work" }, "work-PABCDEF", "gpt-5.5")).toBe(false);
    expect(budgetCoversDestination({ provider: "work-PABCDEF" }, "work", "gpt-5.5")).toBe(false);
    // A stored key normalizes to itself, so accounting and exclusions round-trip the same provider.
    const stored = budgetProviderKey("work-PABCDEF");
    expect(budgetProviderKey(stored)).toBe(stored);
    expect(budgetCoversDestination({ provider: "work-PABCDEF" }, stored, "gpt-5.5")).toBe(true);
    expect(budgetCoversDestination({ provider: "work" }, stored, "gpt-5.5")).toBe(false);
    expect(budgetCoversDestination({ provider: stored }, "work-PABCDEF", "gpt-5.5")).toBe(true);
    expect(budgetCoversDestination({}, "test", "gpt-test")).toBe(true);
  });

  test("management input assigns budget ids and refuses malformed budgets", () => {
    const parsed = parseBudgetsInput([{ metric: "tokens", limit: 1000, period: "month" }]);
    expect("value" in parsed && parsed.value?.[0]?.id).toBeTruthy();
    expect(parseBudgetsInput([{ metric: "tokens", limit: 1.5, period: "month" }])).toHaveProperty("error");
    expect(parseBudgetsInput([{ metric: "euros", limit: 1, period: "month" }])).toHaveProperty("error");
    expect(parseBudgetsInput(null)).toEqual({ value: undefined });
  });

  test("management input ignores the status fields a listed budget carries", () => {
    const listed = {
      id: "b1", metric: "tokens", limit: 1000, period: "month", used: 12, unpricedRequests: 0,
      periodStart: "2026-12-01T00:00:00.000Z", resetsAt: "2027-01-01T00:00:00.000Z", exhausted: false, unavailable: "importing", ambiguous: 3,
    };
    expect(parseBudgetsInput([listed])).toEqual({ value: [{ id: "b1", metric: "tokens", limit: 1000, period: "month" }] });
    expect(parseBudgetsInput([{ ...listed, spent: 12 }])).toHaveProperty("error");
  });

  test("management input accepts only an expiry instant the config schema stores", () => {
    expect(parseExpiresAtInput("2030-01-01T02:00:00+02:00")).toEqual({ value: "2030-01-01T00:00:00.000Z" });
    expect(parseExpiresAtInput("2030-01-01T00:00:00Z")).toEqual({ value: "2030-01-01T00:00:00.000Z" });
    expect(parseExpiresAtInput(null)).toEqual({ value: undefined });
    // A local time or a bare date would be read in the server's own zone.
    expect(parseExpiresAtInput("2030-01-01T00:00:00")).toHaveProperty("error");
    expect(parseExpiresAtInput("2030-01-01")).toHaveProperty("error");
    expect(parseExpiresAtInput("January 1, 2030")).toHaveProperty("error");
    expect(parseExpiresAtInput(1_893_456_000_000)).toHaveProperty("error");
  });

  test("a disabled or expired key is not admitted", () => {
    const active = remoteConfig();
    expect(resolveDataPlaneAdmissionSecret(KEY, active)?.kind).toBe("configured");
    expect(resolveDataPlaneAdmissionSecret(KEY, remoteConfig(key({ disabled: true })))).toBeNull();
    expect(resolveDataPlaneAdmissionSecret(KEY, remoteConfig(key({ expiresAt: "2020-01-01T00:00:00.000Z" })))).toBeNull();
  });

  test("a disabled key's pending rotation secret is refused too", () => {
    const pending = "ocx_data_policiespending";
    const pendingRotation = {
      id: "rotation", key: pending, createdAt: "2026-12-01T00:00:00.000Z", expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    };
    expect(resolveDataPlaneAdmissionSecret(pending, remoteConfig(key({ pendingRotation })))?.kind).toBe("configured");
    expect(resolveDataPlaneAdmissionSecret(pending, remoteConfig(key({ pendingRotation, disabled: true })))).toBeNull();
  });

  test("a disabled or expired hand-written key is still recognised as the proxy's own secret", () => {
    // Without the ocx_ prefix only the configured entry says the secret is ours.
    const secret = "team-secret-0123456789";
    const pending = "team-pending-0123456789";
    const pendingRotation = {
      id: "rotation", key: pending, createdAt: "2026-12-01T00:00:00.000Z", expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    };
    const cases: Array<[string, OcxApiKeyEntry]> = [
      [secret, key({ key: secret, disabled: true })],
      [secret, key({ key: secret, expiresAt: "2020-01-01T00:00:00.000Z" })],
      [pending, key({ key: secret, pendingRotation, disabled: true })],
    ];
    for (const [presented, entry] of cases) {
      const config = remoteConfig(entry);
      expect(resolveDataPlaneAdmissionSecret(presented, config)).toBeNull();
      expect(isProxyAdmissionSecret(presented, config)).toBe(true);
      expect(() => validateForwardAdmissionCredential(new Headers({ authorization: "Bearer " + presented }), config))
        .toThrow(ForwardAdmissionCredentialError);
      process.env.OPENCODEX_ADMIN_AUTH_TOKEN = presented;
      expect(initializeManagementAuthState(config))
        .toEqual({ available: false, reason: "management credential conflicts with a data-plane credential" });
    }
  });
});

describe("API key budgets", () => {
  test("history before the store is imported once and later rows are recorded once", async () => {
    appendUsageEntry(row());
    appendUsageEntry(row({ apiKeyId: "someone-else" }));
    const entry = key({ budgets: [{ id: "b1", metric: "tokens", limit: 1000, period: "month" }] });
    expect(existsSync(join(testHome, API_KEY_BUDGETS_DB_FILENAME))).toBe(false);
    apiKeyBudgetStatuses(entry);
    expect(existsSync(join(testHome, API_KEY_BUDGETS_DB_FILENAME))).toBe(true);
    // A row finalized while the import runs is recorded live, not imported.
    const live = row();
    appendUsageEntry(live);
    recordApiKeyUsage(live);
    await waitForApiKeyBudgetImportForTests();
    const [status] = apiKeyBudgetStatuses(entry);
    expect(status?.used).toBe(240);
    expect(status?.exhausted).toBe(false);
  });

  test("an exhausted model budget closes only that model and says when it resets", async () => {
    const entry = key({ budgets: [{ id: "b1", metric: "requests", limit: 1, period: "day", model: "gpt-test" }] });
    const config = remoteConfig(entry);
    apiKeyBudgetStatuses(entry);
    await waitForApiKeyBudgetImportForTests();
    const admission = { kind: "configured" as const, keyId: "key-one", source: "dedicated" as const };
    expect(resolveAdmissionModelScope(config, admission)).toBeUndefined();
    recordApiKeyUsage(row());
    const scope = resolveAdmissionModelScope(config, admission);
    expect(routeAllowedByScope(scope, { providerName: "test", modelId: "gpt-test" })).toBe(false);
    expect(routeAllowedByScope(scope, { providerName: "test", modelId: "gpt-other" })).toBe(true);
    expect(resolveAdmissionModelScope(config, admission, { budgets: false })).toBeUndefined();
    const body = admissionModelDeniedBody(new AdmissionModelDeniedError("gpt-test", { providerName: "test", modelId: "gpt-test" }, scope));
    expect(body.error.type).toBe("model_not_allowed_for_key");
    expect(body.error.code).toBe(KEY_BUDGET_EXCEEDED);
    expect(body.error.resets_at).toBe(budgetPeriodBounds("day").resetsAt! / 1000);
  });

  test("a refusal reports when every exhausted budget covering the destination has reset", () => {
    // Both resets lie ahead of this instant; an exclusion whose reset has passed closes nothing.
    setSystemTime(new Date("2026-12-11T12:00:00.000Z"));
    try {
      const route = { providerName: "test", modelId: "gpt-test" };
      const dayReset = Date.parse("2026-12-12T00:00:00.000Z");
      const monthReset = Date.parse("2027-01-01T00:00:00.000Z");
      const refusal = (scope: AdmissionModelScope) => admissionModelDeniedBody(new AdmissionModelDeniedError("gpt-test", route, scope)).error;
      const daily = { budgetId: "daily", resetsAt: dayReset };
      const monthly = { budgetId: "monthly", model: "gpt-test", resetsAt: monthReset };
      // Two overlapping budgets of one key: the model stays closed until the monthly one resets.
      const overlapping = refusal({ providers: [], models: [], excluded: [daily, monthly] });
      expect(overlapping.resets_at).toBe(monthReset / 1000);
      expect(overlapping.message).toContain(new Date(monthReset).toISOString());
      // The same holds when the exclusions come from a scope and the one it inherits.
      const inherited = intersectAdmissionModelScopes({ providers: [], models: [], excluded: [daily] }, { providers: [], models: [], excluded: [monthly] });
      expect(refusal(inherited!).resets_at).toBe(monthReset / 1000);
      // A total budget never resets, so no reset is promised.
      const total = refusal({ providers: [], models: [], excluded: [daily, { budgetId: "total", resetsAt: null }] });
      expect(total.code).toBe(KEY_BUDGET_EXCEEDED);
      expect(total.resets_at).toBeUndefined();
      expect(total.message).not.toContain(" until ");

      // A scope captured before the day ended still closes the model only until that reset.
      const daySpan = { providers: [], models: [], excluded: [{ ...daily, model: "gpt-test" }] };
      expect(routeAllowedByScope(daySpan, route)).toBe(false);
      // A combo that waited past the day's reset leaves the target that reopened out of its answer.
      const closedForTheDay = new AdmissionModelDeniedError("combo/pair", route, daySpan);
      const closedForTheMonth = new AdmissionModelDeniedError("combo/pair", { providerName: "test", modelId: "gpt-other" },
        { providers: [], models: [], excluded: [{ budgetId: "monthly", model: "gpt-other", resetsAt: monthReset }] });
      expect(earliestReopeningRefusal([closedForTheDay, closedForTheMonth])).toBe(closedForTheDay);
      setSystemTime(new Date(dayReset + 1));
      expect(earliestReopeningRefusal([closedForTheDay, closedForTheMonth])).toBe(closedForTheMonth);
      expect(routeAllowedByScope(daySpan, route)).toBe(true);
      expect(routeAllowedByScope({ providers: [], models: [], excluded: [{ budgetId: "total", model: "gpt-test", resetsAt: null }] }, route)).toBe(false);

      // A configured model literally named like the unnamed marker is still a named model a budget closed.
      const marker = { providerName: "test", modelId: "(unnamed)" };
      const markerScope = { providers: [], models: ["(unnamed)"], excluded: [{ budgetId: "named", model: "(unnamed)", resetsAt: monthReset }] };
      expect(admissionModelDeniedBody(new AdmissionModelDeniedError("(unnamed)", marker, markerScope)).error.code).toBe(KEY_BUDGET_EXCEEDED);
    } finally {
      setSystemTime();
    }
  });

  test("an exhausted budget on a model closes its xAI Fast lane, while the lists keep the wire id", () => {
    const [logical, wire] = Object.entries(XAI_OAUTH_FAST_MODELS)[0]!;
    const fast = { providerName: "xai", modelId: wire };
    // Fast usage is bucketed under the logical model, so the budget counting it closes the lane.
    const exhausted = { providers: [], models: [], excluded: [{ budgetId: "b1", model: "xai/" + logical, resetsAt: null }] };
    expect(routeAllowedByScope(exhausted, fast)).toBe(false);
    expect(routeAllowedByScope(exhausted, { providerName: "xai", modelId: logical })).toBe(false);
    // A model list still names the lane by the id it is sent as.
    expect(routeAllowedByScope({ providers: [], models: ["xai/" + logical] }, fast)).toBe(false);
    expect(routeAllowedByScope({ providers: [], models: ["xai/" + wire] }, fast)).toBe(true);
    // A Fast-only key's budget on the lane id counts the logical model its usage is bucketed under.
    expect(budgetCoversDestination({ model: "xai/" + wire }, "xai", logical)).toBe(true);
    expect(budgetCoversDestination({ model: wire }, "xai", logical)).toBe(true);
    // Off xAI, the same id is just a model another provider may serve, matched as named.
    expect(budgetCoversDestination({ provider: "custom", model: wire }, "custom", wire)).toBe(true);
    expect(budgetCoversDestination({ provider: "custom", model: wire }, "custom", logical)).toBe(false);
    expect(routeAllowedByScope({ providers: [], models: ["xai/" + wire], excluded: [{ budgetId: "lane", model: "xai/" + wire, resetsAt: null }] }, fast)).toBe(false);
  });

  test("a refusal outside the configured scope stays a scope refusal", async () => {
    const entry = key({ allowedModels: ["gpt-other"], budgets: [{ id: "b1", metric: "requests", limit: 1, period: "total" }] });
    apiKeyBudgetStatuses(entry);
    await waitForApiKeyBudgetImportForTests();
    recordApiKeyUsage(row({ model: "gpt-other" }));
    const scope = resolveAdmissionModelScope(remoteConfig(entry), { kind: "configured", keyId: "key-one", source: "dedicated" });
    const outside = admissionModelDeniedBody(new AdmissionModelDeniedError("gpt-test", { providerName: "test", modelId: "gpt-test" }, scope));
    expect(outside.error.code).toBeUndefined();
    const closed = admissionModelDeniedBody(new AdmissionModelDeniedError("gpt-other", { providerName: "test", modelId: "gpt-other" }, scope));
    expect(closed.error.code).toBe(KEY_BUDGET_EXCEEDED);
    expect(closed.error.resets_at).toBeUndefined();
  });

  test("failed requests count tokens but not requests", async () => {
    const entry = key({ budgets: [
      { id: "r", metric: "requests", limit: 10, period: "month" },
      { id: "t", metric: "tokens", limit: 10_000, period: "month" },
    ] });
    apiKeyBudgetStatuses(entry);
    await waitForApiKeyBudgetImportForTests();
    recordApiKeyUsage(row({ status: 500 }));
    const [requests, tokens] = apiKeyBudgetStatuses(entry);
    expect(requests?.used).toBe(0);
    expect(tokens?.used).toBe(120);
  });

  test("recorded rows update cached statuses without querying them again, as a fresh read would", async () => {
    const entry = key({ budgets: [
      { id: "day-requests", metric: "requests", limit: 2, period: "day", model: "gpt-test" },
      { id: "month-tokens", metric: "tokens", limit: 10_000, period: "month", provider: "test" },
      { id: "total-usd", metric: "usd", limit: 1_000, period: "total" },
    ] });
    apiKeyBudgetStatuses(entry);
    await waitForApiKeyBudgetImportForTests();
    apiKeyBudgetStatuses(entry);
    const buckets = spyOn(ApiKeyBudgetStore.prototype, "buckets");
    const aliases = spyOn(ApiKeyBudgetStore.prototype, "aliases");
    try {
      recordApiKeyUsage(row({ provider: "openai", model: "gpt-5.5" }));
      recordApiKeyUsage(row({ model: "gpt-other" }));
      recordApiKeyUsage(row({ model: "no-price-for-this-model" }));
      // Finalized now, but its day lies before the current day and month.
      recordApiKeyUsage(row({ timestamp: Date.now() - 40 * 86_400_000 }));
      recordApiKeyUsage(row());
      recordApiKeyUsage(row());
      const cached = apiKeyBudgetStatuses(entry);
      expect(buckets).not.toHaveBeenCalled();
      expect(aliases).not.toHaveBeenCalled();
      expect(cached[0]).toMatchObject({ used: 2, exhausted: true });
      resetApiKeyBudgetRuntime();
      expect(apiKeyBudgetStatuses(entry)).toEqual(cached);
    } finally {
      buckets.mockRestore();
      aliases.mockRestore();
    }
  });

  test("a combo row is split per attempt and the request counts on the attempt that answered", async () => {
    const entry = key({ budgets: [
      { id: "first-requests", metric: "requests", limit: 10, period: "month", model: "gpt-test" },
      { id: "first-tokens", metric: "tokens", limit: 10_000, period: "month", model: "gpt-test" },
      { id: "second-requests", metric: "requests", limit: 10, period: "month", model: "gpt-other" },
      { id: "second-tokens", metric: "tokens", limit: 10_000, period: "month", model: "gpt-other" },
    ] });
    apiKeyBudgetStatuses(entry);
    await waitForApiKeyBudgetImportForTests();
    recordApiKeyUsage(row({
      provider: "combo",
      model: "pair",
      usage: { inputTokens: 300, outputTokens: 30 },
      attempts: [
        attempt("gpt-test", 1, { status: 500, usage: { inputTokens: 200, outputTokens: 0 } }),
        attempt("gpt-other", 2, { usage: { inputTokens: 100, outputTokens: 30 } }),
      ],
    }));
    expect(apiKeyBudgetStatuses(entry).map(status => status.used)).toEqual([0, 200, 1, 130]);
  });

  test("a combo attempt that stored only a total still counts its tokens", async () => {
    const entry = key({ budgets: [{ id: "t", metric: "tokens", limit: 10_000, period: "month", model: "gpt-other" }] });
    apiKeyBudgetStatuses(entry);
    await waitForApiKeyBudgetImportForTests();
    const answered = attempt("gpt-other", 1, { totalTokens: 75 });
    delete answered.usage;
    recordApiKeyUsage(row({ provider: "combo", model: "pair", usage: undefined, totalTokens: 75, attempts: [answered] }));
    expect(apiKeyBudgetStatuses(entry)[0]?.used).toBe(75);
  });

  test("a usd budget counts priced cost and reports requests it could not price", async () => {
    const entry = key({ budgets: [{ id: "usd", metric: "usd", limit: 1_000, period: "month" }] });
    apiKeyBudgetStatuses(entry);
    await waitForApiKeyBudgetImportForTests();
    const priced = row({ provider: "openai", model: "gpt-5.5" });
    const cost = computeEntryCost(priced).estimate?.cost.total ?? 0;
    expect(cost).toBeGreaterThan(0);
    recordApiKeyUsage(priced);
    recordApiKeyUsage(row({ model: "no-price-for-this-model" }));
    const [status] = apiKeyBudgetStatuses(entry);
    expect(status?.used).toBe(Math.round(cost * 1e6) / 1e6);
    expect(status?.unpricedRequests).toBe(1);
  });

  test("an import interrupted by a restart starts over without counting its staged rows", async () => {
    appendUsageEntry(row());
    const path = join(testHome, API_KEY_BUDGETS_DB_FILENAME);
    // What a process that stopped halfway through its import leaves behind.
    const store = ApiKeyBudgetStore.open(testHome, path, { create: true })!;
    const revision = currentUsageLogRevision();
    store.setMeta({ import_state: "pending", import_offset: String(revision!.size), import_identity: usageLogIdentityKey(revision) });
    store.add([{ keyId: "key-one", day: "2026-12-01", provider: "test", model: "gpt-test", requests: 7, tokens: 700, costMicroUsd: 0, unpricedRequests: 0 }], "import_days");
    store.close();
    const entry = key({ budgets: [{ id: "b1", metric: "tokens", limit: 10_000, period: "total" }] });
    apiKeyBudgetStatuses(entry);
    await waitForApiKeyBudgetImportForTests();
    expect(apiKeyBudgetHistoryState()).toBe("complete");
    expect(apiKeyBudgetStatuses(entry)[0]?.used).toBe(120);
  });

  test("an import restarted after a migration aliased the budgets counts its history under the new names", async () => {
    appendUsageEntry(row());
    const path = join(testHome, API_KEY_BUDGETS_DB_FILENAME);
    // A process stopped halfway through its import, after a migration renamed the budget's model.
    const store = ApiKeyBudgetStore.open(testHome, path, { create: true })!;
    const revision = currentUsageLogRevision();
    store.setMeta({ import_state: "pending", import_offset: String(revision!.size), import_identity: usageLogIdentityKey(revision) });
    store.addAliases([{ keyId: "key-one", budgetId: "b1", from: { provider: "test", model: "gpt-test" }, to: { model: "gpt-renamed" } }]);
    store.close();
    const renamed = key({ budgets: [{ id: "b1", metric: "tokens", limit: 10_000, period: "total", provider: "test", model: "gpt-renamed" }] });
    apiKeyBudgetStatuses(renamed);
    await waitForApiKeyBudgetImportForTests();
    expect(apiKeyBudgetHistoryState()).toBe("complete");
    expect(apiKeyBudgetStatuses(renamed)[0]?.used).toBe(120);
  });

  test("an import whose ledger changed identity is marked incomplete and counts nothing", async () => {
    appendUsageEntry(row());
    const path = join(testHome, API_KEY_BUDGETS_DB_FILENAME);
    const store = ApiKeyBudgetStore.open(testHome, path, { create: true })!;
    // The ledger the offset was measured against has since been compacted or replaced.
    store.setMeta({ import_state: "pending", import_offset: String(currentUsageLogRevision()!.size), import_identity: "replaced-ledger" });
    store.close();
    const entry = key({ budgets: [{ id: "b1", metric: "tokens", limit: 10_000, period: "total" }] });
    apiKeyBudgetStatuses(entry);
    await waitForApiKeyBudgetImportForTests();
    expect(apiKeyBudgetHistoryState()).toBe("incomplete");
    expect(apiKeyBudgetStatuses(entry)[0]?.used).toBe(0);
  });

  test("a store that cannot be opened reports its budgets unavailable and closes what they cover", () => {
    const foreign = new Database(join(testHome, API_KEY_BUDGETS_DB_FILENAME), { create: true });
    foreign.exec("CREATE TABLE unrelated (value TEXT)");
    foreign.close();
    const entry = key({ budgets: [{ id: "b1", metric: "requests", limit: 100, period: "day", model: "gpt-test" }] });
    expect(apiKeyBudgetStatuses(entry)[0]).toMatchObject({ used: 0, exhausted: false, unavailable: "storage" });
    const scope = resolveAdmissionModelScope(remoteConfig(entry), { kind: "configured", keyId: "key-one", source: "dedicated" });
    expect(routeAllowedByScope(scope, { providerName: "test", modelId: "gpt-test" })).toBe(false);
    expect(routeAllowedByScope(scope, { providerName: "test", modelId: "gpt-other" })).toBe(true);
    // The refusal is temporary: it never says the budget ran out, and names no reset.
    const body = admissionModelDeniedBody(new AdmissionModelDeniedError("gpt-test", { providerName: "test", modelId: "gpt-test" }, scope));
    expect(body.error).toMatchObject({ type: "model_not_allowed_for_key", code: KEY_BUDGET_USAGE_UNAVAILABLE });
    expect(body.error.resets_at).toBeUndefined();
    expect(body.error.message).not.toContain("exhausted");
    // A migration carrying consumption into it warns instead of failing startup.
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const renamed = key({ budgets: [{ ...entry.budgets![0]!, model: "gpt-renamed" }] });
      expect(() => carryApiKeyBudgetUsage({ apiKeys: [entry] }, { apiKeys: [renamed] })).not.toThrow();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  test("recording retries a store that failed to open once the retry delay has passed", () => {
    const path = join(testHome, API_KEY_BUDGETS_DB_FILENAME);
    const foreign = new Database(path, { create: true });
    foreign.exec("CREATE TABLE unrelated (value TEXT)");
    foreign.close();
    recordApiKeyUsage(row());
    // The file becomes readable: the same store, its import already done.
    rmSync(path);
    const store = ApiKeyBudgetStore.open(testHome, path, { create: true })!;
    store.setMeta({ import_state: "complete" });
    store.close();
    try {
      setSystemTime(new Date(Date.now() + 10_000));
      recordApiKeyUsage(row());
    } finally {
      setSystemTime();
    }
    const entry = key({ budgets: [{ id: "b1", metric: "tokens", limit: 10_000, period: "total" }] });
    // The row recorded while the file was unreadable was held, and lands with the next one.
    expect(apiKeyBudgetStatuses(entry)[0]).toMatchObject({ used: 240, exhausted: false });
  });

  test("a failed write is held, closes only its key's budgets, and lands once writes succeed", async () => {
    const entry = key({ budgets: [{ id: "b1", metric: "requests", limit: 1, period: "total" }] });
    const other = key({ id: "key-two", budgets: [{ id: "b2", metric: "requests", limit: 5, period: "total" }] });
    apiKeyBudgetStatuses(entry);
    await waitForApiKeyBudgetImportForTests();
    expect(apiKeyBudgetStatuses(entry)[0]).toMatchObject({ used: 0, exhausted: false });
    const add = spyOn(ApiKeyBudgetStore.prototype, "add").mockImplementation(() => {
      throw new Error("SQLITE_BUSY: database is locked");
    });
    try {
      recordApiKeyUsage(row());
      // Not written and not forgotten: the budget fails closed instead of reading 0 of 1.
      expect(apiKeyBudgetStatuses(entry)[0]).toMatchObject({ exhausted: false, unavailable: "storage" });
      expect(apiKeyBudgetExclusions(entry)).toEqual([expect.objectContaining({ budgetId: entry.budgets![0]!.id, unavailable: true })]);
      expect(apiKeyBudgetStatuses(other)[0]).toMatchObject({ used: 0, exhausted: false });
    } finally {
      add.mockRestore();
    }
    try {
      setSystemTime(new Date(Date.now() + 10_000));
      const [status] = apiKeyBudgetStatuses(entry);
      expect(status).toMatchObject({ used: 1, exhausted: true });
      expect(status?.unavailable).toBeUndefined();
    } finally {
      setSystemTime();
    }
    resetApiKeyBudgetRuntime();
    expect(apiKeyBudgetStatuses(entry)[0]).toMatchObject({ used: 1, exhausted: true });
  });

  test.each([
    ["reached the ledger", true, 0, false],
    ["never reached the ledger", false, 0, false],
    ["reached a ledger with earlier history", true, 1, false],
    ["reached a ledger that retention then replaced", true, 1, true],
  ])("a row held while the first store could not be opened is counted once when its append %s", async (_label, appended, earlier, replaced) => {
    for (let index = 0; index < earlier; index++) appendUsageEntry(row());
    const path = join(testHome, API_KEY_BUDGETS_DB_FILENAME);
    const foreign = new Database(path, { create: true });
    foreign.exec("CREATE TABLE unrelated (value TEXT)");
    foreign.close();
    const entry = key({ budgets: [{ id: "b1", metric: "requests", limit: 3, period: "total" }] });
    expect(apiKeyBudgetStatuses(entry)[0]).toMatchObject({ unavailable: "storage" });
    // A request finalizes now: its increments are held, and its row is then appended or not.
    const finalized = row();
    recordApiKeyUsage(finalized);
    if (appended) appendUsageEntry(finalized);
    if (replaced) {
      // Retention rewrites the ledger as a new file that still holds the row.
      writeFileSync(usageLogPath() + ".next", readFileSync(usageLogPath()));
      renameSync(usageLogPath() + ".next", usageLogPath());
    }
    rmSync(path);
    try {
      setSystemTime(new Date(Date.now() + 10_000));
      apiKeyBudgetStatuses(entry);
      await waitForApiKeyBudgetImportForTests();
      // Earlier history comes from the import, the held row from the held consumption, each once.
      expect(apiKeyBudgetStatuses(entry)[0]).toMatchObject({ used: 1 + earlier, exhausted: false });
    } finally {
      setSystemTime();
    }
  });

  test("aliases held for one config home are never written into another", async () => {
    const entry = key({ budgets: [{ id: "b1", metric: "requests", limit: 1, period: "total", model: "gpt-test" }] });
    apiKeyBudgetStatuses(entry);
    await waitForApiKeyBudgetImportForTests();
    const renamed = key({ budgets: [{ ...entry.budgets![0]!, model: "gpt-renamed" }] });
    const addAliases = spyOn(ApiKeyBudgetStore.prototype, "addAliases").mockImplementation(() => {
      throw new Error("SQLITE_BUSY: database is locked");
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      carryApiKeyBudgetUsage({ apiKeys: [entry] }, { apiKeys: [renamed] });
    } finally {
      addAliases.mockRestore();
      warn.mockRestore();
    }
    const otherHome = mkdtempSync(join(tmpdir(), "ocx-key-policies-other-"));
    try {
      process.env.OPENCODEX_HOME = otherHome;
      expect(apiKeyBudgetStatuses(renamed)[0]?.unavailable).toBeUndefined();
      await waitForApiKeyBudgetImportForTests();
      resetApiKeyBudgetRuntime();
      const store = ApiKeyBudgetStore.open(otherHome, join(otherHome, API_KEY_BUDGETS_DB_FILENAME), { create: false })!;
      expect(store.aliases(entry.id)).toEqual([]);
      store.close();
    } finally {
      process.env.OPENCODEX_HOME = testHome;
      removeTreeWithRetry(otherHome);
    }
  });

  test("migration aliases a failed write could not record are held, and their budgets fail closed until they land", async () => {
    const entry = key({ budgets: [{ id: "b1", metric: "requests", limit: 1, period: "total", model: "gpt-test" }] });
    apiKeyBudgetStatuses(entry);
    await waitForApiKeyBudgetImportForTests();
    recordApiKeyUsage(row());
    expect(apiKeyBudgetStatuses(entry)[0]).toMatchObject({ used: 1, exhausted: true });
    const renamed = key({ budgets: [{ ...entry.budgets![0]!, model: "gpt-renamed" }] });
    const addAliases = spyOn(ApiKeyBudgetStore.prototype, "addAliases").mockImplementation(() => {
      throw new Error("SQLITE_BUSY: database is locked");
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      carryApiKeyBudgetUsage({ apiKeys: [entry] }, { apiKeys: [renamed] });
      expect(warn).toHaveBeenCalledTimes(1);
      // Without the alias the renamed budget would read 0 of 1 and reopen.
      expect(apiKeyBudgetStatuses(renamed)[0]).toMatchObject({ exhausted: false, unavailable: "storage" });
      expect(apiKeyBudgetExclusions(renamed)?.[0]?.unavailable).toBe(true);
    } finally {
      addAliases.mockRestore();
      warn.mockRestore();
    }
    try {
      setSystemTime(new Date(Date.now() + 10_000));
      const [status] = apiKeyBudgetStatuses(renamed);
      expect(status).toMatchObject({ used: 1, exhausted: true });
      expect(status?.unavailable).toBeUndefined();
    } finally {
      setSystemTime();
    }
    resetApiKeyBudgetRuntime();
    expect(apiKeyBudgetStatuses(renamed)[0]).toMatchObject({ used: 1, exhausted: true });
  });

  describe("held consumption across a restart", () => {
    const unwrittenFile = () => join(testHome, "api-key-budgets.unwritten.json");

    /** Record one row while every budget write fails, then append it to the ledger or not. */
    function recordWhileWritesFail(appended: boolean): PersistedUsageEntry {
      const add = spyOn(ApiKeyBudgetStore.prototype, "add").mockImplementation(() => {
        throw new Error("SQLITE_BUSY: database is locked");
      });
      const finalized = row();
      try {
        recordApiKeyUsage(finalized);
      } finally {
        add.mockRestore();
      }
      if (appended) appendUsageEntry(finalized);
      return finalized;
    }

    test("a row whose write failed is replayed from the ledger after a restart, and its key fails closed until then", async () => {
      const entry = key({ budgets: [{ id: "b1", metric: "requests", limit: 1, period: "total" }] });
      apiKeyBudgetStatuses(entry);
      await waitForApiKeyBudgetImportForTests();
      recordWhileWritesFail(true);
      expect(existsSync(unwrittenFile())).toBe(true);
      // The process stops before the held write lands.
      resetApiKeyBudgetRuntime();
      expect(apiKeyBudgetStatuses(entry)[0]).toMatchObject({ exhausted: false, unavailable: "importing" });
      expect(apiKeyBudgetExclusions(entry)?.[0]?.unavailable).toBe(true);
      await waitForApiKeyBudgetImportForTests();
      const [status] = apiKeyBudgetStatuses(entry);
      expect(status).toMatchObject({ used: 1, exhausted: true });
      expect(status?.unavailable).toBeUndefined();
      expect(apiKeyBudgetHistoryState()).toBe("complete");
      expect(existsSync(unwrittenFile())).toBe(false);
      resetApiKeyBudgetRuntime();
      expect(apiKeyBudgetStatuses(entry)[0]).toMatchObject({ used: 1, exhausted: true });
    });

    test("a held row written before a crash left its file behind is not counted again by the replay", async () => {
      const entry = key({ budgets: [{ id: "b1", metric: "requests", limit: 5, period: "total" }] });
      apiKeyBudgetStatuses(entry);
      await waitForApiKeyBudgetImportForTests();
      recordWhileWritesFail(true);
      const saved = readFileSync(unwrittenFile(), "utf8");
      try {
        setSystemTime(new Date(Date.now() + 10_000));
        expect(apiKeyBudgetStatuses(entry)[0]).toMatchObject({ used: 1 });
      } finally {
        setSystemTime();
      }
      // The held write landed, then the process stopped before removing the file.
      writeFileSync(unwrittenFile(), saved);
      resetApiKeyBudgetRuntime();
      apiKeyBudgetStatuses(entry);
      await waitForApiKeyBudgetImportForTests();
      expect(apiKeyBudgetStatuses(entry)[0]).toMatchObject({ used: 1, exhausted: false });
      expect(existsSync(unwrittenFile())).toBe(false);
    });

    test("a held row the ledger never received is reported as missing history after a restart, and keeps its key closed", async () => {
      const entry = key({ budgets: [{ id: "b1", metric: "requests", limit: 1, period: "total" }] });
      apiKeyBudgetStatuses(entry);
      await waitForApiKeyBudgetImportForTests();
      recordWhileWritesFail(false);
      resetApiKeyBudgetRuntime();
      apiKeyBudgetStatuses(entry);
      await waitForApiKeyBudgetImportForTests();
      const [status] = apiKeyBudgetStatuses(entry);
      expect(status).toMatchObject({ used: 0, exhausted: false, unavailable: "unrecovered" });
      expect(apiKeyBudgetHistoryState()).toBe("incomplete");
    });

    test("a row held while no store could be opened is counted once by the import a restart starts", async () => {
      const path = join(testHome, API_KEY_BUDGETS_DB_FILENAME);
      const foreign = new Database(path, { create: true });
      foreign.exec("CREATE TABLE unrelated (value TEXT)");
      foreign.close();
      const entry = key({ budgets: [{ id: "b1", metric: "requests", limit: 3, period: "total" }] });
      expect(apiKeyBudgetStatuses(entry)[0]).toMatchObject({ unavailable: "storage" });
      const finalized = row();
      recordApiKeyUsage(finalized);
      appendUsageEntry(finalized);
      resetApiKeyBudgetRuntime();
      rmSync(path);
      apiKeyBudgetStatuses(entry);
      await waitForApiKeyBudgetImportForTests();
      expect(apiKeyBudgetStatuses(entry)[0]).toMatchObject({ used: 1, exhausted: false });
      expect(existsSync(unwrittenFile())).toBe(false);
    });

    test("migration aliases a failed write could not record are written after a restart", async () => {
      const entry = key({ budgets: [{ id: "b1", metric: "requests", limit: 1, period: "total", model: "gpt-test" }] });
      apiKeyBudgetStatuses(entry);
      await waitForApiKeyBudgetImportForTests();
      recordApiKeyUsage(row());
      const renamed = key({ budgets: [{ ...entry.budgets![0]!, model: "gpt-renamed" }] });
      const addAliases = spyOn(ApiKeyBudgetStore.prototype, "addAliases").mockImplementation(() => {
        throw new Error("SQLITE_BUSY: database is locked");
      });
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        carryApiKeyBudgetUsage({ apiKeys: [entry] }, { apiKeys: [renamed] });
      } finally {
        addAliases.mockRestore();
        warn.mockRestore();
      }
      resetApiKeyBudgetRuntime();
      expect(apiKeyBudgetStatuses(renamed)[0]).toMatchObject({ used: 1, exhausted: true });
      expect(existsSync(unwrittenFile())).toBe(false);
    });
  });

  test("a history import that meets a locked database starts over instead of giving up on the history", async () => {
    appendUsageEntry(row());
    const commit = spyOn(ApiKeyBudgetStore.prototype, "commitImport");
    commit.mockImplementationOnce(() => { throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }); });
    try {
      const entry = key({ budgets: [{ id: "b1", metric: "requests", limit: 10, period: "total" }] });
      apiKeyBudgetStatuses(entry);
      await waitForApiKeyBudgetImportForTests();
      expect(commit).toHaveBeenCalledTimes(2);
      expect(apiKeyBudgetHistoryState()).toBe("complete");
      expect(apiKeyBudgetStatuses(entry)[0]?.used).toBe(1);
    } finally {
      commit.mockRestore();
    }
  });

  test("history rows the import could not read mark it incomplete and keep the rows it read", async () => {
    appendUsageEntry(row());
    appendFileSync(usageLogPath(), "{not a usage row\n");
    const entry = key({ budgets: [{ id: "b1", metric: "requests", limit: 10, period: "total" }] });
    apiKeyBudgetStatuses(entry);
    await waitForApiKeyBudgetImportForTests();
    expect(apiKeyBudgetHistoryState()).toBe("incomplete");
    expect(apiKeyBudgetStatuses(entry)[0]?.used).toBe(1);
  });

  test("an unreadable row after the store's offset leaves the history import complete", async () => {
    appendUsageEntry(row());
    const entry = key({ budgets: [{ id: "b1", metric: "requests", limit: 10, period: "total" }] });
    apiKeyBudgetStatuses(entry);
    // Written after the store recorded its offset: live recording owns it, the import does not.
    appendFileSync(usageLogPath(), "{a row still being written");
    await waitForApiKeyBudgetImportForTests();
    expect(apiKeyBudgetHistoryState()).toBe("complete");
    expect(apiKeyBudgetStatuses(entry)[0]?.used).toBe(1);
  });

  test("an attempt that sent a virtual model's wire id counts under the selector the row chose", async () => {
    const [selected, definition] = Object.entries(
      PROVIDER_REGISTRY.find(candidate => candidate.id === OPENAI_API_PROVIDER_ID)!.virtualModels!,
    )[0]!;
    const attempt = (model: string) => ({
      ordinal: 1, provider: OPENAI_API_PROVIDER_ID, model, adapter: "openai-responses", status: 200, durationMs: 10,
      sendCount: 1, recoveryKinds: [], usageStatus: "reported", usage: { inputTokens: 100, outputTokens: 20 },
    }) as PersistedUsageAttempt;
    const virtualRow = () => row({
      provider: OPENAI_API_PROVIDER_ID, model: selected, wireModel: definition.wireModelId,
      attempts: [attempt(definition.wireModelId)],
    });
    expect(usageIncrements(virtualRow()).map(increment => increment.model)).toEqual([budgetModelKey(selected)]);
    // A row that chose the wire model itself keeps it.
    const wireRow = row({ provider: OPENAI_API_PROVIDER_ID, model: definition.wireModelId, attempts: [attempt(definition.wireModelId)] });
    expect(usageIncrements(wireRow).map(increment => increment.model)).toEqual([budgetModelKey(definition.wireModelId)]);

    const entry = key({ budgets: [
      { id: "selector", metric: "requests", limit: 1, period: "total", model: OPENAI_API_PROVIDER_ID + "/" + selected },
      { id: "wire", metric: "requests", limit: 1, period: "total", model: OPENAI_API_PROVIDER_ID + "/" + definition.wireModelId },
      { id: "whole-key", metric: "requests", limit: 10, period: "total" },
    ] });
    apiKeyBudgetStatuses(entry);
    await waitForApiKeyBudgetImportForTests();
    recordApiKeyUsage(virtualRow());
    const statuses = apiKeyBudgetStatuses(entry);
    expect(statuses.map(status => [status.id, status.used])).toEqual([["selector", 1], ["wire", 0], ["whole-key", 1]]);
    expect(statuses[0]?.exhausted).toBe(true);
  });

  test("while history is imported, usage is unavailable and closes covered models for now; the accurate total follows the commit", async () => {
    appendUsageEntry(row());
    appendUsageEntry(row());
    const entry = key({ budgets: [
      { id: "b1", metric: "requests", limit: 2, period: "total", model: "gpt-test" },
      { id: "b2", metric: "requests", limit: 10, period: "total", model: "gpt-other" },
    ] });
    const config = remoteConfig(entry);
    const admission = { kind: "configured" as const, keyId: "key-one", source: "dedicated" as const };
    const refusal = (scope: AdmissionModelScope | undefined) => admissionModelDeniedBody(
      new AdmissionModelDeniedError("gpt-test", { providerName: "test", modelId: "gpt-test" }, scope)).error;
    // The first read creates the store; its import has not committed the two earlier requests yet.
    expect(apiKeyBudgetStatuses(entry).map(status => [status.used, status.exhausted, status.unavailable]))
      .toEqual([[0, false, "importing"], [0, false, "importing"]]);
    expect(apiKeyBudgetHistoryState()).toBe("importing");
    const importing = resolveAdmissionModelScope(config, admission);
    expect(routeAllowedByScope(importing, { providerName: "test", modelId: "gpt-test" })).toBe(false);
    expect(routeAllowedByScope(importing, { providerName: "test", modelId: "gpt-other" })).toBe(false);
    expect(routeAllowedByScope(importing, { providerName: "test", modelId: "gpt-third" })).toBe(true);
    // Wait and retry, never "change the limit": no budget ran out yet, and nothing names a reset.
    expect(refusal(importing)).toMatchObject({ code: KEY_BUDGET_USAGE_UNAVAILABLE });
    expect(refusal(importing).resets_at).toBeUndefined();
    expect(refusal(importing).message).toContain("temporarily unavailable");
    await waitForApiKeyBudgetImportForTests();
    expect(apiKeyBudgetHistoryState()).toBe("complete");
    expect(apiKeyBudgetStatuses(entry).map(status => [status.used, status.exhausted, status.unavailable]))
      .toEqual([[2, true, undefined], [0, false, undefined]]);
    const imported = resolveAdmissionModelScope(config, admission);
    expect(routeAllowedByScope(imported, { providerName: "test", modelId: "gpt-test" })).toBe(false);
    expect(routeAllowedByScope(imported, { providerName: "test", modelId: "gpt-other" })).toBe(true);
    expect(refusal(imported)).toMatchObject({ code: KEY_BUDGET_EXCEEDED });
    expect(refusal(imported).message).toContain("exhausted");
  });

  test("a budget that ran out decides a refusal over one still being counted, and a combo answers with the temporary one", () => {
    const later = Date.now() + 3_600_000;
    const route = { providerName: "test", modelId: "gpt-test" };
    const scope = (excluded: AdmissionModelScope["excluded"]): AdmissionModelScope => ({ providers: [], models: [], excluded });
    const exhausted = { budgetId: "spent", model: "gpt-test", resetsAt: later };
    const counting = { budgetId: "counting", model: "gpt-test", resetsAt: null, unavailable: true as const };
    // Covered by both, the destination reopens only once the exhausted budget resets.
    const both = admissionModelDeniedBody(new AdmissionModelDeniedError("gpt-test", route, scope([exhausted, counting]))).error;
    expect(both).toMatchObject({ code: KEY_BUDGET_EXCEEDED, resets_at: Math.ceil(later / 1000) });
    const spent = new AdmissionModelDeniedError("gpt-test", route, scope([exhausted]));
    const pending = new AdmissionModelDeniedError("gpt-test", route, scope([counting]));
    expect(earliestReopeningRefusal([spent, pending])).toBe(pending);
    expect(earliestReopeningRefusal([pending, spent])).toBe(pending);
  });

  test("a namespace row counts under its routed provider; earlier rows under a namespace's name stay ambiguous, apart from that provider", async () => {
    // A real provider whose name is the label the Codex account namespace `desktop` is logged under.
    const config: OcxConfig = {
      ...remoteConfig(),
      codexAccountNamespaces: { desktop: "@main" },
      providers: {
        ...remoteConfig().providers,
        "openai-desktop": { adapter: "openai-chat", baseUrl: "https://example.test/v1", disabled: true, models: ["gpt-5.5"] },
      },
    };
    saveConfig(config);
    // Written before rows recorded their routed provider: one could be either, the other is plainly openai.
    appendUsageEntry(row({ provider: "openai-desktop", model: "gpt-5.5" }));
    appendUsageEntry(row({ provider: "openai", model: "gpt-5.5" }));
    // A provider named like no configured namespace is observed as logged.
    appendUsageEntry(row({ provider: "openai-apikey", model: "gpt-5.5" }));
    const entry = key({ budgets: [
      { id: "namespace", metric: "requests", limit: 100, period: "total", provider: "openai" },
      { id: "named", metric: "requests", limit: 100, period: "total", provider: "openai-desktop" },
      { id: "apikey", metric: "requests", limit: 100, period: "total", provider: "openai-apikey" },
      { id: "model", metric: "requests", limit: 100, period: "total", model: "gpt-5.5" },
    ] });
    const read = () => apiKeyBudgetStatuses(entry).map(status => [status.id, status.used, status.ambiguous]);
    read();
    await waitForApiKeyBudgetImportForTests();
    expect(read()).toEqual([["namespace", 1, 1], ["named", 0, 1], ["apikey", 1, undefined], ["model", 3, undefined]]);
    // Live rows record what they were routed to: the namespace's to openai, the provider's to itself.
    const finalize = (logCtx: Partial<RequestLogContext>) => addFinalRequestLog("ocx-" + Math.random().toString(16).slice(2), Date.now(), {
      model: "gpt-5.5", admissionKind: "configured", apiKeyId: "key-one", usage: { inputTokens: 10, outputTokens: 2 }, ...logCtx,
    } as RequestLogContext, 200);
    finalize({ provider: "openai-desktop", routedProvider: "openai" });
    finalize({ provider: "openai-desktop" });
    expect(readUsageEntries().slice(-2).map(persisted => [persisted.provider, persisted.routedProvider]))
      .toEqual([["openai-desktop", "openai"], ["openai-desktop", "openai-desktop"]]);
    const counted = [["namespace", 2, 1], ["named", 1, 1], ["apikey", 1, undefined], ["model", 5, undefined]];
    expect(read()).toEqual(counted);
    // The cached statuses the live rows were folded into equal a fresh read of the store.
    resetApiKeyBudgetRuntime();
    expect(read()).toEqual(counted);
  });

  test("a store recorded before buckets could be ambiguous imports the whole ledger again", async () => {
    appendUsageEntry(row());
    const path = join(testHome, API_KEY_BUDGETS_DB_FILENAME);
    const old = new Database(path, { create: true });
    old.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE usage_days (key_id TEXT NOT NULL, day TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
        requests INTEGER NOT NULL DEFAULT 0, tokens INTEGER NOT NULL DEFAULT 0, cost_micro_usd INTEGER NOT NULL DEFAULT 0,
        unpriced_requests INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (key_id, day, provider, model)) WITHOUT ROWID;
      INSERT INTO usage_days VALUES ('key-one', '2026-12-01', 'test', 'gpt-test', 9, 900, 0, 0);
      INSERT INTO meta VALUES ('import_state', 'complete'), ('import_offset', '1');`);
    old.close();
    const entry = key({ budgets: [{ id: "b1", metric: "requests", limit: 100, period: "total" }] });
    apiKeyBudgetStatuses(entry);
    await waitForApiKeyBudgetImportForTests();
    expect(apiKeyBudgetHistoryState()).toBe("complete");
    expect(apiKeyBudgetStatuses(entry)[0]?.used).toBe(1);
  });

  test("a row without attempts counts under the routed model, not the provider-qualified selector it logged", () => {
    // Standalone search logs the selector the client sent; admission judged the routed model.
    const search = row({ provider: "devin", model: "devin/swe-2", attempts: undefined });
    expect(usageIncrements(search).map(increment => [increment.provider, increment.model])).toEqual([["devin", "swe-2"]]);
    expect(budgetCoversDestination({ model: "swe-2" }, "devin", usageIncrements(search)[0]!.model)).toBe(true);
    // A model id of another provider that merely contains a slash keeps it.
    expect(usageIncrements(row({ provider: "openrouter", model: "anthropic/claude-test" }))[0]!.model).toBe("anthropic/claude-test");
  });

  test("a combo child that chose a virtual model counts under the selector, through the ledger and back", () => {
    const [selected, definition] = Object.entries(
      PROVIDER_REGISTRY.find(candidate => candidate.id === OPENAI_API_PROVIDER_ID)!.virtualModels!,
    )[0]!;
    // The child's attempt exists before normalization rewrites it to the wire id.
    const attempt = { ordinal: 1, provider: OPENAI_API_PROVIDER_ID, model: selected, adapter: "openai-responses", status: 0,
      durationMs: 0, sendCount: 0, recoveryKinds: [], usageStatus: "unreported" } as PersistedUsageAttempt;
    const logCtx = { activeAttempt: attempt } as unknown as RequestLogContext;
    const route = { providerName: OPENAI_API_PROVIDER_ID, modelId: selected, provider: {} } as unknown as RouteResult;
    applyOpenAiVirtualModel({ modelId: selected, _rawBody: { model: selected } } as unknown as OcxParsedRequest, route, logCtx);
    expect(attempt.selectedModel).toBe(selected);
    // The transport then records the wire id it sent; the row names the combo.
    const comboRow = row({ provider: "combo", model: "combo/pair", attempts: [{ ...attempt, model: definition.wireModelId, status: 200,
      usageStatus: "reported", usage: { inputTokens: 100, outputTokens: 20 } }] });
    appendUsageEntry(comboRow);
    const [stored] = readUsageEntries().filter(entry => entry.requestId === comboRow.requestId);
    expect(stored!.attempts![0]!.selectedModel).toBe(selected);
    expect(usageIncrements(stored!).map(increment => increment.model)).toEqual([budgetModelKey(selected)]);
  });

  test("the store registers a file a crash left and its kept sidecars, never a sidecar it found", () => {
    expect(initializeConfigOwnership(testHome)).toBe(true);
    const owned = () => (JSON.parse(readFileSync(join(testHome, ".opencodex-uninstall.json"), "utf8")) as { paths: string[] }).paths
      .filter(path => path.startsWith(API_KEY_BUDGETS_DB_FILENAME)).sort();
    const path = join(testHome, API_KEY_BUDGETS_DB_FILENAME);
    // Something else's file at a sidecar name before the store exists.
    writeFileSync(path + "-journal", "", { mode: 0o600 });
    writeFileSync(path + "-wal", "", { mode: 0o600 });
    ApiKeyBudgetStore.open(testHome, path, { create: true })!.close();
    expect(owned()).not.toContain(API_KEY_BUDGETS_DB_FILENAME + "-journal");
    expect(owned()).not.toContain(API_KEY_BUDGETS_DB_FILENAME + "-wal");
    expect(owned()).toContain(API_KEY_BUDGETS_DB_FILENAME);

    // An empty file left between the private create and the first open is still this store.
    for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
    const manifestPath = join(testHome, ".opencodex-uninstall.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { paths: string[] };
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, paths: manifest.paths.filter(entry => !entry.startsWith(API_KEY_BUDGETS_DB_FILENAME)) }));
    writeFileSync(path, "", { mode: 0o600 });
    ApiKeyBudgetStore.open(testHome, path, { create: true })!.close();
    expect(owned()).toEqual([API_KEY_BUDGETS_DB_FILENAME, API_KEY_BUDGETS_DB_FILENAME + "-shm", API_KEY_BUDGETS_DB_FILENAME + "-wal"]);
  });

  test("a provider-id migration carries the consumption its re-pointed budgets recorded", async () => {
    const before: OcxConfig = { port: 0, defaultProvider: "alibaba-token-plan", providers: { "alibaba-token-plan": {
      adapter: "openai-chat", baseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1", authMode: "key", apiKey: "sk-test",
    } }, apiKeys: [key({ budgets: [
      { id: "total", metric: "tokens", limit: 10_000, period: "total", provider: "alibaba-token-plan" },
      { id: "qualified", metric: "requests", limit: 10, period: "month", model: "alibaba-token-plan/qwen3.8-max" },
    ] })] };
    const migrated = projectAlibabaRegionMigration(before).config;
    expect(migrated.apiKeys![0]!.budgets!.map(budget => budget.provider ?? budget.model)).toEqual([
      "alibaba-token-plan-intl", "alibaba-token-plan-intl/qwen3.8-max",
    ]);
    apiKeyBudgetStatuses(before.apiKeys![0]!);
    await waitForApiKeyBudgetImportForTests();
    recordApiKeyUsage(row({ provider: "alibaba-token-plan", model: "qwen3.8-max" }));
    recordApiKeyUsage(row({ provider: "alibaba-token-plan", model: "qwen3.8-flash", timestamp: Date.now() - 40 * 86_400_000 }));
    const used = apiKeyBudgetStatuses(before.apiKeys![0]!).map(status => status.used);
    expect(used).toEqual([240, 1]);
    carryApiKeyBudgetUsage(before, migrated);
    expect(apiKeyBudgetStatuses(migrated.apiKeys![0]!).map(status => status.used)).toEqual(used);
  });

  test("a migration before the store exists creates it, so the history it imports counts under the new identity", async () => {
    const before: OcxConfig = { port: 0, defaultProvider: "alibaba-token-plan", providers: { "alibaba-token-plan": {
      adapter: "openai-chat", baseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1", authMode: "key", apiKey: "sk-test",
    } }, apiKeys: [key({ budgets: [{ id: "total", metric: "tokens", limit: 10_000, period: "total", provider: "alibaba-token-plan" }] })] };
    const migrated = projectAlibabaRegionMigration(before).config;
    appendUsageEntry(row({ provider: "alibaba-token-plan", model: "qwen3.8-max" }));
    expect(existsSync(join(testHome, API_KEY_BUDGETS_DB_FILENAME))).toBe(false);
    carryApiKeyBudgetUsage(before, migrated);
    expect(existsSync(join(testHome, API_KEY_BUDGETS_DB_FILENAME))).toBe(true);
    await waitForApiKeyBudgetImportForTests();
    expect(apiKeyBudgetStatuses(migrated.apiKeys![0]!)[0]?.used).toBe(120);
  });

  test("a configuration without re-pointed budgets creates no store", () => {
    const entry = key({ budgets: [{ id: "total", metric: "tokens", limit: 10_000, period: "total", provider: "test" }] });
    carryApiKeyBudgetUsage({ apiKeys: [entry] }, { apiKeys: [entry] });
    expect(existsSync(join(testHome, API_KEY_BUDGETS_DB_FILENAME))).toBe(false);
  });

  test("a model rename carries the consumption its re-pointed budgets recorded, counting each bucket once", async () => {
    const intl = PROVIDER_REGISTRY.find(entry => entry.id === "alibaba-token-plan-intl")!;
    const before: OcxConfig = {
      port: 0,
      defaultProvider: "alibaba-token-plan-intl",
      providers: { "alibaba-token-plan-intl": { ...providerConfigSeed(intl), models: ["qwen3.8-max-preview"] } },
      apiKeys: [key({ budgets: [
        { id: "total", metric: "tokens", limit: 10_000, period: "total", model: "qwen3.8-max-preview" },
        { id: "pinned", metric: "requests", limit: 10, period: "month", provider: "alibaba-token-plan-intl", model: "qwen3.8-max-preview" },
      ] })],
    };
    const renames = MODEL_RENAMES.filter(rename => rename.provider === "alibaba-token-plan-intl" && rename.from === "qwen3.8-max-preview");
    const migrated = projectModelRenames(structuredClone(before), renames).config;
    expect(migrated.apiKeys![0]!.budgets!.map(budget => budget.model)).toEqual(["qwen3.8-max", "qwen3.8-max"]);

    apiKeyBudgetStatuses(before.apiKeys![0]!);
    await waitForApiKeyBudgetImportForTests();
    recordApiKeyUsage(row({ provider: "alibaba-token-plan-intl", model: "qwen3.8-max-preview" }));
    recordApiKeyUsage(row({ provider: "alibaba-token-plan-intl", model: "qwen3.8-max-preview", timestamp: Date.now() - 40 * 86_400_000 }));
    const used = apiKeyBudgetStatuses(before.apiKeys![0]!).map(status => status.used);
    expect(used).toEqual([240, 1]);
    carryApiKeyBudgetUsage(before, migrated);
    expect(apiKeyBudgetStatuses(migrated.apiKeys![0]!).map(status => status.used)).toEqual(used);

    // Buckets keep their recorded id: a budget on the old id still counts its own, the budget
    // re-pointed to the new id counts both, and a provider budget counts each once.
    const store = ApiKeyBudgetStore.open(testHome, join(testHome, API_KEY_BUDGETS_DB_FILENAME), { create: false })!;
    try {
      store.add([{ keyId: "key-one", day: "2026-12-01", provider: "test", model: "old", requests: 1, tokens: 10, costMicroUsd: 5, unpricedRequests: 0 }]);
      store.add([{ keyId: "key-one", day: "2026-12-01", provider: "test", model: "new", requests: 2, tokens: 20, costMicroUsd: 7, unpricedRequests: 1 }]);
      const alias = { keyId: "key-one", budgetId: "moved", from: { provider: "test", model: "old" }, to: { model: "new" } };
      store.addAliases([alias]);
      store.addAliases([alias]);
    } finally {
      store.close();
    }
    const statuses = apiKeyBudgetStatuses(key({ budgets: [
      { id: "left", metric: "tokens", limit: 10_000, period: "total", model: "old" },
      { id: "moved", metric: "requests", limit: 10, period: "total", model: "new" },
      { id: "provider", metric: "usd", limit: 10, period: "total", provider: "test" },
    ] }));
    expect(statuses.map(status => [status.used, status.unpricedRequests])).toEqual([[10, 0], [3, 1], [0.000012, 1]]);
  });

  test("a provider rename followed by a model rename chains the aliases of a budget both re-point", async () => {
    const before: OcxConfig = { port: 0, defaultProvider: "alibaba-token-plan", providers: { "alibaba-token-plan": {
      adapter: "openai-chat", baseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1", authMode: "key", apiKey: "sk-test",
    } }, apiKeys: [key({ budgets: [
      { id: "chained", metric: "tokens", limit: 10_000, period: "total", model: "alibaba-token-plan/qwen3.8-max-preview" },
    ] })] };
    const regional = projectAlibabaRegionMigration(before).config;
    const renames = MODEL_RENAMES.filter(rename => rename.provider === "alibaba-token-plan-intl" && rename.from === "qwen3.8-max-preview");
    const renamed = projectModelRenames(structuredClone(regional), renames).config;
    expect(renamed.apiKeys![0]!.budgets![0]!.model).toBe("alibaba-token-plan-intl/qwen3.8-max");

    apiKeyBudgetStatuses(before.apiKeys![0]!);
    await waitForApiKeyBudgetImportForTests();
    recordApiKeyUsage(row({ provider: "alibaba-token-plan", model: "qwen3.8-max-preview" }));
    carryApiKeyBudgetUsage(before, regional);
    carryApiKeyBudgetUsage(regional, renamed);
    expect(apiKeyBudgetStatuses(renamed.apiKeys![0]!)[0]?.used).toBe(120);
  });

  test("a budget re-pointed onto another budget's model leaves that budget's consumption alone", async () => {
    const before = key({ budgets: [
      { id: "target", metric: "requests", limit: 100, period: "total", model: "gpt-other" },
      { id: "moved", metric: "requests", limit: 100, period: "total", provider: "test", model: "gpt-test" },
    ] });
    const after = key({ budgets: [before.budgets![0]!, { ...before.budgets![1]!, model: "gpt-other" }] });
    apiKeyBudgetStatuses(before);
    await waitForApiKeyBudgetImportForTests();
    recordApiKeyUsage(row());
    recordApiKeyUsage(row({ model: "gpt-other" }));
    recordApiKeyUsage(row({ model: "gpt-other" }));
    expect(apiKeyBudgetStatuses(before).map(status => status.used)).toEqual([2, 1]);
    carryApiKeyBudgetUsage({ apiKeys: [before] }, { apiKeys: [after] });
    // The re-pointed budget adds its old model's history to what its new model already recorded.
    expect(apiKeyBudgetStatuses(after).map(status => status.used)).toEqual([2, 3]);
    recordApiKeyUsage(row());
    expect(apiKeyBudgetStatuses(after).map(status => status.used)).toEqual([2, 4]);
    resetApiKeyBudgetRuntime();
    expect(apiKeyBudgetStatuses(after).map(status => status.used)).toEqual([2, 4]);
  });

  test("the Alibaba region startup migration carries the consumption of the budgets it re-points", async () => {
    const before: OcxConfig = { port: 0, defaultProvider: "alibaba-token-plan", providers: { "alibaba-token-plan": {
      adapter: "openai-chat", baseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1", authMode: "key", apiKey: "sk-test",
    } }, apiKeys: [key({ budgets: [{ id: "total", metric: "tokens", limit: 10_000, period: "total", provider: "alibaba-token-plan" }] })] };
    saveConfig(before);
    apiKeyBudgetStatuses(before.apiKeys![0]!);
    await waitForApiKeyBudgetImportForTests();
    recordApiKeyUsage(row({ provider: "alibaba-token-plan", model: "qwen3.8-max" }));
    expect(apiKeyBudgetStatuses(before.apiKeys![0]!)[0]?.used).toBe(120);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let migrated: OcxConfig;
    try {
      migrated = runAlibabaRegionStartupMigration(before);
    } finally {
      warn.mockRestore();
    }
    expect(migrated.apiKeys![0]!.budgets![0]!.provider).toBe("alibaba-token-plan-intl");
    expect(apiKeyBudgetStatuses(migrated.apiKeys![0]!)[0]?.used).toBe(120);
  });

  test("the Devin provider merge at startup carries the consumption of the budgets it re-points", async () => {
    const before = { port: 0, providers: {
      "devin-cli": { adapter: "devin", baseUrl: "https://server.codeium.com", authMode: "oauth" },
    }, apiKeys: [key({ budgets: [{ id: "total", metric: "tokens", limit: 10_000, period: "total", provider: "devin-cli" }] })] } as OcxConfig;
    saveConfig(before);
    apiKeyBudgetStatuses(before.apiKeys![0]!);
    await waitForApiKeyBudgetImportForTests();
    recordApiKeyUsage(row({ provider: "devin-cli", model: "swe-2" }));
    expect(apiKeyBudgetStatuses(before.apiKeys![0]!)[0]?.used).toBe(120);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let migrated: OcxConfig;
    try {
      migrated = runDevinProviderMergeStartupMigration(before);
    } finally {
      warn.mockRestore();
    }
    expect(migrated.apiKeys![0]!.budgets![0]!.provider).toBe("devin");
    expect(apiKeyBudgetStatuses(migrated.apiKeys![0]!)[0]?.used).toBe(120);
  });

  test("the model rename startup migration carries the consumption of the budgets it re-points", async () => {
    const intl = PROVIDER_REGISTRY.find(entry => entry.id === "alibaba-token-plan-intl")!;
    const config: OcxConfig = {
      port: 0,
      defaultProvider: "alibaba-token-plan-intl",
      providers: { "alibaba-token-plan-intl": { ...providerConfigSeed(intl), models: ["qwen3.8-max-preview"] } },
      apiKeys: [key({ budgets: [{ id: "total", metric: "tokens", limit: 10_000, period: "total", model: "qwen3.8-max-preview" }] })],
    };
    saveConfig(config);
    apiKeyBudgetStatuses(config.apiKeys![0]!);
    await waitForApiKeyBudgetImportForTests();
    recordApiKeyUsage(row({ provider: "alibaba-token-plan-intl", model: "qwen3.8-max-preview" }));
    expect(apiKeyBudgetStatuses(config.apiKeys![0]!)[0]?.used).toBe(120);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      // Persisted through the shared config mutation, and the live config adopts the result.
      runModelRenameStartupMigration(config);
    } finally {
      warn.mockRestore();
    }
    expect(config.apiKeys![0]!.budgets![0]!.model).toBe("qwen3.8-max");
    expect(apiKeyBudgetStatuses(config.apiKeys![0]!)[0]?.used).toBe(120);
  });

  test.each([
    ["an injected writer saves it", (config: OcxConfig) => runModelRenameStartupMigration(config, { project: projectModelRenames, save: () => {} })],
    // No config file in the test home: the renames apply in memory for the run.
    ["persistence is unavailable", (config: OcxConfig) => runModelRenameStartupMigration(config)],
  ])("the model rename startup migration carries the consumption of re-pointed budgets when %s", async (_branch, migrate) => {
    const intl = PROVIDER_REGISTRY.find(entry => entry.id === "alibaba-token-plan-intl")!;
    const config: OcxConfig = {
      port: 0,
      defaultProvider: "alibaba-token-plan-intl",
      providers: { "alibaba-token-plan-intl": { ...providerConfigSeed(intl), models: ["qwen3.8-max-preview"] } },
      apiKeys: [key({ budgets: [{ id: "total", metric: "tokens", limit: 10_000, period: "total", model: "qwen3.8-max-preview" }] })],
    };
    apiKeyBudgetStatuses(config.apiKeys![0]!);
    await waitForApiKeyBudgetImportForTests();
    recordApiKeyUsage(row({ provider: "alibaba-token-plan-intl", model: "qwen3.8-max-preview" }));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      migrate(config);
    } finally {
      warn.mockRestore();
    }
    expect(config.apiKeys![0]!.budgets![0]!.model).toBe("qwen3.8-max");
    expect(apiKeyBudgetStatuses(config.apiKeys![0]!)[0]?.used).toBe(120);
  });

  test("a model rename keeps the consumption of every budget, re-pointed or kept on the retired id", async () => {
    const intl = PROVIDER_REGISTRY.find(entry => entry.id === "alibaba-token-plan-intl")!;
    const config: OcxConfig = {
      port: 0,
      defaultProvider: "alibaba-token-plan-intl",
      providers: {
        "alibaba-token-plan-intl": { ...providerConfigSeed(intl), models: ["qwen3.8-max-preview"] },
        // Still serves the retired id, so the bare budget stays on it.
        gw: { adapter: "openai-chat", baseUrl: "https://gw.example.test/v1", models: ["qwen3.8-max-preview"] },
      },
      apiKeys: [key({ budgets: [
        { id: "bare", metric: "tokens", limit: 10_000, period: "total", model: "qwen3.8-max-preview" },
        { id: "pinned", metric: "tokens", limit: 10_000, period: "total", model: "alibaba-token-plan-intl/qwen3.8-max-preview" },
        { id: "whole", metric: "tokens", limit: 10_000, period: "total" },
        { id: "provider", metric: "tokens", limit: 10_000, period: "total", provider: "alibaba-token-plan-intl" },
      ] })],
    };
    saveConfig(config);
    apiKeyBudgetStatuses(config.apiKeys![0]!);
    await waitForApiKeyBudgetImportForTests();
    recordApiKeyUsage(row({ provider: "alibaba-token-plan-intl", model: "qwen3.8-max-preview" }));
    recordApiKeyUsage(row({ provider: "gw", model: "qwen3.8-max-preview" }));
    expect(apiKeyBudgetStatuses(config.apiKeys![0]!).map(status => status.used)).toEqual([240, 120, 240, 120]);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      runModelRenameStartupMigration(config);
    } finally {
      warn.mockRestore();
    }
    expect(config.apiKeys![0]!.budgets!.map(budget => budget.model)).toEqual([
      "qwen3.8-max-preview", "alibaba-token-plan-intl/qwen3.8-max", undefined, undefined,
    ]);
    expect(apiKeyBudgetStatuses(config.apiKeys![0]!).map(status => status.used)).toEqual([240, 120, 240, 120]);

    // A row still recorded under the retired id reaches the re-pointed budget through the alias,
    // in the cached statuses as in a fresh read.
    recordApiKeyUsage(row({ provider: "alibaba-token-plan-intl", model: "qwen3.8-max-preview" }));
    expect(apiKeyBudgetStatuses(config.apiKeys![0]!).map(status => status.used)).toEqual([360, 240, 360, 240]);
    resetApiKeyBudgetRuntime();
    expect(apiKeyBudgetStatuses(config.apiKeys![0]!).map(status => status.used)).toEqual([360, 240, 360, 240]);
  });
});

describe("API key management and key info", () => {
  test("POST, PATCH and GET carry the policy, and /v1/key/info reports it to the holder", async () => {
    // A remote bind refuses to start without a data credential, so an unrelated key stays configured.
    saveConfig(remoteConfig(key({ id: "operator", key: "ocx_data_policiesoperator" })));
    const server = startServer(0);
    try {
      const created = await management(server, "POST", {
        name: "friend", allowedModels: ["gpt-test"], budgets: [{ metric: "requests", limit: 5, period: "week" }],
      });
      expect(created.status).toBe(201);
      expect(created.json.allowedModels).toEqual(["gpt-test"]);
      expect((created.json.budgets as unknown[]).length).toBe(1);
      const id = created.json.id as string;
      const secret = created.json.key as string;

      const info = await fetch(new URL("/v1/key/info", server.url), { headers: { "x-opencodex-api-key": secret } });
      expect(info.status).toBe(200);
      const infoBody = await info.json() as Record<string, unknown>;
      expect(infoBody).toMatchObject({ name: "friend", status: "active", allowedModels: ["gpt-test"] });
      expect(infoBody.id).toBeUndefined();
      expect(JSON.stringify(infoBody)).not.toContain(secret);

      const invalid = await management(server, "PATCH", { id, budgets: [{ metric: "requests", limit: 0, period: "week" }] });
      expect(invalid.status).toBe(400);

      const patched = await management(server, "PATCH", { id, disabled: true, expiresAt: "2030-01-01T00:00:00Z" });
      expect(patched.status).toBe(200);
      expect(patched.json).toMatchObject({ status: "disabled", disabled: true, expiresAt: "2030-01-01T00:00:00.000Z" });
      // A policy-only PATCH leaves the scope it did not name alone.
      expect(patched.json.allowedModels).toEqual(["gpt-test"]);

      const refused = await fetch(new URL("/v1/key/info", server.url), { headers: { "x-opencodex-api-key": secret } });
      expect(refused.status).toBe(401);

      const listed = await management(server, "GET");
      const listedKey = (listed.json.keys as Array<Record<string, unknown>>).find(entry => entry.id === id)!;
      expect(listedKey.status).toBe("disabled");
      expect((listedKey.budgets as Array<Record<string, unknown>>)[0]).toMatchObject({ metric: "requests", limit: 5, used: 0, exhausted: false });
      // A budget read from the listing is sent back as it came.
      const resent = await management(server, "PATCH", { id, budgets: listedKey.budgets });
      expect(resent.status).toBe(200);
      expect((resent.json.budgets as Array<Record<string, unknown>>)[0]).toMatchObject({ id: (listedKey.budgets as Array<{ id: string }>)[0]!.id, limit: 5 });

      const cleared = await management(server, "PATCH", { id, disabled: false, budgets: null, expiresAt: null });
      expect(cleared.json.status).toBe("active");
      expect(cleared.json.budgets).toBeUndefined();
      expect(cleared.json.expiresAt).toBeUndefined();
    } finally {
      await server.stop(true);
    }
  });

  test("the first GET that creates the store reports its history state", async () => {
    saveConfig(remoteConfig(key({ budgets: [{ id: "b1", metric: "requests", limit: 5, period: "day" }] })));
    const server = startServer(0);
    try {
      expect(existsSync(join(testHome, API_KEY_BUDGETS_DB_FILENAME))).toBe(false);
      const listed = await management(server, "GET");
      expect(existsSync(join(testHome, API_KEY_BUDGETS_DB_FILENAME))).toBe(true);
      expect(listed.json.budgetHistory).toBe("complete");
    } finally {
      await server.stop(true);
    }
  });

  test("an invalid policy changes nothing: PATCH leaves the key as it was and POST issues no key", async () => {
    saveConfig(remoteConfig(key({ allowedModels: ["gpt-test"] })));
    const server = startServer(0);
    try {
      const before = await management(server, "GET");
      // Every field but the last is valid; none of them may land.
      const patched = await management(server, "PATCH", {
        id: "key-one", name: "renamed", disabled: true, allowedModels: null, expiresAt: "2030-01-01",
      });
      expect(patched.status).toBe(400);
      const created = await management(server, "POST", {
        name: "second", allowedModels: ["gpt-test"], budgets: [{ metric: "requests", limit: -1, period: "day" }],
      });
      expect(created.status).toBe(400);
      const after = await management(server, "GET");
      expect(after.json.keys).toEqual(before.json.keys);
      expect((after.json.keys as Array<Record<string, unknown>>)[0]).toMatchObject({
        name: "friend", status: "active", allowedModels: ["gpt-test"],
      });
    } finally {
      await server.stop(true);
    }
  });
});

describe("API key budgets on the data plane", () => {
  // Seeded rows, admission and the expected resets all read one instant, mid-day UTC, so no test
  // straddles a day boundary. Servers a test started are stopped after it whatever happened.
  const listening: Array<{ stop(force: boolean): Promise<unknown> }> = [];
  beforeEach(() => setSystemTime(new Date("2026-12-15T12:00:00.000Z")));
  afterEach(async () => {
    setSystemTime();
    await Promise.allSettled(listening.splice(0).map(server => server.stop(true)));
  });

  test("Chat Completions and Responses refuse a model whose budget is exhausted, and only that model", async () => {
    const entry = key({ budgets: [{ id: "b1", metric: "requests", limit: 1, period: "day", model: "gpt-test" }] });
    const config = remoteConfig(entry);
    config.providers.test = { adapter: "openai-chat", authMode: "key", apiKey: "synthetic", baseUrl: "https://provider.example/v1", models: ["gpt-test", "gpt-other"] };
    saveConfig(config);
    apiKeyBudgetStatuses(entry);
    await waitForApiKeyBudgetImportForTests();
    recordApiKeyUsage(row());
    const server = startServer(0);
    try {
      for (const [path, body] of [
        ["/v1/chat/completions", { model: "test/gpt-test", messages: [{ role: "user", content: "hi" }] }],
        ["/v1/responses", { model: "test/gpt-test", input: "hi" }],
      ] as const) {
        const res = await fetch(new URL(path, server.url), {
          method: "POST",
          headers: { "content-type": "application/json", "x-opencodex-api-key": KEY },
          body: JSON.stringify(body),
        });
        expect(res.status).toBe(403);
        const payload = await res.json() as { error?: { code?: string; type?: string; resets_at?: number } };
        expect(payload.error?.code).toBe(KEY_BUDGET_EXCEEDED);
        expect(payload.error?.resets_at).toBe(budgetPeriodBounds("day").resetsAt! / 1000);
      }
      // The listing keeps the model: the key may call it again after the reset.
      const models = await fetch(new URL("/v1/models", server.url), { headers: { "x-opencodex-api-key": KEY } });
      const ids = ((await models.json()) as { data: Array<{ id: string }> }).data.map(model => model.id);
      expect(ids.some(id => id.endsWith("gpt-test"))).toBe(true);
    } finally {
      await server.stop(true);
    }
  });

  test("a finalized request grows the presenting key's bucket and nothing else's", async () => {
    const upstream = chatUpstream();
    listening.push(upstream.server);
    const entry = key({ budgets: [{ id: "b1", metric: "requests", limit: 10, period: "day" }] });
    const config = remoteConfig(entry);
    config.providers.test = {
      adapter: "openai-chat", authMode: "key", apiKey: "synthetic", baseUrl: upstream.baseUrl, allowPrivateNetwork: true, models: ["gpt-test"],
    };
    process.env.OPENCODEX_API_AUTH_TOKEN = "ocx_data_policiesenvironment";
    saveConfig(config);
    apiKeyBudgetStatuses(entry);
    await waitForApiKeyBudgetImportForTests();
    const server = startServer(0);
    try {
      expect((await chat(server, KEY, "test/gpt-test")).status).toBe(200);
      await waitFor(() => apiKeyBudgetStatuses(entry)[0]?.used === 1);
      // The environment token is not a configured key: its request is logged but counts for no budget.
      expect((await chat(server, "ocx_data_policiesenvironment", "test/gpt-test")).status).toBe(200);
      await waitFor(() => readUsageEntries().length === 2);
      expect(apiKeyBudgetStatuses(entry)[0]?.used).toBe(1);
      expect(upstream.models).toEqual(["gpt-test", "gpt-test"]);
    } finally {
      await server.stop(true);
    }
  });

  test("a combo skips the target whose budget is exhausted and answers from the next one", async () => {
    const upstream = chatUpstream();
    listening.push(upstream.server);
    const entry = key({ budgets: [{ id: "b1", metric: "requests", limit: 1, period: "day", model: "gpt-test" }] });
    const config = remoteConfig(entry);
    config.providers.test = {
      adapter: "openai-chat", authMode: "key", apiKey: "synthetic", baseUrl: upstream.baseUrl, allowPrivateNetwork: true,
      models: ["gpt-test", "gpt-other"],
    };
    config.combos = { pair: { strategy: "failover", targets: [{ provider: "test", model: "gpt-test" }, { provider: "test", model: "gpt-other" }] } };
    saveConfig(config);
    apiKeyBudgetStatuses(entry);
    await waitForApiKeyBudgetImportForTests();
    recordApiKeyUsage(row());
    const server = startServer(0);
    try {
      // Through Responses, where the combo loop checks each target against the key's scope.
      const res = await fetch(new URL("/v1/responses", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", "x-opencodex-api-key": KEY },
        body: JSON.stringify({ model: "combo/pair", input: "hi" }),
      });
      expect(res.status, await res.text()).toBe(200);
      expect(upstream.models).toEqual(["gpt-other"]);
    } finally {
      await server.stop(true);
    }
  });

  test("a combo whose every target is closed reports the earliest reopening among the budget-closed ones", async () => {
    const entry = key({
      allowedModels: ["gpt-test", "gpt-other", "gpt-third"],
      budgets: [
        { id: "daily", metric: "requests", limit: 1, period: "day", model: "gpt-test" },
        { id: "monthly", metric: "requests", limit: 1, period: "month", model: "gpt-other" },
        { id: "lifetime", metric: "requests", limit: 1, period: "total", model: "gpt-third" },
      ],
    });
    const config = remoteConfig(entry);
    config.providers.test = {
      adapter: "openai-chat", authMode: "key", apiKey: "synthetic", baseUrl: "https://provider.example/v1",
      models: ["gpt-test", "gpt-other", "gpt-third", "gpt-unlisted"],
      modelReasoningEfforts: { "gpt-test": ["low"], "gpt-other": ["low"] },
    };
    config.providers.decider = {
      adapter: "jev-decision", baseUrl: "https://decider.example/v1/systemone", defaultModel: "tev1:4b", liveModels: false, apiKey: "synthetic",
    };
    const failover = (...models: string[]) => ({ strategy: "failover" as const, targets: models.map(model => ({ provider: "test", model })) });
    config.combos = {
      budgets: failover("gpt-test", "gpt-other", "gpt-third"),
      budgetsMonthFirst: failover("gpt-other", "gpt-third", "gpt-test"),
      jev: { strategy: "jev", decisionProvider: "decider", targets: [{ provider: "test", model: "gpt-other" }, { provider: "test", model: "gpt-test" }] },
      lifetime: failover("gpt-third"),
      listedLast: failover("gpt-test", "gpt-unlisted"),
      listedFirst: failover("gpt-unlisted", "gpt-test"),
      unlisted: failover("gpt-unlisted"),
    };
    saveConfig(config);
    apiKeyBudgetStatuses(entry);
    await waitForApiKeyBudgetImportForTests();
    for (const model of ["gpt-test", "gpt-other", "gpt-third"]) recordApiKeyUsage(row({ model }));
    const server = startServer(0);
    const refusal = async (combo: string) => {
      const res = await fetch(new URL("/v1/responses", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", "x-opencodex-api-key": KEY },
        body: JSON.stringify({ model: "combo/" + combo, input: "hi" }),
      });
      expect(res.status).toBe(403);
      return ((await res.json()) as { error: { type?: string; code?: string; resets_at?: number } }).error;
    };
    try {
      const dailyReset = budgetPeriodBounds("day").resetsAt! / 1000;
      // The day budget reopens first; neither the month budget nor the total one decides it.
      // That holds whatever order the combo lists them in, and when JEV has no member left to choose.
      for (const combo of ["budgets", "budgetsMonthFirst", "jev"]) {
        expect(await refusal(combo)).toMatchObject({ code: KEY_BUDGET_EXCEEDED, resets_at: dailyReset });
      }
      const lifetime = await refusal("lifetime");
      expect(lifetime.code).toBe(KEY_BUDGET_EXCEEDED);
      expect(lifetime.resets_at).toBeUndefined();
      // A target outside allowedModels never reopens, wherever the combo lists it.
      for (const combo of ["listedLast", "listedFirst"]) {
        expect(await refusal(combo)).toMatchObject({ code: KEY_BUDGET_EXCEEDED, resets_at: dailyReset });
      }
      const unlisted = await refusal("unlisted");
      expect(unlisted.type).toBe("model_not_allowed_for_key");
      expect(unlisted.code).toBeUndefined();
    } finally {
      await server.stop(true);
    }
  });

  test("an internal hop on a keyed bind spends its caller's budgets, never those of the key the proxy chose", async () => {
    const upstream = chatUpstream();
    listening.push(upstream.server);
    const gptTestDaily = (limit: number) => [{ id: "b1", metric: "requests" as const, limit, period: "day" as const, model: "gpt-test" }];
    const selfFetchKey = key({ budgets: gptTestDaily(1) });
    const caller = key({ id: "key-caller", name: "caller", key: "ocx_data_policiescaller", budgets: gptTestDaily(2) });
    const config = remoteConfig(selfFetchKey);
    config.apiKeys!.push(caller);
    config.providers.test = {
      adapter: "openai-chat", authMode: "key", apiKey: "synthetic", baseUrl: upstream.baseUrl, allowPrivateNetwork: true,
      models: ["gpt-test", "gpt-other"],
    };
    config.combos = { pair: { strategy: "failover", targets: [{ provider: "test", model: "gpt-test" }, { provider: "test", model: "gpt-other" }] } };
    saveConfig(config);
    apiKeyBudgetStatuses(selfFetchKey);
    await waitForApiKeyBudgetImportForTests();
    recordApiKeyUsage(row());
    expect(apiKeyBudgetStatuses(selfFetchKey)[0]?.exhausted).toBe(true);
    // What a routed helper sends: the key the proxy chose, the process capability and the caller's
    // registered policy, captured when the caller was admitted.
    const hop = async (model: string): Promise<Response> => {
      const registration = registerAdvisorAdmissionPolicy(
        captureAdmissionPolicy(config, { kind: "configured", keyId: caller.id, source: "dedicated" }),
      );
      try {
        return await fetch(new URL("/v1/chat/completions", server.url), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-opencodex-api-key": KEY,
            [SIDECAR_INTERNAL_CAPABILITY_HEADER]: internalCallCapability(),
            [SIDECAR_ADMISSION_POLICY_HEADER]: registration.token,
          },
          body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
        });
      } finally {
        registration.release();
      }
    };
    const server = startServer(0);
    try {
      const answered = await hop("test/gpt-test");
      expect(answered.status, await answered.text()).toBe(200);
      await waitFor(() => apiKeyBudgetStatuses(caller)[0]?.used === 1);
      // A combo re-checks each target against the live scope of the hop's admission.
      const combo = await hop("combo/pair");
      expect(combo.status, await combo.text()).toBe(200);
      expect(upstream.models).toEqual(["gpt-test", "gpt-test"]);
      // The hops are charged to the caller, whose own budget they have now spent.
      await waitFor(() => apiKeyBudgetStatuses(caller)[0]?.used === 2);
      expect(apiKeyBudgetStatuses(selfFetchKey)[0]?.used).toBe(1);
      const refused = await hop("test/gpt-test");
      expect(refused.status).toBe(403);
      expect(((await refused.json()) as { error?: { code?: string } }).error?.code).toBe(KEY_BUDGET_EXCEEDED);
      expect(upstream.models).toEqual(["gpt-test", "gpt-test"]);
    } finally {
      await server.stop(true);
    }
  });
});
