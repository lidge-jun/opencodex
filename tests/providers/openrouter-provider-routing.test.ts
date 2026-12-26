import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig } from "../../src/config";
import { buildOpenAIChatPassthroughRequest, createOpenAIChatAdapter } from "../../src/adapters/openai-chat";
import * as destinationPolicy from "../../src/lib/destination-policy";
import * as providerOutbound from "../../src/lib/provider-outbound";
import {
  openRouterRoutingConfigError,
  openRouterProviderPayload,
} from "../../src/providers/openrouter-routing";
import { fastPolicyForModel } from "../../src/providers/service-tier";
import { clearKeyCooldowns, rotateProviderTransportOn429 } from "../../src/providers/key-failover";
import { parseRequest } from "../../src/responses/parser";
import { routeModel } from "../../src/router";
import { providerManagementConfigError, safeConfigDTO } from "../../src/server/auth-cors";
import { handleManagementAPI } from "../../src/server/management-api";
import {
  handleOpenRouterEndpointsRoute,
  openRouterEndpointsModelId,
  openRouterEndpointsUrl,
} from "../../src/server/management/openrouter-endpoints-route";
import type { OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { catalogConvergenceFactory } from "../helpers/catalog-convergence";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { ManagementRequest } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";

function provider(baseUrl: string, overrides: Partial<OcxProviderConfig> = {}): OcxProviderConfig {
  return { adapter: "openai-chat", baseUrl, apiKey: "test-key", ...overrides };
}

function parsed(modelId: string, stream = false): OcxParsedRequest {
  return {
    modelId,
    stream,
    context: { messages: [{ role: "user", content: "hello" }], tools: [] },
    options: {},
  };
}

function body(baseUrl: string, modelId: string, overrides: Partial<OcxProviderConfig> = {}, stream = false): Record<string, unknown> {
  const request = createOpenAIChatAdapter(provider(baseUrl, overrides)).buildRequest(parsed(modelId, stream));
  return JSON.parse(request.body as string) as Record<string, unknown>;
}

function passthroughBody(
  providerConfig: OcxProviderConfig,
  modelId: string,
  rawBody: Record<string, unknown> = {},
): Record<string, unknown> {
  const request = buildOpenAIChatPassthroughRequest(providerConfig, {
    messages: [{ role: "user", content: "hello" }],
    ...rawBody,
  }, modelId, false, fastPolicyForModel(providerConfig, modelId, undefined, "chat"));
  return JSON.parse(request.body as string) as Record<string, unknown>;
}

describe("OpenRouter prompt cache affinity", () => {
  const model = "deepseek/deepseek-v4.1-flash-1214";
  const cacheKey = "stable-codex-session";

  test.each([
    { name: "openrouter", baseUrl: "https://openrouter.ai/api/v1", setting: undefined, expected: cacheKey },
    { name: "openrouter", baseUrl: "https://openrouter.ai/api/v1", setting: false, expected: undefined },
    { name: "other-gateway", baseUrl: "https://example.test/v1", setting: undefined, expected: undefined },
  ])("forwards the caller key according to the provider policy ($name, $setting)", ({ name, baseUrl, setting, expected }) => {
    const saved = provider(baseUrl, { models: [model], promptCacheKey: setting });
    const config: OcxConfig = { port: 10100, defaultProvider: name, providers: { [name]: saved } };
    const route = routeModel(config, `${name}/${model}`);
    const adapter = createOpenAIChatAdapter(route.provider);
    for (const input of ["First turn", "Follow-up turn"]) {
      const request = parseRequest({ model, input, prompt_cache_key: cacheKey });
      const wire = JSON.parse(adapter.buildRequest(request).body as string);
      expect(wire.prompt_cache_key).toBe(expected);
    }
    const withoutKey = parseRequest({ model, input: "No cache key" });
    expect(JSON.parse(adapter.buildRequest(withoutKey).body as string)).not.toHaveProperty("prompt_cache_key");
    expect(passthroughBody(route.provider, model, { prompt_cache_key: cacheKey }).prompt_cache_key).toBe(expected);
  });
});

describe("OpenRouter configurable provider routing", () => {
  const deepSeekLock = { openRouterRouting: { only: ["deepseek"], allowFallbacks: false } };

  test("maps the default preference to OpenRouter's wire format", () => {
    expect(body("https://openrouter.ai/api/v1", "deepseek/deepseek-v4-pro", deepSeekLock).provider).toEqual({
      only: ["deepseek"], allow_fallbacks: false,
    });
  });

  test("an exact model preference replaces the provider-wide default", () => {
    const requestBody = body("https://openrouter.ai/api/v1", "anthropic/claude-sonnet-5", {
      openRouterRouting: { order: ["deepseek"], allowFallbacks: false },
      modelOpenRouterRouting: {
        "anthropic/claude-sonnet-5": { only: ["anthropic"], allowFallbacks: true },
      },
    });
    expect(requestBody.provider).toEqual({ only: ["anthropic"], allow_fallbacks: true });
  });

  test("model lookup ignores inherited object keys", () => {
    const requestBody = body("https://openrouter.ai/api/v1", "toString", {
      openRouterRouting: { only: ["anthropic"] },
      modelOpenRouterRouting: {},
    });
    expect(requestBody.provider).toEqual({ only: ["anthropic"] });
  });

  test("Codex-visible routed slugs resolve before exact model preferences are applied", () => {
    const nativeModelId = "anthropic/claude-sonnet-5";
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "openrouter",
      providers: {
        openrouter: provider("https://openrouter.ai/api/v1", {
          models: [nativeModelId],
          modelOpenRouterRouting: {
            [nativeModelId]: { only: ["anthropic"], allowFallbacks: false },
          },
        }),
      },
    };
    const route = routeModel(config, "openrouter/anthropic-claude-sonnet-5");
    expect(route.modelId).toBe(nativeModelId);
    const request = createOpenAIChatAdapter(route.provider).buildRequest(parsed(route.modelId));
    expect(JSON.parse(request.body as string).provider).toEqual({
      only: ["anthropic"], allow_fallbacks: false,
    });
  });

  test("preserves order, only, and the snake-case wire fallback flag", () => {
    expect(openRouterProviderPayload({
      order: ["anthropic", "amazon-bedrock"],
      only: ["anthropic", "amazon-bedrock", "google-vertex"],
      allowFallbacks: false,
    })).toEqual({
      order: ["anthropic", "amazon-bedrock"],
      only: ["anthropic", "amazon-bedrock", "google-vertex"],
      allow_fallbacks: false,
    });
  });

  test("accepts the canonical OpenRouter URL with a trailing slash", () => {
    expect(body("https://openrouter.ai/api/v1/", "deepseek/deepseek-chat", deepSeekLock).provider).toEqual({
      only: ["deepseek"],
      allow_fallbacks: false,
    });
  });

  test("preserves routing on streaming requests", () => {
    const requestBody = body("https://openrouter.ai/api/v1", "deepseek/deepseek-chat", deepSeekLock, true);
    expect(requestBody.provider).toEqual({ only: ["deepseek"], allow_fallbacks: false });
    expect(requestBody.stream_options).toEqual({ include_usage: true });
  });

  test("preserves exact model routing on native Chat passthrough requests", () => {
    const requestBody = passthroughBody(provider("https://openrouter.ai/api/v1", {
      openRouterRouting: { order: ["deepseek"], allowFallbacks: true },
      modelOpenRouterRouting: {
        "anthropic/claude-sonnet-5": { only: ["anthropic"], allowFallbacks: false },
      },
    }), "anthropic/claude-sonnet-5", {
      provider: { only: ["caller-controlled"] },
    });

    expect(requestBody.provider).toEqual({
      only: ["anthropic"], allow_fallbacks: false,
    });
  });

  test("preserves provider-wide routing on native Chat passthrough requests", () => {
    expect(passthroughBody(
      provider("https://openrouter.ai/api/v1", deepSeekLock),
      "deepseek/deepseek-chat",
    ).provider).toEqual({ only: ["deepseek"], allow_fallbacks: false });
  });

  test("resolves routed aliases before applying native Chat model preferences", () => {
    const nativeModelId = "anthropic/claude-sonnet-5";
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "openrouter",
      providers: {
        openrouter: provider("https://openrouter.ai/api/v1", {
          models: [nativeModelId],
          openRouterRouting: { only: ["deepseek"] },
          modelOpenRouterRouting: {
            [nativeModelId]: { only: ["anthropic"], allowFallbacks: false },
          },
        }),
      },
    };
    const route = routeModel(config, "openrouter/anthropic-claude-sonnet-5");
    expect(route.modelId).toBe(nativeModelId);
    expect(passthroughBody(route.provider, route.modelId).provider).toEqual({
      only: ["anthropic"], allow_fallbacks: false,
    });
  });

  test("does not forward a caller provider object to non-OpenRouter passthroughs", () => {
    expect(passthroughBody(
      provider("https://api.deepseek.com/v1"),
      "deepseek-chat",
      { provider: { only: ["caller-controlled"] } },
    ).provider).toBeUndefined();
  });

  test("preserves provider routing after native Chat key rotation", () => {
    const previousHome = process.env.OPENCODEX_HOME;
    const home = mkdtempSync(join(tmpdir(), "ocx-openrouter-routing-"));
    process.env.OPENCODEX_HOME = home;
    clearKeyCooldowns("openrouter");
    const openrouter = provider("https://openrouter.ai/api/v1", {
      authMode: "key",
      apiKey: "key-one",
      apiKeyPool: [{ id: "one", key: "key-one" }, { id: "two", key: "key-two" }],
      openRouterRouting: { only: ["anthropic"], allowFallbacks: false },
    });
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "openrouter",
      providers: { openrouter },
    };
    try {
      saveConfig(config);
      const rotated = rotateProviderTransportOn429(config, "openrouter", openrouter, {
        attemptedKey: "key-one",
        now: 1_000_000,
      });
      expect(rotated?.apiKey).toBe("key-two");
      expect(passthroughBody(rotated!, "anthropic/claude-sonnet-5").provider).toEqual({
        only: ["anthropic"], allow_fallbacks: false,
      });
    } finally {
      clearKeyCooldowns("openrouter");
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      removeTreeWithRetry(home);
    }
  });

  test.each([
    ["https://openrouter.ai/api/v1", "anthropic/claude-sonnet-5", {}],
    ["https://api.deepseek.com/v1", "deepseek-chat", deepSeekLock],
    ["https://other-aggregator.test/v1", "deepseek/deepseek-chat", deepSeekLock],
    ["https://openrouter.ai.example/api/v1", "deepseek/deepseek-chat", deepSeekLock],
    ["https://openrouter.ai/api/v1/proxy", "deepseek/deepseek-chat", deepSeekLock],
    ["http://openrouter.ai/api/v1", "deepseek/deepseek-chat", deepSeekLock],
    ["https://openrouter.ai:8443/api/v1", "deepseek/deepseek-chat", deepSeekLock],
    ["https://openrouter.ai/api/v1?route=custom", "deepseek/deepseek-chat", deepSeekLock],
  ] as const)("does not inject provider routing for %s / %s", (baseUrl, modelId, overrides) => {
    expect(body(baseUrl, modelId, overrides).provider).toBeUndefined();
  });
});

