import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createResponsesPassthroughAdapter as createResponsesPassthroughAdapterProduction, stripOpenAiOnlyWebSearchFields } from "../../src/adapters/openai-responses";
import { handleResponses as dispatchResponses } from "../../src/server/responses/core";
import { enrichProviderFromRegistry, providerConfigSeed } from "../../src/providers/derive";
import { getProviderRegistryEntry } from "../../src/providers/registry";
import { resolveProviderTransport } from "../../src/providers/xai-transport";
import { routedProviderConfig } from "../../src/router";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { withStubbedProviderFetch } from "../helpers/catalog-provider-fetch";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { withTestTranslatorBudget } from "../helpers/translator-budget";

const createResponsesPassthroughAdapter = (...args: Parameters<typeof createResponsesPassthroughAdapterProduction>) =>
  withTestTranslatorBudget(createResponsesPassthroughAdapterProduction(...args));

function buildWebSearchBody(provider: OcxProviderConfig): Record<string, unknown> {
  const request = createResponsesPassthroughAdapter(provider).buildRequest({
    modelId: "test-model",
    context: { messages: [] },
    stream: true,
    options: {},
    _rawBody: {
      model: "test-model",
      input: "ping",
      tools: [{
        type: "web_search",
        external_web_access: true,
        search_context_size: "medium",
        user_location: { type: "approximate" },
        search_content_types: ["text"],
        filters: { allowed_domains: ["x.ai"] },
      }],
    },
  }, { headers: new Headers() });
  return JSON.parse(request.body) as Record<string, unknown>;
}

// #2188 follow-up: routed Responses upstreams (xAI api.x.ai) 400 the WHOLE request on
// OpenAI-only web_search config fields (probe 2026-08-21: external_web_access and
// search_context_size each 400 individually; user_location and filters are accepted).
describe("stripOpenAiOnlyWebSearchFields", () => {
  test("removes the two fatal fields, keeps user_location/filters and other tools", () => {
    const body = { model: "grok-4.6", tools: [
      { type: "web_search", external_web_access: true, search_context_size: "medium", user_location: { type: "approximate" }, filters: { allowed_domains: ["x.ai"] } },
      { type: "function", name: "f" },
    ] };
    const out = stripOpenAiOnlyWebSearchFields(body) as { tools: Array<Record<string, unknown>> };
    expect(out.tools[0]).toEqual({ type: "web_search", user_location: { type: "approximate" }, filters: { allowed_domains: ["x.ai"] } });
    expect(out.tools[1]).toEqual({ type: "function", name: "f" });
  });

  test("web_search_preview covered; clean body returns the same reference", () => {
    const preview = { model: "m", tools: [{ type: "web_search_preview", external_web_access: false }] };
    const out = stripOpenAiOnlyWebSearchFields(preview) as { tools: Array<Record<string, unknown>> };
    expect(out.tools[0]).toEqual({ type: "web_search_preview" });
    const clean = { model: "m", tools: [{ type: "web_search" }] };
    expect(stripOpenAiOnlyWebSearchFields(clean)).toBe(clean);
  });

  test("strips a nested cached declaration even when no top-level tools exist", () => {
    const body = {
      model: "m",
      input: [{
        type: "additional_tools",
        tools: [{
          type: "web_search",
          external_web_access: false,
          search_context_size: "low",
          filters: { allowed_domains: ["example.com"] },
        }],
      }],
    };

    expect(stripOpenAiOnlyWebSearchFields(body)).toEqual({
      model: "m",
      input: [{
        type: "additional_tools",
        tools: [{
          type: "web_search",
          filters: { allowed_domains: ["example.com"] },
        }],
      }],
    });
  });
});

