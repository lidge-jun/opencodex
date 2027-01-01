import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tryAdmitTurn } from "../../src/server/lifecycle";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configSchema } from "../../src/config/schema/config-schema";
import { armClaudeCodeBaseline, deleteConfigTopLevelKey, getConfigPath, loadConfig, saveConfig,
  saveConfigPreservingClaudeCode, validateConfigCandidate } from "../../src/config";
import { addFinalRequestLog, beginRequestAttempt, recordAttemptCredentialSource } from "../../src/server/request-log";
import { startServer } from "../../src/server";
import { destinationAllowedByScope, resolveAdmissionModelScope } from "../../src/server/admission-model-scope";
import { closeProviderSpend, providerSpendExclusions, recordProviderSpend, reserveProviderTurn } from "../../src/server/provider-spend-limits";
import { persistUsageRow } from "../../src/server/request-log-usage-row";
import type { PersistedUsageEntry } from "../../src/usage/log";
import { computeEntryCost } from "../../src/usage/summary";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";
import { SEARCH_RESPONSE_MAX_BYTES } from "../../src/server/search";
import { runDevinProviderMergeStartupMigration } from "../../src/providers/devin-provider-merge-migration";
import { runAlibabaRegionStartupMigration } from "../../src/providers/alibaba-region-startup";
import { ApiKeyBudgetStore } from "../../src/server/api-key-budgets/store";
import { configDiagnosticsFromRaw } from "../../src/config/diagnostics";
import { rewriteProviderReferences } from "../../src/providers/provider-id-rewrite";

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

function turn() {
  const releases: Array<{ release(): void }> = [];
  return {
    attach(lease: { release(): void }) { releases.push(lease); },
    release() { for (const lease of releases) lease.release(); },
  };
}

test("exact micros fit while fractional micros round up", () => {
  for (const reserveUsd of [0.0079, 0.0079001]) {
    const lease = turn();
    const result = reserveProviderTurn([{ ...limits[0], reserveUsd, limitUsd: reserveUsd }], "openai", lease);
    expect(!!result).toBe(reserveUsd > 0.0079);
    lease.release();
  }
});

test("holds share all windows, allow exact fits and release only once", () => {
  const rules = [{ ...limits[0], reserveUsd: 1 }, { ...limits[0], period: "day" as const, limitUsd: 2 }];
  const first = turn(), second = turn(), next = turn();
  expect(reserveProviderTurn(rules, "openai", first)).toBeUndefined();
  expect(reserveProviderTurn(rules, "OpenAI", first)).toBeUndefined();
  expect(reserveProviderTurn(rules, "openai", second)).toBeUndefined();
  expect(reserveProviderTurn(rules, "openai", next)?.budgetId).toBe("provider-day");
  expect(reserveProviderTurn(rules, "anthropic", next)).toBeUndefined();
  first.release();
  first.release();
  expect(reserveProviderTurn(rules, "openai", next)).toBeUndefined();
  expect(reserveProviderTurn(rules, "openai", turn())).toBeDefined();
  recordProviderSpend(row("billed"));
  next.release();
  expect(reserveProviderTurn(rules, "openai", turn())).toBeDefined();
  second.release();
  expect(reserveProviderTurn(rules, "openai", undefined)?.unavailable).toBeTrue();
  expect(reserveProviderTurn(limits, "openai", undefined)).toBeUndefined();
});

test("a transferred stream holds its slot until cancellation and cannot reclaim it after abort", () => {
  const rules = [{ ...limits[0], reserveUsd: 10 }];
  const stream = new AbortController();
  const lease = tryAdmitTurn()!;
  const other = turn();
  try {
    expect(reserveProviderTurn(rules, "openai", lease)).toBeUndefined();
    lease.bindAbortController(stream);
    expect(lease.isTransferred()).toBeTrue();
    expect(reserveProviderTurn(rules, "openai", other)).toBeDefined();
    stream.abort();
    expect(reserveProviderTurn(rules, "openai", lease)?.unavailable).toBeTrue();
    expect(reserveProviderTurn(rules, "openai", other)).toBeUndefined();
  } finally {
    lease.release();
    other.release();
  }
});