describe("OpenRouter provider-routing validation", () => {
  test("accepts valid defaults and exact model overrides", () => {
    expect(openRouterRoutingConfigError(provider("https://openrouter.ai/api/v1", {
      openRouterRouting: { order: ["deepseek"], allowFallbacks: false },
      modelOpenRouterRouting: {
        "anthropic/claude-sonnet-5": { only: ["anthropic"] },
      },
    }))).toBeNull();
  });

  for (const [label, overrides, message] of [
    ["an empty preference", { openRouterRouting: {} }, "must define order, only, or allowFallbacks"],
    ["an empty allowlist", { openRouterRouting: { only: [] } }, "must contain 1-64 provider slugs"],
    ["duplicate slugs", { openRouterRouting: { only: ["deepseek", "deepseek"] } }, "must not contain duplicate"],
    ["untrimmed slugs", { openRouterRouting: { order: [" deepseek"] } }, "nonblank trimmed provider slugs"],
    ["a nonboolean fallback flag", { openRouterRouting: { allowFallbacks: "no" } }, "allowFallbacks must be a boolean"],
    ["unknown fields", { openRouterRouting: { only: ["deepseek"], typo: true } }, "unknown field"],
    ["blank model ids", { modelOpenRouterRouting: { " ": { only: ["deepseek"] } } }, "keys must be nonblank trimmed model ids"],
  ] as const) {
    test(`rejects ${label}`, () => {
      const error = openRouterRoutingConfigError(provider(
        "https://openrouter.ai/api/v1",
        overrides as Partial<OcxProviderConfig>,
      ));
      expect(error).toContain(message);
    });
  }

  test("rejects routing preferences on noncanonical destinations", () => {
    expect(openRouterRoutingConfigError(provider("https://proxy.example/v1", {
      openRouterRouting: { only: ["deepseek"] },
    }))).toContain("canonical https://openrouter.ai/api/v1");
  });

  test("rejects routing preferences on an adapter that cannot emit the provider object", () => {
    expect(openRouterRoutingConfigError(provider("https://openrouter.ai/api/v1", {
      adapter: "anthropic",
      openRouterRouting: { only: ["anthropic"] },
    }))).toContain("require the openai-chat adapter");
  });

  test("management validation and safe config DTO preserve validated preferences", () => {
    const openrouter = provider("https://openrouter.ai/api/v1", {
      openRouterRouting: { order: ["deepseek"], allowFallbacks: false },
    });
    openrouter.defaultMaxOutputTokens = 32_000;
    openrouter.modelMaxOutputTokens = { "anthropic/claude-sonnet-5": 64_000 };
    expect(providerManagementConfigError("openrouter", openrouter)).toBeNull();
    expect(providerManagementConfigError("openrouter", {
      ...openrouter,
      defaultMaxOutputTokens: 0,
    })).toContain("defaultMaxOutputTokens");
    expect(providerManagementConfigError("openrouter", {
      ...openrouter,
      modelMaxOutputTokens: { "anthropic/claude-sonnet-5": 0 },
    })).toContain("modelMaxOutputTokens");
    expect(providerManagementConfigError("custom", {
      ...openrouter,
      baseUrl: "https://example.test/v1",
    })).toContain("canonical https://openrouter.ai/api/v1");
    const dto = safeConfigDTO({
      port: 10100,
      defaultProvider: "openrouter",
      providers: { openrouter },
    }) as { providers: Record<string, { openRouterRouting?: unknown; defaultMaxOutputTokens?: unknown; modelMaxOutputTokens?: unknown }> };
    expect(dto.providers.openrouter.openRouterRouting).toEqual({
      order: ["deepseek"], allowFallbacks: false,
    });
    expect(dto.providers.openrouter.defaultMaxOutputTokens).toBe(32_000);
    expect(dto.providers.openrouter.modelMaxOutputTokens).toEqual({ "anthropic/claude-sonnet-5": 64_000 });
  });
});


