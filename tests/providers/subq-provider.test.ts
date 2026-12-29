import { afterEach, describe, expect, test } from "bun:test";
import { createOpenAIChatAdapter } from "../../src/adapters/openai-chat";
import { createResponsesPassthroughAdapter } from "../../src/adapters/openai-responses";
import { buildCatalogEntries, gatherRoutedModels } from "../../src/codex/catalog";
import { clearModelCache } from "../../src/codex/model-cache";
import { buildModelsRequest } from "../../src/oauth";
import { KEY_LOGIN_PROVIDERS, validateApiKey } from "../../src/oauth/key-providers";
import { deriveInitProviders, deriveProviderPresets, enrichProviderFromRegistry, providerConfigSeed } from "../../src/providers/derive";
import { providerModelDiscoverySpecError, extractProviderModelItems, resolveProviderModelDiscovery } from "../../src/providers/model-discovery";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import { mapReasoningEffort } from "../../src/reasoning-effort";
import { parseRequest } from "../../src/responses/parser";
import { routeModel } from "../../src/router";
import type { OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { withStubbedProviderFetch } from "../helpers/catalog-provider-fetch";
import { withTestTranslatorBudget } from "../helpers/translator-budget";

const baseUrl = "https://api.subq.ai/v1";
const SAVANT = "subq-savant-1.4";
const SAVANT_LATEST = "subq-savant-latest";
const SNAPSHOT_SAVANT = ["subq-savant-1.4", "subq-savant-latest"] as const;
const EFFORT_MAP = { none: "low", minimal: "low", medium: "high", xhigh: "max" } as const;
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearModelCache("subq");
});

function entry() {
  const row = PROVIDER_REGISTRY.find(candidate => candidate.id === "subq");
  if (!row) throw new Error("missing SubQ preset");
  return row;
}

function config(overrides: Partial<OcxProviderConfig> = {}): OcxConfig {
  return withStubbedProviderFetch({
    port: 10100,
    defaultProvider: "subq",
    providers: { subq: { ...providerConfigSeed(entry()), apiKey: "subq-test-key", ...overrides } },
  });
}