test.each([true, false])("pending Chat blocks concurrent requests with native combos %s", async nativeChatCombos => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let sends = 0;
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    sends++;
    started.resolve();
    if (sends === 1) await finish.promise;
    if ((await request.json() as { stream?: boolean }).stream) {
      const chunk = { id: "chatcmpl-test", object: "chat.completion.chunk", created: 1, model: "gpt-5.5" };
      const frames = [
        { ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] },
        { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        { ...chunk, choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } },
      ];
      return new Response(frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    }
    return Response.json({ id: "chatcmpl-test", object: "chat.completion", created: 1, model: "gpt-5.5",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
  } });
  saveConfig({ port: 0, hostname: "127.0.0.1", defaultProvider: "test", providers: {
    test: { adapter: "openai-chat", authMode: "key", apiKey: "synthetic", baseUrl: upstream.url + "v1",
      allowPrivateNetwork: true, models: ["gpt-5.5"] },
  }, combos: { daily: { strategy: "failover", targets: [{ provider: "test", model: "gpt-5.5" }] } },
    protocols: { rollout: { nativeChatCombos } },
    providerSpendLimits: [{ provider: "test", period: "day", limitUsd: 1, reserveUsd: 0.6 }] });
  const server = startServer(0);
  const send = (chat: boolean, model = "test/gpt-5.5") => fetch(new URL(chat ? "/v1/chat/completions" : "/v1/responses", server.url), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, ...(chat ? { messages: [{ role: "user", content: "hi" }] } : { input: "hi" }) }),
  });
  try {
    const first = send(true, "combo/daily");
    await Promise.race([started.promise, first.then(async res => { throw new Error(await res.text()); })]);
    for (const [chat, model] of [[true, "combo/daily"], [true, "test/gpt-5.5"], [false, "test/gpt-5.5"]] as const) {
      const blocked = await send(chat, model);
      expect(await blocked.json()).toMatchObject({ error: { code: "key_budget_exceeded" } });
      expect(blocked.status).toBe(403);
    }
    expect(sends).toBe(1);
    finish.resolve();
    expect((await first).status).toBe(200);
  } finally {
    finish.resolve();
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("a live save adopts limits added on disk without provenance", () => {
  const raw = { port: 12789, defaultProvider: "openai", providers: {} };
  writeFileSync(getConfigPath(), JSON.stringify(raw));
  const config = loadConfig();
  armClaudeCodeBaseline(config);
  writeFileSync(getConfigPath(), JSON.stringify({ ...raw, providerSpendLimits: limits }));
  config.port++;
  saveConfigPreservingClaudeCode(config);
  expect(config.providerSpendLimits).toEqual(limits);
  expect(loadConfig().providerSpendLimits).toEqual(limits);
});

test("malformed limits preserve the listener and credentials but close admission", () => {
  saveConfig({ port: 12789, defaultProvider: "custom", providers: {
    custom: { adapter: "openai-chat", baseUrl: "https://example.test/v1", disabled: true, models: ["gpt-test"] },
  }, apiKeys: [{ id: "local-key", name: "test", key: "ocx_" + "a".repeat(48), createdAt: new Date().toISOString() }] });
  const file = getConfigPath();
  const raw = JSON.parse(readFileSync(file, "utf8"));
  for (const invalid of [[{ ...limits[0], reserveUSd: 1 }], [...limits, { ...limits[0], provider: "custom", limitUsd: 0 }], null, "bad"]) {
    const text = JSON.stringify({ ...raw, providerSpendLimits: invalid });
    const diagnostics = configDiagnosticsFromRaw(text);
    expect(diagnostics.config).toMatchObject({ port: 12789, providerSpendLimits: null });
    expect(diagnostics.config.providers.custom).toBeDefined();
    writeFileSync(file, text);
    const loaded = loadConfig();
    expect(loaded.port).toBe(12789);
    expect(loaded.providers.custom).toBeDefined();
    expect(loaded.apiKeys?.[0]?.id).toBe("local-key");
    expect(validateConfigCandidate(loaded).ok).toBeFalse();
    expect(destinationAllowedByScope(resolveAdmissionModelScope(loaded, undefined), { providerName: "custom" })).toBeFalse();
    expect(readFileSync(file, "utf8")).toBe(text);
    loaded.port++;
    saveConfig(loaded);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ port: 12790, providerSpendLimits: invalid });
    expect(loaded.providerSpendLimits).toBeNull();
  }
});