describe("Responses buildRequest web_search capability", () => {
  test("official OpenAI API-key traffic retains OpenAI web_search fields", () => {
    const body = buildWebSearchBody({
      adapter: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      authMode: "key",
      apiKey: "test-openai-key",
    });

    expect(body.tools).toEqual([{
      type: "web_search",
      external_web_access: true,
      search_context_size: "medium",
      user_location: { type: "approximate" },
      search_content_types: ["text"],
      filters: { allowed_domains: ["x.ai"] },
    }]);
  });

  test("registry xAI traffic keeps accepted fields on the public api.x.ai Responses API", () => {
    const entry = getProviderRegistryEntry("xai");
    if (!entry) throw new Error("xAI registry entry missing");
    const provider = { ...providerConfigSeed(entry), adapter: "openai-responses" };
    enrichProviderFromRegistry("xai", provider);

    const body = buildWebSearchBody(provider);
    expect(body.tools).toEqual([{
      type: "web_search",
      user_location: { type: "approximate" },
      search_content_types: ["text"],
      filters: { allowed_domains: ["x.ai"] },
    }]);
  });

  test("non-xAI classified gateways use generic field stripping, not xAI cached-search policy", () => {
    const provider: OcxProviderConfig = {
      adapter: "openai-responses",
      baseUrl: "https://responses.example.com/v1",
      authMode: "key",
      apiKey: "test-gateway-key",
      supportsOpenAiWebSearchToolFields: false,
    };
    const request = createResponsesPassthroughAdapter(provider).buildRequest({
      modelId: "test-model",
      context: { messages: [] },
      stream: true,
      options: {},
      _rawBody: {
        model: "test-model",
        input: [{
          type: "additional_tools",
          role: "developer",
          tools: [{
            type: "web_search",
            external_web_access: false,
            search_context_size: "low",
            user_location: { type: "approximate", country: "KR" },
            filters: { excluded_domains: ["blocked.example"] },
          }],
        }],
        tools: [{
          type: "web_search",
          external_web_access: false,
          search_context_size: "medium",
          user_location: { type: "approximate" },
          filters: { allowed_domains: ["example.com"] },
        }],
        tool_choice: { type: "web_search" },
      },
    }, { headers: new Headers() });
    const body = JSON.parse(request.body) as Record<string, unknown>;

    expect(body.tools).toEqual([{
      type: "web_search",
      user_location: { type: "approximate" },
      filters: { allowed_domains: ["example.com"] },
    }]);
    expect(body.input).toEqual([{
      type: "additional_tools",
      role: "developer",
      tools: [{
        type: "web_search",
        user_location: { type: "approximate", country: "KR" },
        filters: { excluded_domains: ["blocked.example"] },
      }],
    }]);
    expect(body.tool_choice).toEqual({ type: "web_search" });
  });
});

// The request path resolves a saved provider row through routedProviderConfig(), NOT through
// enrichProviderFromRegistry(). Until this backfill existed, a saved xai row reached the
// Responses adapter with supportsOpenAiWebSearchToolFields === undefined, so the #2262
// capability gate read "unclassified" and forwarded the fields; live xAI answered
// `400 Argument not supported: external_web_access` and every routed Grok turn on the
// Responses lane died before inference (verified against cli-chat-proxy.grok.com 2026-08-21).
// Asserting on the adapter with a hand-built provider cannot catch this — the gap is upstream
// of the adapter, in what the router hands it.
describe("routedProviderConfig web_search capability backfill", () => {
  test("a saved xai row without the flag is classified by the registry", () => {
    const saved: OcxProviderConfig = {
      adapter: "openai-chat",
      baseUrl: "https://api.x.ai/v1",
      authMode: "oauth",
      // The GUI Responses opt-in writes only modelAdapters; it never writes the capability.
      modelAdapters: { "grok-4.6": "openai-responses" },
    };
    expect(saved.supportsOpenAiWebSearchToolFields).toBeUndefined();

    const routed = routedProviderConfig("xai", saved);
    expect(routed.supportsOpenAiWebSearchToolFields).toBe(false);
  });

  test("the registry-classified OAuth row strips only fatal fields at the CLI adapter", () => {
    const routed = routedProviderConfig("xai", {
      adapter: "openai-chat",
      baseUrl: "https://api.x.ai/v1",
      authMode: "oauth",
      modelAdapters: { "grok-4.6": "openai-responses" },
    });
    const transport = resolveProviderTransport("xai", routed);

    expect(transport.baseUrl).toBe("https://cli-chat-proxy.grok.com/v1");
    const body = buildWebSearchBody({ ...transport, adapter: "openai-responses" });
    expect(body.tools).toEqual([{
      type: "web_search",
      user_location: { type: "approximate" },
      search_content_types: ["text"],
      filters: { allowed_domains: ["x.ai"] },
    }]);
  });

  test("an unclassified OAuth row is still stripped at the CLI adapter by the host normalizer", () => {
    const routed = routedProviderConfig("xai", {
      adapter: "openai-chat",
      baseUrl: "https://api.x.ai/v1",
      authMode: "oauth",
      modelAdapters: { "grok-4.6": "openai-responses" },
    });
    const unclassified = { ...routed };
    delete unclassified.supportsOpenAiWebSearchToolFields;
    const transport = resolveProviderTransport("xai", unclassified);

    expect(transport.baseUrl).toBe("https://cli-chat-proxy.grok.com/v1");
    expect(transport.supportsOpenAiWebSearchToolFields).toBeUndefined();
    const body = buildWebSearchBody({ ...transport, adapter: "openai-responses" });
    // The capability backfill is no longer the only thing standing between a hand-edited row and
    // a 400: `normalizeXaiResponsesWebSearch` is scoped to the xAI HOST rather than to the
    // capability, so both fatal fields go regardless of how the row is classified. That was
    // already true for api.x.ai; it now holds for the CLI proxy, which serves the same dialect.
    // Everything xAI accepts still survives untouched.
    expect(body.tools).toEqual([{
      type: "web_search",
      user_location: { type: "approximate" },
      search_content_types: ["text"],
      filters: { allowed_domains: ["x.ai"] },
    }]);
  });

  test("an explicit saved value still overrides the registry default", () => {
    const routed = routedProviderConfig("xai", {
      adapter: "openai-responses",
      baseUrl: "https://api.x.ai/v1",
      authMode: "oauth",
      supportsOpenAiWebSearchToolFields: true,
    });
    expect(routed.supportsOpenAiWebSearchToolFields).toBe(true);
  });
});

