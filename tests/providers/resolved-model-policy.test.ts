import { describe, expect, spyOn, test } from "bun:test";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { gatherRoutedModels } from "../../src/codex/catalog";
import { captureWireAdapterHardPins } from "../../src/types";
import type { ProviderRegistryEntry } from "../../src/providers/registry/types";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import { effectiveProviderAliasDecision, resolveModelAlias } from "../../src/providers/default-aliases";
import { resolveOpenAiVirtualModel } from "../../src/providers/openai-virtual-models";
import { captureRouteStaticPolicy, routedProviderConfig } from "../../src/router";
import { resolveWireProtocolOverride } from "../../src/server/adapter-resolve";
import { mergeModelCapabilities } from "../../src/config/provider-validation";
import { fetchProviderModels } from "../../src/codex/catalog/provider-models";
import { clearModelCache } from "../../src/codex/model-cache";
import { captureProviderGather } from "../../src/codex/catalog/gather-capture";
import { applyProviderConfigHints, copyReasoningHintSource, catalogModelPolicy } from "../../src/codex/catalog/model-hints";
import { applyCatalogModelMetadata } from "../../src/codex/catalog/effort";
import { declaredModelCapabilities, mergeReasoningModelCapabilities } from "../../src/providers/reasoning-capabilities";
import { enrichProviderFromRegistry } from "../../src/providers/derive";
import { captureFastPolicyAuthority } from "../../src/providers/service-tier";
import {
  clampObservedModelLimits,
  prepareModelPolicy,
  resolveModelPolicy,
} from "../../src/providers/resolved-model-policy";
import { modelRecordValue } from "../../src/reasoning-effort";

const MODEL = "vendor/model-a";

function registry(overrides: Partial<ProviderRegistryEntry> = {}): ProviderRegistryEntry {
  return {
    id: "fixture-provider",
    label: "Fixture provider",
    adapter: "openai-chat",
    baseUrl: "https://registry.invalid/v1",
    authKind: "key",
    contextWindow: 120_000,
    modelContextWindows: { [MODEL]: 100_000, "registry-only": 90_000 },
    modelInputModalities: { [MODEL]: ["text", "image"] },
    modelMaxInputTokens: { [MODEL]: 80_000 },
    modelMaxOutputTokens: { [MODEL]: 16_000 },
    modelReasoningEfforts: { [MODEL]: ["low", "high"] },
    modelDefaultReasoningEfforts: { [MODEL]: "high" },
    modelSupportsReasoningSummaries: { [MODEL]: true },
    modelSupportsVerbosity: { [MODEL]: true },
    modelSupportsServiceTier: { [MODEL]: true },
    staticHeaders: { "X-Registry": "registry", "User-Agent": "registry-agent" },
    parallelToolCalls: true,
    showThinkingSummary: true,
    alias: "registry-alias",
    ...overrides,
  };
}

function provider(overrides: Partial<OcxProviderConfig> = {}): OcxProviderConfig {
  return {
    adapter: "openai-chat",
    baseUrl: "https://registry.invalid/v1",
    authMode: "key",
    ...overrides,
  };
}

function resolve(
  configured: OcxProviderConfig,
  entry: ProviderRegistryEntry | undefined = registry(),
  transportMatchedRegistry = true,
) {
  return resolveModelPolicy({
    providerName: "fixture-provider",
    modelId: MODEL,
    provider: configured,
    registryEntry: entry,
    transportMatchedRegistry,
  });
}