test.each(["live", "snapshot"])("a %s save preserves a malformed edit made after load", mode => {
  const file = getConfigPath();
  saveConfig({ port: 12789, defaultProvider: "openai", providers: {}, providerSpendLimits: limits });
  const config = loadConfig();
  if (mode === "live") armClaudeCodeBaseline(config);
  const invalid = [{ ...limits[0], limitUsd: 0 }];
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), providerSpendLimits: invalid }));
  config.port++;
  if (mode === "live") saveConfigPreservingClaudeCode(config);
  else saveConfig(config);
  expect(JSON.parse(readFileSync(file, "utf8")).providerSpendLimits).toEqual(invalid);
  expect(loadConfig().providerSpendLimits).toBeNull();
  config.providerSpendLimits = [{ ...limits[0], limitUsd: 42 }];
  if (mode === "live") saveConfigPreservingClaudeCode(config);
  else saveConfig(config, { replaceProviderSpendLimits: true });
  expect(loadConfig().providerSpendLimits).toEqual(config.providerSpendLimits);
});

test.each(["missing", "corrupt", "removed", "deleted"])("invalid policy after a %s snapshot", mode => {
  const file = getConfigPath();
  const raw = { port: 12789, defaultProvider: "openai", providers: {} };
  writeFileSync(file, JSON.stringify({ ...raw, providerSpendLimits: "invalid" }));
  const config = loadConfig();
  expect(config.providerSpendLimits).toBeNull();
  if (mode === "missing") unlinkSync(file);
  if (mode === "corrupt") writeFileSync(file, "{");
  if (mode === "removed") writeFileSync(file, JSON.stringify(raw));
  if (mode === "deleted") deleteConfigTopLevelKey(config, "providerSpendLimits");
  saveConfig(config);
  const policy = loadConfig().providerSpendLimits;
  if (mode === "removed" || mode === "deleted") expect(policy).toBeUndefined();
  else expect(providerSpendExclusions(policy)?.[0]?.unavailable).toBeTrue();
});

test("provider names resembling account suffixes do not block another provider", () => {
  const config = { providerSpendLimits: [{ ...limits[0], provider: "work-PABCDEF" }] };
  resolveAdmissionModelScope(config, undefined);
  recordProviderSpend({ ...row("case"), provider: "work-PABCDEF", model: "unknown-price" });
  const scope = resolveAdmissionModelScope(config, undefined);
  expect(destinationAllowedByScope(scope, { providerName: "work-PABCDEF" })).toBeFalse();
  expect(destinationAllowedByScope(scope, { providerName: "work" })).toBeTrue();
});

test("a local refusal is free but a cancelled standalone send leaves cost unknown", () => {
  providerSpendExclusions(limits);
  const ctx = { provider: "openai", model: "gpt-5.5", standaloneSent: false };
  addFinalRequestLog("local", Date.now(), ctx, 403);
  expect(providerSpendExclusions(limits)).toEqual([]);
  ctx.standaloneSent = true;
  addFinalRequestLog("cancel", Date.now(), ctx, 499);
  expect(providerSpendExclusions(limits)?.[0]?.unavailable).toBeTrue();
});

