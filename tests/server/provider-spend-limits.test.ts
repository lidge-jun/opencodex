import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createLiveSidebandAdmissionWatch } from "../../src/server/index/live-sideband-admission";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configSchema } from "../../src/config/schema/config-schema";
import { armClaudeCodeBaseline, deleteConfigTopLevelKey, getConfigPath, loadConfig, saveConfig,
  saveConfigPreservingClaudeCode, validateConfigCandidate } from "../../src/config";
import { addFinalRequestLog, beginRequestAttempt, recordAttemptCredentialSource } from "../../src/server/request-log";
import { startServer } from "../../src/server";
import { destinationAllowedByScope, resolveAdmissionModelScope } from "../../src/server/admission-model-scope";
import { closeProviderSpend, providerSpendExclusions, recordProviderSpend } from "../../src/server/provider-spend-limits";
import { persistUsageRow } from "../../src/server/request-log-usage-row";
import type { PersistedUsageEntry } from "../../src/usage/log";
import { computeEntryCost } from "../../src/usage/summary";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";
import { openSidebandClient, redirectSidebandWebSocket, sidebandRelayUpstream } from "../helpers/sideband-relay-probe";
import { SEARCH_RESPONSE_MAX_BYTES } from "../../src/server/search";
import { runDevinProviderMergeStartupMigration } from "../../src/providers/devin-provider-merge-migration";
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

test("a Live sideband exchanges frames until another request exhausts its provider", async () => {
  const rules = [{ ...limits[0], limitUsd: 0.000001, stopLiveStreams: true }];
  saveConfig({ port: 0, hostname: "127.0.0.1", defaultProvider: "openai", openaiProviderTierVersion: 2,
    providers: { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex",
      authMode: "forward", codexAccountMode: "direct" } }, providerSpendLimits: rules });
  const { server: peer } = sidebandRelayUpstream(1024);
  const { OriginalWebSocket, restore } = redirectSidebandWebSocket(peer.port);
  let server: ReturnType<typeof startServer> | undefined;
  let client: WebSocket | undefined;
  try {
    server = startServer(0);
    const ws = client = openSidebandClient(OriginalWebSocket, server.url, "/v1/live/rtc_sideband",
      fakeChatGptJwt({ chatgpt_account_id: "acct-123" }));
    const received: string[] = [];
    const closed = await new Promise<CloseEvent>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("sideband did not close")), 4000);
      ws.onopen = () => ws.send("probe");
      ws.onmessage = event => {
        received.push(String(event.data));
        recordProviderSpend(row("parallel"));
      };
      ws.onclose = event => { clearTimeout(timeout); resolve(event); };
      ws.onerror = () => { clearTimeout(timeout); reject(new Error("sideband failed")); };
    });
    expect(received).toEqual(["echo:probe"]);
    expect(closed.code).toBe(4403);
    expect(closed.reason).toBe("provider budget exhausted");
  } finally {
    client?.close();
    restore();
    try { await server?.stop(true); } finally { await peer.stop(true); }
  }
});

test("an upgrade without usage is not a settlement, but an unresolved send still blocks", () => {
  providerSpendExclusions(limits);
  const ctx = { provider: "openai", model: "gpt-live" };
  addFinalRequestLog("upgrade", Date.now(), ctx, 101);
  expect(providerSpendExclusions(limits)).toEqual([]);
  addFinalRequestLog("sent", Date.now(), { ...ctx, standaloneSent: true }, 101);
  expect(providerSpendExclusions(limits)?.[0]?.unavailable).toBeTrue();
});

for (const mode of ["exhausted", "unpriced", "disabled", "below", "enabled-later"] as const) {
  test(`quiet sidebands after provider settlement: ${mode}`, async () => {
    const rules = [{ ...limits[0], limitUsd: mode === "below" ? 10 : 0.000001,
      stopLiveStreams: mode !== "disabled" && mode !== "enabled-later" }];
    providerSpendExclusions(rules);
    const watch = createLiveSidebandAdmissionWatch({ providerSpendLimits: rules });
    const closed: unknown[] = [];
    const socket = (liveProvider: string, kind: string) => ({
      data: { liveProvider, admission: { kind } }, readyState: 1,
      close(code: number, reason: string) { closed.push([liveProvider, kind, code, reason]); },
    } as unknown as Parameters<typeof watch.track>[0]);
    const clients = [socket("openai", "loopback"), socket("openai", "configured"),
      socket("other", "configured"), socket("openai", "environment"), socket("openai", "loopback")];
    try {
      clients.forEach(watch.track);
      watch.untrack(clients[4]);
      if (mode === "enabled-later") rules[0].stopLiveStreams = true;
      expect(closed).toEqual([]);
      const charge = row("parallel");
      recordProviderSpend(mode === "unpriced" ? { ...charge, model: "unknown-price" } : charge);
      await Promise.resolve();
      const reason = mode === "unpriced" ? "budget unavailable" : "provider budget exhausted";
      expect(closed).toEqual(mode === "below" || mode === "disabled" ? [] :
        ["loopback", "configured", "environment"].map(kind => ["openai", kind, 4403, reason]));
    } finally {
      clients.forEach(watch.untrack);
    }
  });
}

test("malformed limits preserve the listener and credentials but close admission", () => {
  saveConfig({ port: 12789, defaultProvider: "custom", providers: {
    custom: { adapter: "openai-chat", baseUrl: "https://example.test/v1", disabled: true, models: ["gpt-test"] },
  }, apiKeys: [{ id: "local-key", name: "test", key: "ocx_" + "a".repeat(48), createdAt: new Date().toISOString() }] });
  const file = getConfigPath();
  const raw = JSON.parse(readFileSync(file, "utf8"));
  for (const invalid of [[...limits, { ...limits[0], provider: "custom", limitUsd: 0 }], null, "bad"]) {
    const text = JSON.stringify({ ...raw, providerSpendLimits: invalid });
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

test("shared limits follow a provider migration and preserve the invalid-policy marker", () => {
  const config = { port: 0, defaultProvider: "devin-cli", providers: {
    "devin-cli": { adapter: "devin" as const, baseUrl: "https://server.codeium.com", authMode: "oauth" as const },
  }, providerSpendLimits: [{ ...limits[0], provider: "devin-cli" }, ...limits] };
  saveConfig(config);
  const migrated = runDevinProviderMergeStartupMigration(config);
  expect(loadConfig().providerSpendLimits?.map(rule => rule.provider)).toEqual(["devin", "openai"]);
  resolveAdmissionModelScope(migrated, undefined);
  recordProviderSpend({ ...row("unknown"), provider: "devin", model: "unknown-price" });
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