describe("SubQ provider preset", () => {
  test("is offered by ocx provider add, ocx init and the dashboard picker", () => {
    expect(deriveInitProviders().find(row => row.id === "subq")).toMatchObject({
      label: "SubQ (Subquadratic)", kind: "key", adapter: "openai-responses", baseUrl,
    });
    expect(deriveProviderPresets().find(row => row.id === "subq")).toMatchObject({
      auth: "key",
      dashboardUrl: "https://console.subq.ai/api-keys",
      defaultModel: SAVANT,
    });
    expect(KEY_LOGIN_PROVIDERS.subq).toMatchObject({
      baseUrl,
      adapter: "openai-responses",
      defaultModel: SAVANT,
      liveModels: true,
    });
  });

  test("publishes the documented Savant context, modalities, reasoning and fixed temperature", () => {
    expect(entry()).toMatchObject({
      id: "subq",
      adapter: "openai-responses",
      baseUrl,
      authKind: "key",
      liveModels: true,
      preserveCustomDestination: true,
      defaultModel: SAVANT,
      models: [...SNAPSHOT_SAVANT],
      noTemperatureModels: [...SNAPSHOT_SAVANT],
      promptCacheKey: true,
      supportsVerbosity: false,
    });
    expect(entry().noTopPModels).toBeUndefined();
    expect(entry().noPenaltyModels).toBeUndefined();
    for (const id of SNAPSHOT_SAVANT) {
      expect(entry().modelContextWindows?.[id]).toBe(4_000_000);
      expect(entry().modelInputModalities?.[id]).toEqual(["text", "image"]);
      expect(entry().modelReasoningEfforts?.[id]).toEqual(["low", "high", "max"]);
      expect(entry().modelDefaultReasoningEfforts?.[id]).toBe("high");
      expect(entry().modelReasoningEffortMap?.[id]).toEqual(EFFORT_MAP);
      expect(entry().modelSupportsReasoningSummaries?.[id]).toBe(false);
      expect(entry().modelSupportsVerbosity?.[id]).toBe(false);
    }
  });

  test("seeds the Savant metadata without persisting registry-only discovery or destination trust", () => {
    const seed = providerConfigSeed(entry());
    expect(seed).toMatchObject({
      adapter: "openai-responses",
      baseUrl,
      authMode: "key",
      defaultModel: SAVANT,
      models: [...SNAPSHOT_SAVANT],
      noTemperatureModels: [...SNAPSHOT_SAVANT],
      promptCacheKey: true,
    });
    expect(seed.modelContextWindows).toEqual({ [SAVANT]: 4_000_000, [SAVANT_LATEST]: 4_000_000 });
    expect(seed.modelReasoningEfforts).toEqual({
      [SAVANT]: ["low", "high", "max"],
      [SAVANT_LATEST]: ["low", "high", "max"],
    });
    expect(seed.modelReasoningEffortMap).toEqual({ [SAVANT]: EFFORT_MAP, [SAVANT_LATEST]: EFFORT_MAP });
    expect(seed).not.toHaveProperty("modelDiscovery");
    expect(seed).not.toHaveProperty("preserveCustomDestination");

    const enriched = providerConfigSeed(entry());
    enrichProviderFromRegistry("subq", enriched);
    expect(enriched.supportsVerbosity).toBe(false);
    expect(enriched.modelSupportsReasoningSummaries).toEqual({
      [SAVANT]: false,
      [SAVANT_LATEST]: false,
    });
  });

  test("live discovery hides decision-only Snap rows and keeps Savant chat rows", async () => {
    const discovery = resolveProviderModelDiscovery("subq", config().providers.subq!);
    expect(providerModelDiscoverySpecError(entry().modelDiscovery!)).toBeNull();
    expect(buildModelsRequest(config().providers.subq!, "subq-test-key", "subq").url).toBe(`${baseUrl}/models`);
    const result = extractProviderModelItems({
      object: "list",
      data: [
        { id: SAVANT, name: "SubQ Savant 1.4", object: "model", created: 0, owned_by: "subquadratic" },
        { id: "subq-snap-1.3", name: "SubQ Snap 1.3", object: "model", created: 0, owned_by: "subquadratic" },
        { id: "SUBQ-SNAP-LATEST", name: "SubQ Snap", object: "model", created: 0, owned_by: "subquadratic" },
      ],
    }, discovery);
    if (!result.ok) throw new Error(result.reason);
    expect(result.items.map(row => row.id)).toEqual([SAVANT]);

    const catalog = {
      object: "list",
      data: [
        { id: SAVANT, name: "SubQ Savant 1.4", object: "model", created: 0, owned_by: "subquadratic" },
        { id: "subq-snap-1.3", name: "SubQ Snap 1.3", object: "model", created: 0, owned_by: "subquadratic" },
      ],
    };
    globalThis.fetch = (async input => {
      expect(String(input)).toBe(`${baseUrl}/models`);
      return Response.json(catalog);
    }) as typeof fetch;
    const models = (await gatherRoutedModels(config())).filter(row => row.provider === "subq");
    expect(models.map(row => row.id)).toEqual([SAVANT]);
    expect(models[0]).toMatchObject({
      contextWindow: 4_000_000,
      inputModalities: ["text", "image"],
      reasoningEfforts: ["low", "high", "max"],
      defaultReasoningEffort: "high",
      supportsReasoning: true,
      supportsReasoningEffort: true,
      supportsVerbosity: false,
    });
    const row = buildCatalogEntries(null, [], models).find(candidate => candidate.slug === `subq/${SAVANT}`);
    expect(row).toMatchObject({
      context_window: 4_000_000,
      max_context_window: 4_000_000,
      input_modalities: ["text", "image"],
      default_reasoning_level: "high",
      support_verbosity: false,
      supports_reasoning_summaries: false,
    });
    // Codex synthesizes its client-facing ultra rung on routed ladders; it folds to max at the boundary.
    expect((row?.supported_reasoning_levels ?? []).map(level => level.effort)).toEqual(["low", "high", "max", "ultra", "persistent"]);
  });

  test("routes both Savant ids and keeps same-named custom destinations", () => {
    for (const model of SNAPSHOT_SAVANT) {
      const route = routeModel(config(), `subq/${model}`);
      expect(route.modelId).toBe(model);
      expect(route.provider).toMatchObject({ adapter: "openai-responses", baseUrl });
      expect(route.staticPolicy.model.contextWindow).toBe(4_000_000);
      expect(route.staticPolicy.model.reasoningEfforts).toEqual(["low", "high", "max"]);
      expect(route.staticPolicy.model.defaultReasoningEffort).toBe("high");
    }
    const custom = routeModel(config({ baseUrl: "https://relay.example.test/v1" }), "subq/custom-model");
    expect(custom.provider.baseUrl).toBe("https://relay.example.test/v1");
  });

  test("maps reasoning efforts and never sends none on the Responses wire", () => {
    const provider = config().providers.subq!;
    const adapter = withTestTranslatorBudget(createResponsesPassthroughAdapter(provider));
    for (const [requested, expected] of [
      ["none", "low"], ["minimal", "low"], ["low", "low"], ["medium", "high"],
      ["high", "high"], ["xhigh", "max"], ["max", "max"], ["ultra", "max"],
    ] as const) {
      const raw = { model: SAVANT, input: "ping", stream: false, reasoning: { effort: requested } };
      const request = adapter.buildRequest(parseRequest(raw), { headers: new Headers() });
      expect(request.url).toBe(`${baseUrl}/responses`);
      expect(new Headers(request.headers).get("authorization")).toBe("Bearer subq-test-key");
      const body = JSON.parse(String(request.body)) as { reasoning?: { effort?: string }; model?: string };
      expect(body.model).toBe(SAVANT);
      expect(body.reasoning?.effort).toBe(expected);
    }
    for (const id of SNAPSHOT_SAVANT) {
      expect(mapReasoningEffort(provider, id, "none")).toBe("low");
      expect(mapReasoningEffort(provider, id, "minimal")).toBe("low");
      expect(mapReasoningEffort(provider, id, "medium")).toBe("high");
      expect(mapReasoningEffort(provider, id, "xhigh")).toBe("max");
    }
  });

  test("Chat fallback drops the fixed temperature while preserving documented top_p and mappings", () => {
    const provider: OcxProviderConfig = {
      ...providerConfigSeed(entry()),
      adapter: "openai-chat",
      apiKey: "subq-test-key",
    };
    const build = (reasoning: string): Record<string, unknown> => {
      const parsed: OcxParsedRequest = {
        modelId: SAVANT,
        context: { messages: [{ role: "user", content: "ping", timestamp: 0 }] },
        stream: false,
        options: { temperature: 0.5, topP: 0.9, reasoning },
      };
      return JSON.parse(createOpenAIChatAdapter(provider).buildRequest(parsed).body as string);
    };
    const body = build("none");
    expect(body).not.toHaveProperty("temperature");
    expect(body.top_p).toBe(0.9);
    expect(body.reasoning_effort).toBe("low");
    expect(build("minimal").reasoning_effort).toBe("low");
    expect(build("medium").reasoning_effort).toBe("high");
    expect(build("xhigh").reasoning_effort).toBe("max");
  });

  test("validates keys against the authenticated /models endpoint", async () => {
    expect(buildModelsRequest(config().providers.subq!, "subq-test-key", "subq")).toEqual({
      url: `${baseUrl}/models`,
      headers: { Authorization: "Bearer subq-test-key" },
    });
    for (const [status, expected] of [[200, true], [401, false], [503, "unknown"]] as const) {
      globalThis.fetch = (async (input, init) => {
        expect(String(input)).toBe(`${baseUrl}/models`);
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer subq-validation-key");
        expect(init?.redirect).toBe("error");
        return new Response(null, { status });
      }) as typeof fetch;
      expect(await validateApiKey("subq", KEY_LOGIN_PROVIDERS.subq!, "subq-validation-key")).toBe(expected);
    }
  });
});
