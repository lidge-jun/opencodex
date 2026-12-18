import { afterEach, describe, expect, test } from "bun:test";
import { createOpenAIChatAdapter } from "../../src/adapters/openai-chat";
import { gatherRoutedModels } from "../../src/codex/catalog";
import { clearModelCache } from "../../src/codex/model-cache";
import { KEY_LOGIN_PROVIDERS, validateApiKey } from "../../src/oauth/key-providers";
import { deriveInitProviders, deriveProviderPresets, providerConfigSeed } from "../../src/providers/derive";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import { routeModel } from "../../src/router";
import { resolveWireProtocolOverride } from "../../src/server/adapter-resolve";
import type { OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { isModelVisionSidecarConsumer } from "../../src/vision/eligibility";
import { withStubbedProviderFetch } from "../helpers/catalog-provider-fetch";

const originalFetch = globalThis.fetch;
const baseUrl = "https://api.nodecode.ai/v1";
const MODELS = ["nodecode-cyber-v1"] as const;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearModelCache("nodecode");
});

function entry() {
  const row = PROVIDER_REGISTRY.find(candidate => candidate.id === "nodecode");
  if (!row) throw new Error("missing Nodecode preset");
  return row;
}

function config(overrides: Partial<OcxProviderConfig> = {}): OcxConfig {
  return withStubbedProviderFetch({
    port: 10100,
    defaultProvider: "nodecode",
    providers: { nodecode: { ...providerConfigSeed(entry()), apiKey: "sk-nc-test-key", ...overrides } },
  });
}

describe("Nodecode provider", () => {
  test("is offered by ocx provider add, ocx init and the dashboard picker without sponsor status", () => {
    expect(deriveInitProviders().find(row => row.id === "nodecode")).toMatchObject({
      label: "Nodecode",
      kind: "key",
      adapter: "openai-chat",
      baseUrl,
    });
    const preset = deriveProviderPresets().find(row => row.id === "nodecode");
    expect(preset).toMatchObject({ auth: "key", dashboardUrl: "https://nodecode.ai/account/keys" });
    expect(preset?.sponsor).toBeUndefined();
    expect(KEY_LOGIN_PROVIDERS.nodecode?.defaultModel).toBe("nodecode-cyber-v1");
    expect(KEY_LOGIN_PROVIDERS.nodecode?.apiKeyValidation).toBeUndefined();
  });

  test("seeds nodecode-cyber-v1 with 1M context, 128k output, and text+image modalities", () => {
    const seeded = config().providers.nodecode!;
    expect(seeded).toMatchObject({
      adapter: "openai-chat",
      baseUrl,
      defaultModel: "nodecode-cyber-v1",
      liveModels: false,
    });
    expect(entry().models).toEqual([...MODELS]);
    expect(seeded.modelContextWindows).toEqual({ "nodecode-cyber-v1": 1_048_576 });
    expect(seeded.modelMaxOutputTokens).toEqual({ "nodecode-cyber-v1": 131_072 });
    expect(seeded.modelInputModalities).toEqual({ "nodecode-cyber-v1": ["text", "image"] });
    expect(isModelVisionSidecarConsumer(seeded, "nodecode-cyber-v1")).toBe(false);
  });

  test("routes nodecode-cyber-v1 over Chat with its upstream id unchanged across all inbounds", () => {
    const route = routeModel(config(), "nodecode/nodecode-cyber-v1");
    expect(route.modelId).toBe("nodecode-cyber-v1");
    expect(route.provider).toMatchObject({ adapter: "openai-chat", baseUrl });
    for (const inbound of ["responses", "chat", "anthropic"] as const) {
      expect(
        resolveWireProtocolOverride("nodecode", "nodecode-cyber-v1", config().providers.nodecode!, inbound).adapter,
      ).toBe("openai-chat");
    }
  });

  test("forwards reasoning_effort across none, minimal, low, medium, high, xhigh and max", () => {
    const provider = config().providers.nodecode!;
    const effort = (reasoning: string | undefined): unknown => {
      const parsed: OcxParsedRequest = {
        modelId: "nodecode-cyber-v1",
        context: { messages: [{ role: "user", content: "hi", timestamp: 0 }] },
        stream: false,
        options: reasoning === undefined ? {} : { reasoning },
      };
      return JSON.parse(createOpenAIChatAdapter(provider).buildRequest(parsed).body as string).reasoning_effort;
    };
    expect(effort("none")).toBe("none");
    expect(effort("minimal")).toBe("minimal");
    expect(effort("low")).toBe("low");
    expect(effort("medium")).toBe("medium");
    expect(effort("high")).toBe("high");
    expect(effort("xhigh")).toBe("xhigh");
    expect(effort("max")).toBe("max");
    expect(effort("ultra")).toBe("max");
    expect(effort(undefined)).toBeUndefined();
  });

  test("keeps a same-named custom destination instead of retargeting it", () => {
    const custom = config({ baseUrl: "https://relay.example.test/v1" });
    expect(routeModel(custom, "nodecode/custom-model").provider.baseUrl).toBe("https://relay.example.test/v1");
  });

  test("lists only the seeded chat model without fetching the mixed /v1/models catalog", async () => {
    let requests = 0;
    globalThis.fetch = (async () => {
      requests++;
      return Response.json({ object: "list", data: [] });
    }) as typeof fetch;
    const models = (await gatherRoutedModels(config())).filter(row => row.provider === "nodecode");
    expect(requests).toBe(0);
    expect(models.map(row => row.id)).toEqual(["nodecode-cyber-v1"]);
  });

  test("validates Bearer keys against GET /v1/models (200 valid, 401 invalid)", async () => {
    const seen: { url: string; auth: string | null }[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const auth = new Headers(init?.headers).get("Authorization");
      seen.push({ url, auth });
      if (auth === "Bearer sk-nc-valid") {
        return Response.json({ object: "list", data: [{ id: "nodecode-cyber-v1" }] }, { status: 200 });
      }
      return Response.json(
        { error: { type: "authentication_error", code: "invalid_api_key", message: "Invalid or missing API key." } },
        { status: 401 },
      );
    }) as unknown as typeof fetch;

    expect(await validateApiKey("nodecode", KEY_LOGIN_PROVIDERS.nodecode!, "sk-nc-valid")).toBe(true);
    expect(await validateApiKey("nodecode", KEY_LOGIN_PROVIDERS.nodecode!, "sk-nc-invalid")).toBe(false);
    expect(seen).toEqual([
      { url: "https://api.nodecode.ai/v1/models", auth: "Bearer sk-nc-valid" },
      { url: "https://api.nodecode.ai/v1/models", auth: "Bearer sk-nc-invalid" },
    ]);
  });
});
