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
import { encodeString, encodeVarintField } from "../../src/adapters/devin/cloud-direct/wire";
import { createGoogleAdapter } from "../../src/adapters/google";
import { createStepCliAdapter, STEP_CLI_PROFILE } from "../../src/adapters/step-cli/adapter";
import type { StepConversationHost, StepConversationRef, StepConversationSession, StepHeldTool } from "../../src/adapters/step-cli/session-pool";
import { handleRuntimeEvent } from "../../src/adapters/step-cli/events";
import { STEP_PROTOCOL_NAME, STEP_PROTOCOL_VERSION, type StepFrame } from "../../src/adapters/step-cli/stdio-frames";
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
  beginRequestAttempt,
  clearRequestLogsForTests,
  getRequestLogEntries,
  noteAttemptSend,
  recordAdapterReasoning,
  type RequestLogContext,
} from "../../src/server/request-log";
import { sealCredentialRefusal } from "../../src/server/credential-recovery-attempt";
import { fetchAllModels } from "../../src/server/management/shared";
import { resolveAdapter } from "../../src/server/adapter-resolve";
import { effectiveModelReasoningEfforts } from "../../src/server/management/model-rows";
import { newReasoningLevelVerdict } from "../../src/server/new-reasoning-level";
import { concreteComboRequestBody } from "../../src/combos/request";
import { parseReasoningArgs } from "../../src/cli/models-custom-input";
import type { AdapterEvent, OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import shippedReasoningLists from "../../src/providers/data/shipped-reasoning-lists.json";
import { addCurrentLists, addCurrentSets, reasoningSet, type ShippedSets } from "../../scripts/shipped-reasoning-lists";
import shippedReasoningSets from "../../src/providers/data/shipped-reasoning-sets.json";
import { removeTreeWithRetry } from "../helpers/remove-tree";

/** An invented level. A provider can add one at any time. */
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
      return Response.json({
        candidates: [{ content: { role: "model", parts: [{ text: "OK" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      });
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
    // Names of their own: a failed target rests for a while, also across tests.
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
  test("recordAdapterReasoning accepts thinkingLevel, model, effort, and omitted provider-default entries safely", () => {
    for (const reasoningLog of [
      { effectiveEffort: "high", wireField: "thinkingLevel", wireValue: "high" },
      { effectiveEffort: "max", wireField: "model", wireValue: "claude-opus-5-thinking-max" },
      { effectiveEffort: "xhigh", wireField: "effort", wireValue: "xhigh" },
    ] as const) {
      const attempt = beginRequestAttempt(1, "p", "m", "google");
      const logCtx: RequestLogContext = { model: "m", provider: "p", requestedEffort: NEW, activeAttempt: attempt };
      recordAdapterReasoning(logCtx, { url: "https://example.test", method: "POST", headers: {}, body: "{}", reasoningLog });
      expect(logCtx).toMatchObject({
        requestedEffort: NEW,
        effectiveEffort: reasoningLog.effectiveEffort,
        reasoningWireField: reasoningLog.wireField,
        reasoningWireValue: reasoningLog.wireValue,
      });
      expect(attempt).toMatchObject({
        requestedEffort: NEW,
        effectiveEffort: reasoningLog.effectiveEffort,
        reasoningWireField: reasoningLog.wireField,
        reasoningWireValue: reasoningLog.wireValue,
      });
    }

    const defaultAttempt = beginRequestAttempt(1, "google", "gemini-3.8-flash", "google");
    const defaultCtx: RequestLogContext = {
      model: "gemini-3.8-flash",
      provider: "google",
      requestedEffort: NEW,
      effectiveEffort: "stale",
      reasoningWireField: "thinkingLevel",
      reasoningWireValue: "stale",
      activeAttempt: defaultAttempt,
    };
    recordAdapterReasoning(defaultCtx, {
      url: "https://example.test",
      method: "POST",
      headers: {},
      body: "{}",
      reasoningLog: { effectiveEffort: "default" },
    });
    expect(defaultCtx.effectiveEffort).toBe("default");
    expect(defaultCtx.reasoningWireField).toBeUndefined();
    expect(defaultCtx.reasoningWireValue).toBeUndefined();
    expect(defaultAttempt.effectiveEffort).toBe("default");
    expect(defaultAttempt.reasoningWireField).toBeUndefined();
    expect(defaultAttempt.reasoningWireValue).toBeUndefined();

    // Missing wireField with wireValue, or missing wireValue with wireField, stays fail-closed.
    for (const bad of [
      { effectiveEffort: "high", wireValue: "high" },
      { effectiveEffort: "high", wireField: "model" },
      { effectiveEffort: "high", wireField: "model", wireValue: "" },
    ]) {
      const attempt = beginRequestAttempt(1, "p", "m", "google");
      const logCtx: RequestLogContext = { model: "m", provider: "p", requestedEffort: NEW, activeAttempt: attempt };
      recordAdapterReasoning(logCtx, { url: "https://example.test", method: "POST", headers: {}, body: "{}", reasoningLog: bad as never });
      expect(logCtx.effectiveEffort).toBeUndefined();
      expect(logCtx.reasoningWireField).toBeUndefined();
      expect(logCtx.reasoningWireValue).toBeUndefined();
    }

    // Secret redaction still applies to model/thinkingLevel values and sealed attempts stay immutable.
    const sensitive = ["sk", "proj", "adapter-reasoning-canary"].join("-");
    const sealedAttempt = beginRequestAttempt(1, "devin", "swe-2", "devin");
    const sealedCtx: RequestLogContext = { model: "swe-2", provider: "devin", requestedEffort: NEW, activeAttempt: sealedAttempt };
    recordAdapterReasoning(sealedCtx, {
      url: "https://example.test",
      method: "POST",
      headers: {},
      body: "{}",
      reasoningLog: { effectiveEffort: sensitive, wireField: "model", wireValue: sensitive },
    });
    expect(sealedCtx.effectiveEffort).not.toContain("adapter-reasoning-canary");
    expect(sealedCtx.reasoningWireValue).not.toContain("adapter-reasoning-canary");
    noteAttemptSend(sealedAttempt, undefined);
    sealCredentialRefusal(sealedCtx, 429, "oauth-account-429");
    const preserved = sealedAttempt.effectiveEffort;
    recordAdapterReasoning(sealedCtx, {
      url: "https://example.test",
      method: "POST",
      headers: {},
      body: "{}",
      reasoningLog: { effectiveEffort: "high", wireField: "model", wireValue: "swe-2-high" },
    });
    expect(sealedAttempt.effectiveEffort).toBe(preserved);
  });

  test("google direct AI Studio logs provider default when a new level is omitted, and thinkingLevel when mapped", async () => {
    await start({
      a: provider("a", {
        adapter: "google",
        baseUrl: `http://127.0.0.1:${upstream.port}/a`,
        liveModels: false,
        models: ["gemini-3.8-flash", "gemini-3.8-mapped", "gemini-3.8-maxmap"],
        modelReasoningEfforts: {
          "gemini-3.8-flash": ["low", NEW],
          "gemini-3.8-mapped": ["low", NEW],
          "gemini-3.8-maxmap": ["low", NEW],
        },
        modelReasoningEffortMap: {
          "gemini-3.8-mapped": { [NEW]: "high" },
          "gemini-3.8-maxmap": { [NEW]: "max" },
        },
      }),
    }, {}, false);

    // Unmapped new level is dropped by the Google wire compiler so Google's default applies.
    await ask("a/gemini-3.8-flash", NEW);
    expect(sent.at(-1)!.body.generationConfig?.thinkingConfig).toBeUndefined();
    const omittedLog = getRequestLogEntries().at(-1)!;
    expect(omittedLog).toMatchObject({ requestedEffort: NEW, effectiveEffort: "default" });
    expect(omittedLog.reasoningWireField).toBeUndefined();
    expect(omittedLog.reasoningWireValue).toBeUndefined();

    // Mapped new level reaches thinkingLevel and logs the exact compiled wire value.
    await ask("a/gemini-3.8-mapped", NEW);
    expect(sent.at(-1)!.body.generationConfig?.thinkingConfig).toEqual({ thinkingLevel: "high" });
    expect(getRequestLogEntries().at(-1)).toMatchObject({
      requestedEffort: NEW,
      effectiveEffort: "high",
      reasoningWireField: "thinkingLevel",
      reasoningWireValue: "high",
    });

    // Mapping to "max" compiles to Google's "high" thinkingLevel; the log reflects what was compiled.
    await ask("a/gemini-3.8-maxmap", NEW);
    expect(sent.at(-1)!.body.generationConfig?.thinkingConfig).toEqual({ thinkingLevel: "high" });
    expect(getRequestLogEntries().at(-1)).toMatchObject({
      requestedEffort: NEW,
      effectiveEffort: "high",
      reasoningWireField: "thinkingLevel",
      reasoningWireValue: "high",
    });

    // Known levels keep existing logging behavior unchanged.
    await ask("a/gemini-3.8-flash", "low");
    expect(sent.at(-1)!.body.generationConfig?.thinkingConfig).toEqual({ thinkingLevel: "low" });
    expect(getRequestLogEntries().at(-1)?.effectiveEffort).toBeUndefined();
  });

  test("google Vertex and Cloud Code Assist buildRequest report exact sent effort, wire model, or provider default", async () => {
    const parsedFor = (modelId: string, reasoning: string): OcxParsedRequest => ({
      modelId,
      stream: false,
      context: { messages: [{ role: "user", content: "hi", timestamp: 0 }] },
      options: { reasoning },
    } as OcxParsedRequest);
    const meta = { headers: new Headers(), translatorBudget: createTranslatorBudget() };

    const vertexOmit = await createGoogleAdapter(provider("v", {
      adapter: "google",
      googleMode: "vertex",
      apiKey: "vertex-key",
      modelReasoningEfforts: { "gemini-3.8-flash": ["low", NEW] },
    })).buildRequest(parsedFor("gemini-3.8-flash", NEW), meta);
    expect(JSON.parse(vertexOmit.body).generationConfig?.thinkingConfig).toBeUndefined();
    expect(vertexOmit.reasoningLog).toEqual({ effectiveEffort: "default" });

    const vertexMapped = await createGoogleAdapter(provider("v", {
      adapter: "google",
      googleMode: "vertex",
      apiKey: "vertex-key",
      modelReasoningEfforts: { "gemini-3.8-flash": ["low", NEW] },
      modelReasoningEffortMap: { "gemini-3.8-flash": { [NEW]: "high" } },
    })).buildRequest(parsedFor("gemini-3.8-flash", NEW), meta);
    expect(JSON.parse(vertexMapped.body).generationConfig?.thinkingConfig).toEqual({ thinkingLevel: "high" });
    expect(vertexMapped.reasoningLog).toEqual({ effectiveEffort: "high", wireField: "thinkingLevel", wireValue: "high" });

    const cca = (extra: Partial<OcxProviderConfig> = {}) => createGoogleAdapter(provider("cca", {
      adapter: "google",
      googleMode: "cloud-code-assist",
      baseUrl: "https://daily-cloudcode-pa.sandbox.googleapis.com",
      apiKey: "cca-token",
      project: "proj-1",
      modelReasoningEfforts: {
        "gemini-3.8-flash": ["low", NEW],
        "gemini-3.1-pro": ["low", NEW],
        "gemini-3.7-flash": ["low", NEW],
        "gemini-4-argon": ["low", NEW],
        "claude-opus-4-6-thinking": ["low", NEW],
      },
      ...extra,
    }));

    const ccaSuffix = await cca().buildRequest(parsedFor("gemini-3.8-flash", NEW), meta);
    expect(JSON.parse(ccaSuffix.body).model).toBe("gemini-3.8-flash-medium");
    expect(ccaSuffix.reasoningLog).toEqual({ effectiveEffort: "medium", wireField: "model", wireValue: "gemini-3.8-flash-medium" });

    const ccaPro = await cca().buildRequest(parsedFor("gemini-3.1-pro", NEW), meta);
    expect(JSON.parse(ccaPro.body).model).toBe("gemini-pro-agent");
    expect(ccaPro.reasoningLog).toEqual({ effectiveEffort: "high", wireField: "model", wireValue: "gemini-pro-agent" });

    const ccaTiered = await cca().buildRequest(parsedFor("gemini-3.7-flash", NEW), meta);
    expect(JSON.parse(ccaTiered.body).request.generationConfig?.thinkingConfig).toEqual({ thinkingLevel: "medium" });
    expect(ccaTiered.reasoningLog).toEqual({ effectiveEffort: "medium", wireField: "thinkingLevel", wireValue: "medium" });

    const ccaArgonSummary = await cca({ showThinkingSummary: true }).buildRequest(parsedFor("gemini-4-argon", NEW), meta);
    expect(JSON.parse(ccaArgonSummary.body).model).toBe("gemini-4-argon-medium");
    expect(JSON.parse(ccaArgonSummary.body).request.generationConfig?.thinkingConfig).toEqual({ thinkingLevel: "medium", includeThoughts: true });
    expect(ccaArgonSummary.reasoningLog).toEqual({ effectiveEffort: "medium", wireField: "thinkingLevel", wireValue: "medium" });

    const ccaClaude = await cca().buildRequest(parsedFor("claude-opus-4-6-thinking", NEW), meta);
    expect(JSON.parse(ccaClaude.body).request.generationConfig?.thinkingConfig).toBeUndefined();
    expect(ccaClaude.reasoningLog).toEqual({ effectiveEffort: "default" });

    const ccaKnown = await cca().buildRequest(parsedFor("gemini-3.8-flash", "high"), meta);
    expect(ccaKnown.reasoningLog).toBeUndefined();
  });

  test("cursor logs the resolved wire tier, effort parameter, or default end-to-end through /v1/responses", async () => {
    const wireModels: Array<{ modelId: string; params?: readonly { id: string; value: string }[] }> = [];
    const fakeTransport: CursorTransportFactory = input => ({
      async *run(request) {
        input.onRunDispatch?.();
        wireModels.push({ modelId: request.modelId, params: request.requestedModelParameters });
        yield { type: "text", text: "OK" };
        yield { type: "done" };
      },
      async writeClient() {},
      close() {},
    }) as CursorTransport;

    const realResolve = adapterResolve.resolveAdapter;
    const spy = spyOn(adapterResolve, "resolveAdapter").mockImplementation((p, retention, providerName) =>
      p.adapter === "cursor"
        ? createCursorAdapter(p, { createTransport: fakeTransport })
        : realResolve(p, retention, providerName),
    );
    try {
      await start({
        a: provider("a", {
          adapter: "cursor",
          baseUrl: "https://api2.cursor.sh",
          apiKey: "cursor-fixture-token",
          liveModels: false,
          models: ["claude-opus-5", "grok-4.6-fast", "claude-4.5-sonnet", "auto", "unknown-cursor-model"],
          modelReasoningEfforts: {
            "claude-opus-5": ["low", NEW],
            "grok-4.6-fast": ["low", NEW],
            "claude-4.5-sonnet": ["low", NEW],
            "auto": ["low", NEW],
            "unknown-cursor-model": ["low", NEW],
          },
        }),
      }, {}, false);

      // Known tiered model falls back to its highest tier on the wire model id.
      await ask("a/claude-opus-5", NEW);
      expect(wireModels.at(-1)?.modelId).toBe("claude-opus-5-thinking-max");
      expect(getRequestLogEntries().at(-1)).toMatchObject({
        requestedEffort: NEW,
        effectiveEffort: "max",
        reasoningWireField: "model",
        reasoningWireValue: "claude-opus-5-thinking-max",
      });

      // Parameterized Grok Fast carries effort in requestedModelParameters.
      await ask("a/grok-4.6-fast", NEW);
      expect(wireModels.at(-1)).toEqual({
        modelId: "grok-4.6",
        params: [{ id: "effort", value: "xhigh" }, { id: "fast", value: "true" }],
      });
      expect(getRequestLogEntries().at(-1)).toMatchObject({
        requestedEffort: NEW,
        effectiveEffort: "xhigh",
        reasoningWireField: "effort",
        reasoningWireValue: "xhigh",
      });

      // Bare, router, and unknown models omit effort so provider default applies.
      for (const model of ["claude-4.5-sonnet", "auto", "unknown-cursor-model"]) {
        await ask(`a/${model}`, NEW);
        const entry = getRequestLogEntries().at(-1)!;
        expect(entry).toMatchObject({ requestedEffort: NEW, effectiveEffort: "default" });
        expect(entry.reasoningWireField).toBeUndefined();
        expect(entry.reasoningWireValue).toBeUndefined();
      }

      // Known levels keep existing logging unchanged.
      await ask("a/claude-opus-5", "low");
      expect(getRequestLogEntries().at(-1)?.effectiveEffort).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  test("step-cli logs the fallback high thinking_budget (32768) for a new level, and skips known or continued queries", async () => {
    const startedQueries: Array<{ model?: string; maxThinkingTokens?: number }> = [];
    let heldTool: StepHeldTool | undefined;
    class FakeStepSession implements StepConversationSession {
      sessionId = "sess-new-level";
      closed = false;
      queryId = "q_1";
      async handshake(): Promise<StepFrame> {
        return { protocol: STEP_PROTOCOL_NAME, version: STEP_PROTOCOL_VERSION, kind: "response", id: "r", replyTo: "init", payload: {} };
      }
      async startQuery(opts: { model?: string; maxThinkingTokens?: number; sdkTools: unknown[]; streamingInput: boolean }) {
        startedQueries.push({ model: opts.model, maxThinkingTokens: opts.maxThinkingTokens });
        return { queryId: this.queryId, sessionId: this.sessionId };
      }
      async sendInput(queryId: string): Promise<void> {
        queueMicrotask(() => {
          handleRuntimeEvent(this, {
            protocol: STEP_PROTOCOL_NAME, version: STEP_PROTOCOL_VERSION, kind: "event", sessionId: this.sessionId,
            payload: { queryId, message: { type: "stream_event", event: { delta: { type: "text_delta", text: "OK" } } } },
          });
          handleRuntimeEvent(this, {
            protocol: STEP_PROTOCOL_NAME, version: STEP_PROTOCOL_VERSION, kind: "event", sessionId: this.sessionId,
            payload: { queryId, message: { type: "status", status: "turn_complete" } },
          });
        });
      }
      async interrupt(): Promise<void> {}
      async endInput(): Promise<void> {}
      async close(): Promise<void> { this.closed = true; }
      allowPermission(): void {}
      denyPermission(): void {}
      refuseToolCall(): void {}
      resolveHeldToolResult(): boolean {
        queueMicrotask(() => {
          handleRuntimeEvent(this, {
            protocol: STEP_PROTOCOL_NAME, version: STEP_PROTOCOL_VERSION, kind: "event", sessionId: this.sessionId,
            payload: { queryId: this.queryId, message: { type: "status", status: "turn_complete" } },
          });
        });
        return true;
      }
    }
    const fakeSession = new FakeStepSession();
    const fakeHost: StepConversationHost = {
      nextRef: () => ({ handle: "h-1", sessionId: "" }),
      async open() { return fakeSession; },
      rememberHeldTool(_ref: StepConversationRef, held: StepHeldTool) { heldTool = held; },
      takeHeldTool() { const current = heldTool; heldTool = undefined; return current; },
    };

    const realResolve = adapterResolve.resolveAdapter;
    const spy = spyOn(adapterResolve, "resolveAdapter").mockImplementation((p, retention, providerName) =>
      p.adapter === "step-cli"
        ? createStepCliAdapter(p, { openSession: fakeHost })
        : realResolve(p, retention, providerName),
    );
    try {
      await start({
        a: provider("a", {
          adapter: "step-cli",
          authMode: "cli",
          baseUrl: STEP_CLI_PROFILE.canonicalBaseUrl,
          liveModels: false,
          models: ["step-3.5-flash"],
          modelReasoningEfforts: { "step-3.5-flash": ["low", NEW] },
        }),
      }, {}, false);

      await ask("a/step-3.5-flash", NEW);
      expect(startedQueries.at(-1)?.maxThinkingTokens).toBe(32_768);
      expect(getRequestLogEntries().at(-1)).toMatchObject({
        requestedEffort: NEW,
        effectiveEffort: "high",
        reasoningWireField: "thinking_budget",
        reasoningWireValue: 32_768,
      });

      await ask("a/step-3.5-flash", "low");
      expect(startedQueries.at(-1)?.maxThinkingTokens).toBe(4_096);
      expect(getRequestLogEntries().at(-1)?.effectiveEffort).toBeUndefined();
    } finally {
      spy.mockRestore();
    }

    // Continued tool-result queries do not call startQuery, so they do not emit a thinking_budget log.
    const stepAdapter = createStepCliAdapter(provider("a", { adapter: "step-cli", authMode: "cli", baseUrl: STEP_CLI_PROFILE.canonicalBaseUrl }), { openSession: fakeHost });
    const receivedLogs: Array<AdapterReasoningLog | undefined> = [];
    const queriesBefore = startedQueries.length;
    heldTool = { callId: "call_1", frameId: "f_1", queryId: fakeSession.queryId, catalogKey: "[]" };
    await stepAdapter.runTurn!({
      modelId: "step-3.5-flash",
      stream: false,
      context: { messages: [{ role: "toolResult", toolCallId: "call_1", toolName: "t", content: "ok", isError: false, timestamp: 0 }] },
      options: { reasoning: NEW },
    } as OcxParsedRequest, {
      headers: new Headers({ "thread-id": "t-1" }),
      translatorBudget: createTranslatorBudget(),
      onReasoningLog: log => receivedLogs.push(log),
    }, () => {});
    expect(startedQueries.length).toBe(queriesBefore);
    expect(receivedLogs).toEqual([]);
  });

  test("devin logs the resolved model UID and effective effort across degraded, family-default, and bare-model paths", async () => {
    const previousJwt = process.env.OPENCODEX_DEVIN_SEND_USER_JWT;
    const apiKey = "devin-fixture-key";
    const host = "https://server.codeium.com";
    const sentUids: string[] = [];
    const frame = (payload: Buffer, flags = 0) => {
      const header = Buffer.alloc(5);
      header[0] = flags;
      header.writeUInt32BE(payload.length, 1);
      return Buffer.concat([header, payload]);
    };
    const devinFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.endsWith("/GetChatMessage")) return new Response("unavailable", { status: 503 });
      const raw = Buffer.from(await (init!.body as Blob).arrayBuffer()).subarray(5);
      // Extract the ASCII model UID from the protobuf payload (field 8 string inside GetChatMessageRequest).
      const text = raw.toString("latin1");
      sentUids.push(text);
      return new Response(Buffer.concat([
        frame(Buffer.concat([encodeString(3, "OK"), encodeVarintField(5, 2)])),
        frame(Buffer.from("{}"), 2),
      ]), { headers: { "content-type": "application/connect+proto" } });
    }) as typeof fetch;

    const realResolve = adapterResolve.resolveAdapter;
    const spy = spyOn(adapterResolve, "resolveAdapter").mockImplementation((p, retention, providerName) =>
      p.adapter === "devin"
        ? createDevinAdapter({ ...p, fetch: devinFetch }, { providerId: providerName })
        : realResolve(p, retention, providerName),
    );
    process.env.OPENCODEX_DEVIN_SEND_USER_JWT = "0";
    const previousGlobalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith(host)) return devinFetch(input, init);
      return previousGlobalFetch(input, init);
    }) as typeof fetch;
    try {
      await start({
        a: provider("a", {
          adapter: "devin",
          baseUrl: host,
          apiKey,
          liveModels: false,
          models: ["gpt-5-6-sol", "swe-2", "glm-5-2"],
          modelReasoningEfforts: {
            "gpt-5-6-sol": ["low", NEW],
            "swe-2": ["low", NEW],
            "glm-5-2": ["low", NEW],
          },
        }),
      }, {}, false);

      // 1. Degraded mode (no catalog): falls back to <model>-medium.
      setCachedCatalogForTests(null);
      await ask("a/gpt-5-6-sol", NEW);
      expect(sentUids.at(-1)).toContain("gpt-5-6-sol-medium");
      expect(getRequestLogEntries().at(-1)).toMatchObject({
        requestedEffort: NEW,
        effectiveEffort: "medium",
        reasoningWireField: "model",
        reasoningWireValue: "gpt-5-6-sol-medium",
      });

      // 2. Family-catalog path: swe-2's family default is swe-2-high (not medium).
      const byUid = new Map<string, ModelCatalogEntry>([
        ["swe-2-medium", {
          label: "SWE-2 Medium", modelUid: "swe-2-medium", contextWindow: 262_144, disabled: false,
          familyUid: "swe-2", familyAxes: { Effort: { name: "Medium", order: 1 } }, isFamilyDefault: false,
        }],
        ["swe-2-high", {
          label: "SWE-2 High", modelUid: "swe-2-high", contextWindow: 262_144, disabled: false,
          familyUid: "swe-2", familyAxes: { Effort: { name: "High", order: 2 } }, isFamilyDefault: true,
        }],
        ["glm-5-2", {
          label: "GLM 5.2", modelUid: "glm-5-2", contextWindow: 200_000, disabled: false,
        }],
      ]);
      setCachedCatalogForTests({
        byUid,
        fetchedAt: Date.now(),
        apiKey,
        host,
      });

      await ask("a/swe-2", NEW);
      expect(sentUids.at(-1)).toContain("swe-2-high");
      expect(getRequestLogEntries().at(-1)).toMatchObject({
        requestedEffort: NEW,
        effectiveEffort: "high",
        reasoningWireField: "model",
        reasoningWireValue: "swe-2-high",
      });

      // 3. Bare model in catalog with no effort axis/rung: logs provider default with no wire field.
      await ask("a/glm-5-2", NEW);
      expect(sentUids.at(-1)).toContain("glm-5-2");
      const bareEntry = getRequestLogEntries().at(-1)!;
      expect(bareEntry).toMatchObject({ requestedEffort: NEW, effectiveEffort: "default" });
      expect(bareEntry.reasoningWireField).toBeUndefined();
      expect(bareEntry.reasoningWireValue).toBeUndefined();

      // 4. Known levels keep existing logging unchanged.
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
    const realResolve = adapterResolve.resolveAdapter;
    const spy = spyOn(adapterResolve, "resolveAdapter").mockImplementation((p, retention, providerName) =>
      p.adapter === "cursor"
        ? {
            name: "cursor",
            reportsPhysicalSends: true,
            buildRequest: () => ({ url: "https://api2.cursor.sh", method: "POST", headers: {}, body: "" }),
            async *parseStream(): AsyncGenerator<AdapterEvent> {},
            async runTurn(_parsed, incoming, emit) {
              incoming.onReasoningLog?.({
                effectiveEffort: "max",
                wireField: "model",
                wireValue: "claude-opus-5-thinking-max",
              });
              // Fail before any physical send is dispatched.
              emit({ type: "error", status: 400, errorType: "invalid_request_error", message: "refused locally before send" });
            },
          }
        : realResolve(p, retention, providerName),
    );
    try {
      await start({
        a: provider("a", {
          adapter: "cursor",
          baseUrl: "https://api2.cursor.sh",
          apiKey: "cursor-fixture-token",
          liveModels: false,
          models: ["claude-opus-5"],
          modelReasoningEfforts: { "claude-opus-5": ["low", NEW] },
        }),
      }, {}, false);
      await ask("a/claude-opus-5", NEW);
      const entry = getRequestLogEntries().at(-1)!;
      expect(entry.requestedEffort).toBe(NEW);
      expect(entry.effectiveEffort).toBeUndefined();
      expect(entry.reasoningWireField).toBeUndefined();
      expect(entry.reasoningWireValue).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  test("credential-rotation runTurn replay keeps sealed attempt reasoning and records or clears replacement reasoning", async () => {
    const scenarios = [
      {
        secondLog: { effectiveEffort: "high", wireField: "model", wireValue: "swe-2-high" } as const,
        expectSecond: { effectiveEffort: "high", reasoningWireField: "model", reasoningWireValue: "swe-2-high" },
      },
      {
        secondLog: undefined,
        expectSecond: { effectiveEffort: undefined, reasoningWireField: undefined, reasoningWireValue: undefined },
      },
    ];
    let scenarioIndex = 0;
    let calls = 0;
    const realResolve = adapterResolve.resolveAdapter;
    const spy = spyOn(adapterResolve, "resolveAdapter").mockImplementation((p, retention, providerName) =>
      p.adapter === "qoder"
        ? {
            name: "qoder",
            reportsPhysicalSends: true,
            buildRequest: () => ({ url: "https://qoder.test", method: "POST", headers: {}, body: "" }),
            async *parseStream(): AsyncGenerator<AdapterEvent> {},
            async runTurn(_parsed, incoming, emit) {
              const attempt = ++calls;
              if (attempt === 1) {
                incoming.onReasoningLog?.({ effectiveEffort: "medium", wireField: "model", wireValue: "swe-2-medium" });
                incoming.onPhysicalSend?.({ ordinal: 1 });
                emit({ type: "error", status: 429, errorType: "rate_limit_error", apiKeyRecovery: true, message: "rate limited" });
                return;
              }
              incoming.onReasoningLog?.(scenarios[scenarioIndex]!.secondLog);
              incoming.onPhysicalSend?.({ ordinal: 1 });
              emit({ type: "text_delta", text: "OK" });
              emit({ type: "done" });
            },
          }
        : realResolve(p, retention, providerName),
    );
    try {
      await start({
        a: provider("a", {
          adapter: "qoder",
          baseUrl: "https://qoder.test",
          apiKey: "key-1",
          apiKeyPool: [{ id: "k1", key: "key-1" }, { id: "k2", key: "key-2" }],
          liveModels: false,
          models: ["swe-2"],
          modelReasoningEfforts: { "swe-2": ["low", NEW] },
        }),
        b: provider("b", {
          adapter: "qoder",
          baseUrl: "https://qoder.test",
          apiKey: "key-3",
          apiKeyPool: [{ id: "k3", key: "key-3" }, { id: "k4", key: "key-4" }],
          liveModels: false,
          models: ["swe-2"],
          modelReasoningEfforts: { "swe-2": ["low", NEW] },
        }),
      }, {}, false);
      for (const [index, routeProvider] of (["a", "b"] as const).entries()) {
        scenarioIndex = index;
        calls = 0;
        const scenario = scenarios[index]!;
        await ask(`${routeProvider}/swe-2`, NEW);
        const entry = getRequestLogEntries().at(-1)!;
        expect(entry.attempts).toHaveLength(2);
        expect(entry.attempts![0]).toMatchObject({
          status: 429,
          effectiveEffort: "medium",
          reasoningWireField: "model",
          reasoningWireValue: "swe-2-medium",
        });
        expect(entry.attempts![1]?.effectiveEffort).toBe(scenario.expectSecond.effectiveEffort);
        expect(entry.attempts![1]?.reasoningWireField).toBe(scenario.expectSecond.reasoningWireField);
        expect(entry.attempts![1]?.reasoningWireValue).toBe(scenario.expectSecond.reasoningWireValue);
        expect(entry.effectiveEffort).toBe(scenario.expectSecond.effectiveEffort);
        expect(entry.reasoningWireField).toBe(scenario.expectSecond.reasoningWireField);
        expect(entry.reasoningWireValue).toBe(scenario.expectSecond.reasoningWireValue);
      }
    } finally {
      spy.mockRestore();
    }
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
    // Without a target that lists it, the name is not known to be a level and stays as it is.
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
    // An earlier built-in list of commandcode for this model.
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
    // The mark belongs to the entry that holds the list: in any case, and not to an id without a list.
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