describe("resolved static model policy parity", () => {
  test("prepared policy reuses a detached provider snapshot across model rows", () => {
    const ids = Array.from({ length: 600 }, (_, i) => `org/model-${i}`);
    const configured = provider({ models: ids, modelContextWindows: Object.fromEntries(ids.map((id, i) => [id, 100_000 + i])) });
    const input = { providerName: "fixture-provider", provider: configured, transportMatchedRegistry: false as const };
    const prepared = prepareModelPolicy(input);
    const first = prepared({ modelId: ids[0]! });
    const last = prepared({ modelId: ids[599]! });
    expect(last).toEqual(resolveModelPolicy({ ...input, modelId: ids[599]! }));
    expect(first.provider).toBe(last.provider);
    expect(Object.isFrozen(last.provider.modelContextWindows)).toBe(true);
    configured.modelContextWindows![ids[0]!] = 1;
    expect(prepared({ modelId: ids[0]! }).model.contextWindow).toBe(100_000);
    expect(first.model.contextWindow).toBe(100_000);
    expect(last.model.contextWindow).toBe(100_599);
  });

  test("model override preserves other axes of a case-variant registry row", () => {
    const policy = resolveModelPolicy({
      providerName: "fixture-provider",
      provider: provider(),
      registryEntry: registry({ modelCapabilities: { [MODEL.toUpperCase()]: {
        supportsReasoning: true, supportsThinkingToggle: true, supportsReasoningEffort: true,
      } } }),
      transportMatchedRegistry: true,
      modelId: MODEL,
      modelCapabilities: { supportsReasoningEffort: false },
    });
    expect(policy.model).toMatchObject({ supportsReasoning: true, supportsThinkingToggle: true, supportsReasoningEffort: false });
  });

  test("prepared model overrides do not clone unrelated capability rows", () => {
    const prepared = prepareModelPolicy({
      providerName: "fixture-provider",
      provider: provider({ modelCapabilities: Object.fromEntries(Array.from({ length: 600 }, (_, i) => [
        `org/model-${i}`, { supportsReasoning: true, supportsThinkingToggle: true },
      ])) }),
      transportMatchedRegistry: false,
    });
    const clone = spyOn(globalThis, "structuredClone");
    try {
      const policy = prepared({ modelId: "org/model-0", modelCapabilities: { supportsThinkingToggle: false } });
      expect(policy.model).toMatchObject({ supportsReasoning: true, supportsThinkingToggle: false });
      expect(clone.mock.calls.length).toBeLessThan(2);
    } finally {
      clone.mockRestore();
    }
  });

  test("inline tag opt-in inherits only matching transport defaults and preserves explicit empty lists", () => {
    const entry = registry({ inlineThinkTagModels: [MODEL] });
    expect(resolve(provider(), entry).provider.inlineThinkTagModels).toEqual([MODEL]);
    expect(resolve(provider({ inlineThinkTagModels: [] }), entry).provider.inlineThinkTagModels).toEqual([]);
    expect(resolve(provider({ inlineThinkTagModels: ["other"] }), entry).provider.inlineThinkTagModels).toEqual(["other"]);
    expect(resolve(provider(), entry, false).provider.inlineThinkTagModels).toBeUndefined();
    expect(routedProviderConfig("fixture-provider", provider({ inlineThinkTagModels: [MODEL] })).inlineThinkTagModels).toEqual([MODEL]);
  });
  test("representative registry maps stay byte-equivalent to the current route merge", () => {
    const entry = PROVIDER_REGISTRY.find(candidate => {
      if (candidate.allowBaseUrlOverride || /\{[^}]*\}/.test(candidate.baseUrl)) return false;
      const shared = Object.keys(candidate.modelContextWindows ?? {}).find(modelId => (
        candidate.modelMaxOutputTokens?.[modelId] !== undefined
        && candidate.modelReasoningEfforts?.[modelId] !== undefined
      ));
      return shared !== undefined;
    });
    expect(entry).toBeDefined();
    const modelId = Object.keys(entry!.modelContextWindows!).find(candidate => (
      entry!.modelMaxOutputTokens?.[candidate] !== undefined
      && entry!.modelReasoningEfforts?.[candidate] !== undefined
    ))!;
    const configured = provider({
      adapter: entry!.adapter,
      baseUrl: entry!.baseUrl,
      authMode: entry!.authKind,
    });
    const current = routedProviderConfig(entry!.id, configured);
    const policy = resolveModelPolicy({
      providerName: entry!.id,
      modelId,
      provider: configured,
      registryEntry: entry,
      transportMatchedRegistry: true,
    });
    expect(JSON.stringify({
      context: policy.provider.modelContextWindows,
      output: policy.provider.modelMaxOutputTokens,
      efforts: policy.provider.modelReasoningEfforts,
    })).toBe(JSON.stringify({
      context: current.modelContextWindows,
      output: current.modelMaxOutputTokens,
      efforts: current.modelReasoningEfforts,
    }));
  });

  test("registry defaults match the current registry-first route projection", () => {
    const policy = resolve(provider());
    expect({
      adapter: policy.provider.adapter,
      baseUrl: policy.provider.baseUrl,
      contextWindow: policy.model.contextWindow,
      inputModalities: policy.model.inputModalities,
      maxInputTokens: policy.model.maxInputTokens,
      maxOutputTokens: policy.model.maxOutputTokens,
      reasoningEfforts: policy.model.reasoningEfforts,
      defaultReasoningEffort: policy.model.defaultReasoningEffort,
      summaries: policy.model.supportsReasoningSummaries,
      verbosity: policy.model.supportsVerbosity,
      serviceTier: policy.model.supportsServiceTier,
      alias: policy.effectiveAlias,
    }).toEqual({
      adapter: "openai-chat",
      baseUrl: "https://registry.invalid/v1",
      contextWindow: 100_000,
      inputModalities: ["text", "image"],
      maxInputTokens: 80_000,
      maxOutputTokens: 16_000,
      reasoningEfforts: ["low", "high"],
      defaultReasoningEffort: "high",
      summaries: true,
      verbosity: true,
      serviceTier: true,
      alias: "registry-alias",
    });
    expect(policy.provenance.model.contextWindow).toBe("registry");
    expect(policy.provenance.alias).toBe("registry");
  });

  test("operator values win per model while registry-only siblings survive", () => {
    const configured = provider({
      modelContextWindows: { [MODEL]: 70_000, "operator-only": 60_000 },
      modelInputModalities: { [MODEL]: ["text"] },
      modelMaxInputTokens: { [MODEL]: 50_000 },
      modelMaxOutputTokens: { [MODEL]: 8_000 },
      modelReasoningEfforts: { [MODEL]: [] },
      modelDefaultReasoningEfforts: { [MODEL]: "low" },
      modelSupportsReasoningSummaries: { [MODEL]: false },
      modelSupportsVerbosity: { [MODEL]: false },
      modelSupportsServiceTier: { [MODEL]: false },
      headers: { "user-agent": "operator-agent", "X-Operator": "operator" },
      parallelToolCalls: false,
      showThinkingSummary: false,
      alias: "operator-alias",
    });
    const policy = resolve(configured);
    expect(policy.provider.modelContextWindows).toEqual({
      [MODEL]: 70_000,
      "registry-only": 90_000,
      "operator-only": 60_000,
    });
    expect(policy.provider.headers).toEqual({
      "user-agent": "operator-agent",
      "X-Operator": "operator",
      "X-Registry": "registry",
    });
    expect(policy.model).toMatchObject({
      contextWindow: 70_000,
      inputModalities: ["text"],
      maxInputTokens: 50_000,
      maxOutputTokens: 8_000,
      reasoningEfforts: [],
      defaultReasoningEffort: "low",
      supportsReasoningSummaries: false,
      supportsVerbosity: false,
      supportsServiceTier: false,
    });
    expect(policy.provider.parallelToolCalls).toBe(false);
    expect(policy.provider.showThinkingSummary).toBe(false);
    expect(policy.effectiveAlias).toBe("operator-alias");
    expect(policy.provenance.model.supportsReasoningSummaries).toBe("operator");
  });

  test("nonempty explicit capability modalities outrank the registry map", () => {
    const configured = provider({ modelCapabilities: { [MODEL]: { inputModalities: ["audio"] } } });
    const policy = resolveModelPolicy({
      providerName: "fixture-provider",
      modelId: MODEL,
      provider: configured,
      registryEntry: registry(),
      transportMatchedRegistry: true,
      modelCapabilities: configured.modelCapabilities![MODEL],
    });
    const current = applyProviderConfigHints("fixture-provider", configured, { provider: "fixture-provider", id: MODEL });
    expect(policy.model.inputModalities).toEqual(["audio"]);
    expect(policy.model.inputModalities).toEqual(current.inputModalities);
    expect(policy.provenance.model.inputModalities).toBe("operator-capability");
  });

  test("empty explicit capability modalities fall through to the registry map", () => {
    const policy = resolveModelPolicy({
      providerName: "fixture-provider",
      modelId: MODEL,
      provider: provider(),
      registryEntry: registry(),
      transportMatchedRegistry: true,
      modelCapabilities: { inputModalities: [] },
    });
    expect(policy.model.inputModalities).toEqual(["text", "image"]);
    expect(policy.provenance.model.inputModalities).toBe("registry");
  });

  test("absent explicit capabilities preserve the current registry-map winner", () => {
    const policy = resolve(provider());
    expect(policy.model.inputModalities).toEqual(["text", "image"]);
    expect(policy.provenance.model.inputModalities).toBe("registry");
  });

  test("cleared exact capability restores colon-family legacy modalities", () => {
    const modelId = "ModelA:variant";
    const configured = provider({
      modelInputModalities: { ModelA: ["audio"] },
      modelCapabilities: { [modelId]: { inputModalities: ["text", "image"] } },
    });
    const withExactCapability = resolveModelPolicy({
      providerName: "custom",
      modelId,
      provider: configured,
      transportMatchedRegistry: false,
      modelCapabilities: configured.modelCapabilities![modelId],
    });
    expect(withExactCapability.model.inputModalities).toEqual(["text", "image"]);
    delete configured.modelCapabilities![modelId];
    const cleared = resolveModelPolicy({
      providerName: "custom",
      modelId,
      provider: configured,
      transportMatchedRegistry: false,
    });
    expect(cleared.model.inputModalities).toEqual(["audio"]);
    expect(cleared.provenance.model.inputModalities).toBe("operator");
  });

  test("colon-family legacy modalities resolve without an exact capability declaration", () => {
    const policy = resolveModelPolicy({
      providerName: "custom",
      modelId: "ModelA:variant",
      provider: provider({ modelInputModalities: { ModelA: ["audio"] } }),
      transportMatchedRegistry: false,
    });
    expect(policy.model.inputModalities).toEqual(["audio"]);
    expect(policy.provenance.model.inputModalities).toBe("operator");
  });

  test("registry exact key beats operator family with matching provenance", () => {
    const modelId = "ModelA:variant";
    const entry = registry({ modelInputModalities: { [modelId]: ["text", "image"] } });
    const configured = provider({ modelInputModalities: { ModelA: ["audio"] } });
    const policy = resolveModelPolicy({
      providerName: entry.id,
      modelId,
      provider: configured,
      registryEntry: entry,
      transportMatchedRegistry: true,
    });
    expect(policy.model.inputModalities).toEqual(["text", "image"]);
    expect(policy.provenance.model.inputModalities).toBe("registry");
  });

  test("captured effective auth admits a usable key override without credential material", () => {
    const entry = PROVIDER_REGISTRY.find(candidate => (
      candidate.authKind === "oauth" && candidate.allowKeyAuthOverride === true
    ))!;
    const configured = provider({
      adapter: entry.adapter,
      baseUrl: entry.baseUrl,
      authMode: "key",
      apiKey: "usable-private-key",
    });
    const authority = routedProviderConfig(entry.id, configured);
    expect(authority.authMode).toBe("key");
    const policy = resolveModelPolicy({
      providerName: entry.id,
      modelId: entry.defaultModel ?? MODEL,
      provider: configured,
      registryEntry: entry,
      transportMatchedRegistry: true,
      effectiveAuth: { authMode: authority.authMode! },
    });
    expect(policy.provider.authMode).toBe(authority.authMode);
    expect(policy.provenance.provider.authMode).toBe("captured-auth");
    expect(JSON.stringify(policy)).not.toContain("usable-private-key");
  });

  test("captured unresolved key authority stays explicit key mode", () => {
    const entry = PROVIDER_REGISTRY.find(candidate => (
      candidate.authKind === "oauth" && candidate.allowKeyAuthOverride === true
    ))!;
    const envName = "OCX_TEST_RESOLVED_POLICY_MISSING_KEY";
    const previous = process.env[envName];
    delete process.env[envName];
    try {
      const reference = `\${${envName}}`;
      const configured = provider({
        adapter: entry.adapter,
        baseUrl: entry.baseUrl,
        authMode: "key",
        apiKey: reference,
      });
      const authority = routedProviderConfig(entry.id, configured);
      expect(authority.authMode).toBe("key");
      const policy = resolveModelPolicy({
        providerName: entry.id,
        modelId: entry.defaultModel ?? MODEL,
        provider: configured,
        registryEntry: entry,
        transportMatchedRegistry: true,
        effectiveAuth: { authMode: authority.authMode! },
      });
      expect(policy.provider.authMode).toBe(authority.authMode);
      expect(policy.provenance.provider.authMode).toBe("captured-auth");
      expect(JSON.stringify(policy)).not.toContain(reference);
    } finally {
      if (previous === undefined) delete process.env[envName];
      else process.env[envName] = previous;
    }
  });

  test("a custom transport receives no registry policy", () => {
    const configured = provider({
      baseUrl: "https://custom.invalid/v1",
      contextWindow: 42_000,
      apiKey: "private-fixture-value",
      modelSupportsVerbosity: { [MODEL]: false },
    });
    const policy = resolve(configured, registry(), false);
    expect(policy.transportMatchedRegistry).toBe(false);
    expect(policy.provider.baseUrl).toBe("https://custom.invalid/v1");
    expect(policy.provider.contextWindow).toBe(42_000);
    expect(policy.model.contextWindow).toBe(42_000);
    expect(policy.model.supportsVerbosity).toBe(false);
    expect(JSON.stringify(policy)).not.toContain("private-fixture-value");
    expect(policy.provenance.model.contextWindow).toBe("operator");
  });

  test("unknown capabilities stay absent rather than becoming false or empty", () => {
    const policy = resolveModelPolicy({
      providerName: "custom",
      modelId: "unknown-model",
      provider: provider({ baseUrl: "https://custom.invalid/v1" }),
      transportMatchedRegistry: false,
    });
    expect(policy.model).toEqual({ adapter: "openai-chat" });
    expect(policy.model.contextWindow).toBeUndefined();
    expect(policy.model.reasoningEfforts).toBeUndefined();
    expect(policy.model.supportsReasoningSummaries).toBeUndefined();
    expect(policy.provenance.model.contextWindow).toBe("unknown");
  });

  test("discovered limits remain call-local and are clamped by frozen static caps", () => {
    const configured = provider({
      modelContextWindows: { [MODEL]: 70_000 },
      modelMaxInputTokens: { [MODEL]: 50_000 },
      modelMaxOutputTokens: { [MODEL]: 8_000 },
    });
    const policy = resolve(configured);
    const widened = clampObservedModelLimits(policy.model, {
      contextWindow: 90_000,
      maxInputTokens: 60_000,
      maxOutputTokens: 12_000,
    });
    const narrowed = clampObservedModelLimits(policy.model, {
      contextWindow: 40_000,
      maxInputTokens: 30_000,
      maxOutputTokens: 4_000,
    });
    expect(widened).toEqual({ contextWindow: 70_000, maxInputTokens: 50_000, maxOutputTokens: 8_000 });
    expect(narrowed).toEqual({ contextWindow: 40_000, maxInputTokens: 30_000, maxOutputTokens: 4_000 });
    const current = applyProviderConfigHints("fixture-provider", configured, {
      provider: "fixture-provider",
      id: MODEL,
      contextWindow: 90_000,
      maxInputTokens: 60_000,
      maxOutputTokens: 12_000,
    });
    expect(widened).toEqual({
      contextWindow: current.contextWindow,
      maxInputTokens: current.maxInputTokens,
      maxOutputTokens: current.maxOutputTokens,
    });
    expect(policy.model).toMatchObject({ contextWindow: 70_000, maxInputTokens: 50_000, maxOutputTokens: 8_000 });
    // The frozen policy legitimately retains the registry map's "registry-only": 90_000 entry,
    // so a blanket substring ban cannot prove the observed clamp stayed out. Prove non-mutation
    // instead: deep-frozen snapshot equality across both clamp calls, exact model caps, the
    // registry-only entry retained, and no observed fields on the model projection.
    const beforeSnapshot = JSON.stringify(policy);
    clampObservedModelLimits(policy.model, { contextWindow: 90_000, maxInputTokens: 60_000, maxOutputTokens: 12_000 });
    clampObservedModelLimits(policy.model, { contextWindow: 40_000, maxInputTokens: 30_000, maxOutputTokens: 4_000 });
    expect(JSON.stringify(policy)).toBe(beforeSnapshot);
    expect(policy.provider.modelContextWindows?.["registry-only"]).toBe(90_000);
    expect(policy.model).not.toHaveProperty("observedContextWindow");
  });

  test("hard pins outrank explicit model adapters and registry wire defaults", () => {
    const modelId = Object.keys(captureWireAdapterHardPins("opencode-go"))[0]!;
    const entry = registry({
      id: "opencode-go",
      modelWireDefaults: { [modelId]: "openai-responses" },
    });
    const policy = resolveModelPolicy({
      providerName: "opencode-go",
      modelId,
      provider: provider({ modelAdapters: { [modelId]: "openai-chat" } }),
      registryEntry: entry,
      transportMatchedRegistry: true,
    });
    expect(policy.model.adapter).toBe("anthropic");
    expect(policy.provenance.model.adapter).toBe("hard-pin");
    expect(policy.model.adapter).toBe(resolveWireProtocolOverride(
      "opencode-go",
      modelId,
      provider({ modelAdapters: { [modelId]: "openai-chat" } }),
    ).adapter);
  });

  test("explicit wire override beats a registry default and an explicit provider adapter opts out", () => {
    const entry = registry({ modelWireDefaults: { [MODEL]: "openai-responses" } });
    const explicit = resolve(provider({ modelAdapters: { [MODEL]: "openai-responses" } }), entry);
    const optOut = resolve(provider({ modelAdapters: { [MODEL]: "openai-chat" } }), entry);
    expect(explicit.model.adapter).toBe("openai-responses");
    expect(explicit.provenance.model.adapter).toBe("operator");
    expect(optOut.model.adapter).toBe("openai-chat");
    expect(optOut.provenance.model.adapter).toBe("operator");
  });

  test("captured alias decisions preserve explicit null and registry provenance", () => {
    const disabled = resolveModelPolicy({
      providerName: "fixture-provider",
      modelId: MODEL,
      provider: provider(),
      registryEntry: registry(),
      transportMatchedRegistry: true,
      effectiveAlias: null,
      effectiveAliasSource: "operator",
    });
    const capturedRegistry = resolveModelPolicy({
      providerName: "fixture-provider",
      modelId: MODEL,
      provider: provider(),
      registryEntry: registry(),
      transportMatchedRegistry: true,
      effectiveAlias: "registry-alias",
      effectiveAliasSource: "registry",
    });
    expect(disabled.effectiveAlias).toBeNull();
    expect(disabled.provenance.alias).toBe("operator");
    expect(capturedRegistry.effectiveAlias).toBe("registry-alias");
    expect(capturedRegistry.provenance.alias).toBe("registry");
  });

  test("captured registry alias matches the current collision-aware decision", () => {
    const entry = PROVIDER_REGISTRY.find(candidate => candidate.alias !== undefined)!;
    const configured = provider({ adapter: entry.adapter, baseUrl: entry.baseUrl, authMode: entry.authKind });
    const config = { providers: { [entry.id]: configured } };
    const current = effectiveProviderAliasDecision(entry.id, configured, config);
    const policy = resolveModelPolicy({
      providerName: entry.id,
      modelId: entry.defaultModel ?? "fixture-model",
      provider: configured,
      registryEntry: entry,
      transportMatchedRegistry: true,
      effectiveAlias: current,
      effectiveAliasSource: "registry",
    });
    expect(policy.effectiveAlias).toBe(current);
    expect(policy.provenance.alias).toBe("registry");
  });

  test("model alias policy resolves against the post-alias native identity", () => {
    const configured = provider({ modelAliases: { [MODEL]: "short-selector" } });
    const resolved = resolveModelAlias({ defaultModelAliases: false }, configured, [MODEL], "short-selector");
    expect(resolved).toBe(MODEL);
    const policy = resolveModelPolicy({
      providerName: "fixture-provider",
      modelId: resolved!,
      provider: configured,
      registryEntry: registry(),
      transportMatchedRegistry: true,
    });
    expect(policy.modelId).toBe(MODEL);
    expect(policy.model.contextWindow).toBe(100_000);
  });

  test("virtual model policy resolves against the post-rewrite wire identity", () => {
    const entry = PROVIDER_REGISTRY.find(candidate => candidate.virtualModels !== undefined)!;
    const selectedModelId = Object.keys(entry.virtualModels!)[0]!;
    const resolution = resolveOpenAiVirtualModel(entry.id, selectedModelId)!;
    const configured = provider({ adapter: entry.adapter, baseUrl: entry.baseUrl, authMode: entry.authKind });
    const policy = resolveModelPolicy({
      providerName: entry.id,
      modelId: resolution.wireModelId,
      provider: configured,
      registryEntry: entry,
      transportMatchedRegistry: true,
    });
    expect(policy.modelId).toBe(resolution.wireModelId);
    expect(policy.modelId).not.toBe(resolution.selectedModelId);
  });

  test("repeat resolution is deeply equal, frozen, and detached", () => {
    const configured = provider({ modelInputModalities: { [MODEL]: ["text"] } });
    const entry = registry();
    const input = {
      providerName: "fixture-provider",
      modelId: MODEL,
      provider: configured,
      registryEntry: entry,
      transportMatchedRegistry: true,
    } as const;
    const first = resolveModelPolicy(input);
    const second = resolveModelPolicy(input);
    expect(first).toEqual(second);
    expect(first).not.toBe(second);
    expect(first.provider).not.toBe(second.provider);
    expect(first.model).not.toBe(second.model);
    expect(first.model.inputModalities).not.toBe(second.model.inputModalities);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(second)).toBe(true);
  });

  test("stale direct-effort budget classification matches current route repair", () => {
    const entry = PROVIDER_REGISTRY.find(candidate => candidate.id === "alibaba-token-plan")!;
    const directModel = entry.directReasoningEffortModels![0]!;
    const configured = provider({
      adapter: entry.adapter,
      baseUrl: entry.baseUrl,
      authMode: entry.authKind,
      thinkingBudgetModels: [directModel, ...(entry.thinkingBudgetModels ?? [])],
    });
    const current = routedProviderConfig(entry.id, configured);
    const policy = resolveModelPolicy({
      providerName: entry.id, modelId: directModel, provider: configured,
      registryEntry: entry, transportMatchedRegistry: true,
    });
    expect(policy.provider.thinkingBudgetModels).toEqual(current.thinkingBudgetModels);
    expect(policy.provider.modelReasoningEfforts?.[directModel]).toEqual(current.modelReasoningEfforts?.[directModel]);
    expect(policy.provider.modelDefaultReasoningEfforts?.[directModel]).toEqual(current.modelDefaultReasoningEfforts?.[directModel]);
    expect(policy.provider.modelReasoningEffortMap?.[directModel]).toEqual(current.modelReasoningEffortMap?.[directModel]);
  });

  test.each(["cline-pass", "mimo-free"])("%s stale live discovery matches static route authority", id => {
    const entry = PROVIDER_REGISTRY.find(candidate => candidate.id === id)!;
    const configured = provider({ adapter: entry.adapter, baseUrl: entry.baseUrl, authMode: entry.authKind, liveModels: true });
    const current = routedProviderConfig(id, configured);
    const policy = resolveModelPolicy({
      providerName: id, modelId: entry.defaultModel ?? MODEL, provider: configured,
      registryEntry: entry, transportMatchedRegistry: true,
      effectiveAuth: { authMode: current.authMode! },
    });
    expect(policy.provider.liveModels).toBe(current.liveModels);
    expect(policy.provider.liveModels).toBe(false);
  });

  test("historical ClinePass ladder matches current route repair", () => {
    const entry = PROVIDER_REGISTRY.find(candidate => candidate.id === "cline-pass")!;
    const configured = provider({
      adapter: entry.adapter, baseUrl: entry.baseUrl, authMode: entry.authKind,
      reasoningWireFormat: "gateway-object", reasoningEfforts: ["low"],
    });
    const current = routedProviderConfig(entry.id, configured);
    const policy = resolveModelPolicy({
      providerName: entry.id, modelId: entry.defaultModel!, provider: configured,
      registryEntry: entry, transportMatchedRegistry: true,
    });
    expect(policy.provider.reasoningEfforts).toEqual(current.reasoningEfforts);
  });

  test("custom ClinePass destination keeps an intentional low-only gateway ladder", () => {
    const entry = PROVIDER_REGISTRY.find(candidate => candidate.id === "cline-pass")!;
    const configured = provider({
      adapter: entry.adapter,
      baseUrl: "https://custom-cline-pass.invalid/v1",
      authMode: entry.authKind,
      reasoningWireFormat: "gateway-object",
      reasoningEfforts: ["low"],
    });
    const current = routedProviderConfig(entry.id, configured);
    const policy = resolveModelPolicy({
      providerName: entry.id,
      modelId: entry.defaultModel!,
      provider: configured,
      registryEntry: entry,
      transportMatchedRegistry: false,
    });
    expect(policy.provider.reasoningEfforts).toEqual(current.reasoningEfforts);
    expect(policy.provider.reasoningEfforts).toEqual(["low"]);
    expect(policy.provenance.provider.reasoningEfforts).toBe("operator");
  });

  test("Anthropic numeric-family context matches current catalog fallback", () => {
    const entry = PROVIDER_REGISTRY.find(candidate => (
      candidate.adapter === "anthropic" && Object.keys(candidate.modelContextWindows ?? {}).length > 0
    ))!;
    const family = Object.keys(entry.modelContextWindows!)[0]!;
    const pointRelease = `${family}-20260919`;
    const configured = provider({
      adapter: entry.adapter, baseUrl: entry.baseUrl, authMode: entry.authKind,
      modelContextWindows: { ...entry.modelContextWindows },
    });
    const current = applyProviderConfigHints(entry.id, configured, { provider: entry.id, id: pointRelease });
    const policy = resolveModelPolicy({
      providerName: entry.id, modelId: pointRelease, provider: configured,
      registryEntry: entry, transportMatchedRegistry: true,
    });
    expect(policy.model.contextWindow).toBe(current.contextWindow);
  });

  test("resolved max input never exceeds the resolved context", () => {
    const configured = provider({ modelContextWindows: { [MODEL]: 70_000 }, modelMaxInputTokens: { [MODEL]: 90_000 } });
    const policy = resolveModelPolicy({
      providerName: "custom", modelId: MODEL,
      provider: configured,
      transportMatchedRegistry: false,
    });
    const current = applyProviderConfigHints("custom", configured, { provider: "custom", id: MODEL });
    expect(policy.model.maxInputTokens).toBe(current.maxInputTokens);
    expect(policy.model).toMatchObject({ contextWindow: 70_000, maxInputTokens: 70_000 });
    expect(clampObservedModelLimits(policy.model, { maxInputTokens: 80_000 }))
      .toMatchObject({ contextWindow: 70_000, maxInputTokens: 70_000 });
  });

  test("override URL rejection and template fallback match current routing", () => {
    const entry = PROVIDER_REGISTRY.find(candidate => candidate.allowBaseUrlOverride === true)!;
    const configured = provider({ adapter: entry.adapter, baseUrl: "{unresolved}", authMode: entry.authKind });
    expect(() => routedProviderConfig(entry.id, configured)).toThrow(/Invalid baseUrl/);
    expect(() => resolveModelPolicy({
      providerName: entry.id, modelId: entry.defaultModel ?? MODEL, provider: configured,
      registryEntry: entry, transportMatchedRegistry: true,
    })).toThrow(/Invalid baseUrl/);
    const template = registry({ baseUrl: "https://{region}.invalid/v1", allowBaseUrlOverride: false });
    const fallback = resolveModelPolicy({
      providerName: template.id, modelId: MODEL,
      provider: provider({ baseUrl: "{unresolved}" }), registryEntry: template, transportMatchedRegistry: true,
    });
    expect(fallback.provider.baseUrl).toBe(template.baseUrl);
    expect(fallback.provenance.provider.baseUrl).toBe("registry");
  });

  test("absent override URL matches current Invalid baseUrl oracle while templates fall back", () => {
    const entry = PROVIDER_REGISTRY.find(candidate => candidate.allowBaseUrlOverride === true)!;
    const absent = { adapter: entry.adapter, authMode: entry.authKind } as OcxProviderConfig;
    expect(() => routedProviderConfig(entry.id, absent))
      .toThrow(`Invalid baseUrl for provider "${entry.id}": expected a nonblank URL without unresolved placeholders`);
    expect(() => resolveModelPolicy({
      providerName: entry.id,
      modelId: entry.defaultModel ?? MODEL,
      provider: absent,
      registryEntry: entry,
      transportMatchedRegistry: true,
    })).toThrow(`Invalid baseUrl for provider "${entry.id}": expected a nonblank URL without unresolved placeholders`);
    const template = registry({ baseUrl: "https://{region}.invalid/v1", allowBaseUrlOverride: false });
    const templateAbsent = { adapter: template.adapter, authMode: template.authKind } as OcxProviderConfig;
    const fallback = resolveModelPolicy({
      providerName: template.id,
      modelId: MODEL,
      provider: templateAbsent,
      registryEntry: template,
      transportMatchedRegistry: true,
    });
    expect(fallback.provider.baseUrl).toBe(template.baseUrl);
    expect(fallback.provenance.provider.baseUrl).toBe("registry");
  });

  test("captured key-auth service-tier overlay matches current authority and preserves false", () => {
    const entry = PROVIDER_REGISTRY.find(candidate => candidate.keyAuthServiceTier !== undefined)!;
    const modelId = Object.keys(entry.keyAuthServiceTier?.modelSupportsServiceTier ?? entry.modelSupportsServiceTier ?? {})[0] ?? MODEL;
    const keyConfigured = provider({ adapter: entry.adapter, baseUrl: entry.baseUrl, authMode: "key" });
    const keyAuthority = captureFastPolicyAuthority(entry.id, keyConfigured, true);
    const keyPolicy = resolveModelPolicy({
      providerName: entry.id, modelId, provider: keyConfigured,
      registryEntry: entry, transportMatchedRegistry: true, effectiveAuth: { authMode: "key" },
    });
    const oauthPolicy = resolveModelPolicy({
      providerName: entry.id, modelId,
      provider: provider({ adapter: entry.adapter, baseUrl: entry.baseUrl, authMode: "oauth" }),
      registryEntry: entry, transportMatchedRegistry: true, effectiveAuth: { authMode: "oauth" },
    });
    expect(keyPolicy.provider.supportsServiceTier).toBe(keyAuthority.capability.provider);
    expect(keyPolicy.provider.supportsServiceTier).not.toBe(oauthPolicy.provider.supportsServiceTier);
    const configured = provider({
      adapter: entry.adapter, baseUrl: entry.baseUrl, authMode: "key",
      supportsServiceTier: false, chatServiceTier: false,
      modelSupportsServiceTier: { [modelId]: false },
    });
    const authority = captureFastPolicyAuthority(entry.id, configured, true);
    const policy = resolveModelPolicy({
      providerName: entry.id, modelId, provider: configured,
      registryEntry: entry, transportMatchedRegistry: true, effectiveAuth: { authMode: "key" },
    });
    expect(policy.provider.supportsServiceTier).toBe(authority.capability.provider);
    expect(policy.provider.chatServiceTier).toBe(authority.capability.chatServiceTier);
    expect(policy.model.supportsServiceTier).toBe(authority.capability.models[modelId]);
    expect(policy.model.supportsServiceTier).toBe(false);
  });

  test("unlisted key-auth model inherits provider service tier with registry provenance", () => {
    const entry = PROVIDER_REGISTRY.find(candidate => candidate.id === "xai")!;
    const modelId = "grok-4.20-multi-agent-0309";
    expect(entry.modelSupportsServiceTier?.[modelId]).toBeUndefined();
    const configured = provider({ adapter: entry.adapter, baseUrl: entry.baseUrl, authMode: "key" });
    const authority = captureFastPolicyAuthority(entry.id, configured, true);
    const policy = resolveModelPolicy({
      providerName: entry.id,
      modelId,
      provider: configured,
      registryEntry: entry,
      transportMatchedRegistry: true,
      effectiveAuth: { authMode: "key" },
    });
    expect(policy.model.supportsServiceTier).toBe(authority.capability.provider);
    expect(policy.model.supportsServiceTier).toBe(true);
    expect(policy.provenance.model.supportsServiceTier).toBe("registry");
  });

  test("provider default output fallback and provenance match current route", () => {
    const entry = PROVIDER_REGISTRY.find(candidate => candidate.defaultMaxOutputTokens !== undefined)!;
    const configured = provider({ adapter: entry.adapter, baseUrl: entry.baseUrl, authMode: entry.authKind });
    const current = routedProviderConfig(entry.id, configured);
    const policy = resolveModelPolicy({
      providerName: entry.id, modelId: entry.defaultModel ?? MODEL, provider: configured,
      registryEntry: entry, transportMatchedRegistry: true,
    });
    expect(policy.model.maxOutputTokens).toBe(current.defaultMaxOutputTokens);
    expect(policy.provenance.model.maxOutputTokens).toBe("registry");
  });

  test("lower-cap merge is scoped to the canonical API-key provider", () => {
    const apiEntry = PROVIDER_REGISTRY.find(candidate => candidate.id === "openai-apikey")!;
    const apiModel = Object.keys(apiEntry.modelMaxInputTokens ?? {})[0]!;
    const apiConfigured = provider({
      adapter: apiEntry.adapter, baseUrl: apiEntry.baseUrl, authMode: apiEntry.authKind,
      modelContextWindows: { [apiModel]: apiEntry.modelContextWindows![apiModel]! + 1_000 },
      modelMaxInputTokens: { [apiModel]: apiEntry.modelMaxInputTokens![apiModel]! + 1_000 },
    });
    const apiCurrent = routedProviderConfig(apiEntry.id, apiConfigured);
    const api = resolveModelPolicy({
      providerName: apiEntry.id, modelId: apiModel, provider: apiConfigured,
      registryEntry: apiEntry, transportMatchedRegistry: true,
    });
    expect(api.model.contextWindow).toBe(apiCurrent.modelContextWindows?.[apiModel]);
    expect(api.model.maxInputTokens).toBe(apiCurrent.modelMaxInputTokens?.[apiModel]);
    const entry = PROVIDER_REGISTRY.find(candidate => (
      candidate.id !== "openai-apikey" && Object.keys(candidate.modelContextWindows ?? {}).length > 0
    ))!;
    const modelId = Object.keys(entry.modelContextWindows!)[0]!;
    const configured = provider({
      adapter: entry.adapter, baseUrl: entry.baseUrl, authMode: entry.authKind,
      modelContextWindows: { [modelId]: entry.modelContextWindows![modelId]! + 1_000 },
    });
    const ordinaryCurrent = routedProviderConfig(entry.id, configured);
    const ordinary = resolveModelPolicy({
      providerName: entry.id, modelId, provider: configured,
      registryEntry: entry, transportMatchedRegistry: true,
    });
    expect(ordinary.model.contextWindow).toBe(ordinaryCurrent.modelContextWindows?.[modelId]);
  });

  test("selected base URL carries operator provenance", () => {
    const entry = PROVIDER_REGISTRY.find(candidate => candidate.allowBaseUrlOverride === true)!;
    const configured = provider({
      adapter: entry.adapter, baseUrl: "https://operator.invalid/v1", authMode: entry.authKind,
    });
    const current = routedProviderConfig(entry.id, configured);
    const policy = resolveModelPolicy({
      providerName: entry.id, modelId: MODEL, provider: configured,
      registryEntry: entry, transportMatchedRegistry: true,
    });
    expect(policy.provider.baseUrl).toBe(current.baseUrl);
    expect(policy.provenance.provider.baseUrl).toBe("operator");
  });

  test("result is detached, recursively frozen, and excludes mutable request evidence", () => {
    const configured = provider({
      apiKey: "secret-value",
      _apiKeyAttempt: { entryId: "account-like-private-id" },
      modelInputModalities: { [MODEL]: ["text"] },
    });
    const entry = registry();
    const policy = resolve(configured, entry);
    configured.modelInputModalities![MODEL]!.push("audio");
    entry.modelContextWindows![MODEL] = 1;
    expect(policy.model.inputModalities).toEqual(["text"]);
    expect(policy.model.contextWindow).toBe(100_000);
    expect(Object.isFrozen(policy)).toBe(true);
    expect(Object.isFrozen(policy.provider)).toBe(true);
    expect(Object.isFrozen(policy.model.inputModalities)).toBe(true);
    expect(JSON.stringify(policy)).not.toContain("secret-value");
    expect(JSON.stringify(policy)).not.toContain("account-like-private-id");
  });

  test("case-varied modelReasoningEffortMap override claims the registry row", () => {
    const entry = registry({
      modelReasoningEffortMap: { [MODEL]: { low: "registry-low", xhigh: "registry-xhigh" } },
    });
    const configured = provider({
      modelReasoningEffortMap: { "VENDOR/Model-A": { xhigh: "custom" } },
    });
    const policy = resolve(configured, entry);
    const map = policy.provider.modelReasoningEffortMap;
    expect(map).not.toHaveProperty(MODEL);
    expect(map?.["VENDOR/Model-A"]).toEqual({ low: "registry-low", xhigh: "custom" });
    // The folded runtime lookup must resolve the operator row, not a registry-spelled shadow.
    expect(modelRecordValue(map, MODEL)).toEqual({ low: "registry-low", xhigh: "custom" });
  });

  test("case-varied operator key reports operator provenance for the folded model id", () => {
    const entry = registry({
      modelContextWindows: { "claude-opus-5": 200_000 },
    });
    const configured = provider({
      modelContextWindows: { "Claude-Opus-5": 150_000 },
    });
    const policy = resolveModelPolicy({
      providerName: "anthropic",
      modelId: "claude-opus-5",
      provider: configured,
      registryEntry: entry,
      transportMatchedRegistry: true,
    });
    expect(policy.model.contextWindow).toBe(150_000);
    expect(policy.provenance.model.contextWindow).toBe("operator");
  });

  test.each([50_000, 150_000])("case-varied API-key caps retain the lower limit for operator cap %i", (cap) => {
    const operatorKey = "VENDOR/Model-A";
    const entry = registry({ id: "openai-apikey" });
    const configured = provider({
      modelContextWindows: { [operatorKey]: cap },
      modelMaxInputTokens: { [operatorKey]: cap - 10_000 },
    });
    for (const modelId of [MODEL, operatorKey, "Vendor/model-a"]) {
      const policy = resolveModelPolicy({
        providerName: "openai-apikey", modelId, provider: configured,
        registryEntry: entry, transportMatchedRegistry: true,
      });
      expect(policy.model.contextWindow).toBe(Math.min(100_000, cap));
      expect(policy.model.maxInputTokens).toBe(Math.min(80_000, cap - 10_000));
      expect(policy.provider.modelContextWindows).not.toHaveProperty(MODEL);
      expect(policy.provider.modelMaxInputTokens).not.toHaveProperty(MODEL);
      expect(policy.provenance.model.contextWindow).toBe("operator");
      expect(policy.provenance.model.maxInputTokens).toBe("operator");
      expect(policy.provider.modelContextWindows?.["registry-only"]).toBe(90_000);
    }
    expect(configured.modelContextWindows).toEqual({ [operatorKey]: cap });
    expect(entry.modelContextWindows?.[MODEL]).toBe(100_000);
  });
});

