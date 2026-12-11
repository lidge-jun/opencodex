import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { startServer } from "../../src/server";
import {
  AdmissionModelDeniedError,
  admissionModelDeniedBody,
  KEY_BUDGET_EXCEEDED,
  resolveAdmissionModelScope,
  routeAllowedByScope,
} from "../../src/server/admission-model-scope";
import { resolveDataPlaneAdmissionSecret } from "../../src/server/auth-cors";
import {
  apiKeyStatus,
  budgetCoversDestination,
  budgetPeriodBounds,
  parseBudgetsInput,
} from "../../src/server/api-key-budgets/policy";
import {
  apiKeyBudgetStatuses,
  recordApiKeyUsage,
  resetApiKeyBudgetRuntime,
  waitForApiKeyBudgetImportForTests,
} from "../../src/server/api-key-budgets/runtime";
import { API_KEY_BUDGETS_DB_FILENAME } from "../../src/server/api-key-budgets/store";
import { clearApiKeyUsageCacheForTests } from "../../src/server/management/api-key-usage";
import { appendUsageEntry, type PersistedUsageEntry } from "../../src/usage/log";
import type { OcxApiKeyEntry, OcxConfig } from "../../src/types";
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
    expect(budgetCoversDestination({}, "test", "gpt-test")).toBe(true);
  });

  test("management input assigns budget ids and refuses malformed budgets", () => {
    const parsed = parseBudgetsInput([{ metric: "tokens", limit: 1000, period: "month" }]);
    expect("value" in parsed && parsed.value?.[0]?.id).toBeTruthy();
    expect(parseBudgetsInput([{ metric: "tokens", limit: 1.5, period: "month" }])).toHaveProperty("error");
    expect(parseBudgetsInput([{ metric: "euros", limit: 1, period: "month" }])).toHaveProperty("error");
    expect(parseBudgetsInput(null)).toEqual({ value: undefined });
  });

  test("a disabled or expired key is not admitted", () => {
    const active = remoteConfig();
    expect(resolveDataPlaneAdmissionSecret(KEY, active)?.kind).toBe("configured");
    expect(resolveDataPlaneAdmissionSecret(KEY, remoteConfig(key({ disabled: true })))).toBeNull();
    expect(resolveDataPlaneAdmissionSecret(KEY, remoteConfig(key({ expiresAt: "2020-01-01T00:00:00.000Z" })))).toBeNull();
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
    expect(body.error.resets_at).toBe(new Date(budgetPeriodBounds("day").resetsAt!).toISOString());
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

      const cleared = await management(server, "PATCH", { id, disabled: false, budgets: null, expiresAt: null });
      expect(cleared.json.status).toBe("active");
      expect(cleared.json.budgets).toBeUndefined();
      expect(cleared.json.expiresAt).toBeUndefined();
    } finally {
      await server.stop(true);
    }
  });
});

describe("API key budgets on the data plane", () => {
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
        const payload = await res.json() as { error?: { code?: string; type?: string; resets_at?: string } };
        expect(payload.error?.code).toBe(KEY_BUDGET_EXCEEDED);
        expect(payload.error?.resets_at).toBe(new Date(budgetPeriodBounds("day").resetsAt!).toISOString());
      }
      // The listing keeps the model: the key may call it again after the reset.
      const models = await fetch(new URL("/v1/models", server.url), { headers: { "x-opencodex-api-key": KEY } });
      const ids = ((await models.json()) as { data: Array<{ id: string }> }).data.map(model => model.id);
      expect(ids.some(id => id.endsWith("gpt-test"))).toBe(true);
    } finally {
      await server.stop(true);
    }
  });
});
