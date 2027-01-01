import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configSchema } from "../../src/config/schema/config-schema";
import { loadConfig, saveConfig } from "../../src/config";
import { startServer } from "../../src/server";
import { destinationAllowedByScope, resolveAdmissionModelScope } from "../../src/server/admission-model-scope";
import { closeProviderSpend, providerSpendExclusions, recordProviderSpend } from "../../src/server/provider-spend-limits";
import { persistUsageRow } from "../../src/server/request-log-usage-row";
import type { PersistedUsageEntry } from "../../src/usage/log";
import { computeEntryCost } from "../../src/usage/summary";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const previous = process.env.OPENCODEX_HOME;
const previousCodex = process.env.CODEX_HOME;
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-provider-limit-"));
  process.env.OPENCODEX_HOME = home;
  process.env.CODEX_HOME = join(home, "codex");
});
afterEach(async () => {
  closeProviderSpend();
  if (previousCodex === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodex;
  if (previous === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previous;
  await removeTreeWithRetry(home);
});

function row(requestId: string): PersistedUsageEntry {
  return { requestId, timestamp: Date.now(), provider: "openai", model: "gpt-5.5", status: 200,
    durationMs: 10, usageStatus: "reported", usage: { inputTokens: 100, outputTokens: 20 } };
}
const limits = [{ provider: "openai", period: "month" as const, limitUsd: 10 }];
const db = () => join(home, "provider-spend.sqlite");

test("off by default and malformed limits are rejected", () => {
  expect(resolveAdmissionModelScope({}, undefined)).toBeUndefined();
  recordProviderSpend(row("unused"));
  expect(existsSync(db())).toBeFalse();
  const field = configSchema.shape.providerSpendLimits;
  expect(field.parse(limits)).toEqual(limits);
  for (const extra of [{ limitUsd: 0 }, { provider: " " }, { period: "rolling" }, { typo: true }]) {
    expect(field.safeParse([{ ...limits[0], ...extra }]).success).toBeFalse();
  }
});

test("two keys and a local caller share one provider threshold across reopen", () => {
  const cost = Math.round((computeEntryCost(row("price")).estimate?.cost.total ?? 0) * 1e6);
  expect(cost).toBeGreaterThan(0);
  const config = { providerSpendLimits: [{ ...limits[0], limitUsd: 3 * cost / 1e6 }] };
  const allowed = (providerName: string) => destinationAllowedByScope(resolveAdmissionModelScope(config, undefined),
    { providerName, modelId: "gpt-5.5" });
  expect(allowed("openai")).toBeTrue();
  for (const apiKeyId of ["one", "two"]) persistUsageRow({ ...row(apiKeyId), apiKeyId, admissionKind: "configured" });
  expect(allowed("openai")).toBeTrue();
  persistUsageRow(row("local"));
  closeProviderSpend();
  expect(allowed("openai")).toBeFalse();
  expect(allowed("anthropic")).toBeTrue();
  expect(providerSpendExclusions(config.providerSpendLimits)?.[0].unavailable).toBeUndefined();
});

test("unpriced usage closes only its UTC window", () => {
  const timestamp = Date.parse("2026-12-31T23:59:59Z");
  expect(providerSpendExclusions(limits, timestamp)).toEqual([]);
  recordProviderSpend({ ...row("unknown"), timestamp, model: "unknown-price" });
  expect(providerSpendExclusions(limits, timestamp)?.[0]).toMatchObject({ unavailable: true, provider: "openai" });
  expect(providerSpendExclusions(limits, timestamp + 1000)).toEqual([]);
});

test("an unreadable ledger cannot grant the route", () => {
  writeFileSync(db(), "not a database");
  expect(providerSpendExclusions(limits)?.[0]?.unavailable).toBeTrue();
});

test("local Chat and Responses refuse an unavailable provider before dispatch", async () => {
  const providerSpendLimits = [{ ...limits[0], provider: "test" }];
  saveConfig({ port: 0, hostname: "127.0.0.1", defaultProvider: "test", providers: {
    test: { adapter: "openai-chat", authMode: "key", apiKey: "synthetic", baseUrl: "https://provider.example/v1", models: ["gpt-test"] },
  }, providerSpendLimits });
  expect(loadConfig().providerSpendLimits).toEqual(providerSpendLimits);
  providerSpendExclusions(providerSpendLimits);
  recordProviderSpend({ ...row("unknown"), provider: "test", model: "unknown-price" });
  const server = startServer(0);
  try {
    for (const [path, body] of [
      ["/v1/chat/completions", { messages: [{ role: "user", content: "hi" }] }],
      ["/v1/responses", { input: "hi" }],
    ] as const) {
      const response = await fetch(new URL(path, server.url), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "test/gpt-test", ...body }),
      });
      expect(await response.json()).toMatchObject({ error: { code: "key_budget_usage_unavailable" } });
      expect(response.status).toBe(403);
    }
  } finally {
    await server.stop(true);
  }
});

test("the saved configuration retains the provider limit", () => {
  saveConfig({ port: 10100, defaultProvider: "test", providers: {
    test: { adapter: "openai-chat", baseUrl: "https://example.test/v1", disabled: true, models: ["gpt-test"] },
  }, providerSpendLimits: limits });
  expect(loadConfig().providerSpendLimits).toEqual(limits);
});

test("missing usage after a send closes the attempted provider, not a local refusal", () => {
  const targets = [...limits, { ...limits[0], provider: "anthropic" }];
  expect(providerSpendExclusions(targets)).toEqual([]);
  const attempt = { ordinal: 1, provider: "anthropic", model: "test", adapter: "openai-chat" as const,
    status: 403, durationMs: 1, sendCount: 0, recoveryKinds: [], usageStatus: "unreported" as const };
  recordProviderSpend({ ...row("combo"), attempts: [attempt, { ...attempt, provider: "openai", ordinal: 2, status: 200, sendCount: 1 }] });
  expect(providerSpendExclusions(targets)).toEqual([expect.objectContaining({ provider: "openai", unavailable: true })]);
});