describe("independent reasoning policy", () => {
  const id = "synthetic-reasoner";
  const entry: ProviderRegistryEntry = {
    id: "synthetic-reasoner", label: "Synthetic reasoner", adapter: "openai-chat",
    baseUrl: "https://synthetic.example.test/v1", authKind: "key",
    reasoningEfforts: ["low", "medium", "high"],
    modelCapabilities: { [id]: {
      supportsReasoning: true, supportsThinkingToggle: true, supportsReasoningEffort: false, defaultThinkingEnabled: true,
    } },
    thinkingToggleModels: [id],
  };
  test("registry axes fill beneath exact operator axes without synthetic strength defaults", () => {
    const provider: OcxProviderConfig = { adapter: entry.adapter, baseUrl: entry.baseUrl,
      modelCapabilities: { [id]: { supportsThinkingToggle: false, defaultThinkingEnabled: false } },
      modelReasoningEfforts: { [id]: ["low", "high"] }, modelDefaultReasoningEfforts: { [id]: "high" } };
    const policy = resolveModelPolicy({ providerName: "synthetic", modelId: id, provider, registryEntry: entry, transportMatchedRegistry: true });
    expect(policy.model).toMatchObject({ supportsReasoning: true, supportsThinkingToggle: false,
      supportsReasoningEffort: false, defaultThinkingEnabled: false, reasoningEfforts: [] });
    expect(policy.model.defaultReasoningEffort).toBeUndefined();
    expect(policy.provider.modelReasoningEfforts?.[id]).toEqual(["low", "high"]);
    expect(policy.provenance.model.supportsThinkingToggle).toBe("operator-capability");
    expect(policy.provenance.model.supportsReasoningEffort).toBe("registry");
    expect(entry.modelCapabilities?.[id]?.supportsThinkingToggle).toBe(true);
  });
  test.each(["synthetic-reasoner", "SYNTHETIC-REASONER"])("case-varied capability overrides remain authoritative for %s", modelId => {
    const provider: OcxProviderConfig = { adapter: entry.adapter, baseUrl: entry.baseUrl,
      modelCapabilities: { [id.toUpperCase()]: { supportsThinkingToggle: false, defaultThinkingEnabled: false } } };
    const policy = resolveModelPolicy({ providerName: "synthetic", modelId, provider, registryEntry: entry, transportMatchedRegistry: true });
    expect(policy.model).toMatchObject({ supportsReasoning: true, supportsThinkingToggle: false,
      supportsReasoningEffort: false, defaultThinkingEnabled: false });
    expect(policy.provenance.model.supportsThinkingToggle).toBe("operator-capability");
    expect(policy.provenance.model.supportsReasoningEffort).toBe("registry");
    expect(Object.keys(policy.provider.modelCapabilities ?? {})).toHaveLength(1);
    const overlay = resolveModelPolicy({ providerName: "synthetic", modelId, provider, registryEntry: entry,
      transportMatchedRegistry: true, modelCapabilities: { defaultThinkingEnabled: true } });
    expect(overlay.model).toMatchObject({ supportsReasoning: true, supportsThinkingToggle: false,
      supportsReasoningEffort: false, defaultThinkingEnabled: true });
    expect(entry.modelCapabilities?.[id]?.supportsThinkingToggle).toBe(true);
    expect(provider.modelCapabilities?.[id.toUpperCase()]).toEqual({ supportsThinkingToggle: false, defaultThinkingEnabled: false });
  });
  test("case-folded capability declarations govern discovered rows without changing unknown legacy evidence", () => {
    const provider: OcxProviderConfig = {
      adapter: entry.adapter,
      baseUrl: entry.baseUrl,
      modelCapabilities: { M: { supportsReasoning: false } },
    };
    const discovered = {
      provider: "synthetic",
      id: "m",
      supportsReasoning: true,
      supportsThinkingToggle: true,
      supportsReasoningEffort: true,
      reasoningEfforts: ["low", "high"],
    };
    const policy = resolveModelPolicy({ providerName: "synthetic", modelId: "m", provider, registryEntry: entry, transportMatchedRegistry: true });
    expect(policy.model).toMatchObject({ supportsReasoning: false, supportsThinkingToggle: false, supportsReasoningEffort: false });
    expect(applyProviderConfigHints("synthetic", provider, discovered)).toMatchObject({
      supportsReasoning: false,
      supportsThinkingToggle: false,
      supportsReasoningEffort: false,
      reasoningEfforts: [],
    });
    expect(applyProviderConfigHints("synthetic", { adapter: entry.adapter, baseUrl: entry.baseUrl }, discovered)).toMatchObject(discovered);
  });

  test("NanoGPT reasoning models reserve their advertised output cap from effective context", () => {
    const nanoGpt: OcxProviderConfig = {
      adapter: "openai-chat",
      baseUrl: "https://nano-gpt.com/api/v1",
      apiKey: "test-nanogpt-headroom",
    };
    const model = {
      provider: "nanogpt",
      id: "deepseek/deepseek-v4.1-flash-1214-uncensored:thinking",
      contextWindow: 1_048_576,
      maxOutputTokens: 256_000,
      reasoningEfforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
      capabilities: ["vision", "reasoning", "tools"],
    };
    const hinted = applyProviderConfigHints("nanogpt", nanoGpt, model);
    expect(hinted).toMatchObject({
      contextWindow: 792_576,
      maxInputTokens: 792_576,
      maxOutputTokens: 256_000,
    });
    expect(applyProviderConfigHints("nanogpt", nanoGpt, hinted)).toMatchObject({ contextWindow: 792_576, maxInputTokens: 792_576 });
    expect(applyProviderConfigHints("nanogpt", { ...nanoGpt, modelMaxInputTokens: { [model.id]: 100_000 } }, model).maxInputTokens).toBe(100_000);
    const entry: Record<string, unknown> = {};
    applyCatalogModelMetadata(entry, hinted);
    expect(entry).toMatchObject({
      context_window: 792_576,
      max_context_window: 792_576,
      auto_compact_token_limit: 713_318,
    });

    expect(applyProviderConfigHints("nanogpt", nanoGpt, { ...model, supportsReasoning: false }).contextWindow).toBe(1_048_576);
    expect(applyProviderConfigHints("nanogpt", nanoGpt, { ...model, maxOutputTokens: 900_000 }).contextWindow).toBe(1_048_576);
    expect(applyProviderConfigHints("gateway", { adapter: "openai-chat", baseUrl: "https://gateway.example/v1" }, model).contextWindow).toBe(1_048_576);
  });
  test.each(["operator", "registry"])("%s noReasoningModels remains authoritative over every independent declaration", source => {
    const provider: OcxProviderConfig = { adapter: entry.adapter, baseUrl: entry.baseUrl,
      modelCapabilities: { [id]: { supportsThinkingToggle: true } },
      ...(source === "operator" ? { noReasoningModels: [id] } : {}) };
    const registryEntry = source === "registry" ? { ...entry, noReasoningModels: [id] } : entry;
    const policy = resolveModelPolicy({ providerName: "synthetic", modelId: id, provider, registryEntry, transportMatchedRegistry: true });
    expect(policy.model).toMatchObject({ supportsReasoning: false, supportsThinkingToggle: false,
      supportsReasoningEffort: false, defaultThinkingEnabled: false, reasoningEfforts: [] });
    expect(policy.provenance.model).toMatchObject({ supportsReasoning: source, supportsThinkingToggle: source,
      supportsReasoningEffort: source, defaultThinkingEnabled: source });
  });

  test("Responses compatibility axes keep exact model spelling across enrichment", () => {
    const upperModel = MODEL.toUpperCase();
    const policyFor = (reverse: boolean, modelId: string) => {
      const registryRows = Object.fromEntries((reverse
        ? [
          [upperModel, { responsesOutputEncryptedContent: false, responsesWebSearchContentTypes: true }],
          [MODEL, { responsesOutputEncryptedContent: true, responsesWebSearchContentTypes: true }],
        ]
        : [
          [MODEL, { responsesOutputEncryptedContent: true, responsesWebSearchContentTypes: true }],
          [upperModel, { responsesOutputEncryptedContent: false, responsesWebSearchContentTypes: true }],
        ]));
      const operatorRows = Object.fromEntries((reverse
        ? [
          [upperModel, { responsesOutputEncryptedContent: true, responsesWebSearchContentTypes: false, supportsThinkingToggle: true }],
          [MODEL, { responsesOutputEncryptedContent: false, supportsReasoning: true }],
        ]
        : [
          [MODEL, { responsesOutputEncryptedContent: false, supportsReasoning: true }],
          [upperModel, { responsesOutputEncryptedContent: true, responsesWebSearchContentTypes: false, supportsThinkingToggle: true }],
        ]));
      return resolveModelPolicy({
        providerName: "fixture-provider",
        modelId,
        provider: provider({ modelCapabilities: operatorRows }),
        registryEntry: registry({ modelCapabilities: registryRows }),
        transportMatchedRegistry: true,
      });
    };

    for (const reverse of [false, true]) {
      const lower = policyFor(reverse, MODEL);
      const upper = policyFor(reverse, upperModel);
      expect(lower.model).toMatchObject({
        responsesOutputEncryptedContent: false,
        responsesWebSearchContentTypes: true,
        supportsReasoning: true,
        supportsThinkingToggle: true,
      });
      expect(upper.model).toMatchObject({
        responsesOutputEncryptedContent: true,
        responsesWebSearchContentTypes: false,
        supportsReasoning: true,
        supportsThinkingToggle: true,
      });
      const isolated = resolveModelPolicy({
        providerName: "other-provider",
        modelId: MODEL,
        provider: provider(),
        registryEntry: registry({ id: "other-provider", modelCapabilities: { [MODEL]: { supportsReasoning: true } } }),
        transportMatchedRegistry: true,
      });
      expect(isolated.model.responsesOutputEncryptedContent).toBeUndefined();
      expect(isolated.model.responsesWebSearchContentTypes).toBeUndefined();
    }
  });

const RESPONSE_COMPATIBILITY_AXES = [
  "responsesOutputEncryptedContent",
  "responsesWebSearchContentTypes",
] as const;
const LEGACY_MODEL_SPELLING = MODEL.toUpperCase();
const CAPABILITY_FIXTURE_PROVIDER = "unregistered-capability-fixture";
type ModelCapabilityRow = NonNullable<OcxProviderConfig["modelCapabilities"]>[string];
const LEGACY_CAPABILITIES = {
  responsesCustomTools: true,
  inputModalities: ["text", "image"],
  supportsReasoning: true,
  supportsThinkingToggle: true,
  supportsReasoningEffort: true,
  defaultThinkingEnabled: false,
};

function enrichedFixture(
  axis?: typeof RESPONSE_COMPATIBILITY_AXES[number],
  reverseDeclarationOrder = false,
): OcxProviderConfig {
  const exactCapabilities: ModelCapabilityRow = axis ? { [axis]: false } : {};
  const declarations: Array<[string, ModelCapabilityRow]> = [[LEGACY_MODEL_SPELLING, { ...LEGACY_CAPABILITIES }]];
  if (axis) declarations.push([MODEL, exactCapabilities]);
  const orderedDeclarations = reverseDeclarationOrder ? declarations.reverse() : declarations;
  const configured = provider({
    modelCapabilities: Object.fromEntries(orderedDeclarations),
    modelAdapters: { [MODEL]: "openai-responses", [LEGACY_MODEL_SPELLING]: "openai-chat" },
  });
  // This unknown-provider path is the runtime enrichment used for custom providers.
  enrichProviderFromRegistry(CAPABILITY_FIXTURE_PROVIDER, configured);
  return configured;
}

function legacyOnlyFixture(): OcxProviderConfig {
  const configured = provider({
    modelCapabilities: { [LEGACY_MODEL_SPELLING]: { ...LEGACY_CAPABILITIES } },
    modelAdapters: { [MODEL]: "openai-responses", [LEGACY_MODEL_SPELLING]: "openai-chat" },
  });
  enrichProviderFromRegistry(CAPABILITY_FIXTURE_PROVIDER, configured);
  return configured;
}

function emptyRowFixture(reverseDeclarationOrder: boolean): OcxProviderConfig {
  const declarations: Array<[string, ModelCapabilityRow]> = [
    [LEGACY_MODEL_SPELLING, { ...LEGACY_CAPABILITIES }],
    [MODEL, {}],
  ];
  const orderedDeclarations = reverseDeclarationOrder ? declarations.reverse() : declarations;
  const configured = provider({
    modelCapabilities: Object.fromEntries(orderedDeclarations),
    modelAdapters: { [MODEL]: "openai-responses", [LEGACY_MODEL_SPELLING]: "openai-chat" },
  });
  enrichProviderFromRegistry(CAPABILITY_FIXTURE_PROVIDER, configured);
  return configured;
}

function observeLegacyProjection(configured: OcxProviderConfig, modelId: string) {
  const policy = captureRouteStaticPolicy(CAPABILITY_FIXTURE_PROVIDER, modelId, configured);
  const catalog = applyProviderConfigHints(
    CAPABILITY_FIXTURE_PROVIDER,
    configured,
    { id: modelId, provider: CAPABILITY_FIXTURE_PROVIDER },
    undefined,
    undefined,
    undefined,
    undefined,
    false,
  );
  const selectedAdapter = resolveWireProtocolOverride(
    CAPABILITY_FIXTURE_PROVIDER,
    modelId,
    configured,
    "responses",
    policy,
  );
  return {
    policy: {
      supportsResponsesCustomTools: policy.model.supportsResponsesCustomTools,
      inputModalities: policy.model.inputModalities,
      supportsReasoning: policy.model.supportsReasoning,
      supportsThinkingToggle: policy.model.supportsThinkingToggle,
      supportsReasoningEffort: policy.model.supportsReasoningEffort,
      defaultThinkingEnabled: policy.model.defaultThinkingEnabled,
    },
    catalog: {
      inputModalities: catalog.inputModalities,
      supportsReasoning: catalog.supportsReasoning,
      supportsThinkingToggle: catalog.supportsThinkingToggle,
      supportsReasoningEffort: catalog.supportsReasoningEffort,
      defaultThinkingEnabled: catalog.defaultThinkingEnabled,
    },
    adapter: selectedAdapter.adapter,
  };
}

test("legacy policy, catalog, and adapter behavior keeps the populated legacy-key precedence", () => {
  for (const reverseDeclarationOrder of [false, true]) {
    const baseline = enrichedFixture(undefined, reverseDeclarationOrder);
    for (const modelId of [MODEL, LEGACY_MODEL_SPELLING]) {
      expect(observeLegacyProjection(baseline, modelId)).toEqual(absentRowParentProjection(modelId));
    }

    for (const axis of RESPONSE_COMPATIBILITY_AXES) {
      const configured = enrichedFixture(axis, reverseDeclarationOrder);
      for (const modelId of [MODEL, LEGACY_MODEL_SPELLING]) {
        const parentProjection = absentRowParentProjection(modelId);
        expect(observeLegacyProjection(baseline, modelId)).toEqual(parentProjection);
        expect(observeLegacyProjection(configured, modelId)).toEqual(parentProjection);
      }
      const onceEnrichedCapabilities = structuredClone(configured.modelCapabilities);
      enrichProviderFromRegistry(CAPABILITY_FIXTURE_PROVIDER, configured);
      expect(configured.modelCapabilities).toEqual(onceEnrichedCapabilities);
      for (const modelId of [MODEL, LEGACY_MODEL_SPELLING]) {
        expect(observeLegacyProjection(configured, modelId)).toEqual(absentRowParentProjection(modelId));
      }
    }
  }
});

function absentRowParentProjection(modelId: string) {
  const hasExactLegacyRow = modelId === LEGACY_MODEL_SPELLING;
  const modalities = hasExactLegacyRow ? ["text", "image"] : undefined;
  return {
    policy: {
      supportsResponsesCustomTools: hasExactLegacyRow ? true : undefined,
      inputModalities: modalities,
      supportsReasoning: true,
      supportsThinkingToggle: true,
      supportsReasoningEffort: true,
      defaultThinkingEnabled: false,
    },
    catalog: {
      inputModalities: modalities,
      supportsReasoning: true,
      supportsThinkingToggle: true,
      supportsReasoningEffort: true,
      defaultThinkingEnabled: false,
    },
    adapter: modelId === MODEL ? "openai-responses" : "openai-chat",
  };
}

function emptyRowParentProjection(modelId: string, reverseDeclarationOrder: boolean) {
  const canonicalModelId = reverseDeclarationOrder ? MODEL : LEGACY_MODEL_SPELLING;
  const hasExactLegacyRow = modelId === canonicalModelId;
  const modalities = hasExactLegacyRow ? ["text", "image"] : undefined;
  return {
    policy: {
      supportsResponsesCustomTools: hasExactLegacyRow ? true : undefined,
      inputModalities: modalities,
      supportsReasoning: true,
      supportsThinkingToggle: true,
      supportsReasoningEffort: true,
      defaultThinkingEnabled: false,
    },
    catalog: {
      inputModalities: modalities,
      supportsReasoning: true,
      supportsThinkingToggle: true,
      supportsReasoningEffort: true,
      defaultThinkingEnabled: false,
    },
    adapter: modelId === MODEL ? "openai-responses" : "openai-chat",
  };
}

test("legacy policy, catalog, and adapter behavior matches the parent with existing empty rows", () => {
  for (const reverseDeclarationOrder of [false, true]) {
    const configured = emptyRowFixture(reverseDeclarationOrder);
    for (const modelId of [MODEL, LEGACY_MODEL_SPELLING]) {
      expect(observeLegacyProjection(configured, modelId)).toEqual(
        emptyRowParentProjection(modelId, reverseDeclarationOrder),
      );
    }
  }
});

test("legacy fallback from a genuinely absent compatibility row matches the implementation parent", () => {
  const configured = legacyOnlyFixture();
  expect(Object.hasOwn(configured.modelCapabilities ?? {}, MODEL)).toBe(false);
  for (const modelId of [MODEL, LEGACY_MODEL_SPELLING]) {
    expect(observeLegacyProjection(configured, modelId)).toEqual(absentRowParentProjection(modelId));
  }
});

test("adding and clearing an absent compatibility row preserves parent legacy behavior", () => {
  for (const axis of RESPONSE_COMPATIBILITY_AXES) {
    for (const value of [true, false]) {
      for (const reverseDeclarationOrder of [false, true]) {
        const baseline = legacyOnlyFixture();
        expect(Object.hasOwn(baseline.modelCapabilities ?? {}, MODEL)).toBe(false);
        const legacyRows = Object.entries(baseline.modelCapabilities ?? {});
        const exactRow: ModelCapabilityRow = { [axis]: value };
        const declarations: Array<[string, ModelCapabilityRow]> = reverseDeclarationOrder
          ? [[MODEL, exactRow], ...legacyRows]
          : [...legacyRows, [MODEL, exactRow]];
        const configured = provider({
          modelCapabilities: mergeModelCapabilities(undefined, Object.fromEntries(declarations)),
          modelAdapters: { [MODEL]: "openai-responses", [LEGACY_MODEL_SPELLING]: "openai-chat" },
        });
        enrichProviderFromRegistry(CAPABILITY_FIXTURE_PROVIDER, configured);

        expect(Object.keys(configured.modelCapabilities ?? {})).toEqual([LEGACY_MODEL_SPELLING, MODEL]);
        for (const modelId of [MODEL, LEGACY_MODEL_SPELLING]) {
          expect(observeLegacyProjection(configured, modelId)).toEqual(absentRowParentProjection(modelId));
        }
        const exactPolicy = captureRouteStaticPolicy(CAPABILITY_FIXTURE_PROVIDER, MODEL, configured);
        const siblingPolicy = captureRouteStaticPolicy(CAPABILITY_FIXTURE_PROVIDER, LEGACY_MODEL_SPELLING, configured);
        expect((exactPolicy.model as Record<string, unknown>)[axis]).toBe(value);
        expect((siblingPolicy.model as Record<string, unknown>)[axis]).toBeUndefined();

        const exactCatalog = applyProviderConfigHints(
          CAPABILITY_FIXTURE_PROVIDER, configured, { id: MODEL, provider: CAPABILITY_FIXTURE_PROVIDER },
          undefined, undefined, undefined, undefined, false,
        );
        const siblingCatalog = applyProviderConfigHints(
          CAPABILITY_FIXTURE_PROVIDER, configured, { id: LEGACY_MODEL_SPELLING, provider: CAPABILITY_FIXTURE_PROVIDER },
          undefined, undefined, undefined, undefined, false,
        );
        expect(exactCatalog.webSearchToolType).toBe(axis === "responsesWebSearchContentTypes" && !value ? "text" : undefined);
        expect(siblingCatalog.webSearchToolType).toBeUndefined();

        const deleted = mergeModelCapabilities(configured.modelCapabilities, { [MODEL]: { [axis]: null } });
        if (deleted === undefined) delete configured.modelCapabilities;
        else configured.modelCapabilities = deleted;
        enrichProviderFromRegistry(CAPABILITY_FIXTURE_PROVIDER, configured);
        expect(configured.modelCapabilities).toEqual({ [LEGACY_MODEL_SPELLING]: LEGACY_CAPABILITIES });
        for (const modelId of [MODEL, LEGACY_MODEL_SPELLING]) {
          expect(observeLegacyProjection(configured, modelId)).toEqual(absentRowParentProjection(modelId));
        }
      }
    }
  }
});

test.each(RESPONSE_COMPATIBILITY_AXES)("exact %s reaches only its model through policy, catalog, and adapter selection", axis => {
  const configured = enrichedFixture(axis);
  const exactPolicy = captureRouteStaticPolicy(CAPABILITY_FIXTURE_PROVIDER, MODEL, configured);
  const siblingPolicy = captureRouteStaticPolicy(CAPABILITY_FIXTURE_PROVIDER, LEGACY_MODEL_SPELLING, configured);
  expect(configured.modelCapabilities?.[MODEL]?.[axis]).toBe(false);
  expect((exactPolicy.model as Record<string, unknown>)[axis]).toBe(false);
  expect((siblingPolicy.model as Record<string, unknown>)[axis]).toBeUndefined();

  const exactCatalog = applyProviderConfigHints(
    CAPABILITY_FIXTURE_PROVIDER,
    configured,
    { id: MODEL, provider: CAPABILITY_FIXTURE_PROVIDER },
    undefined,
    undefined,
    undefined,
    undefined,
    false,
  );
  const siblingCatalog = applyProviderConfigHints(
    CAPABILITY_FIXTURE_PROVIDER,
    configured,
    { id: LEGACY_MODEL_SPELLING, provider: CAPABILITY_FIXTURE_PROVIDER },
    undefined,
    undefined,
    undefined,
    undefined,
    false,
  );
  expect(exactCatalog.webSearchToolType).toBe(axis === "responsesWebSearchContentTypes" ? "text" : undefined);
  expect(siblingCatalog.webSearchToolType).toBeUndefined();
  expect(resolveWireProtocolOverride(CAPABILITY_FIXTURE_PROVIDER, MODEL, configured, "responses", exactPolicy).adapter)
    .toBe("openai-responses");
  expect(resolveWireProtocolOverride(CAPABILITY_FIXTURE_PROVIDER, LEGACY_MODEL_SPELLING, configured, "responses", siblingPolicy).adapter)
    .toBe("openai-chat");
});
});