describe("OpenRouter routing through PATCH /api/providers", () => {
  const MODEL = "deepseek/deepseek-v4.1-flash-1017";
  let home = "";
  let previousHome: string | undefined;
  let codexHome: IsolatedCodexHome | null = null;
  let resolvedSpy: ReturnType<typeof spyOn> | null = null;

  beforeEach(() => {
    previousHome = process.env.OPENCODEX_HOME;
    home = mkdtempSync(join(tmpdir(), "ocx-openrouter-patch-"));
    process.env.OPENCODEX_HOME = home;
    codexHome = installIsolatedCodexHome("ocx-openrouter-patch-codex-");
    resolvedSpy = spyOn(destinationPolicy, "providerDestinationResolvedError").mockResolvedValue(null);
  });

  afterEach(() => {
    resolvedSpy?.mockRestore();
    codexHome?.restore();
    codexHome = null;
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    removeTreeWithRetry(home);
  });

  function seeded(row: Partial<OcxProviderConfig> = {}): OcxConfig {
    const config: OcxConfig = {
      port: 10100,
      hostname: "127.0.0.1",
      defaultProvider: "openrouter",
      providers: { openrouter: { ...provider("https://openrouter.ai/api/v1"), ...row } },
    };
    saveConfig(config);
    return config;
  }

  async function patch(config: OcxConfig, body: unknown): Promise<Response> {
    const request = new ManagementRequest("http://127.0.0.1/api/providers?name=openrouter", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const response = await handleManagementAPI(request, new URL(request.url), config, {
      createManagementConvergeCodex: catalogConvergenceFactory(),
    });
    return response!;
  }

  test("sets one model's preference and moves a legacy Responses row onto Chat in the same save", async () => {
    // The dashboard's case: a row saved with openai-responses before Chat became the preset wire.
    const config = seeded({ adapter: "openai-responses" });
    const response = await patch(config, {
      adapter: "openai-chat",
      modelOpenRouterRouting: { [MODEL]: { order: ["sail-research/fp4"], allowFallbacks: true } },
    });

    expect(response.status).toBe(200);
    const saved = loadConfig().providers.openrouter!;
    expect(saved.adapter).toBe("openai-chat");
    expect(saved.modelOpenRouterRouting).toEqual({ [MODEL]: { order: ["sail-research/fp4"], allowFallbacks: true } });
    expect(config.providers.openrouter!.modelOpenRouterRouting).toEqual(saved.modelOpenRouterRouting);
  });

  test("refuses a preference the saved wire cannot send, and persists nothing", async () => {
    const config = seeded({ adapter: "openai-responses" });
    const response = await patch(config, { modelOpenRouterRouting: { [MODEL]: { order: ["sail-research"] } } });

    expect(response.status).toBe(400);
    expect(JSON.stringify(await response.json())).toContain("require the openai-chat adapter");
    expect(loadConfig().providers.openrouter!.modelOpenRouterRouting).toBeUndefined();
  });

  test("merges model entries, removes one with null, and clears the map with null", async () => {
    const config = seeded({ modelOpenRouterRouting: { "anthropic/claude-sonnet-5": { only: ["anthropic"] } } });

    expect((await patch(config, { modelOpenRouterRouting: { [MODEL]: { order: ["deepinfra/fp8"], allowFallbacks: false } } })).status).toBe(200);
    expect(loadConfig().providers.openrouter!.modelOpenRouterRouting).toEqual({
      "anthropic/claude-sonnet-5": { only: ["anthropic"] },
      [MODEL]: { order: ["deepinfra/fp8"], allowFallbacks: false },
    });

    expect((await patch(config, { modelOpenRouterRouting: { "anthropic/claude-sonnet-5": null } })).status).toBe(200);
    expect(loadConfig().providers.openrouter!.modelOpenRouterRouting).toEqual({
      [MODEL]: { order: ["deepinfra/fp8"], allowFallbacks: false },
    });

    expect((await patch(config, { modelOpenRouterRouting: null })).status).toBe(200);
    expect(loadConfig().providers.openrouter!.modelOpenRouterRouting).toBeUndefined();
  });

  test("sets and clears the provider-wide default", async () => {
    const config = seeded();
    expect((await patch(config, { openRouterRouting: { only: ["deepseek"] } })).status).toBe(200);
    expect(loadConfig().providers.openrouter!.openRouterRouting).toEqual({ only: ["deepseek"] });
    expect((await patch(config, { openRouterRouting: null })).status).toBe(200);
    expect(loadConfig().providers.openrouter!.openRouterRouting).toBeUndefined();
  });

  async function post(config: OcxConfig, row: Partial<OcxProviderConfig>): Promise<Response> {
    const request = new ManagementRequest("http://127.0.0.1/api/providers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "openrouter", provider: row }),
    });
    const response = await handleManagementAPI(request, new URL(request.url), config, {
      createManagementConvergeCodex: catalogConvergenceFactory(),
    });
    return response!;
  }

  test("a same-destination POST that omits the rules keeps them, and a move drops them", async () => {
    const rules = {
      openRouterRouting: { only: ["deepseek"] },
      modelOpenRouterRouting: { [MODEL]: { order: ["sail-research/fp4"], allowFallbacks: true } },
    };
    const config = seeded(rules);
    // The dashboard's provider form replaces the row through POST and cannot send either field.
    const edit = await post(config, provider("https://openrouter.ai/api/v1", { apiKey: "sk-or-rotated" }));
    expect(edit.status).toBe(200);
    expect(loadConfig().providers.openrouter).toMatchObject({ apiKey: "sk-or-rotated", ...rules });

    // On another destination the rules would name providers of an upstream the row no longer uses.
    const moved = await post(config, provider("https://relay.example/v1"));
    expect(moved.status).toBe(200);
    const saved = loadConfig().providers.openrouter!;
    expect(saved.baseUrl).toBe("https://relay.example/v1");
    expect(saved.openRouterRouting).toBeUndefined();
    expect(saved.modelOpenRouterRouting).toBeUndefined();
  });

  for (const [label, body] of [
    ["an empty order", { modelOpenRouterRouting: { [MODEL]: { order: [] } } }],
    ["an unknown field", { modelOpenRouterRouting: { [MODEL]: { order: ["deepseek"], sort: "price" } } }],
    ["a blank model id", { modelOpenRouterRouting: { " ": { order: ["deepseek"] } } }],
    ["a non-object map", { modelOpenRouterRouting: ["deepseek"] }],
    ["a non-boolean fallback flag", { openRouterRouting: { allowFallbacks: "yes" } }],
  ] as const) {
    test(`rejects ${label} without saving`, async () => {
      const config = seeded();
      const before = structuredClone(loadConfig().providers.openrouter);
      const response = await patch(config, body);
      expect(response.status).toBe(400);
      expect(loadConfig().providers.openrouter).toEqual(before);
    });
  }
});

