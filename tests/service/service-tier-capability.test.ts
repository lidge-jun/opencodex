/**
 * `service_tier` is an OpenAI-only Responses parameter. Fast mode used to inject it
 * for EVERY Responses provider; now a provider-level `supportsServiceTier` capability
 * gates it after the final route is settled (tri-state): canonical OpenAI providers
 * keep the fast-mode behavior (`true`), DeepSeek/Volcengine strip it (`false`), and
 * unclassified custom Responses providers preserve caller-supplied values untouched without
 * ever receiving an injection (PR #860 family).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { applyProviderConfigHints, buildCatalogEntries, gatherRoutedModels } from "../../src/codex/catalog";
import { applyCatalogModelMetadata } from "../../src/codex/catalog/effort";
import type { RawEntry } from "../../src/codex/catalog/parsing";
import { providerConfigSeed, enrichProviderFromRegistry } from "../../src/providers/derive";
import { getProviderRegistryEntry } from "../../src/providers/registry";
import { decideTier } from "../../src/providers/fastwire";
import type { RequestLogContext } from "../../src/server/request-log";
import { applyServiceTierGate, handleResponses } from "../../src/server/responses/core";
import {
  canForwardServiceTierForModel,
  fastPolicyForModel,
  serviceTierAdapterForModel,
  serviceTierSupportForModel,
  serviceTierSupportFromPolicy,
  supportsServiceTierForModel,
} from "../../src/providers/service-tier";
import { candidateCapabilityEvidence } from "../../src/routing/capability";
import { getKeyCooldownUntil } from "../../src/providers/key-failover";
import { isOpenAiFlexCapacityResponse } from "../../src/server/responses/passthrough-key-rotation";
import { resolveProductionBehaviorValues } from "../../src/routing/compatibility/behavior";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";

let releaseSpendHome: (() => void) | undefined;
// Direct dispatch needs the writer lease that prevents spend-ledger ownership failures.
const takeSpendHome = (): void => { releaseSpendHome ??= acquireOwnedSpendHome(); };

describe("registry capability reaches saved configs without overriding them", () => {
  test("the registry holds the defaults; the seed stays free of them so explicit config stays distinguishable", () => {
    const entry = getProviderRegistryEntry("deepseek")!;
    expect(entry.supportsServiceTier).toBe(false);
    expect(entry.preserveResponsesReasoningContent).toBe(true);
    expect(getProviderRegistryEntry("openai-apikey")!.supportsServiceTier).toBe(true);
    expect(getProviderRegistryEntry("volcengine-agent-plan")!.supportsServiceTier).toBe(false);
    expect(getProviderRegistryEntry("volcengine-coding-plan")!.supportsServiceTier).toBe(false);
    // Registry-only metadata (same philosophy as modelWireDefaults): NOT seeded.
    const seed = providerConfigSeed(entry);
    expect(seed.supportsServiceTier).toBeUndefined();
    expect(seed.preserveResponsesReasoningContent).toBeUndefined();
  });

  test("enrichProviderFromRegistry backfills a missing field (not a hardcoded config)", () => {
    const prov: OcxProviderConfig = { adapter: "openai-chat", baseUrl: "https://api.deepseek.com", apiKey: "sk-test" };
    enrichProviderFromRegistry("deepseek", prov);
    expect(prov.supportsServiceTier).toBe(false);
    expect(prov.preserveResponsesReasoningContent).toBe(true);
  });

  test("an explicit config value beats the registry default in both directions", () => {
    const stripped: OcxProviderConfig = { adapter: "openai-responses", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", supportsServiceTier: false };
    enrichProviderFromRegistry("openai-apikey", stripped);
    expect(stripped.supportsServiceTier).toBe(false);
    const optedIn: OcxProviderConfig = { adapter: "openai-chat", baseUrl: "https://api.deepseek.com", apiKey: "sk-test", supportsServiceTier: true };
    enrichProviderFromRegistry("deepseek", optedIn);
    expect(optedIn.supportsServiceTier).toBe(true);
  });

  test("OpenRouter stays provider-unclassified and declares only its OpenAI-backed slugs", () => {
    const entry = getProviderRegistryEntry("openrouter")!;
    expect(entry.supportsServiceTier).toBeUndefined();
    expect(entry.chatServiceTier).toBeUndefined();
    expect(entry.modelSupportsServiceTier).toEqual({
      "openai/gpt-5.6-sol": true,
      "openai/gpt-5.6-terra": true,
      "openai/gpt-5.6-luna": true,
      "openai/gpt-6-sol": true,
      "openai/gpt-6-luna": true,
      "openai/gpt-6.1-sol": true, "openai/gpt-6.1-terra": true, "openai/gpt-6.2-sol": true, "openai/gpt-6.2-astra": true, "openai/gpt-6.3-astra": true,
    });
    expect(entry.modelSupportsServiceTier).not.toHaveProperty("anthropic/claude-sonnet-5");
    expect(providerConfigSeed(entry).modelSupportsServiceTier).toBeUndefined();
  });

  test("OpenRouter registry capability is not inherited by a same-named noncanonical destination", () => {
    const provider: OcxProviderConfig = {
      ...providerConfigSeed(getProviderRegistryEntry("openrouter")!),
      baseUrl: "https://openrouter-proxy.example.test/v1",
      apiKey: "sk-test",
    };
    enrichProviderFromRegistry("openrouter", provider);
    expect(provider.modelSupportsServiceTier).toBeUndefined();
    expect(supportsServiceTierForModel(provider, "openai/gpt-5.6-sol")).toBeUndefined();
  });
});

describe("xAI Fast capability follows the captured authentication transport", () => {
  function xaiProvider(
    authMode: "key" | "oauth",
    overrides: Partial<OcxProviderConfig> = {},
  ): OcxProviderConfig {
    return {
      ...providerConfigSeed(getProviderRegistryEntry("xai")!),
      authMode,
      apiKey: authMode === "key" ? "xai-test-key" : "oauth-test-token",
      liveModels: false,
      models: ["grok-4.6"],
      ...overrides,
    };
  }

  async function catalogEntry(provider: OcxProviderConfig) {
    const models = await gatherRoutedModels({
      providers: { xai: provider },
    } as unknown as OcxConfig);
    return buildCatalogEntries(null, [], models)
      .find(entry => entry.slug === "xai/grok-4.6");
  }

  test("registry declares a key-auth overlay without classifying OAuth", () => {
    const entry = getProviderRegistryEntry("xai")!;
    expect(entry.keyAuthServiceTier).toEqual({
      supportsServiceTier: true,
      chatServiceTier: true,
    });
    expect(entry.supportsServiceTier).toBeUndefined();
    // OAuth is classified per-model after the 2026-09-13 live probe
    // (devlog/_fin/260913_xai_oauth_fast/020_probe-evidence.md), never provider-wide.
    expect(entry.chatServiceTier).toBe(true);
    expect(entry.modelSupportsServiceTier).toEqual({
      "grok-4.7": true,
      "grok-4.6": true,
      "grok-4.5": true,
      "grok-4.3": true,
      "grok-4.20-0309-reasoning": true,
      "grok-4.20-0309-non-reasoning": true,
      "grok-build-0.1": true,
      "grok-composer-2.5-fast": true,
    });

    const keyPolicy = fastPolicyForModel(xaiProvider("key"), "grok-4.6", "xai");
    expect(keyPolicy).toMatchObject({
      capability: true,
      eligibility: "eligible",
      forwardCallerTier: true,
      fastTierDescription: "Priority processing; tier pricing applies on key auth only",
    });

    const oauthPolicy = fastPolicyForModel(xaiProvider("oauth"), "grok-4.6", "xai");
    expect(oauthPolicy).toMatchObject({
      capability: true,
      eligibility: "eligible",
      forwardCallerTier: true,
    });
    expect(fastPolicyForModel(xaiProvider("oauth"), "grok-4.7", "xai")).toMatchObject({
      capability: true,
      eligibility: "eligible",
      forwardCallerTier: true,
    });

    // Probed but downgraded by the gateway (answers service_tier "default" when sent
    // "priority"), so it stays unclassified and keeps its caller-tier pin.
    const multiAgentPolicy = fastPolicyForModel(xaiProvider("oauth"), "grok-4.20-multi-agent-0309", "xai");
    expect(multiAgentPolicy.capability).toBeUndefined();
    expect(multiAgentPolicy.eligibility).toBe("unclassified");
    expect(multiAgentPolicy.forwardCallerTier).toBe(false);
  });

  test("catalog and runtime publish the same key/OAuth conclusion", async () => {
    const keyProvider = xaiProvider("key");
    const keyPolicy = fastPolicyForModel(keyProvider, "grok-4.6", "xai");
    const keyCatalog = await catalogEntry(keyProvider);
    expect(serviceTierSupportFromPolicy(keyPolicy)).toBe(true);
    expect(keyCatalog?.service_tiers).toEqual([{
      id: "priority",
      name: "Fast",
      description: "Priority processing; tier pricing applies on key auth only",
    }]);
    expect(keyCatalog?.additional_speed_tiers).toEqual(["fast"]);
    expect(decideTier(keyPolicy, true, undefined)).toEqual({ kind: "set", value: "priority" });

    const oauthProvider = xaiProvider("oauth");
    const oauthPolicy = fastPolicyForModel(oauthProvider, "grok-4.6", "xai");
    const oauthCatalog = await catalogEntry(oauthProvider);
    expect(serviceTierSupportFromPolicy(oauthPolicy)).toBe(true);
    expect(oauthCatalog?.service_tiers).toEqual([{
      id: "priority",
      name: "Fast",
      description: "Priority processing; tier pricing applies on key auth only",
    }]);
    expect(oauthCatalog?.additional_speed_tiers).toEqual(["fast"]);
    expect(decideTier(oauthPolicy, true, undefined)).toEqual({ kind: "set", value: "priority" });

    // A caller-sent tier forwards on the classified OAuth Responses lane (the Codex
    // fast-toggle path); before the probe-driven classification the pin dropped it.
    expect(decideTier(oauthPolicy, undefined, "priority")).toEqual({ kind: "set", value: "priority" });

    // Multi-agent publishes no tier metadata on either lane.
    const multiAgentCatalog = await gatherRoutedModels({
      providers: { xai: xaiProvider("oauth", { models: ["grok-4.20-multi-agent-0309"] }) },
    } as unknown as OcxConfig)
      .then(models => buildCatalogEntries(null, [], models).find(entry => entry.slug === "xai/grok-4.20-multi-agent-0309"));
    expect(multiAgentCatalog).not.toHaveProperty("service_tiers");
    expect(multiAgentCatalog).not.toHaveProperty("additional_speed_tiers");
  });

  test("enrich backfills the OAuth lane into saved configs without overriding explicit values", () => {
    const saved: OcxProviderConfig = {
      adapter: "openai-chat",
      baseUrl: "https://api.x.ai/v1",
      authMode: "oauth",
      apiKey: "oauth-test-token",
    };
    enrichProviderFromRegistry("xai", saved);
    expect(saved.chatServiceTier).toBe(true);
    expect(saved.modelSupportsServiceTier).toMatchObject({ "grok-4.6": true, "grok-composer-2.5-fast": true });
    // A caller tier forwards on the chat wire only after this backfill: without an
    // explicit or enriched chatServiceTier the chat-wire gate stays closed.
    expect(fastPolicyForModel(saved, "grok-4.3", "xai").forwardCallerTier).toBe(true);
    const seedOnly = providerConfigSeed(getProviderRegistryEntry("xai")!);
    delete (seedOnly as Partial<OcxProviderConfig>).chatServiceTier;
    const unenriched: OcxProviderConfig = { ...seedOnly, authMode: "oauth", apiKey: "oauth-test-token" };
    expect(fastPolicyForModel(unenriched, "grok-4.3", "xai").forwardCallerTier).toBe(false);

    const explicit: OcxProviderConfig = {
      adapter: "openai-chat",
      baseUrl: "https://api.x.ai/v1",
      authMode: "oauth",
      apiKey: "oauth-test-token",
      chatServiceTier: false,
      modelSupportsServiceTier: { "grok-4.6": false },
    };
    enrichProviderFromRegistry("xai", explicit);
    expect(explicit.chatServiceTier).toBe(false);
    expect(explicit.modelSupportsServiceTier?.["grok-4.6"]).toBe(false);
    expect(explicit.modelSupportsServiceTier?.["grok-4.5"]).toBe(true);
    expect(fastPolicyForModel(explicit, "grok-4.6", "xai").eligibility).toBe("capability-unsupported");
  });

  test("explicit supportsServiceTier=false wins in policy and catalog for both transports", async () => {
    for (const authMode of ["key", "oauth"] as const) {
      const provider = xaiProvider(authMode, { supportsServiceTier: false });
      const policy = fastPolicyForModel(
        provider,
        "grok-4.6",
        "xai",
      );
      expect(policy.capability).toBe(false);
      expect(policy.eligibility).toBe("capability-unsupported");
      expect(decideTier(policy, true, undefined)).toEqual({ kind: "drop" });
      const catalog = await catalogEntry(provider);
      expect(catalog).not.toHaveProperty("service_tiers");
      expect(catalog).not.toHaveProperty("additional_speed_tiers");
    }
  });
});

describe("service-tier capability is exact-model and provider-scoped", () => {
  test("official Flex uses the final Responses adapter rather than the provider-wide Chat adapter", () => {
    const model = "gpt-6-sol";
    const provider: OcxProviderConfig = {
      ...providerConfigSeed(getProviderRegistryEntry("openai-apikey")!),
      adapter: "openai-chat", authMode: "key", apiKey: "sk-test", chatServiceTier: true,
      modelAdapters: { [model]: "openai-responses" },
    };
    const row = (config: OcxProviderConfig) => {
      const entry: RawEntry = {};
      applyCatalogModelMetadata(entry, applyProviderConfigHints("openai-apikey", config, { provider: "openai-apikey", id: model }));
      return entry;
    };
    const policy = fastPolicyForModel(provider, model, "openai-apikey");
    expect(policy).toMatchObject({ adapter: "openai-responses", officialOpenAiFlex: true });
    expect(row(provider).additional_speed_tiers).toEqual(["fast", "flex"]);
    expect(decideTier(policy, undefined, "flex")).toEqual({ kind: "forward-caller" });
    expect(decideTier(policy, true, "flex")).toEqual({ kind: "set", value: "priority" });
    expect(decideTier(policy, false, "flex")).toEqual({ kind: "drop" });
    for (const chat of [{ ...provider, modelAdapters: {} },
      { ...provider, adapter: "openai-responses", modelAdapters: { [model]: "openai-chat" } }]) {
      expect(fastPolicyForModel(chat, model, "openai-apikey")).toMatchObject({ adapter: "openai-chat", forwardCallerTier: true });
      expect(fastPolicyForModel(chat, model, "openai-apikey").officialOpenAiFlex).toBeUndefined();
      expect(row(chat).additional_speed_tiers ?? []).not.toContain("flex");
    }
  });

  test("an exact model entry overrides the provider fallback in both directions", () => {
    const provider: OcxProviderConfig = {
      adapter: "openai-responses",
      baseUrl: "https://relay.example.test/v1",
      supportsServiceTier: true,
      modelSupportsServiceTier: { "gpt-5.6-sol": false, "gpt-5.6-terra": true },
    };
    expect(supportsServiceTierForModel(provider, "gpt-5.6-sol")).toBe(false);
    expect(supportsServiceTierForModel(provider, "gpt-5.6-terra")).toBe(true);
    expect(supportsServiceTierForModel(provider, "gpt-5.6-luna")).toBe(true);
    expect(supportsServiceTierForModel({
      supportsServiceTier: false,
      modelSupportsServiceTier: { "gpt-5.6-sol": true },
    }, "gpt-5.6-sol")).toBe(false);
  });

  test("the same bare model id remains independent across providers", () => {
    expect(supportsServiceTierForModel({ supportsServiceTier: true }, "same-model")).toBe(true);
    expect(supportsServiceTierForModel({ supportsServiceTier: false }, "same-model")).toBe(false);
    expect(supportsServiceTierForModel({ modelSupportsServiceTier: { "same-model": true } }, "same-model")).toBe(true);
  });

  test("catalog-time wire resolution follows exact model adapters", () => {
    const provider = {
      adapter: "openai-chat",
      baseUrl: "https://relay.example.test/v1",
      modelAdapters: { "responses-model": "openai-responses" },
    } as const;
    expect(serviceTierAdapterForModel("custom-relay", provider, "responses-model")).toBe("openai-responses");
    expect(serviceTierAdapterForModel("custom-relay", provider, "chat-model")).toBe("openai-chat");
    expect(canForwardServiceTierForModel({
      ...provider,
      adapter: "anthropic",
      supportsServiceTier: true,
    }, "anthropic-model", "custom-relay")).toBe(false);
    expect(canForwardServiceTierForModel({
      ...provider,
      supportsServiceTier: true,
    }, "chat-model", "custom-relay")).toBe(true);
    expect(canForwardServiceTierForModel({
      ...provider,
      supportsServiceTier: true,
      chatServiceTier: true,
    }, "chat-model", "custom-relay")).toBe(true);
  });
});

describe("applyServiceTierGate fails closed", () => {
  test("a supported provider is untouched, including a caller-supplied tier", () => {
    const body = { model: "m", service_tier: "flex" };
    const options: { serviceTier?: string } = { serviceTier: "flex" };
    applyServiceTierGate({ adapter: "openai-responses", baseUrl: "https://api.openai.com/v1", supportsServiceTier: true }, body, options);
    expect(body.service_tier).toBe("flex");
    expect(options.serviceTier).toBe("flex");
  });

  test("an unsupported provider loses the field AND the logging value", () => {
    const body = { model: "m", service_tier: "priority" };
    const options: { serviceTier?: string } = { serviceTier: "priority" };
    applyServiceTierGate({ adapter: "openai-responses", baseUrl: "https://api.deepseek.com", supportsServiceTier: false }, body, options);
    expect("service_tier" in body).toBe(false);
    expect(options.serviceTier).toBeUndefined();
  });

  test("an unclassified provider (undefined capability) preserves the caller value", () => {
    const body = { model: "m", service_tier: "priority" };
    const options: { serviceTier?: string } = { serviceTier: "priority" };
    applyServiceTierGate({ adapter: "openai-responses", baseUrl: "https://example.com/v1" }, body, options);
    // Tri-state: only an explicit `false` strips; unknown gateways keep the
    // caller's field (we know nothing about them), and never get an injection.
    expect(body.service_tier).toBe("priority");
    expect(options.serviceTier).toBe("priority");
  });

  test("a non-Responses adapter is out of scope", () => {
    const body = { model: "m", service_tier: "priority" };
    const options: { serviceTier?: string } = {};
    applyServiceTierGate({ adapter: "openai-chat", baseUrl: "https://api.deepseek.com" }, body, options);
    expect(body.service_tier).toBe("priority");
  });

  test("an exact unsupported model strips a caller tier even when the provider default is true", () => {
    const body = { model: "gpt-5.6-sol", service_tier: "priority" };
    const options: { serviceTier?: string } = { serviceTier: "priority" };
    applyServiceTierGate({
      adapter: "openai-chat",
      baseUrl: "https://relay.example.test/v1",
      supportsServiceTier: true,
      modelSupportsServiceTier: { "gpt-5.6-sol": false },
    }, body, options, "gpt-5.6-sol");
    expect(body).not.toHaveProperty("service_tier");
    expect(options.serviceTier).toBeUndefined();
  });

  test("a final non-service-tier adapter strips the caller tier after route resolution", () => {
    const body = { model: "anthropic-model", service_tier: "priority" };
    const options: { serviceTier?: string } = { serviceTier: "priority" };
    applyServiceTierGate({
      adapter: "anthropic",
      baseUrl: "https://api.anthropic.com",
      supportsServiceTier: true,
    }, body, options, "anthropic-model", undefined);
    expect(body).not.toHaveProperty("service_tier");
    expect(options.serviceTier).toBeUndefined();
  });
});

describe("routing evidence uses the final model adapter", () => {
  const relay = (overrides: Partial<OcxProviderConfig> = {}): OcxProviderConfig => ({
    adapter: "openai-chat",
    baseUrl: "https://relay.example.test/v1",
    chatServiceTier: true,
    supportsServiceTier: true,
    modelSupportsServiceTier: { blocked: false },
    ...overrides,
  });

  test("model declarations and wire opt-ins reach routing and compatibility evidence", () => {
    const config = {
      port: 10100,
      defaultProvider: "relay",
      providers: { relay: relay() },
    } as OcxConfig;
    expect(candidateCapabilityEvidence(config, "relay", "verified").serviceTier).toBe("supported");
    expect(candidateCapabilityEvidence(config, "relay", "blocked").serviceTier).toBe("unsupported");
    expect(candidateCapabilityEvidence({
      ...config,
      providers: { relay: relay({ chatServiceTier: false }) },
    }, "relay", "verified").serviceTier).toBe("supported");

    const mixedProvider = relay({
      adapter: "openai-responses",
      chatServiceTier: false,
      modelAdapters: { chat: "openai-chat" },
    });
    const mixedConfig = { ...config, providers: { relay: mixedProvider } };
    expect(candidateCapabilityEvidence(mixedConfig, "relay", "verified").serviceTier).toBe("supported");
    expect(candidateCapabilityEvidence(mixedConfig, "relay", "chat").serviceTier).toBe("supported");

    const behavior = resolveProductionBehaviorValues(
      mixedConfig,
      "relay",
      "chat",
      mixedProvider,
      "service-tier-test-salt",
    );
    expect(behavior?.["responses.serviceTier"]?.value).toBe(true);
  });
});

describe("the gate fires on the live handleResponses path", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    // Release the lease before later teardown can replace the preload sandbox home.
    releaseSpendHome?.();
    releaseSpendHome = undefined;
    globalThis.fetch = originalFetch;
  });

  function captureBody(): { bodies: Record<string, unknown>[] } {
    const bodies: Record<string, unknown>[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    return { bodies };
  }

  async function drive(
    providerName: string,
    provider: OcxProviderConfig,
    model: string,
    rawBody: Record<string, unknown>,
    fastMode?: boolean,
  ): Promise<Record<string, unknown>> {
    const { bodies } = captureBody();
    const config = { providers: { [providerName]: provider }, ...(fastMode === undefined ? {} : { fastMode }) } as unknown as OcxConfig;
    takeSpendHome();
    const turn = await handleResponses(
      new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: `${providerName}/${model}`, input: "ping", stream: true, ...rawBody }),
      }),
      config,
      { model: "", provider: "" },
      {},
    );
    // The turn's body is a live stream. Releasing it here means no reader is still attached
    // when the lease is dropped, which is what turns a finished case into a pending one.
    await turn.body?.cancel();
    return bodies[0] ?? {};
  }

  test("the existing OpenAI API model picker exposes Flex only on supported routes and never forces it", async () => {
    const provider = openAiKeyProvider();
    const row = (id: string, changes: Partial<OcxProviderConfig> = {}) => {
      const entry: RawEntry = {};
      applyCatalogModelMetadata(entry, applyProviderConfigHints("openai-apikey", { ...provider, ...changes }, { provider: "openai-apikey", id }));
      return entry;
    };
    expect(row("gpt-6-sol").additional_speed_tiers).toEqual(["fast", "flex"]);
    expect(row("gpt-6.2-astra").additional_speed_tiers).toEqual(["fast"]);
    expect(row("gpt-6.2-sol", { fastWire: { kind: "service-tier", canonicalToWire: { priority: "priority", flex: "flex" }, foreignCallerTiers: "verbatim" } }).additional_speed_tiers).not.toContain("flex");
    for (const changes of [{ fastWire: null }, { modelSupportsServiceTier: { "gpt-6-sol": false } },
      { baseUrl: "https://gateway.invalid/v1" }, { responsesPath: "/alternate" }, { authMode: "forward" as const },
      { fastWire: { kind: "service-tier" as const, canonicalToWire: { priority: "priority" }, foreignCallerTiers: "verbatim" as const } }]) {
      expect(row("gpt-6-sol", changes).additional_speed_tiers ?? []).not.toContain("flex");
    }
    const selected = await drive("openai-apikey", provider, "gpt-6-sol", { service_tier: "flex" });
    expect(selected.service_tier).toBe("flex");
  });

  test("choosing an eligible API model without a speed selection leaves Standard unchanged", async () => {
    const config = openAiKeyProvider();
    const body = await drive("openai-apikey", config, "gpt-6-sol", {});
    expect(body.model).toBe("gpt-6-sol");
    expect(body).not.toHaveProperty("service_tier");
  });

  test("shared Flex capacity relays the original 429 and wait without rotating an API-key pool", async () => {
    const sent: unknown[] = [];
    const error = { error: { code: "resource_unavailable", message: "Resource unavailable" } };
    globalThis.fetch = (async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)).service_tier);
      return Response.json(error, { status: 429, headers: { "retry-after": "31" } });
    }) as typeof fetch;
    takeSpendHome();
    const provider = { ...openAiKeyProvider(), apiKeyPool: [{ id: "flex-a", key: "sk-test" }, { id: "flex-b", key: "sk-test-b" }] };
    const ctx: RequestLogContext = { model: "", provider: "" };
    const reply = await handleResponses(new Request("http://localhost/v1/responses", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "openai-apikey/gpt-6-sol", input: "ping", service_tier: "flex", stream: true }) }),
      { providers: { "openai-apikey": provider } } as unknown as OcxConfig, ctx, {});
    expect(ctx.tierOutcome?.firstPartyOpenAiFlexModel).toBe("gpt-6-sol");
    expect(sent).toEqual(["flex"]);
    expect(reply.status).toBe(429);
    expect(reply.headers.get("retry-after")).toBe("31");
    expect(await reply.json()).toEqual(error);
    expect(getKeyCooldownUntil("openai-apikey", "flex-a")).toBeNull();
    for (const code of ["insufficient_quota", "rate_limit_exceeded"]) {
      expect(await isOpenAiFlexCapacityResponse(Response.json({ error: { code, message: "Resource unavailable" } }, { status: 429 }), new AbortController().signal)).toBe(false);
    }
  });

  test("explicit quota evidence beside a capacity label is not treated as shared Flex capacity", async () => {
    const capacity = (error: Record<string, unknown>) => isOpenAiFlexCapacityResponse(
      Response.json({ error: { message: "Resource unavailable", ...error } }, { status: 429 }), new AbortController().signal);
    // Contradictory fields keep the account-specific key failover path.
    for (const error of [{ code: "resource_unavailable", type: "insufficient_quota" }, { code: "resource_unavailable", type: "rate_limit_exceeded" },
      { code: "insufficient_quota", type: "resource_unavailable" }]) expect(await capacity(error)).toBe(false);
    expect(await capacity({ code: "resource_unavailable" })).toBe(true);
    expect(await capacity({ type: "resource_unavailable" })).toBe(true);
  });

  const deepseekProvider = (): OcxProviderConfig =>
    ({ ...providerConfigSeed(getProviderRegistryEntry("deepseek")!), apiKey: "sk-test" });
  const openAiKeyProvider = (): OcxProviderConfig =>
    ({ ...providerConfigSeed(getProviderRegistryEntry("openai-apikey")!), apiKey: "sk-test" });
  const xaiKeyProvider = (): OcxProviderConfig => ({
    ...providerConfigSeed(getProviderRegistryEntry("xai")!),
    authMode: "key",
    apiKey: "xai-test-key",
  });
  const xaiOAuthProvider = (): OcxProviderConfig => ({
    ...providerConfigSeed(getProviderRegistryEntry("xai")!),
    authMode: "oauth",
    apiKey: "xai-oauth-test-token",
  });
  const openRouterProvider = (overrides: Partial<OcxProviderConfig> = {}): OcxProviderConfig => {
    const provider: OcxProviderConfig = {
      ...providerConfigSeed(getProviderRegistryEntry("openrouter")!),
      apiKey: "sk-test",
      ...overrides,
    };
    return provider;
  };

  test("DeepSeek never receives service_tier, even with fastMode on", async () => {
    const body = await drive("deepseek", deepseekProvider(), "deepseek-v4-flash", {}, true);
    expect("service_tier" in body).toBe(false);
  });

  test("DeepSeek strips a caller-supplied service_tier", async () => {
    const body = await drive("deepseek", deepseekProvider(), "deepseek-v4-flash", { service_tier: "priority" });
    expect("service_tier" in body).toBe(false);
  });

  test("DeepSeek clears a stripped caller tier from request logging", async () => {
    const { bodies } = captureBody();
    const logCtx: RequestLogContext = { model: "", provider: "" };
    takeSpendHome();
    const turn = await handleResponses(
      new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "deepseek/deepseek-v4-flash",
          input: "ping",
          stream: true,
          service_tier: "priority",
        }),
      }),
      { providers: { deepseek: deepseekProvider() } } as unknown as OcxConfig,
      logCtx,
      {},
    );
    await turn.body?.cancel();

    const upstreamBody = bodies[0];
    expect(upstreamBody).toBeDefined();
    expect("service_tier" in upstreamBody!).toBe(false);
    expect(logCtx.requestedServiceTier).toBeUndefined();
    expect(logCtx.requestedSpeedLabel).toBeUndefined();
  });

  test("canonical OpenAI keeps fast-mode injection and removal", async () => {
    const on = await drive("openai-apikey", openAiKeyProvider(), "gpt-5.5", {}, true);
    expect(on.service_tier).toBe("priority");
    const off = await drive("openai-apikey", openAiKeyProvider(), "gpt-5.5", { service_tier: "flex" }, false);
    expect("service_tier" in off).toBe(false);
  });

  test("canonical OpenAI preserves a caller value when fastMode is unset", async () => {
    const body = await drive("openai-apikey", openAiKeyProvider(), "gpt-5.5", { service_tier: "flex" });
    expect(body.service_tier).toBe("flex");
  });

  test("xAI API-key runtime injects priority; OAuth injection is decided at policy level", async () => {
    const keyBody = await drive("xai", xaiKeyProvider(), "grok-4.6", {}, true);
    expect(keyBody.service_tier).toBe("priority");
    // The ad-hoc OAuth fixture has no account pool, so the drive never reaches fetch and a
    // body assertion would be vacuous. The wire-level OAuth pin is the real-server test at
    // tests/server/server-xai-chat-reasoning-streaming.test.ts (outbound carries
    // service_tier "priority"); the policy-level decision is pinned here.
    const oauthPolicy = fastPolicyForModel(xaiOAuthProvider(), "grok-4.6", "xai");
    expect(oauthPolicy.eligibility).toBe("eligible");
    expect(decideTier(oauthPolicy, true, undefined)).toEqual({ kind: "set", value: "priority" });
    for (const provider of [xaiKeyProvider(), xaiOAuthProvider()]) {
      const optedOut = await drive(
        "xai",
        { ...provider, supportsServiceTier: false },
        "grok-4.6",
        {},
        true,
      );
      expect(optedOut).not.toHaveProperty("service_tier");
    }
  });

  test("an unclassified custom Responses provider keeps caller values; only explicit false strips", async () => {
    const custom = (): OcxProviderConfig => ({ adapter: "openai-responses", baseUrl: "https://gateway.example.com/v1", apiKey: "sk-test" });
    const preserved = await drive("custom-gw", custom(), "some-model", { service_tier: "priority" });
    expect(preserved.service_tier).toBe("priority");
    const stripped = await drive("custom-gw", { ...custom(), supportsServiceTier: false }, "some-model", { service_tier: "priority" });
    expect("service_tier" in stripped).toBe(false);
    const optedIn = await drive("custom-gw", { ...custom(), supportsServiceTier: true }, "some-model", { service_tier: "priority" });
    expect(optedIn.service_tier).toBe("priority");
  });

  test("an exact-model-only Chat capability forwards Fast while undeclared models stay blocked", async () => {
    const custom = (): OcxProviderConfig => ({
      adapter: "openai-chat",
      baseUrl: "https://gateway.example.com/v1",
      apiKey: "sk-test",
      modelSupportsServiceTier: { "verified-model": true, "blocked-model": false },
    });
    const supported = await drive("custom-chat", custom(), "verified-model", {}, true);
    expect(supported.service_tier).toBe("priority");
    const blocked = await drive("custom-chat", custom(), "blocked-model", { service_tier: "priority" }, true);
    expect(blocked).not.toHaveProperty("service_tier");
    const undeclared = await drive("custom-chat", custom(), "undeclared-model", { service_tier: "priority" });
    expect(undeclared).not.toHaveProperty("service_tier");
  });

  test.each([
    "openai/gpt-5.6-sol",
    "openai/gpt-5.6-terra",
    "openai/gpt-5.6-luna",
  ])("OpenRouter %s publishes and injects canonical Fast without route pins", async modelId => {
    const provider = openRouterProvider();
    const model = applyProviderConfigHints("openrouter", provider, { id: modelId, provider: "openrouter" });
    const catalogEntry: RawEntry = {};
    applyCatalogModelMetadata(catalogEntry, model);
    expect(catalogEntry.service_tiers).toEqual([expect.objectContaining({ id: "priority", name: "Fast" })]);

    const body = await drive("openrouter", provider, modelId, {}, true);
    expect(body.service_tier).toBe("priority");
    expect(body).not.toHaveProperty("provider");
  });

  test("OpenRouter Anthropic and undeclared slugs stay unclassified and receive no Fast injection", async () => {
    const provider = openRouterProvider();
    for (const modelId of ["anthropic/claude-sonnet-5", "google/gemini-unknown"]) {
      const model = applyProviderConfigHints("openrouter", provider, { id: modelId, provider: "openrouter" });
      const catalogEntry: RawEntry = {};
      applyCatalogModelMetadata(catalogEntry, model);
      expect(catalogEntry).not.toHaveProperty("service_tiers");
      expect(await drive("openrouter", provider, modelId, {}, true)).not.toHaveProperty("service_tier");
    }
  });

  test("an explicit OpenRouter provider-level false remains fail-closed", async () => {
    const provider = openRouterProvider({ supportsServiceTier: false });
    expect(supportsServiceTierForModel(provider, "openai/gpt-5.6-sol")).toBe(false);
    const body = await drive("openrouter", provider, "openai/gpt-5.6-sol", {}, true);
    expect(body).not.toHaveProperty("service_tier");
  });

  test("a same-named noncanonical OpenRouter destination neither publishes nor injects registry Fast", async () => {
    const provider = openRouterProvider({ baseUrl: "https://openrouter-proxy.example.test/v1" });
    const model = applyProviderConfigHints("openrouter", provider, {
      id: "openai/gpt-5.6-sol",
      provider: "openrouter",
    });
    const catalogEntry: RawEntry = {};
    applyCatalogModelMetadata(catalogEntry, model);
    expect(catalogEntry).not.toHaveProperty("service_tiers");
    const body = await drive("openrouter", provider, "openai/gpt-5.6-sol", {}, true);
    expect(body).not.toHaveProperty("service_tier");
  });
});

describe("unclassified chat-wire tier projection (release-audit fix)", () => {
  test("unclassified openai-chat without chatServiceTier projects false (require.serviceTier unsupported keeps matching)", () => {
    const provider = { adapter: "openai-chat" } as OcxProviderConfig;
    expect(serviceTierSupportForModel(provider, "some-model")).toBe(false);
  });

  test("unclassified openai-chat WITH chatServiceTier: true keeps the historical unknown", () => {
    const provider = { adapter: "openai-chat", chatServiceTier: true } as OcxProviderConfig;
    expect(serviceTierSupportForModel(provider, "some-model")).toBeUndefined();
  });

  test("unclassified Responses-wire provider stays unknown", () => {
    const provider = { adapter: "openai-responses" } as OcxProviderConfig;
    expect(serviceTierSupportForModel(provider, "some-model")).toBeUndefined();
  });
});