test("Responses provenance follows each exact declaration independently", () => {
  const both = { responsesOutputEncryptedContent: false, responsesWebSearchContentTypes: true };
  const entry = registry({ modelCapabilities: { [MODEL]: both } });
  const sources = (output: string, search: string) => ({
    responsesOutputEncryptedContent: output, responsesWebSearchContentTypes: search,
  });
  for (const modelCapabilities of [
    { other: both }, { [MODEL.toUpperCase()]: both }, { [MODEL]: { supportsReasoning: true } },
  ]) {
    const policy = resolve(provider({ modelCapabilities }), entry);
    expect(policy.model).toMatchObject(both);
    expect(policy.provenance.model).toMatchObject(sources("registry", "registry"));
  }
  const configured = provider({ modelCapabilities: { [MODEL]: { responsesOutputEncryptedContent: true } } });
  expect(resolve(configured, entry).provenance.model).toMatchObject(sources("operator-capability", "registry"));
  expect(resolve(provider()).provenance.model).toMatchObject(sources("unknown", "unknown"));
  const captured = resolveModelPolicy({
    providerName: entry.id, provider: configured, modelId: MODEL, registryEntry: entry,
    transportMatchedRegistry: true, modelCapabilities: { responsesWebSearchContentTypes: false },
  });
  expect(captured.model.responsesWebSearchContentTypes).toBe(false);
  expect(captured.provenance.model).toMatchObject(sources("operator-capability", "operator-capability"));
});

