import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdapterReasoningLog } from "../../src/adapters/base";
import { createCursorAdapter } from "../../src/adapters/cursor";
import type { CursorTransport, CursorTransportFactory } from "../../src/adapters/cursor/transport";
import { createDevinAdapter } from "../../src/adapters/devin";
import { setCachedCatalogForTests, type ModelCatalogEntry } from "../../src/adapters/devin/cloud-direct/catalog";
import { devinCacheIdentity, invalidateSessionIdentity } from "../../src/adapters/devin/cloud-direct/chat";
import { encodeString, encodeVarintField, frameConnectStream, iterFields, parseConnectFrames } from "../../src/adapters/devin/cloud-direct/wire";
import { createGoogleAdapter } from "../../src/adapters/google";
import { host as stepHost, parsed as stepParsed, Session, event as stepEvent } from "../helpers/step-cli-ownership";
import { STEP_CLI_PROFILE } from "../../src/adapters/step-cli/profiles";
import { clearLiveCursorRosterState, cursorLiveRosterScope, recordLiveCursorClaudeModels } from "../../src/adapters/cursor/catalog";
import { createStepCliAdapter } from "../../src/adapters/step-cli/adapter";
import type { StepConversationSession } from "../../src/adapters/step-cli/session-pool";
import { handleRuntimeEvent } from "../../src/adapters/step-cli/events";
import { catalogHintsFromModelsApiItem } from "../../src/codex/catalog/model-hints";
import { applyCatalogModelMetadata, clampCatalogModelsToCodexSupport, clampCatalogModelsToObservedCodexSupport } from "../../src/codex/catalog/effort";
import { clearModelCache } from "../../src/codex/model-cache";
import { getConfigPath, loadConfig, saveConfig } from "../../src/config";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { keepReasoningLevels, mapReasoningEffort } from "../../src/reasoning-effort";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import { startServer } from "../../src/server";
import * as adapterResolve from "../../src/server/adapter-resolve";
import {
  beginRequestAttempt, clearRequestLogsForTests, getRequestLogEntries, noteAttemptSend, recordAdapterReasoning, recordAttemptRequestedEffort, type RequestLogContext,
} from "../../src/server/request-log";
import { sealCredentialRefusal } from "../../src/server/credential-recovery-attempt";
import { fetchAllModels } from "../../src/server/management/model-discovery";
import { resolveAdapter } from "../../src/server/adapter-resolve";
import { effectiveModelReasoningEfforts } from "../../src/server/management/model-rows";
import { newReasoningLevelVerdict } from "../../src/server/new-reasoning-level";
import { concreteComboRequestBody } from "../../src/combos/request";
import { replyLabel, replyLabelLocales } from "../../src/combos/reply-label";
import { strip } from "../../src/server/responses/reply-label-history";
import { parseReasoningArgs } from "../../src/cli/models-custom-input";
import type { AdapterEvent, OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import shippedReasoningLists from "../../src/providers/data/shipped-reasoning-lists.json";
import { addCurrentLists, addCurrentSets, reasoningSet, type ShippedSets } from "../../scripts/shipped-reasoning-lists";
import shippedReasoningSets from "../../src/providers/data/shipped-reasoning-sets.json";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { resetProviderRequestPacingForTest, setProviderRequestPacingLimitsForTest, waitForProviderRequestSlot } from "../../src/providers/request-pacing";

const NEW = "future";
type Sent = { provider: string; body: Record<string, any> };

let home: string;
let previous: { ocx?: string; codex?: string };
let upstream: ReturnType<typeof Bun.serve>;
let proxy: ReturnType<typeof startServer> | undefined;
let sent: Sent[];
let live: Record<string, Record<string, string[] | undefined>>;
let failing: Set<string>;

beforeEach(() => {
  previous = { ocx: process.env.OPENCODEX_HOME, codex: process.env.CODEX_HOME };
  home = mkdtempSync(join(tmpdir(), "ocx-new-level-"));
  process.env.OPENCODEX_HOME = home;
  process.env.CODEX_HOME = join(home, "codex");
  sent = [];
  live = {};
  failing = new Set();
  clearRequestLogsForTests();
  upstream = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    const [, provider, ...rest] = new URL(request.url).pathname.split("/");
    if (rest.at(-1) === "models") {
      return Response.json({ data: Object.entries(live[provider!] ?? {}).map(([id, efforts]) => ({ id, ...(efforts ? { reasoning_efforts: efforts } : {}) })) });
    }
    const body = await request.json() as Record<string, any>;
    sent.push({ provider: provider!, body });
    if (failing.has(provider!)) return Response.json({ error: { message: "overloaded" } }, { status: 503 });
    if (rest.at(-1)?.endsWith(":generateContent")) {
      return Response.json({ candidates: [{ content: { role: "model", parts: [{ text: "OK" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } });
    }
    if (rest.at(-1) === "responses") {
      return Response.json({ id: "resp_1", object: "response", status: "completed", model: body.model,
        output: [{ type: "message", id: "m", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
    }
    return Response.json({ id: "c", object: "chat.completion", model: body.model,
      choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  } });
});
test("shipped reasoning sets track the complete current combination with unordered lists and maps", () => {
  const known = structuredClone(shippedReasoningSets) as ShippedSets;
  expect(addCurrentSets(known)).toEqual([]);
  const item = reasoningSet(["high", "low"], { high: "b", low: "a" }, "high");
  expect(item).toEqual(reasoningSet(["low", "high"], { low: "a", high: "b" }, "high"));
  expect(() => reasoningSet(["high,low"])).toThrow();
  const seed = PROVIDER_REGISTRY.find(entry => entry.id === "kimi")!;
  const model = "k3";
  const current = reasoningSet(seed.modelReasoningEfforts![model]!, seed.modelReasoningEffortMap![model], seed.modelDefaultReasoningEfforts![model]);
  for (const replacement of [
    [current[0], { ...current[1], low: "changed" }, current[2]],
    [current[0], current[1], "changed"],
  ]) {
    const changed = structuredClone(known);
    changed.kimi![model] = changed.kimi![model]!.filter(value => JSON.stringify(value) !== JSON.stringify(current));
    changed.kimi![model]!.push(replacement as typeof current);
    expect(addCurrentSets(changed)).toContain(`kimi/${model}`);
  }
  const missingLoginPath = structuredClone(shippedReasoningSets) as ShippedSets;
  const optionalMap = missingLoginPath["alibaba-token-plan"]!["qwen3.8-max"]!.find(value => value[3] === true)!;
  delete optionalMap[3];
  expect(addCurrentSets(missingLoginPath)).toContain("alibaba-token-plan/qwen3.8-max");
  const missingEmptyList = structuredClone(shippedReasoningSets) as ShippedSets;
  delete missingEmptyList.cursor!.auto;
  expect(addCurrentSets(missingEmptyList)).toContain("cursor/auto");
  const base = PROVIDER_REGISTRY.find(entry => entry.id === "deepseek")!;
  const orphan = { ...base, modelReasoningEfforts: {}, modelReasoningEffortMap: { "map-only": { low: "high" } }, modelDefaultReasoningEfforts: { "default-only": "low" } };
  const missingOrphans: ShippedSets = {};
  expect(addCurrentSets(missingOrphans, [orphan])).toContain("deepseek/map-only");
  expect(missingOrphans.deepseek!["default-only"]).toEqual([[null, null, "low"]]);
});
afterEach(async () => {
  await proxy?.stop(true);
  proxy = undefined;
  upstream.stop(true);
  for (const name of ["a", "b"]) clearModelCache(name);
  for (const [key, value] of [["OPENCODEX_HOME", previous.ocx], ["CODEX_HOME", previous.codex]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  removeTreeWithRetry(home);
});
const provider = (name: string, extra: Partial<OcxProviderConfig> = {}): OcxProviderConfig => ({
  adapter: "openai-responses", baseUrl: `http://127.0.0.1:${upstream.port}/${name}/v1`, authMode: "key", apiKey: "fixture-key", allowPrivateNetwork: true, ...extra,
} as OcxProviderConfig);
/** Start the proxy on this config, after discovery unless told otherwise. */
async function start(providers: Record<string, OcxProviderConfig>, extra: Partial<OcxConfig> = {}, discover = true): Promise<void> {
  writeFileSync(getConfigPath(), JSON.stringify({ port: 0, defaultProvider: "a", providers, ...extra }));
  saveConfig(loadConfig());
  if (discover) await fetchAllModels(loadConfig());
  proxy = startServer(0);
}
async function ask(model: string, effort = NEW, path = "responses", headers: Record<string, string> = {}): Promise<unknown> {
  const body = path === "responses" ? { model, input: "hi", reasoning: { effort, summary: "auto" } }
    : { model, messages: [{ role: "user", content: "hi" }], reasoning_effort: effort };
  const response = await fetch(`http://127.0.0.1:${proxy!.port}/v1/${path}`, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ ...body, stream: false }),
  });
  await response.text();
  const last = sent.at(-1)?.body;
  return last?.reasoning?.effort ?? last?.reasoning_effort;
}
describe.each(["openai-responses", "openai-chat"] as const)("a level OpenCodex does not know, over %s (#10031)", adapter => {
  test("reaches the provider when its live list has it", async () => {
    live.a = { nova: ["low", "high", NEW] };
    await start({ a: provider("a", { adapter }) });
    expect(await ask("a/nova")).toBe(NEW);
    expect(getRequestLogEntries().at(-1)?.requestedEffort).toBe(NEW);
    expect(await ask("a/nova", "high")).toBe("high");
  });
  test("the live list is read in the provider's own words, not after a configured list replaced it", async () => {
    live.a = { nova: ["low", "high", NEW] };
    await start({ a: provider("a", { adapter, modelReasoningEfforts: { nova: ["low", "high"] } }) });
    expect(await ask("a/nova")).toBe(NEW);
  });
  test("a level the user configured is sent although the live list does not have it", async () => {
    live.a = { nova: ["low", "high"] };
    await start({ a: provider("a", { adapter, modelReasoningEfforts: { nova: ["low", NEW] } }) });
    expect(await ask("a/nova")).toBe(NEW);
  });
  test("is left out after a switch to a model that does not list it", async () => {
    live.a = { nova: ["low", NEW], older: ["low", "high"] };
    await start({ a: provider("a", { adapter }) });
    expect(await ask("a/nova")).toBe(NEW);
    expect(await ask("a/older")).toBeUndefined();
    expect(getRequestLogEntries().map(row => row.requestedEffort)).toContain(`${NEW}->none`);
    expect(await ask("a/older", "high")).toBe("high");
  });
  test("is left out when a combo falls back to a model that does not list it", async () => {
    const [first, second] = [`first-${adapter}`, `second-${adapter}`];
    live = { [first]: { nova: ["low", NEW] }, [second]: { older: ["low", "high"] } };
    failing.add(first);
    await start({ [first]: provider(first, { adapter }), [second]: provider(second, { adapter }) }, {
      defaultProvider: first,
      combos: { pair: { strategy: "failover", targets: [{ provider: first, model: "nova" }, { provider: second, model: "older" }] } },
    } as Partial<OcxConfig>);
    try {
      await ask("combo/pair");
      const efforts = (name: string) => sent.filter(row => row.provider === name).map(row => row.body.reasoning?.effort ?? row.body.reasoning_effort ?? null);
      expect(efforts(first)[0]).toBe(NEW);
      expect(efforts(second)).toEqual([null]);
    } finally { for (const name of [first, second]) clearModelCache(name); }
  });
});
test("choosing one also turns thinking on for a model with a separate switch", async () => {
  live.a = { nova: ["low", NEW] };
  await start({ a: provider("a", { adapter: "openai-chat", thinkingToggleModels: ["nova"], modelCapabilities: { nova: { supportsThinkingToggle: true, supportsReasoningEffort: true, defaultThinkingEnabled: false } } }) });
  for (const level of ["low", NEW]) {
    const effort = await ask("a/nova", level);
    expect({ effort, thinking: sent.at(-1)?.body.thinking }).toEqual({ effort: level, thinking: { type: "enabled" } });
  }
});
test("a Chat Completions request to a Chat Completions provider gets the same answer", async () => {
  live.a = { nova: ["low", NEW], older: ["low", "high"], bare: undefined };
  await start({ a: provider("a", { adapter: "openai-chat" }) });
  expect(await ask("a/nova", NEW, "chat/completions")).toBe(NEW);
  expect(await ask("a/older", NEW, "chat/completions")).toBeUndefined();
  expect(getRequestLogEntries().map(row => row.requestedEffort)).toContain(`${NEW}->none`);
  expect(await ask("a/older", "high", "chat/completions")).toBe("high");
});
test.each(["responses", "chat/completions"])("an effort cap also holds for a level without a known rank, over %s", async path => {
  live.a = { nova: ["low", "high", NEW] };
  await start({ a: provider("a", { adapter: path === "responses" ? "openai-responses" : "openai-chat" }) }, { effortCap: "high" } as Partial<OcxConfig>);
  // The cap covers sub-agent turns, so this is one.
  const child = { "x-openai-subagent": "collab_spawn" };
  expect(await ask("a/nova", NEW, path, child)).toBe("high");
  expect(getRequestLogEntries().map(row => row.requestedEffort)).toContain(`${NEW}->high`);
  expect(await ask("a/nova", "low", path, child)).toBe("low");
});
describe("a level nobody can judge stays as it is", () => {
  test("a model without any list, and a configured list before discovery has run", async () => {
    live.a = { bare: undefined };
    await start({ a: provider("a") });
    expect(await ask("a/bare")).toBe(NEW);
    await proxy!.stop(true);
    clearModelCache("a");
    await start({ a: provider("a", { modelReasoningEfforts: { nova: ["low", "high"] } }) }, {}, false);
    expect(await ask("a/nova")).toBe(NEW);
  });

  test("a provider without a live list is judged by its configured list", async () => {
    await start({ a: provider("a", { liveModels: false, models: ["nova"], modelReasoningEfforts: { nova: ["low", "high"] } }) }, {}, false);
    expect(await ask("a/nova")).toBeUndefined();
    expect(sent.at(-1)!.body.reasoning).toEqual({ summary: "auto" });
  });

  test("none still reaches the provider unchanged", async () => {
    live.a = { nova: ["low", "high"] };
    await start({ a: provider("a") });
    expect(await ask("a/nova", "none")).toBe("none");
  });
});

test("a Claude model with a token budget logs what a new level became", async () => {
  live.a = {};
  await start({ a: provider("a", { adapter: "anthropic", liveModels: false, models: ["claude-haiku-4-5", "claude-opus-4-8"],
    modelReasoningEfforts: { "claude-haiku-4-5": ["low", NEW], "claude-opus-4-8": ["low", NEW] } }) }, {}, false);
  await ask("a/claude-haiku-4-5");
  expect(sent.at(-1)!.body.thinking).toEqual({ type: "enabled", budget_tokens: 8192 });
  expect(getRequestLogEntries().at(-1)).toMatchObject({ requestedEffort: NEW, effectiveEffort: "medium", reasoningWireField: "thinking_budget", reasoningWireValue: 8192 });
  // Adaptive models take a level by name.
  await ask("a/claude-opus-4-8");
  expect(sent.at(-1)!.body.output_config).toEqual({ effort: NEW });
});

describe("google, cursor, step-cli and devin log what a new level actually sent (#10038)", () => {
  const levels = (models: string[]) => ({
    liveModels: false, models, modelReasoningEfforts: Object.fromEntries(models.map(id => [id, ["low", NEW]])),
  });
  const parsed = (modelId: string, reasoning = NEW): OcxParsedRequest => ({
    modelId, stream: false, context: { messages: [{ role: "user", content: "hi", timestamp: 0 }] }, options: { reasoning },
  });
  const checkLog = (effectiveEffort: string | undefined, field?: string, value?: string | number) => {
    const entry = getRequestLogEntries().at(-1)!;
    expect(entry.attempts).toHaveLength(1);
    expect(entry.requestedEffort).toBe(NEW);
    if (effectiveEffort === undefined) expect(entry.attempts![0]!.sendCount).toBe(0);
    else expect(entry.attempts![0]!.requestedEffort).toBe(NEW);
    for (const row of [entry, entry.attempts![0]!]) {
      expect(row.effectiveEffort).toBe(effectiveEffort);
      expect(row.reasoningWireField).toBe(field);
      expect(row.reasoningWireValue).toBe(value);
    }
  };
  const intercept = (name: string, create: (p: OcxProviderConfig, id?: string) => ReturnType<typeof resolveAdapter>) => {
    const real = adapterResolve.resolveAdapter;
    return spyOn(adapterResolve, "resolveAdapter").mockImplementation((p, retention, id) =>
      p.adapter === name ? create(p, id) : real(p, retention, id));
  };

  test("recordAdapterReasoning accepts thinkingLevel, model, effort, and omitted provider-default entries safely", () => {
    const attempt = beginRequestAttempt(1, "p", "m", "google");
    const ctx: RequestLogContext = { model: "m", provider: "p", requestedEffort: NEW, activeAttempt: attempt };
    const record = (reasoningLog: AdapterReasoningLog) => recordAdapterReasoning(ctx, { reasoningLog });
    for (const wireField of ["thinkingLevel", "model", "effort"] as const) {
      const wireValue = wireField === "model" ? "swe-2-high" : "high";
      record({ effectiveEffort: "high", wireField, wireValue });
      for (const row of [ctx, attempt]) {
        expect(row).toMatchObject({ requestedEffort: NEW, effectiveEffort: "high", reasoningWireField: wireField, reasoningWireValue: wireValue });
      }
    }
    record({ effectiveEffort: "default" });
    for (const row of [ctx, attempt]) {
      expect(row.effectiveEffort).toBe("default");
      expect(row.reasoningWireField).toBeUndefined();
      expect(row.reasoningWireValue).toBeUndefined();
    }
    for (const bad of [{}, { wireValue: "high" }, { wireField: "model" },
      { wireField: "model", wireValue: "" }, { wireField: "model", wireValue: 10 }]) {
      record({ effectiveEffort: "high", ...bad } as never);
      expect(ctx.effectiveEffort).toBeUndefined();
      expect(attempt.reasoningWireValue).toBeUndefined();
    }
    const sensitive = ["sk", "proj", "adapter-reasoning-canary"].join("-");
    record({ effectiveEffort: sensitive, wireField: "model", wireValue: sensitive });
    expect(ctx.effectiveEffort).not.toContain("adapter-reasoning-canary");
    expect(ctx.reasoningWireValue).not.toContain("adapter-reasoning-canary");
    noteAttemptSend(attempt, undefined);
    sealCredentialRefusal(ctx, 429, "oauth-account-429");
    const preserved = attempt.effectiveEffort;
    record({ effectiveEffort: "default" });
    expect(attempt.effectiveEffort).toBe(preserved);
  });

  test("google direct AI Studio logs provider default when a new level is omitted, and thinkingLevel when mapped", async () => {
    const models = ["gemini-3.8-flash", "gemini-3.8-mapped", "gemini-3.8-maxmap"];
    await start({ a: provider("a", {
      adapter: "google", baseUrl: `http://127.0.0.1:${upstream.port}/a`, ...levels(models),
      modelReasoningEffortMap: { "gemini-3.8-mapped": { [NEW]: "high" }, "gemini-3.8-maxmap": { [NEW]: "max" } },
    }) }, {}, false);
    await ask("a/gemini-3.8-flash");
    expect(sent.at(-1)!.body.generationConfig?.thinkingConfig).toBeUndefined();
    checkLog("default");
    for (const model of models.slice(1)) {
      await ask(`a/${model}`);
      expect(sent.at(-1)!.body.generationConfig?.thinkingConfig).toEqual({ thinkingLevel: "high" });
      checkLog("high", "thinkingLevel", "high");
      expect(getRequestLogEntries().at(-1)?.attempts?.[0]?.sendCount).toBe(1);
    }
    await ask("a/gemini-3.8-flash", "low");
    expect(sent.at(-1)!.body.generationConfig?.thinkingConfig).toEqual({ thinkingLevel: "low" });
    expect(getRequestLogEntries().at(-1)?.effectiveEffort).toBeUndefined();
    await proxy?.stop(true); proxy = undefined;
    const model = "gemini-3.8-mapped", paced = provider("a", { adapter: "google", baseUrl: `http://127.0.0.1:${upstream.port}/a`, ...levels([model]), modelReasoningEffortMap: { [model]: { [NEW]: "high" } }, requestPacing: { enabled: true, maxConcurrentRequests: 1 } });
    const held = await waitForProviderRequestSlot("a", paced, model);
    setProviderRequestPacingLimitsForTest({ maxQueueDepth: 0 });
    try {
      await start({ a: paced }, {}, false);
      const response = await fetch(`http://127.0.0.1:${proxy!.port}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: `a/${model}`, input: "hi", reasoning: { effort: NEW }, stream: false }) });
      await response.text(); const entry = getRequestLogEntries().at(-1)!;
      expect(response.status).toBe(429); expect(entry.effectiveEffort).toBeUndefined(); expect(entry.attempts?.[0]?.sendCount).toBe(0); expect(entry.attempts?.[0]?.effectiveEffort).toBeUndefined();
    } finally { held.release(); resetProviderRequestPacingForTest(); }
  });

  test("google Vertex and Cloud Code Assist buildRequest report exact sent effort, wire model, or provider default", async () => {
    const meta = { headers: new Headers(), translatorBudget: createTranslatorBudget() };
    const flash = "gemini-3.8-flash";
    for (const mapped of [false, true]) {
      const vertex = createGoogleAdapter(provider("v", {
        adapter: "google", googleMode: "vertex", ...levels([flash]),
        ...(mapped ? { modelReasoningEffortMap: { [flash]: { [NEW]: "high" } } } : {}),
      }));
      const request = await vertex.buildRequest(parsed(flash), meta);
      expect(JSON.parse(request.body).generationConfig?.thinkingConfig).toEqual(mapped ? { thinkingLevel: "high" } : undefined);
      expect(request.reasoningLog).toEqual(mapped ? { effectiveEffort: "high", wireField: "thinkingLevel", wireValue: "high" } : { effectiveEffort: "default" });
      if (!mapped) continue;
      const sentLevels: unknown[] = [], repairs: unknown[] = [];
      await vertex.fetchResponse!(request, { onReasoningLog: log => repairs.push(log), executor: (async (_url, init) => {
        sentLevels.push(JSON.parse(String(init?.body)).generationConfig?.thinkingConfig?.thinkingLevel);
        return sentLevels.length === 1 ? Response.json({ error: { message: "invalid thinkingConfig" } }, { status: 400 }) : Response.json({});
      }) as typeof fetch });
      expect(sentLevels).toEqual(["high", undefined]);
      expect(repairs).toEqual([{ effectiveEffort: "default" }]);
    }
    const cca = (extra: Partial<OcxProviderConfig> = {}) => createGoogleAdapter(provider("cca", {
      adapter: "google", googleMode: "cloud-code-assist", baseUrl: "https://daily-cloudcode-pa.sandbox.googleapis.com",
      apiKey: "cca-token", project: "proj-1", ...levels([flash, "gemini-3.1-pro", "gemini-3.7-flash", "gemini-4-argon", "claude-opus-4-6-thinking"]), ...extra,
    }));
    for (const [id, wireValue, effectiveEffort] of [[flash, "gemini-3.8-flash-medium", "medium"], ["gemini-3.1-pro", "gemini-pro-agent", "high"]] as const) {
      const request = await cca().buildRequest(parsed(id), meta);
      expect(JSON.parse(request.body).model).toBe(wireValue);
      expect(request.reasoningLog).toEqual({ effectiveEffort, wireField: "model", wireValue });
    }
    for (const id of ["gemini-3.7-flash", "gemini-4-argon"]) {
      const summary = id === "gemini-4-argon";
      const request = await cca({ showThinkingSummary: summary }).buildRequest(parsed(id), meta);
      const body = JSON.parse(request.body);
      if (summary) expect(body.model).toBe("gemini-4-argon-medium");
      expect(body.request.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "medium", ...(summary ? { includeThoughts: true } : {}) });
      expect(request.reasoningLog).toEqual({ effectiveEffort: "medium", wireField: "thinkingLevel", wireValue: "medium" });
    }
    const claude = await cca().buildRequest(parsed("claude-opus-4-6-thinking"), meta);
    expect(JSON.parse(claude.body).request.generationConfig?.thinkingConfig).toBeUndefined();
    expect(claude.reasoningLog).toEqual({ effectiveEffort: "default" });
    expect((await cca().buildRequest(parsed(flash, "high"), meta)).reasoningLog).toBeUndefined();
  });

  test("cursor logs the resolved wire tier, effort parameter, or default end-to-end through /v1/responses", async () => {
    const wireModels: Array<{ modelId: string; params?: readonly { id: string; value: string }[] }> = [];
    let retry = false;
    const fakeTransport: CursorTransportFactory = input => ({
      async *run(request) {
        input.onRunDispatch?.();
        wireModels.push({ modelId: request.modelId, params: request.requestedModelParameters });
        if (retry) {
          retry = false;
          const key = cursorLiveRosterScope(input.provider.baseUrl, input.provider.apiKey!);
          recordLiveCursorClaudeModels(["claude-5-opus-thinking-high"], { provider: "test-retry", key });
          throw new Error("Cursor Connect error invalid_argument: Error");
        }
        yield { type: "text", text: "OK" };
        yield { type: "done" };
      },
      async writeClient() {},
      close() {},
    }) as CursorTransport;
    const models = ["claude-opus-5", "grok-4.6-fast", "claude-4.5-sonnet", "auto", "unknown-cursor-model", "gpt-5.6-sol-thinking"];
    const spy = intercept("cursor", p => createCursorAdapter(p, { createTransport: fakeTransport }));
    try {
      await start({ a: provider("a", { adapter: "cursor", baseUrl: "https://api2.cursor.sh", apiKey: "cursor-fixture-token", ...levels(models) }) }, {}, false);
      await ask("a/claude-opus-5");
      expect(wireModels.at(-1)?.modelId).toBe("claude-opus-5-thinking-max");
      checkLog("max", "model", "claude-opus-5-thinking-max");
      await ask("a/grok-4.6-fast");
      expect(wireModels.at(-1)).toEqual({ modelId: "grok-4.6", params: [{ id: "effort", value: "xhigh" }, { id: "fast", value: "true" }] });
      checkLog("xhigh", "effort", "xhigh");
      for (const model of models.slice(2)) {
        await ask(`a/${model}`);
        checkLog("default");
      }
      expect(wireModels.at(-1)?.modelId).toBe("gpt-5.6-sol");
      await ask("a/claude-opus-5", "low");
      expect(getRequestLogEntries().at(-1)?.effectiveEffort).toBeUndefined();
      retry = true;
      await ask("a/claude-opus-5");
      expect(wireModels.slice(-2).map(row => row.modelId)).toEqual(["claude-opus-5-thinking-max", "claude-5-opus-max-thinking"]);
      checkLog("max", "model", "claude-5-opus-max-thinking");
    } finally { spy.mockRestore(); clearLiveCursorRosterState("test-retry"); }
  });

  test("step-cli logs the fallback high thinking_budget (32768) for a new level, and skips known or continued queries", async () => {
    const fakeHost = stepHost();
    const session: StepConversationSession = new Session();
    const starts = spyOn(session, "startQuery").mockImplementation(async (_options, onWrite) => {
      onWrite?.();
      return { queryId: "q_1", sessionId: session.sessionId };
    });
    session.sendInput = async queryId => {
      handleRuntimeEvent(session, stepEvent(queryId, { type: "stream_event", event: { delta: { type: "text_delta", text: "OK" } } }));
      handleRuntimeEvent(session, stepEvent(queryId, { type: "status", status: "turn_complete" }));
    };
    fakeHost.open = async () => session;
    const step = provider("a", { adapter: "step-cli", authMode: "cli", baseUrl: STEP_CLI_PROFILE.canonicalBaseUrl,
      models: ["step-3.5-flash"], liveModels: false, modelReasoningEfforts: { "step-3.5-flash": [NEW, "low", "constructor"] } });
    const spy = intercept("step-cli", p => createStepCliAdapter(p, { openSession: fakeHost }));
    try {
      await start({ a: step }, {}, false);
      await ask("a/step-3.5-flash");
      expect(starts.mock.calls.at(-1)?.[0].maxThinkingTokens).toBe(32_768);
      checkLog("high", "thinking_budget", 32_768);
      await ask("a/step-3.5-flash", "low");
      expect(starts.mock.calls.at(-1)?.[0].maxThinkingTokens).toBe(4_096);
      expect(getRequestLogEntries().at(-1)?.effectiveEffort).toBeUndefined();
      await ask("a/step-3.5-flash", "constructor");
      expect(getRequestLogEntries().at(-1)).toMatchObject({ requestedEffort: "constructor", effectiveEffort: "default" });
      expect(getRequestLogEntries().at(-1)?.reasoningWireField).toBeUndefined();
    } finally { spy.mockRestore(); starts.mockRestore(); }
    const pool = stepHost();
    const run = createStepCliAdapter(step, { openSession: pool }).runTurn!;
    const received: Array<AdapterReasoningLog | undefined> = [];
    const meta = { headers: new Headers({ "thread-id": "shared" }), translatorBudget: createTranslatorBudget(),
      onReasoningLog: (log: AdapterReasoningLog | undefined) => received.push(log) };
    const events: AdapterEvent[] = [];
    const emit = (event: AdapterEvent) => events.push(event);
    try {
      await run(stepParsed("caller"), meta, emit);
      const held = [...pool.entries.values()][0]!;
      const next = stepParsed("caller", [{ role: "toolResult", toolCallId: "call-1", content: "ok", timestamp: 1 }]);
      next.options.reasoning = NEW;
      events.length = 0;
      await run(next, meta, emit);
      expect(held.delivered).toHaveLength(1);
      expect(held.next).toBe(1);
      expect(events.at(-1)?.type).toBe("done");
      expect(received).toEqual([]);
      held.startQuery = async () => { throw new Error("Session closed"); };
      await run({ ...stepParsed("caller"), options: { reasoning: NEW } }, meta, emit);
      expect(events.at(-1)?.type).toBe("error");
      expect(received).toEqual([]);
    } finally { await pool.closeAll(); }
  });
  test("devin logs the resolved model UID and effective effort across degraded, family-default, and bare-model paths", async () => {
    const previousJwt = process.env.OPENCODEX_DEVIN_SEND_USER_JWT;
    const apiKey = "devin-fixture-key", host = "https://server.codeium.com";
    const sentUids: string[] = [];
    const devinFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith("/GetChatMessage")) return new Response("unavailable", { status: 503 });
      const [frameData] = parseConnectFrames(Buffer.from(await (init!.body as Blob).arrayBuffer()));
      const uid = [...iterFields(frameData!.payload)].find(f => f.num === 21);
      sentUids.push(String(uid?.value));
      return new Response(Buffer.concat([
        frameConnectStream(Buffer.concat([encodeString(3, "OK"), encodeVarintField(5, 2)]), false),
        Buffer.from([2, 0, 0, 0, 2, 123, 125]),
      ]), { headers: { "content-type": "application/connect+proto" } });
    }) as typeof fetch;
    const spy = intercept("devin", (p, providerId) => createDevinAdapter({ ...p, fetch: devinFetch }, { providerId }));
    process.env.OPENCODEX_DEVIN_SEND_USER_JWT = "0";
    const previousGlobalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith(host)) return devinFetch(input, init);
      return previousGlobalFetch(input, init);
    }) as typeof fetch;
    try {
      const minimal = "gemini-3-5-flash-minimal";
      await start({ a: provider("a", { adapter: "devin", baseUrl: host, apiKey, ...levels(["gpt-5-6-sol", "swe-2", "glm-5-2", minimal, "nova", "zeta"]) }) }, {}, false);
      setCachedCatalogForTests(null);
      await ask("a/gpt-5-6-sol");
      expect(sentUids.at(-1)).toBe("gpt-5-6-sol-medium");
      checkLog("medium", "model", "gpt-5-6-sol-medium");
      const modelRow = (modelUid: string): ModelCatalogEntry => ({ modelUid, label: modelUid, contextWindow: 200_000, disabled: false });
      const byUid = new Map([minimal, "glm-5-2"].map(id => [id, modelRow(id)]));
      byUid.set("nova-future", { ...modelRow("nova-future"), familyUid: "nova", familyAxes: { Effort: { name: "Future", order: 0 } }, isFamilyDefault: true });
      byUid.set("zeta-z9", { ...modelRow("zeta-z9"), familyUid: "zeta", familyAxes: { "Reasoning Effort": { name: "Turbo_v2", order: 0 } }, isFamilyDefault: true });
      for (const [order, name] of ["Medium", "High"].entries()) {
        const uid = "swe-2-" + name.toLowerCase();
        byUid.set(uid, { ...modelRow(uid), familyUid: "swe-2", familyAxes: { Effort: { name, order } }, isFamilyDefault: name === "High" });
      }
      setCachedCatalogForTests({ byUid, fetchedAt: Date.now(), apiKey, host });
      for (const [model, effort, uid] of [
        ["swe-2", "high", "swe-2-high"], [minimal, "minimal", minimal], ["nova", NEW, "nova-future"], ["zeta", "turbo_v2", "zeta-z9"],
      ] as const) {
        await ask(`a/${model}`);
        expect(sentUids.at(-1)).toBe(uid);
        checkLog(effort, "model", uid);
      }
      await ask("a/glm-5-2");
      expect(sentUids.at(-1)).toBe("glm-5-2");
      checkLog("default");
      await ask("a/swe-2", "low");
      expect(getRequestLogEntries().at(-1)?.effectiveEffort).toBeUndefined();
    } finally {
      spy.mockRestore();
      globalThis.fetch = previousGlobalFetch;
      setCachedCatalogForTests(null);
      invalidateSessionIdentity(devinCacheIdentity(apiKey, host));
      if (previousJwt === undefined) delete process.env.OPENCODEX_DEVIN_SEND_USER_JWT;
      else process.env.OPENCODEX_DEVIN_SEND_USER_JWT = previousJwt;
    }
  });

  test("reportsPhysicalSends runTurn does not log reasoning before a physical send succeeds", async () => {
    const spy = intercept("cursor", p => ({
      ...createCursorAdapter(p), async runTurn(_parsed, incoming, emit) {
        incoming.onReasoningLog?.({ effectiveEffort: "max", wireField: "model", wireValue: "claude-opus-5-thinking-max" });
        emit({ type: "error", status: 400, errorType: "invalid_request_error", message: "refused locally before send" });
      },
    }));
    try {
      await start({ a: provider("a", { adapter: "cursor", baseUrl: "https://api2.cursor.sh", ...levels(["claude-opus-5"]) }) }, {}, false);
      await ask("a/claude-opus-5");
      checkLog(undefined);
    } finally { spy.mockRestore(); }
  });

  test("credential-rotation runTurn replay keeps sealed attempt reasoning and records or clears replacement reasoning", async () => {
    let calls = 0, report = true;
    const spy = intercept("qoder", p => ({
      ...createCursorAdapter(p), name: "qoder", reportsPhysicalSends: true,
      async runTurn(_parsed, incoming, emit) {
        const first = ++calls === 1;
        const effort = first ? "medium" : "high";
        if (first || report) incoming.onReasoningLog?.({ effectiveEffort: effort, wireField: "model", wireValue: `swe-2-${effort}` });
        incoming.onPhysicalSend?.({ ordinal: 1 });
        if (first) return emit({ type: "error", status: 429, errorType: "rate_limit_error", apiKeyRecovery: true, message: "rate limited" });
        emit({ type: "text_delta", text: "OK" });
        emit({ type: "done" });
      },
    }));
    const pool = (id: string) => provider(id, {
      adapter: "qoder", baseUrl: "https://qoder.test", apiKey: id + "-1", ...levels(["swe-2"]),
      apiKeyPool: [1, 2].map(n => ({ id: id + n, key: id + "-" + n })),
    });
    try {
      await start({ a: pool("a"), b: pool("b") }, {}, false);
      for (const id of ["a", "b"]) {
        report = id === "a";
        calls = 0;
        await ask(`${id}/swe-2`);
        const entry = getRequestLogEntries().at(-1)!;
        expect(entry.attempts).toHaveLength(2);
        expect(entry.attempts![0]).toMatchObject({ status: 429, effectiveEffort: "medium", reasoningWireField: "model", reasoningWireValue: "swe-2-medium" });
        for (const row of [entry, entry.attempts![1]!]) {
          expect(row.effectiveEffort).toBe(report ? "high" : undefined);
          expect(row.reasoningWireField).toBe(report ? "model" : undefined);
          expect(row.reasoningWireValue).toBe(report ? "swe-2-high" : undefined);
        }
      }
    } finally { spy.mockRestore(); }
  });
});

test.each([
  ["ollama-native", "nova", (body: Record<string, any>) => body.think],
  ["kiro", "claude-opus-5", (body: Record<string, any>) => body.additionalModelRequestFields?.output_config?.effort],
  ["kiro", "gpt-5.6-luna", (body: Record<string, any>) => body.additionalModelRequestFields?.reasoning?.effort],
  ["kiro", "gpt-5.6-terra", (body: Record<string, any>) => body.additionalModelRequestFields?.reasoning?.effort],
] as const)("%s sends a listed new level and does not refuse the request", async (adapter, model, read) => {
  const row = (efforts: string[]) => provider("a", { adapter, baseUrl: `http://127.0.0.1:${upstream.port}`, modelReasoningEfforts: { [model]: efforts } });
  const build = async (efforts: string[]) => {
    const request = await resolveAdapter(row(efforts)).buildRequest({
      modelId: model, stream: false, context: { messages: [{ role: "user", content: "hi", timestamp: 0 }] }, options: { reasoning: NEW },
    } as OcxParsedRequest, { headers: new Headers() });
    return read(JSON.parse(String(request.body)));
  };
  expect(await build(["low", NEW])).toBe(NEW);
  await expect((async () => build(["low", "high"]))()).rejects.toThrow("does not support reasoning");
});

describe("a list decides, wherever the request comes from", () => {
  test("an empty list says that the model has no levels", async () => {
    live.a = { nova: undefined };
    await start({ a: provider("a", { modelReasoningEfforts: { nova: [] } }) });
    expect(await ask("a/nova")).toBeUndefined();
    expect(getRequestLogEntries().at(-1)?.requestedEffort).toBe(`${NEW}->none`);
  });

  test("an empty list the user wrote also wins over the provider's live list", async () => {
    live.a = { nova: ["low", NEW] };
    const row = provider("a", { adapter: "openai-chat", modelReasoningEfforts: { nova: [] } });
    await start({ a: row });
    expect(await ask("a/nova")).toBeUndefined();
    expect(getRequestLogEntries().at(-1)?.requestedEffort).toBe(`${NEW}->none`);
    const custom = { providers: { a: provider("a") }, customModels: [{ provider: "a", modelId: "nova", reasoningEfforts: [] }] } as unknown as OcxConfig;
    expect(newReasoningLevelVerdict({ providerName: "a", provider: provider("a", { modelReasoningEfforts: { nova: [NEW] } }), modelId: "nova" }, custom, NEW)).toBe("not-listed");
  });

  test("a combo's forced default replaces a new level too, and a fallback default does not", () => {
    const body = { model: "combo/one", reasoning: { effort: NEW } };
    const effort = (mode: "force" | "fallback") =>
      (concreteComboRequestBody(body, { provider: "a", model: "nova" }, "low", ["low", NEW], undefined, mode).reasoning as { effort: string }).effort;
    expect(effort("force")).toBe("low");
    expect(effort("fallback")).toBe(NEW);
    expect(concreteComboRequestBody(body, { provider: "a", model: "nova" }, "low", ["low"], undefined, "force").reasoning).toEqual({ effort: NEW });
  });

  test("ChatGPT passthrough is never judged, and a wire map entry counts as listing the level", () => {
    const verdict = (row: OcxProviderConfig) =>
      newReasoningLevelVerdict({ providerName: "a", provider: row, modelId: "nova" }, { providers: { a: row } } as unknown as OcxConfig, NEW);
    const lists = { liveModels: false, modelReasoningEfforts: { nova: ["low"] } };
    expect(verdict(provider("a", lists))).toBe("not-listed");
    expect(verdict(provider("a", { ...lists, authMode: "forward" }))).toBe("unknown");
    expect(verdict(provider("a", { ...lists, modelReasoningEffortMap: { nova: { [NEW]: "deep" } } }))).toBe("listed");
  });

  test("a Chat combo keeps a nested new level for a target that lists it", async () => {
    live.a = { nova: ["low", NEW] };
    live.b = { nova: ["low", "high"] };
    const forced = { defaultEffort: "low", defaultEffortMode: "force" };
    const combos = { one: { targets: [{ provider: "a", model: "nova" }] }, two: { targets: [{ provider: "b", model: "nova" }] },
      three: { targets: [{ provider: "a", model: "nova" }], ...forced }, four: { targets: [{ provider: "b", model: "nova" }], ...forced } };
    await start({ a: provider("a", { adapter: "openai-chat", modelReasoningEfforts: { nova: ["low", NEW] } }), b: provider("b", { adapter: "openai-chat", modelReasoningEfforts: { nova: ["low", "high"] } }) }, { combos, protocols: { rollout: { nativeChatCombos: true } } } as unknown as Partial<OcxConfig>);
    const nested = async (model: string) => {
      const response = await fetch(`http://127.0.0.1:${proxy!.port}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], reasoning: { effort: NEW }, stream: false }) });
      expect(response.status).toBe(200);
      return sent.at(-1)!.body.reasoning_effort;
    };
    expect(await nested("combo/one")).toBe(NEW);
    expect(await nested("combo/two")).toBeUndefined();
    expect(await nested("combo/three")).toBe("low");
    expect(await nested("combo/four")).toBe("low");
  });

  test("the dashboard's model rows show it", () => {
    const row = provider("a", { modelReasoningEfforts: { nova: ["low", NEW] } });
    expect(effectiveModelReasoningEfforts({ providers: { a: row } } as unknown as OcxConfig, "a", "nova")).toEqual(["low", NEW]);
  });
});

test("a new level in Anthropic's own model list is kept, and one it does not support is not", () => {
  const effort = { supported: true, future: { supported: true }, low: { supported: true }, max: { supported: true }, xhigh: { supported: false },
    other: { supported: false }, auto: { supported: true }, note: "text" };
  const hints = (value: object) => catalogHintsFromModelsApiItem("anthropic", { type: "model", id: "claude-nova-9", capabilities: { effort: value } });
  expect(hints(effort).reasoningEfforts).toEqual(["low", "max", NEW]);
  expect(hints({ supported: false }).reasoningEfforts).toEqual([]);
});

describe("new levels in lists", () => {
  test("they follow the known ones, once, and words that are not levels are dropped", () => {
    expect(keepReasoningLevels([NEW, "high", "low", NEW, "auto", "enabled", "Bad Name", ""])).toEqual(["low", "high", NEW]);
  });

  test("none stays before minimal, however a person orders them", () => {
    expect(parseReasoningArgs(`${NEW},minimal,low,none`, undefined).reasoningEfforts).toEqual(["none", "minimal", "low", NEW]);
  });

  test("a known level is never raised to a new one, and a new one never replaces a known one", () => {
    const route = provider("a", { modelReasoningEfforts: { nova: ["low", NEW], only: [NEW] } });
    expect(mapReasoningEffort(route, "nova", "max")).toBe("low");
    expect(mapReasoningEffort(route, "only", "high")).toBeUndefined();
    expect(mapReasoningEffort(route, "nova", "other")).toBeUndefined();
  });

  test.each([
    { toggle: false, efforts: ["low", NEW], expected: ["low", NEW] },
    { toggle: true, efforts: ["low", NEW], expected: ["none", "low", NEW] },
    { toggle: true, efforts: [NEW], expected: ["none", NEW] },
  ])("the catalog keeps them for a model that declares its thinking switch: $toggle, $efforts", ({ toggle, efforts, expected }) => {
    const entry: Record<string, any> = { slug: "vendor/nova" };
    applyCatalogModelMetadata(entry, { id: "nova", provider: "vendor", supportsThinkingToggle: toggle, reasoningEfforts: efforts, defaultReasoningEffort: NEW });
    expect(entry.supported_reasoning_levels.map((level: { effort: string }) => level.effort)).toEqual(expected);
    expect(entry.default_reasoning_level).toBe(NEW);
  });

  test("the catalog for this machine keeps them from Codex 0.138.0", () => {
    const rows = () => [{ slug: "vendor/nova", default_reasoning_level: NEW, supported_reasoning_levels: ["low", NEW].map(effort => ({ effort })) }];
    const known = new Set(["low", "medium", "high"]);
    const kept = rows();
    expect(clampCatalogModelsToObservedCodexSupport(kept, known, "0.138.0").removedEfforts).toEqual([]);
    expect(kept).toEqual(rows());
    for (const version of ["0.137.0", null]) {
      expect(clampCatalogModelsToObservedCodexSupport(rows(), known, version).removedEfforts).toEqual([NEW]);
    }
  });
});

test("a Codex whose levels cannot be read gets new ones only when its version is known to accept them", () => {
  const row = (slug: string, levels: string[], level: string) => ({ slug, default_reasoning_level: level, supported_reasoning_levels: levels.map(effort => ({ effort })) });
  const rows = () => [row("vendor/nova", ["low", NEW], NEW), row("vendor/only", [NEW], NEW), row("vendor/known", ["none", "low", "max", "ultra", "persistent"], "max")];
  const shape = (models: Record<string, any>[]) => models.map(model => row(model.slug, model.supported_reasoning_levels.map((level: { effort: string }) => level.effort), model.default_reasoning_level));
  const closed = [row("vendor/nova", ["low"], "low"), row("vendor/only", ["low", "medium", "high"], "low"), rows()[2]!];
  for (const [version, expected] of [[null, closed], ["0.137.0", closed], ["0.138.0", rows()]] as const) {
    const observed = rows();
    clampCatalogModelsToObservedCodexSupport(observed, null, version);
    expect(shape(observed)).toEqual([...expected]);
    expect(shape(clampCatalogModelsToCodexSupport(rows(), { observedCatalog: null, observedVersion: version, configDir: home }))).toEqual([...expected]);
  }
});

describe("a new level in the live list of a model that already has a list", () => {
  const name = "baseten";
  const model = "openai/gpt-oss-120b";
  const entry = PROVIDER_REGISTRY.find(row => row.id === name)!;
  const builtIn = entry.modelReasoningEfforts![model]!;
  afterEach(() => clearModelCache(name));

  async function listed(reported: string[], extra: Partial<OcxProviderConfig> = {}, id = model): Promise<string[] | undefined> {
    const row = { adapter: entry.adapter, baseUrl: entry.baseUrl, authMode: "key", apiKey: "fixture-key", ...extra } as OcxProviderConfig;
    row.fetch = (async () => Response.json({ data: [{ id, reasoning_efforts: reported }] })) as unknown as typeof fetch;
    clearModelCache(name);
    const models = await fetchAllModels({ port: 0, defaultProvider: name, providers: { [name]: row } } as OcxConfig);
    return models.find(item => item.provider === name && item.id === id)?.reasoningEfforts;
  }

  test("OpenCodex's own list gains it, and loses nothing", async () => {
    expect(builtIn).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(await listed(["low", NEW, "auto"])).toEqual([...builtIn, NEW]);
    expect(await listed([])).toEqual(builtIn);
  });

  test("a copy of that list saved in the config is still OpenCodex's own", async () => {
    expect(await listed(["low", NEW], { modelReasoningEfforts: { [model]: [...builtIn] } })).toEqual([...builtIn, NEW]);
  });

  test("the same holds for a preset saved under another name", async () => {
    const row = { adapter: entry.adapter, baseUrl: entry.baseUrl, authMode: "key", apiKey: "fixture-key", modelReasoningEfforts: { [model]: [...builtIn] },
      fetch: (async () => Response.json({ data: [{ id: model, reasoning_efforts: ["low", NEW] }] })) as unknown as typeof fetch } as OcxProviderConfig;
    const models = await fetchAllModels({ port: 0, defaultProvider: "my-copy", providers: { "my-copy": row } } as OcxConfig);
    clearModelCache("my-copy");
    expect(models.find(item => item.id === model)?.reasoningEfforts).toEqual([...builtIn, NEW]);
  });

  test("a name that is too long is dropped and never shortened to another one", async () => {
    expect(await listed(["a".repeat(33), "b".repeat(32)])).toEqual([...builtIn, "b".repeat(32)]);
  });

  test("a copy saved by an older release is not the user's either, unless the user says so", async () => {
    const old = ["low", "medium", "high", "max"];
    const entry = PROVIDER_REGISTRY.find(row => row.id === "commandcode")!;
    const levelsOf = async (extra: Partial<OcxProviderConfig>, id = "Qwen/Qwen3.8-Flash") => {
      const row = { adapter: entry.adapter, baseUrl: entry.baseUrl, authMode: "key", apiKey: "fixture-key", ...extra,
        fetch: (async () => Response.json({ data: [{ id, reasoning_efforts: ["low", NEW] }] })) as unknown as typeof fetch } as OcxProviderConfig;
      clearModelCache("commandcode");
      const models = await fetchAllModels({ port: 0, defaultProvider: "commandcode", providers: { "commandcode": row } } as OcxConfig);
      clearModelCache("commandcode");
      return models.find(item => item.id === id)?.reasoningEfforts;
    };
    expect(entry.modelReasoningEfforts!["Qwen/Qwen3.8-Flash"]).not.toEqual(old);
    expect(await levelsOf({ modelReasoningEfforts: { "Qwen/Qwen3.8-Flash": old } })).toEqual([...old, NEW]);
    expect(await levelsOf({ modelReasoningEfforts: { "Qwen/Qwen3.8-Flash": old }, userReasoningEffortModels: ["Qwen/Qwen3.8-Flash"] })).toEqual(old);
    expect(await levelsOf({ modelReasoningEfforts: { "Qwen/Qwen3.8-Flash": old }, modelReasoningEffortsAuthoritative: true })).toEqual(old);
    expect(await levelsOf({ modelReasoningEfforts: { "Qwen/Qwen3.8-Flash": ["low"] } })).toEqual(["low"]);
    // A variant that takes its list from the base model takes the user's mark with it.
    const variant = "Qwen/Qwen3.8-Flash:free";
    expect(await levelsOf({ modelReasoningEfforts: { "Qwen/Qwen3.8-Flash": old } }, variant)).toEqual([...old, NEW]);
    expect(await levelsOf({ modelReasoningEfforts: { "Qwen/Qwen3.8-Flash": old }, userReasoningEffortModels: ["Qwen/Qwen3.8-Flash"] }, variant)).toEqual(old);
    expect(await levelsOf({ modelReasoningEfforts: { "Qwen/Qwen3.8-Flash": ["low"], [variant]: old }, userReasoningEffortModels: ["Qwen/Qwen3.8-Flash"] }, variant)).toEqual([...old, NEW]);
    expect(await levelsOf({ modelReasoningEfforts: { "Qwen/Qwen3.8-Flash": old }, userReasoningEffortModels: ["qwen/qwen3.8-flash"] }, variant)).toEqual(old);
    expect(await levelsOf({ modelReasoningEfforts: { "Qwen/Qwen3.8-Flash": old }, userReasoningEffortModels: [variant] }, variant)).toEqual([...old, NEW]);
  });

  test("every built-in list is on record, so that a saved copy is recognized later", () => {
    // After changing a built-in list, run: bun run reasoning:lists
    expect(addCurrentLists(structuredClone(shippedReasoningLists))).toEqual([]);
  });

  test("a list the user wrote stays exactly as it is, for one model or for the provider", async () => {
    expect(await listed(["low", "high", NEW], { modelReasoningEfforts: { [model]: ["high", "max"] } })).toEqual(["high", "max"]);
    expect(await listed(["low", NEW], { reasoningEfforts: ["low", "high"] }, "vendor/other")).toEqual(["low", "high"]);
  });

  test("a model that hides reasoning on purpose keeps hiding it", async () => {
    expect(await listed(["low", NEW], { noReasoningModels: [model] })).toEqual([]);
    expect(await listed(["low", NEW], { modelReasoningEfforts: { [model]: [] } })).toEqual([]);
  });
});

describe("reply label effort", () => {
  test("effort text distinguishes sent, routed and missing effort, and an omission describes only the send that dropped it", () => {
    for (const locale of replyLabelLocales) {
      for (const kind of ["combo", "JEV Auto", "route"] as const) {
        const make = (a: Parameters<typeof replyLabel>[3]) => replyLabel(locale, kind, "GPT-6.2 Sol", a);
        const routed = make({ requestedEffort: "none->low" });
        const wire = { requestedEffort: "none->low", sendCount: 1, effectiveEffort: "high",
          reasoningWireField: "reasoning.effort", reasoningWireValue: "high" };
        const sent = make(wire);
        const missing = make({});
        expect(routed).toContain("Low");
        expect(sent).toContain("High");
        expect(sent).not.toContain("Low");
        expect(make({ ...wire, sendCount: 2 })).toBe(routed);
        expect(make({ ...wire, reasoningWireValue: "medium" })).toBe(routed);
        expect(make({ requestedEffort: "low->medium", sendCount: 1, reasoningOmitted: true })).toBe(missing);
        expect(make({ requestedEffort: "unknown->high" })).toBe(missing);
        expect(make({ requestedEffort: "none->high", sendCount: 1, effectiveEffort: "default" })).toBe(missing);
        expect(make({ requestedEffort: "none->high", sendCount: 1 })).toBe(make({ requestedEffort: "none->high" }));
        expect(make({ requestedEffort: "none->high", sendCount: 1 })).not.toBe(missing);
        expect(new Set([routed, sent, missing]).size).toBe(3);
        for (const suffix of [routed, sent, missing]) {
          expect(strip("reply" + suffix)).toBe("reply");
          expect(suffix).toContain("GPT-6.2 Sol");
        }
      }
    }
    const attempt: any = {}, log: any = { requestedEffort: "low", activeAttempt: attempt };
    recordAdapterReasoning(log, { reasoningOmitted: true } as any);
    recordAttemptRequestedEffort(log);
    expect(attempt).toEqual({ requestedEffort: "low", reasoningOmitted: true });
    recordAdapterReasoning(log, {} as any);
    expect(attempt).toEqual({ requestedEffort: "low" });
    log.reasoningOmitted = true;
    recordAdapterReasoning(log, {} as any);
    expect(attempt.reasoningOmitted).toBe(true);
    recordAdapterReasoning(log, { reasoningLog: { effectiveEffort: "high", wireField: "configuration_update", wireValue: "high" } } as any);
    recordAttemptRequestedEffort(log);
    expect(attempt.reasoningOmitted).toBeUndefined();
    recordAdapterReasoning(log, {} as any);
    expect(attempt).toEqual({ requestedEffort: "low", reasoningOmitted: true });
    expect(replyLabel("en", "combo", "GPT-6.2 Sol", { ...attempt, sendCount: 1 })).toEndWith("Effort not reported\x60");
    const kept: any = {}, other: any = { requestedEffort: "low", activeAttempt: kept };
    recordAdapterReasoning(other, { reasoningLog: { effectiveEffort: "high", wireField: "configuration_update", wireValue: "high" } } as any);
    recordAdapterReasoning(other, {} as any);
    expect(kept).toEqual({ requestedEffort: "low" });
    expect(replyLabel("en", "combo", "GPT-6.2 Sol", { ...kept, sendCount: 1 })).toEndWith("Routed effort Low\x60");
    const defaulted: any = {}, provider: any = { requestedEffort: "high", activeAttempt: defaulted };
    recordAdapterReasoning(provider, { reasoningLog: { effectiveEffort: "default" } });
    expect(defaulted).toEqual({ requestedEffort: "high", effectiveEffort: "default" });
    expect(replyLabel("en", "JEV Auto", "GPT-6.2 Sol", { ...defaulted, sendCount: 1 })).toEndWith("Effort not reported\x60");
    recordAdapterReasoning(provider, { reasoningLog: { effectiveEffort: "high", wireField: "model", wireValue: "secret-wire-model-id" } });
    const viaModel = replyLabel("en", "JEV Auto", "GPT-6.2 Sol", { ...defaulted, sendCount: 1 });
    expect(viaModel).toEndWith("Routed effort High\x60");
    expect(viaModel).not.toContain("secret-wire-model-id");
  });
});
