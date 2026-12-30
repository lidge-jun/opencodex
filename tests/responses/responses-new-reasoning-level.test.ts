import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { catalogHintsFromModelsApiItem } from "../../src/codex/catalog/model-hints";
import { applyCatalogModelMetadata, clampCatalogModelsToCodexSupport, clampCatalogModelsToObservedCodexSupport } from "../../src/codex/catalog/effort";
import { clearModelCache } from "../../src/codex/model-cache";
import { getConfigPath, loadConfig, saveConfig } from "../../src/config";
import { keepReasoningLevels, mapReasoningEffort } from "../../src/reasoning-effort";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import { startServer } from "../../src/server";
import { clearRequestLogsForTests, getRequestLogEntries, recordAdapterReasoning, recordAttemptRequestedEffort } from "../../src/server/request-log";
import { fetchAllModels } from "../../src/server/management/model-discovery";
import { resolveAdapter } from "../../src/server/adapter-resolve";
import { effectiveModelReasoningEfforts } from "../../src/server/management/model-rows";
import { newReasoningLevelVerdict } from "../../src/server/new-reasoning-level";
import { concreteComboRequestBody } from "../../src/combos/request";
import { replyLabel, replyLabelLocales } from "../../src/combos/reply-label";
import { strip } from "../../src/server/responses/reply-label-history";
import { parseReasoningArgs } from "../../src/cli/models-custom-input";
import type { OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import shippedReasoningLists from "../../src/providers/data/shipped-reasoning-lists.json";
import { addCurrentLists, addCurrentSets, reasoningSet, type ShippedSets } from "../../scripts/shipped-reasoning-lists";
import shippedReasoningSets from "../../src/providers/data/shipped-reasoning-sets.json";
import { removeTreeWithRetry } from "../helpers/remove-tree";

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
  });
});