test("Responses provenance survives registry enrichment and actual route and catalog capture", () => {
  const entry = PROVIDER_REGISTRY.find(row => row.id === "openai-apikey")!;
  const original = entry.modelCapabilities;
  try {
    entry.modelCapabilities = { ...original, [MODEL]: {
      responsesOutputEncryptedContent: false, responsesWebSearchContentTypes: false,
    } };
    const configured = provider({ adapter: entry.adapter, baseUrl: entry.baseUrl,
      modelCapabilities: { [MODEL]: { responsesWebSearchContentTypes: false } } });
    for (let pass = 0; pass < 2; pass++) {
      enrichProviderFromRegistry(entry.id, configured);
      const routed = routedProviderConfig(entry.id, configured);
      const capture = captureProviderGather(entry.id, configured, { kind: "refreshing" });
      for (const policy of [captureRouteStaticPolicy(entry.id, MODEL, routed),
        catalogModelPolicy(entry.id, capture.provider, MODEL)]) {
        expect(policy.provenance.model).toMatchObject({
          responsesOutputEncryptedContent: "registry", responsesWebSearchContentTypes: "operator-capability",
        });
      }
    }
  } finally {
    if (original === undefined) delete entry.modelCapabilities;
    else entry.modelCapabilities = original;
  }
});


