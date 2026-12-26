import { afterEach, describe, expect, test } from "bun:test";
import { gatherRoutedModels } from "../../src/codex/catalog";
import { clearModelCache } from "../../src/codex/model-cache";
import { buildModelsRequest } from "../../src/oauth";
import { KEY_LOGIN_PROVIDERS, validateApiKey } from "../../src/oauth/key-providers";
import { deriveInitProviders, deriveProviderPresets, providerConfigSeed } from "../../src/providers/derive";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import { routeModel } from "../../src/router";
import { resolveWireProtocolOverride } from "../../src/server/adapter-resolve";
import { handleEmbeddingsRoute } from "../../src/server/embeddings";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { withStubbedProviderFetch } from "../helpers/catalog-provider-fetch";

const originalFetch = globalThis.fetch;
const baseUrl = "https://api.hopscotchlabs.ai/v1";
// Hopscotch pins model ids as provider/model. Each seeded model answered a Chat Completions
// request through this preset on 2026-12-21.
const MODELS = [
  "z-ai/glm-5.3", "google-aistudio/gemini-4-neon", "anthropic/claude-sonnet-5-5",
] as const;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearModelCache("hopscotch");
});

function entry() {
  const row = PROVIDER_REGISTRY.find(candidate => candidate.id === "hopscotch");
  if (!row) throw new Error("missing hopscotch preset");
  return row;
}

function config(overrides: Partial<OcxProviderConfig> = {}): OcxConfig {
  return withStubbedProviderFetch({
    port: 10100,
    defaultProvider: "hopscotch",
    providers: { hopscotch: { ...providerConfigSeed(entry()), apiKey: "test-key", ...overrides } },
  });
}

describe("Hopscotch provider", () => {
  test("is offered by ocx provider add, ocx init and the dashboard picker", () => {
    expect(deriveInitProviders().find(row => row.id === "hopscotch")).toMatchObject({
      label: "Hopscotch", kind: "key", adapter: "openai-chat", baseUrl,
    });
    const preset = deriveProviderPresets().find(row => row.id === "hopscotch");
    expect(preset).toMatchObject({ auth: "key", dashboardUrl: "https://platform.hopscotchlabs.ai/keys" });
    expect(preset?.sponsor).toBeUndefined();
    expect(KEY_LOGIN_PROVIDERS.hopscotch?.defaultModel).toBe("z-ai/glm-5.3");
  });

  test("seeds pinned chat models with live discovery on and the GLM-5.3 effort ladder", () => {
    const seeded = config().providers.hopscotch!;
    expect(seeded).toMatchObject({ adapter: "openai-chat", baseUrl, defaultModel: "z-ai/glm-5.3", liveModels: true });
    expect(entry().models).toEqual([...MODELS]);
    expect(seeded.modelReasoningEfforts?.["z-ai/glm-5.3"]).toEqual(["low", "high", "max"]);
    expect(seeded.noTemperatureModels).toEqual(["anthropic/claude-sonnet-5-5"]);
  });

  test.each(MODELS)("%s routes over Chat with its pinned upstream id unchanged", model => {
    const route = routeModel(config(), `hopscotch/${model}`);
    expect(route.modelId).toBe(model);
    expect(route.provider).toMatchObject({ adapter: "openai-chat", baseUrl });
    for (const inbound of ["responses", "chat", "anthropic"] as const) {
      expect(resolveWireProtocolOverride("hopscotch", model, config().providers.hopscotch!, inbound).adapter)
        .toBe("openai-chat");
    }
  });

  test("keeps a same-named custom destination instead of retargeting it", () => {
    const custom = config({ baseUrl: "https://relay.example.test/v1" });
    expect(routeModel(custom, "hopscotch/custom-model").provider.baseUrl).toBe("https://relay.example.test/v1");
  });

  test("lists only chat models from the authenticated live catalog", async () => {
    let requests = 0;
    globalThis.fetch = (async (input, init) => {
      requests++;
      expect(String(input)).toBe("https://api.hopscotchlabs.ai/v1/models");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
      expect(init?.body ?? undefined).toBeUndefined();
      const row = (id: string, families: string[]) => ({
        id, object: "model", created: 1796083200, owned_by: "Unknown", uniblock: { endpoint_families: families },
      });
      return Response.json({ object: "list", data: [
        row("z-ai/glm-5.3", ["chat_completions"]),
        row("anthropic/claude-sonnet-5-5", ["chat_completions", "messages"]),
        row("cohere/embed-english-v3.0", ["embeddings"]),
        row("deepinfra/bge-m3", ["embeddings"]),
        row("google-aistudio/imagen-5", ["image_generations"]),
        row("openai-audio/tts-2", ["audio_speech"]),
      ] });
    }) as typeof fetch;
    const models = (await gatherRoutedModels(config())).filter(row => row.provider === "hopscotch");
    expect(requests).toBe(1);
    expect(models.map(row => row.id).sort()).toEqual(["anthropic/claude-sonnet-5-5", "z-ai/glm-5.3"]);
  });

  test("validates a key against the key-gated model list and separates rejection from an outage", async () => {
    expect(buildModelsRequest(config().providers.hopscotch!, "test-key", "hopscotch").url)
      .toBe("https://api.hopscotchlabs.ai/v1/models");
    for (const [status, expected] of [[200, true], [401, false], [503, "unknown"]] as const) {
      globalThis.fetch = (async (input, init) => {
        expect(String(input)).toBe("https://api.hopscotchlabs.ai/v1/models");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-key");
        return new Response(status === 200 ? JSON.stringify({ object: "list", data: [] }) : null, { status });
      }) as typeof fetch;
      expect(await validateApiKey("hopscotch", KEY_LOGIN_PROVIDERS.hopscotch!, "test-key")).toBe(expected);
    }
  });

  test("serves embedding ids declared in embeddingModels at POST /v1/embeddings", async () => {
    const sent: Array<{ url: string; authorization: string | null; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input, init) => {
      sent.push({
        url: String(input instanceof Request ? input.url : input),
        authorization: new Headers(init?.headers).get("authorization"),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return Response.json({
        object: "list",
        data: [{ object: "embedding", index: 0, embedding: [0.25, 0.5] }],
        model: "cohere/embed-english-v3.0",
        usage: { prompt_tokens: 2, total_tokens: 2 },
      });
    }) as typeof fetch;
    const declared = config({ embeddingModels: ["cohere/embed-english-v3.0"] });
    const embed = (model: string) => handleEmbeddingsRoute({
      req: new Request("http://127.0.0.1/v1/embeddings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, input: "hello" }),
      }),
      config: declared,
      policy: declared,
      requestServer: undefined,
      drainingResponse: () => new Response("draining", { status: 503 }),
      runAdmittedHttpTurn: async (_req, _policy, work) => work({} as never),
      requestMetricsLogContext: {},
    });

    const ok = await embed("hopscotch/cohere/embed-english-v3.0");
    expect(ok.status).toBe(200);
    // Read the body so the shared embedding buffer reservation is released for later files.
    expect(await ok.json()).toMatchObject({ data: [{ embedding: [0.25, 0.5] }] });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      url: "https://api.hopscotchlabs.ai/v1/embeddings",
      authorization: "Bearer test-key",
      body: { model: "cohere/embed-english-v3.0", input: "hello" },
    });

    expect((await embed("hopscotch/deepinfra/bge-m3")).status).toBe(404);
    expect(sent).toHaveLength(1);
  });
});