describe("GET /api/providers/openrouter-endpoints", () => {
  const MODEL = "deepseek/deepseek-v4.1-flash-1017";
  const PAYLOAD = {
    data: {
      id: MODEL,
      endpoints: [
        {
          provider_name: "Sail Research",
          tag: "sail-research/fp4",
          quantization: "fp4",
          context_length: 1_048_576,
          max_completion_tokens: 384_000,
          pricing: { prompt: "0.00000004", completion: "0.0000001", input_cache_read: "0.000000007" },
          supported_parameters: ["reasoning", "tools", "tool_choice"],
          uptime_last_30m: 100,
        },
        {
          provider_name: "Pareto Inference",
          tag: "pareto-inference/fp8",
          quantization: "unknown",
          pricing: { prompt: "0.000000075", completion: "0.0000003", overrides: [{ utc_start: 100, prompt: "0.00000015" }] },
          supported_parameters: ["max_tokens"],
        },
        { provider_name: "Duplicate", tag: "sail-research/fp4" },
        "not an endpoint",
      ],
    },
  };

  function config(baseUrl = "https://openrouter.ai/api/v1"): OcxConfig {
    return { port: 10100, defaultProvider: "openrouter", providers: { openrouter: provider(baseUrl, { apiKey: "sk-or-secret" }) } };
  }

  function request(query: string): Request {
    return new Request(`http://127.0.0.1/api/providers/openrouter-endpoints?${query}`);
  }

  type Call = { url: string; headers: Headers };
  function fakeGet(calls: Call[], response: () => Response): typeof providerOutbound.providerOutboundGet {
    return (async (_name, _provider, url, init) => {
      calls.push({ url, headers: new Headers(init?.headers) });
      return response();
    }) as typeof providerOutbound.providerOutboundGet;
  }

  test("summarizes each endpoint in USD per million tokens without sending a credential", async () => {
    const calls: Call[] = [];
    const req = request(`name=openrouter&model=${encodeURIComponent(MODEL)}`);
    const response = await handleOpenRouterEndpointsRoute(
      { req, url: new URL(req.url), config: config() },
      { outboundGet: fakeGet(calls, () => Response.json(PAYLOAD)) },
    );

    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://openrouter.ai/api/v1/models/deepseek/deepseek-v4.1-flash-1017/endpoints");
    expect(calls[0]!.headers.has("authorization")).toBe(false);
    const body = await response.json() as { model: string; endpoints: unknown[] };
    expect(body.model).toBe(MODEL);
    expect(body.endpoints).toEqual([
      {
        tag: "sail-research/fp4",
        providerName: "Sail Research",
        quantization: "fp4",
        contextLength: 1_048_576,
        maxCompletionTokens: 384_000,
        inputPerMillion: 0.04,
        cacheReadPerMillion: 0.007,
        outputPerMillion: 0.1,
        variablePricing: false,
        uptimeLast30m: 100,
        supportsTools: true,
        supportsReasoning: true,
      },
      {
        tag: "pareto-inference/fp8",
        providerName: "Pareto Inference",
        inputPerMillion: 0.075,
        outputPerMillion: 0.3,
        variablePricing: true,
        supportsTools: false,
        supportsReasoning: false,
      },
    ]);
  });

  test("is reachable through the management dispatcher", async () => {
    const calls: Call[] = [];
    const spy = spyOn(providerOutbound, "providerOutboundGet").mockImplementation(fakeGet(calls, () => Response.json(PAYLOAD)));
    try {
      const req = new ManagementRequest(`http://127.0.0.1/api/providers/openrouter-endpoints?name=openrouter&model=${encodeURIComponent(MODEL)}`);
      const response = await handleManagementAPI(req, new URL(req.url), config(), {});
      expect(response?.status).toBe(200);
      expect(calls).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  test("encodes each model id segment and refuses ids that could leave the models path", () => {
    expect(openRouterEndpointsUrl("~deepseek/deepseek-flash-latest")).toBe(
      "https://openrouter.ai/api/v1/models/~deepseek/deepseek-flash-latest/endpoints",
    );
    expect(openRouterEndpointsUrl("openai/gpt-5.6:batch")).toBe(
      "https://openrouter.ai/api/v1/models/openai/gpt-5.6%3Abatch/endpoints",
    );
    for (const bad of ["", "   ", "../keys", "deepseek/../../keys", "a b", "deepseek?x=1", "deepseek#x", "deepseek//x", "x".repeat(257)]) {
      expect(openRouterEndpointsModelId(bad)).toBeNull();
    }
  });

  for (const [label, query, baseUrl, status, code] of [
    ["an unknown provider", "name=missing&model=deepseek%2Fx", undefined, 404, undefined],
    ["a non-OpenRouter destination", "name=openrouter&model=deepseek%2Fx", "https://example.test/v1", 400, "not_openrouter"],
    ["a path-escaping model id", "name=openrouter&model=..%2Fkeys", undefined, 400, "invalid_model"],
  ] as const) {
    test(`refuses ${label} before any upstream request`, async () => {
      const calls: Call[] = [];
      const req = request(query);
      const response = await handleOpenRouterEndpointsRoute(
        { req, url: new URL(req.url), config: config(baseUrl) },
        { outboundGet: fakeGet(calls, () => Response.json(PAYLOAD)) },
      );
      expect(response.status).toBe(status);
      if (code) expect(await response.json()).toMatchObject({ code });
      expect(calls).toHaveLength(0);
    });
  }

  for (const [label, upstream, status, code] of [
    ["an unknown model", () => new Response("not found", { status: 404 }), 404, "model_not_found"],
    ["an upstream error", () => new Response("busy", { status: 503 }), 502, "http_status"],
    ["a redirect", () => new Response(null, { status: 302, headers: { location: "https://evil.example/" } }), 502, "redirect"],
    ["an unreadable body", () => new Response("{not json", { status: 200 }), 502, "invalid_response"],
    ["a body without endpoints", () => Response.json({ data: { id: MODEL } }), 502, "invalid_response"],
  ] as const) {
    test(`maps ${label} to a fixed error`, async () => {
      const req = request(`name=openrouter&model=${encodeURIComponent(MODEL)}`);
      const response = await handleOpenRouterEndpointsRoute(
        { req, url: new URL(req.url), config: config() },
        { outboundGet: fakeGet([], upstream) },
      );
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ code });
    });
  }

  test("reports a timeout when OpenRouter does not answer", async () => {
    const req = request(`name=openrouter&model=${encodeURIComponent(MODEL)}`);
    const hanging = (async (_name, _provider, _url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    })) as typeof providerOutbound.providerOutboundGet;
    const response = await handleOpenRouterEndpointsRoute(
      { req, url: new URL(req.url), config: config() },
      { outboundGet: hanging, timeoutMs: 20 },
    );
    expect(response.status).toBe(504);
    expect(await response.json()).toMatchObject({ code: "timeout" });
  });

  test("the deadline also bounds a lookup that never sees the signal, and a late answer is cancelled", async () => {
    const req = request(`name=openrouter&model=${encodeURIComponent(MODEL)}`);
    let cancelled = false;
    const late = new Response(new ReadableStream({ cancel() { cancelled = true; } }));
    // The outbound helper resolves DNS before it passes the signal to fetch; a stalled lookup ignores it.
    const stalled = (async () => {
      await new Promise(resolve => setTimeout(resolve, 400));
      return late;
    }) as typeof providerOutbound.providerOutboundGet;
    const started = performance.now();
    const response = await handleOpenRouterEndpointsRoute(
      { req, url: new URL(req.url), config: config() },
      { outboundGet: stalled, timeoutMs: 20 },
    );
    expect(response.status).toBe(504);
    expect(performance.now() - started).toBeLessThan(300);
    await new Promise(resolve => setTimeout(resolve, 450));
    expect(cancelled).toBe(true);
  });

  test("a body that stalls after prompt headers is reported as a timeout", async () => {
    const req = request(`name=openrouter&model=${encodeURIComponent(MODEL)}`);
    const stalled = () => new Response(new ReadableStream({ start() {} }), { headers: { "content-type": "application/json" } });
    const response = await handleOpenRouterEndpointsRoute(
      { req, url: new URL(req.url), config: config() },
      { outboundGet: fakeGet([], stalled), bodyInactivityTimeoutMs: 20 },
    );
    expect(response.status).toBe(504);
    expect(await response.json()).toMatchObject({ code: "timeout" });
  });
});