describe("NanoGPT discovery headroom regression", () => {
  test("cold, warm, and reloaded discovery agree for both hosts and adapters", async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return Response.json({ data: [{ id: "reasoning-test", context_window: 1_048_576, max_output_tokens: 256_000, reasoning_efforts: ["high"] }] });
    }) as typeof fetch;
    try {
      for (const host of ["nano-gpt.com", "api.nano-gpt.com", "gateway.example"]) {
        for (const adapter of ["openai-chat", "openai-responses"] as const) {
          const name = `headroom-${host}-${adapter}`;
          const provider: OcxProviderConfig = { adapter, baseUrl: `https://${host}/api/v1`, apiKey: "test", liveModels: true, fetch: globalThis.fetch };
          const expected = host === "gateway.example" ? 1_048_576 : 792_576;
          clearModelCache(name);
          const before = calls;
          for (let i = 0; i < 3; i++) {
            if (i === 2) clearModelCache(name);
            const rows = await fetchProviderModels(name, provider, 60_000);
            const row = rows.find(row => row.id === "reasoning-test");
            expect(row?.contextWindow).toBe(expected);
            if (host !== "gateway.example") expect(row?.maxInputTokens).toBe(expected);
          }
          expect(calls - before).toBe(2);
          clearModelCache(name);
        }
      }
    } finally { globalThis.fetch = originalFetch; }
  });

  test("an undated configured alias of a dated live model reserves the headroom once", async () => {
    const name = "headroom-dated-alias";
    const fetchModels = (async () => Response.json({ data: [
      { id: "alias-test-20261201", context_window: 1_048_576, max_output_tokens: 256_000, reasoning_efforts: ["high"] },
    ] })) as unknown as typeof fetch;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchModels;
    const provider: OcxProviderConfig = {
      adapter: "openai-chat", baseUrl: "https://nano-gpt.com/api/v1", apiKey: "test",
      liveModels: true, models: ["alias-test"], fetch: fetchModels,
    };
    clearModelCache(name);
    try {
      for (const cache of ["cold", "warm"]) {
        const rows = await fetchProviderModels(name, provider, 60_000);
        expect({ cache, windows: Object.fromEntries(rows.map(row => [row.id, row.contextWindow])) })
          .toEqual({ cache, windows: { "alias-test-20261201": 792_576, "alias-test": 792_576 } });
      }
    } finally { globalThis.fetch = originalFetch; clearModelCache(name); }
  });

  test("a custom row and a vision combo reserve the headroom once", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({ data: [
      { id: "m", context_window: 1_048_576, max_output_tokens: 256_000, reasoning_efforts: ["high"] },
    ] })) as unknown as typeof fetch;
    const provider: OcxProviderConfig = {
      adapter: "openai-chat", baseUrl: "https://nano-gpt.com/api/v1", apiKey: "test", liveModels: true, noVisionModels: ["m"],
      fetch: globalThis.fetch,
    };
    try {
      for (const customModels of [undefined, [{ provider: "headroom-combo", modelId: "m" }]]) {
        clearModelCache("headroom-combo");
        const rows = await gatherRoutedModels({
          port: 10100, defaultProvider: "headroom-combo", providers: { "headroom-combo": provider },
          combos: { one: { targets: [{ provider: "headroom-combo", model: "m" }] } },
          ...(customModels ? { customModels } : {}),
        } as OcxConfig);
        expect(rows.map(row => [row.id, row.contextWindow]).sort()).toEqual([["m", 792_576], ["one", 792_576]]);
      }
    } finally { globalThis.fetch = originalFetch; clearModelCache("headroom-combo"); }
  });

  test("a clone with a replaced window reserves headroom from the new window", () => {
    const provider: OcxProviderConfig = { adapter: "openai-chat", baseUrl: "https://nano-gpt.com/api/v1" };
    const row = applyProviderConfigHints("headroom-clone", provider,
      { id: "m", provider: "headroom-clone", contextWindow: 1_048_576, maxOutputTokens: 256_000, supportsReasoning: true });
    const replaced = copyReasoningHintSource(row, { ...row, contextWindow: 2_097_152, maxInputTokens: undefined });
    expect(applyProviderConfigHints("headroom-clone", provider, replaced).contextWindow).toBe(1_841_152);
  });

  test("a captured gather keeps its discovery headroom policy when the registry changes", () => {
    const entry = PROVIDER_REGISTRY.find(item => item.id === "nanogpt")!;
    const previous = entry.reserveReasoningOutputHeadroom;
    const provider: OcxProviderConfig = { adapter: "openai-chat", baseUrl: "https://nano-gpt.com/api/v1" };
    const captured = captureProviderGather("headroom-snapshot", provider, { kind: "refreshing" });
    try {
      entry.reserveReasoningOutputHeadroom = false;
      expect(captured.policy.reserveReasoningOutputHeadroom).toBe(true);
      expect(applyProviderConfigHints("headroom-snapshot", captured.provider, { id: "m", provider: "headroom-snapshot", contextWindow: 1_048_576, maxOutputTokens: 256_000, supportsReasoning: true }).contextWindow).toBe(792_576);
    } finally { entry.reserveReasoningOutputHeadroom = previous; }
  });
});