test("combo attempts charge the resolved route, not a lookalike provider", () => {
  const rules = ["openai", "openai-work"].map(provider => ({ ...limits[0], provider, limitUsd: 0.000001 }));
  providerSpendExclusions(rules);
  const attempt = beginRequestAttempt(1, "openai-work", "gpt-5.5", "openai-responses");
  recordAttemptCredentialSource(attempt, "openai", { adapter: "openai-responses" });
  Object.assign(attempt, { sendCount: 1, status: 200, usageStatus: "reported", usage: row("usage").usage });
  addFinalRequestLog("combo", Date.now(), { provider: "combo", model: "mix", requestedModel: "mix", comboId: "mix", attempts: [attempt] }, 200);
  expect(providerSpendExclusions(rules)?.map(rule => rule.provider)).toEqual(["openai"]);
  recordProviderSpend({ ...row("direct"), provider: "openai-work" });
  expect(providerSpendExclusions(rules)?.map(rule => rule.provider)).toEqual(["openai", "openai-work"]);
});

test.each(["devin-cli", "alibaba-token-plan"])("a failed spend carry leaves %s available for retry", provider => {
  const devin = provider === "devin-cli";
  const destination = devin ? "devin" : "alibaba-token-plan-intl";
  const migrate = devin ? runDevinProviderMergeStartupMigration : runAlibabaRegionStartupMigration;
  saveConfig({ port: 10100, defaultProvider: provider, providers: {
    [provider]: devin ? { adapter: "devin", authMode: "oauth", baseUrl: "https://server.codeium.com" }
      : { adapter: "openai-chat", baseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1" },
  }, providerSpendLimits: [{ ...limits[0], provider }] });
  const config = loadConfig();
  resolveAdmissionModelScope(config, undefined);
  recordProviderSpend({ ...row("unknown"), provider, model: "unknown-price" });
  const write = spyOn(ApiKeyBudgetStore.prototype, "addAliases").mockImplementation(() => { throw new Error("alias write failed"); });
  try {
    expect(() => migrate(config)).toThrow("alias write failed");
    expect(loadConfig().providerSpendLimits?.[0].provider).toBe(provider);
  } finally {
    write.mockRestore();
  }
  closeProviderSpend();
  migrate(loadConfig());
  closeProviderSpend();
  const saved = loadConfig();
  expect(saved.providerSpendLimits?.[0].provider).toBe(destination);
  expect(destinationAllowedByScope(resolveAdmissionModelScope(saved, undefined), { providerName: destination })).toBeFalse();
});

test("shared limits follow a provider migration and preserve the invalid-policy marker", () => {
  const config = { port: 0, defaultProvider: "devin-cli", providers: {
    "devin-cli": { adapter: "devin" as const, baseUrl: "https://server.codeium.com", authMode: "oauth" as const },
  }, providerSpendLimits: [{ ...limits[0], provider: "devin-cli" }, ...limits] };
  saveConfig(config);
  resolveAdmissionModelScope(config, undefined);
  recordProviderSpend({ ...row("unknown"), provider: "devin-cli", model: "unknown-price" });
  const migrated = runDevinProviderMergeStartupMigration(config);
  expect(loadConfig().providerSpendLimits?.map(rule => rule.provider)).toEqual(["devin", "openai"]);
  closeProviderSpend();
  expect(destinationAllowedByScope(resolveAdmissionModelScope(migrated, undefined), { providerName: "devin" })).toBeFalse();
  migrated.providerSpendLimits = null;
  rewriteProviderReferences(migrated, "devin", "another");
  expect(migrated.providerSpendLimits).toBeNull();
});

test.each([502, 504])("a hosted search returning %i after dispatch blocks the next call", async status => {
  saveConfig({ port: 0, hostname: "127.0.0.1", defaultProvider: "openai", openaiProviderTierVersion: 2,
    providers: { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex",
      authMode: "forward", codexAccountMode: "direct" } }, providerSpendLimits: limits });
  const original = globalThis.fetch;
  let sends = 0;
  const server = startServer(0);
  try {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname !== "chatgpt.com" || !url.pathname.endsWith("/alpha/search")) return original(input, init);
      sends++;
      if (status === 502) return new Response(new Uint8Array(SEARCH_RESPONSE_MAX_BYTES + 1));
      throw new DOMException("deadline", "TimeoutError");
    }) as typeof fetch;
    const encode = JSON.stringify;
    const request = (query = "test") => original(new URL("/v1/alpha/search", server.url), {
      method: "POST", headers: { "content-type": "application/json", "chatgpt-account-id": "acct-123",
        authorization: "Bearer " + fakeChatGptJwt({ chatgpt_account_id: "acct-123" }) },
      body: encode({ model: "gpt-test", query }),
    });
    const stringify = spyOn(JSON, "stringify").mockImplementation(((value: unknown, ...rest: never[]) => {
      if ((value as { query?: string } | null)?.query === "local-failure") throw new Error("cannot serialize");
      return encode(value, ...rest);
    }) as typeof JSON.stringify);
    try {
      const local = await request("local-failure");
      expect(local.status).toBe(502);
      await local.body?.cancel();
      expect(sends).toBe(0);
      expect(providerSpendExclusions(limits)).toEqual([]);
    } finally { stringify.mockRestore(); }
    const first = await request();
    expect(first.status).toBe(status);
    await first.body?.cancel();
    expect(providerSpendExclusions(limits)?.[0]?.unavailable).toBeTrue();
    const second = await request();
    expect(second.status).toBe(403);
    expect(await second.json()).toMatchObject({ error: { code: "key_budget_usage_unavailable" } });
    expect(sends).toBe(1);
  } finally {
    globalThis.fetch = original;
    await server.stop(true);
  }
});