const BEDROCK_MODEL = "global.amazon.ergo-1.0";

function bedrockConfig(capabilities?: NonNullable<OcxProviderConfig["modelCapabilities"]>[string]): OcxConfig {
  return {
    defaultProvider: "headroom",
    providers: {
      headroom: {
        adapter: "openai-responses",
        baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1",
        authMode: "key",
        apiKey: "fixture-bedrock-key",
        modelReasoningEfforts: {
          [BEDROCK_MODEL]: ["low", "medium", "high", "xhigh", "max"],
        },
        ...(capabilities ? { modelCapabilities: { [BEDROCK_MODEL]: capabilities } } : {}),
      },
    },
  } as OcxConfig;
}

function bedrockRequest(effort = "max"): Request {
  return new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "headroom/" + BEDROCK_MODEL,
      stream: false,
      store: false,
      reasoning: { effort },
      include: ["output.encrypted_content", "reasoning.encrypted_content"],
      input: "ping",
      tools: [{
        type: "web_search",
        external_web_access: false,
        search_context_size: "low",
        search_content_types: ["text", "image"],
        user_location: { type: "approximate", country: "US" },
        filters: { allowed_domains: ["aws.amazon.com"] },
      }],
    }),
  });
}

describe("Bedrock Responses route compatibility", () => {
  let home = "";
  let previousHome: string | undefined;
  let originalFetch: typeof fetch;
  let releaseSpendHome: (() => void) | undefined;

  beforeEach(() => {
    previousHome = process.env.OPENCODEX_HOME;
    home = mkdtempSync(join(tmpdir(), "ocx-bedrock-responses-"));
    process.env.OPENCODEX_HOME = home;
    originalFetch = globalThis.fetch;
    releaseSpendHome = acquireOwnedSpendHome();
  });

  afterEach(() => {
    releaseSpendHome?.();
    releaseSpendHome = undefined;
    globalThis.fetch = originalFetch;
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    removeTreeWithRetry(home);
  });

  function installStrictUpstream(reject: (body: Record<string, unknown>) => boolean): Record<string, unknown>[] {
    const sent: Record<string, unknown>[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push(body);
      if (reject(body)) {
        return Response.json(
          { error: { type: "invalid_request_error", message: "unsupported Bedrock Responses field" } },
          { status: 400, headers: { "x-should-retry": "false" } },
        );
      }
      return Response.json({
        id: "resp-bedrock-fixture",
        object: "response",
        status: "completed",
        model: BEDROCK_MODEL,
        output: [],
      });
    }) as typeof fetch;
    return sent;
  }

  async function dispatch(request: Request, config: OcxConfig): Promise<Response> {
    return dispatchResponses(
      request,
      withStubbedProviderFetch(config),
      { model: "", provider: "" } as RequestLogContext,
    );
  }

  test("the output encrypted-content restriction independently prevents the original rejection", async () => {
    const rejectsOutputReplay = (body: Record<string, unknown>) =>
      Array.isArray(body.include) && body.include.includes("output.encrypted_content");
    let sent = installStrictUpstream(rejectsOutputReplay);
    const baseline = await dispatch(bedrockRequest(), bedrockConfig());
    await baseline.text();
    expect(baseline.status).toBe(400);
    expect(sent[0]?.include).toContain("output.encrypted_content");

    sent = installStrictUpstream(rejectsOutputReplay);
    const candidate = await dispatch(
      bedrockRequest(),
      bedrockConfig({ responsesOutputEncryptedContent: false }),
    );
    await candidate.text();
    expect(candidate.status).toBe(200);
    expect(sent[0]?.include).toEqual(["reasoning.encrypted_content"]);
    expect(sent[0]?.tools).toMatchObject([{
      search_content_types: ["text", "image"],
      external_web_access: false,
    }]);
  });

  test("the web-search content restriction independently prevents the original rejection", async () => {
    const rejectsSearchTypes = (body: Record<string, unknown>) =>
      Array.isArray(body.tools) && body.tools.some(tool =>
        Boolean(tool && typeof tool === "object" && "search_content_types" in tool));
    let sent = installStrictUpstream(rejectsSearchTypes);
    const baseline = await dispatch(bedrockRequest(), bedrockConfig());
    await baseline.text();
    expect(baseline.status).toBe(400);
    expect(JSON.stringify(sent[0])).toContain("search_content_types");

    sent = installStrictUpstream(rejectsSearchTypes);
    const candidate = await dispatch(
      bedrockRequest(),
      bedrockConfig({ responsesWebSearchContentTypes: false }),
    );
    await candidate.text();
    expect(candidate.status).toBe(200);
    expect(sent[0]?.include).toContain("output.encrypted_content");
    expect(JSON.stringify(sent[0])).not.toContain("search_content_types");
    expect(sent[0]?.tools).toMatchObject([{
      external_web_access: false,
      search_context_size: "low",
      user_location: { type: "approximate", country: "US" },
      filters: { allowed_domains: ["aws.amazon.com"] },
    }]);
  });

  test("both restrictions retain all five Ergo reasoning efforts at outbound serialization", async () => {
    const rejectsUnsupportedFields = (body: Record<string, unknown>) => {
      const tools = Array.isArray(body.tools) ? body.tools : [];
      return (Array.isArray(body.include) && body.include.includes("output.encrypted_content"))
        || tools.some(tool => Boolean(tool && typeof tool === "object" && "search_content_types" in tool));
    };
    const sent = installStrictUpstream(rejectsUnsupportedFields);
    const config = bedrockConfig({
      responsesOutputEncryptedContent: false,
      responsesWebSearchContentTypes: false,
      supportsReasoningEffort: true,
    });
    const efforts = ["low", "medium", "high", "xhigh", "max"];

    for (const effort of efforts) {
      const response = await dispatch(bedrockRequest(effort), config);
      await response.text();
      expect(response.status).toBe(200);
    }

    expect(sent).toHaveLength(efforts.length);
    for (const [index, body] of sent.entries()) {
      expect(body.include).toEqual(["reasoning.encrypted_content"]);
      expect(JSON.stringify(body)).not.toContain("search_content_types");
      const reasoning = body.reasoning as { effort?: string } | undefined;
      expect(reasoning?.effort ?? body.reasoning_effort).toBe(efforts[index]);
    }
  });

  test("final normalization covers promoted additional tools and a continuation request", () => {
    const adapter = createResponsesPassthroughAdapter({
      adapter: "openai-responses",
      baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1",
      authMode: "key",
      apiKey: "fixture-bedrock-key",
      promoteAdditionalTools: true,
      modelCapabilities: {
        [BEDROCK_MODEL]: {
          responsesOutputEncryptedContent: false,
          responsesWebSearchContentTypes: false,
        },
      },
    });
    const request = adapter.buildRequest({
      modelId: BEDROCK_MODEL,
      context: { messages: [] },
      stream: true,
      options: {},
      _rawBody: {
        model: BEDROCK_MODEL,
        previous_response_id: "resp-prior",
        include: ["output.encrypted_content", "reasoning.encrypted_content"],
        input: [{
          type: "additional_tools",
          role: "developer",
          tools: [{
            type: "web_search",
            external_web_access: false,
            search_context_size: "medium",
            search_content_types: ["text", "image"],
          }],
        }],
      },
    } as never, { headers: new Headers() });
    const body = JSON.parse(request.body) as Record<string, unknown>;

    expect(body.previous_response_id).toBe("resp-prior");
    expect(body.include).toEqual(["reasoning.encrypted_content"]);
    expect(JSON.stringify(body)).not.toContain("search_content_types");
    expect(body.tools).toMatchObject([{
      type: "web_search",
      external_web_access: false,
      search_context_size: "medium",
    }]);
  });
});