test("a paid HTTP call exhausts the shared limit across proxy restarts", async () => {
  let hits = 0;
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    hits++;
    return Response.json({ id: "chatcmpl-demo", object: "chat.completion", model: "gpt-5.5",
      choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
  } });
  const rules = [{ ...limits[0], provider: "demo", limitUsd: 0.000001 }];
  let server: ReturnType<typeof startServer> | undefined;
  try {
    saveConfig({ port: 0, hostname: "127.0.0.1", defaultProvider: "demo", providerSpendLimits: rules, providers: {
      demo: { adapter: "openai-chat", authMode: "key", apiKey: "synthetic", allowPrivateNetwork: true,
        baseUrl: new URL("/v1", upstream.url).href, models: ["gpt-5.5"] },
    } });
    server = startServer(0);
    const call = (path: string, input: object) => fetch(new URL(path, server!.url), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "demo/gpt-5.5", ...input }),
    });
    const first = await call("/v1/chat/completions", { messages: [{ role: "user", content: "hi" }] });
    expect(first.status).toBe(200);
    await first.text();
    await server.stop(true);
    closeProviderSpend();
    server = startServer(0);
    const second = await call("/v1/responses", { input: "hi" });
    expect(second.status).toBe(403);
    expect(await second.json()).toMatchObject({ error: { code: "key_budget_exceeded" } });
    expect(hits).toBe(1);
  } finally {
    await server?.stop(true);
    await upstream.stop(true);
  }
});

test("off by default and malformed limits are rejected", () => {
  expect(resolveAdmissionModelScope({}, undefined)).toBeUndefined();
  recordProviderSpend(row("unused"));
  expect(existsSync(db())).toBeFalse();
  const field = configSchema.shape.providerSpendLimits;
  expect(field.parse(limits)).toEqual(limits);
  for (const extra of [{ reserveUsd: 0 }, { reserveUsd: 11 }, { limitUsd: 0 }, { provider: " " }, { period: "rolling" }, { typo: true }]) {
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
