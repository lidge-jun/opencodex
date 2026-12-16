import { describe, expect, test } from "bun:test";
import { buildCatalogEntries, gatherRoutedModels, normalizeRoutedCatalogEntry } from "../../src/codex/catalog";
import { applyProviderConfigHints } from "../../src/codex/catalog/model-hints";
import { resolveComboCatalogMember } from "../../src/codex/catalog/combo-member";
import { deriveEntry } from "../../src/codex/catalog/derive-entry";
import { clearModelCache } from "../../src/codex/model-cache";
import type { OcxProviderConfig } from "../../src/types";
import { withStubbedProviderFetch } from "../helpers/catalog-provider-fetch";

describe("routed catalog search advertising", () => {
  test("cursor entries enable deferred discovery without advertising hosted web search", () => {
    const entry = normalizeRoutedCatalogEntry({
      slug: "cursor/auto",
      web_search_tool_type: "text_and_image",
    } as never) as Record<string, unknown>;
    expect(entry.tool_mode).toBe("code_mode_only");
    expect(entry.supports_search_tool).toBe(true);
    expect(entry.web_search_tool_type).toBeUndefined();
    expect(entry.supports_parallel_tool_calls).toBe(true);
  });

  test("non-cursor routed entries advertise deferred discovery alongside hosted web search", () => {
    const entry = normalizeRoutedCatalogEntry({ slug: "opencode-go/glm-5.2" } as never) as Record<string, unknown>;
    expect(entry.supports_search_tool).toBe(true);
    expect(entry.web_search_tool_type).toBe("text_and_image");
    expect(entry.supports_parallel_tool_calls).toBe(false);
  });

  // Pair fence: code_mode_only + supports_search_tool=true must move together. Deferral is only
  // safe BECAUSE code mode keeps deferred MCP callable via exec/ALL_TOOLS (live canary 2026-08-13),
  // and search=false under code mode inflates exec.description 17K → 176K chars — a measured 2.7x
  // turn-1 payload regression (devlog/_plan/260813_tool_catalog_deferral/010). Neither field may
  // regress independently.
  test("non-cursor routed entries pin the code-mode + deferred-discovery pair (template path)", () => {
    const entry = normalizeRoutedCatalogEntry({ slug: "opencode-go/glm-5.2" } as never) as Record<string, unknown>;
    expect(entry.tool_mode).toBe("code_mode_only");
    expect(entry.supports_search_tool).toBe(true);
  });

  test("template-less fallback rows pin the same pair (deriveEntry path)", () => {
    const entries = buildCatalogEntries(null, [], [
      { provider: "local", id: "qwen3-coder" },
    ]) as Array<Record<string, unknown>>;
    const routed = entries.find(e => e.slug === "local/qwen3-coder");
    expect(routed?.tool_mode).toBe("code_mode_only");
    expect(routed?.supports_search_tool).toBe(true);
    expect(routed?.web_search_tool_type).toBe("text_and_image");
  });

  test("cursor template-less fallback rows keep deferred discovery without hosted search", () => {
    const entries = buildCatalogEntries(null, [], [
      { provider: "cursor", id: "auto" },
    ]) as Array<Record<string, unknown>>;
    const routed = entries.find(e => typeof e.slug === "string" && (e.slug as string).startsWith("cursor/"));
    expect(routed).toBeDefined();
    expect(routed?.tool_mode).toBe("code_mode_only");
    expect(routed?.supports_search_tool).toBe(true);
    expect(routed?.web_search_tool_type).toBeUndefined();
  });

  test("an exact native Responses restriction survives catalog regeneration without changing sidecar routes", () => {
    const modelId = "global.amazon.ergo-1.0";
    const provider: OcxProviderConfig = {
      adapter: "openai-responses",
      baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1",
      authMode: "key",
      modelCapabilities: { [modelId]: { responsesWebSearchContentTypes: false } },
    };
    const hinted = applyProviderConfigHints("bedrock", provider, { provider: "bedrock", id: modelId });
    const fallback = buildCatalogEntries(null, [], [hinted]) as Array<Record<string, unknown>>;
    const fallbackRow = fallback.find(entry => entry.slug === "bedrock/" + modelId);
    expect(fallbackRow?.web_search_tool_type).toBe("text");
    expect(fallbackRow?.supports_search_tool).toBe(true);

    const templateRow = deriveEntry(
      { slug: "gpt-5.6-sol", base_instructions: "You are an assistant." },
      "bedrock/" + modelId,
      "Amazon Ergo",
      1,
      hinted,
    );
    expect(templateRow.web_search_tool_type).toBe("text");
    expect(templateRow.supports_search_tool).toBe(true);
    expect(templateRow).not.toHaveProperty("webSearchToolType");

    const sidecarProvider: OcxProviderConfig = {
      adapter: "openai-chat",
      baseUrl: "https://gateway.example/v1",
      authMode: "key",
      modelCapabilities: { [modelId]: { responsesWebSearchContentTypes: false } },
    };
    const sidecarModel = applyProviderConfigHints("bedrock-sidecar", sidecarProvider, {
      provider: "bedrock-sidecar", id: modelId,
    });
    const sidecar = buildCatalogEntries(null, [], [sidecarModel]) as Array<Record<string, unknown>>;
    const sidecarRow = sidecar.find(entry => entry.slug === "bedrock-sidecar/" + modelId);
    expect(sidecarRow?.web_search_tool_type).toBe("text_and_image");
    expect(sidecarRow?.supports_search_tool).toBe(true);

    const nativeOpenAi: OcxProviderConfig = {
      adapter: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      authMode: "key",
    };
    const nativeModel = applyProviderConfigHints("openai-compatible", nativeOpenAi, {
      provider: "openai-compatible", id: modelId,
    });
    const native = buildCatalogEntries(null, [], [nativeModel]) as Array<Record<string, unknown>>;
    expect(native.find(entry => entry.slug === "openai-compatible/" + modelId)?.web_search_tool_type)
      .toBe("text_and_image");
  });

  test("cached catalog rows discard stale hosted-search type before current policy projection", () => {
    const modelId = "global.amazon.ergo-1.0";
    const nativeProvider: OcxProviderConfig = {
      adapter: "openai-responses",
      baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1",
      authMode: "key",
    };
    const restrictedProvider: OcxProviderConfig = {
      ...nativeProvider,
      modelCapabilities: { [modelId]: { responsesWebSearchContentTypes: false } },
    };
    const allowedProvider: OcxProviderConfig = {
      ...nativeProvider,
      modelCapabilities: { [modelId]: { responsesWebSearchContentTypes: true } },
    };
    const cachedRestrictedRow = () => applyProviderConfigHints("bedrock", restrictedProvider, {
      provider: "bedrock", id: modelId,
    });
    const catalogRow = (provider: string, model: ReturnType<typeof cachedRestrictedRow>) =>
      (buildCatalogEntries(null, [], [model]) as Array<Record<string, unknown>>)
        .find(entry => entry.slug === provider + "/" + modelId);

    const fromCachedRestriction = cachedRestrictedRow();
    expect(fromCachedRestriction.webSearchToolType).toBe("text");

    const removed = applyProviderConfigHints("bedrock", nativeProvider, fromCachedRestriction);
    expect(removed).not.toHaveProperty("webSearchToolType");
    expect(catalogRow("bedrock", removed)?.web_search_tool_type).toBe("text_and_image");

    const explicitlyAllowed = applyProviderConfigHints("bedrock", allowedProvider, fromCachedRestriction);
    expect(explicitlyAllowed).not.toHaveProperty("webSearchToolType");
    expect(catalogRow("bedrock", explicitlyAllowed)?.web_search_tool_type).toBe("text_and_image");

    const sidecarProvider: OcxProviderConfig = {
      adapter: "openai-chat",
      baseUrl: "https://gateway.example/v1",
      authMode: "key",
      modelCapabilities: { [modelId]: { responsesWebSearchContentTypes: false } },
    };
    const cachedForSidecar = { ...fromCachedRestriction, provider: "bedrock-sidecar" };
    const sidecar = applyProviderConfigHints("bedrock-sidecar", sidecarProvider, cachedForSidecar);
    expect(sidecar).not.toHaveProperty("webSearchToolType");
    expect(catalogRow("bedrock-sidecar", sidecar)?.web_search_tool_type).toBe("text_and_image");

    for (const cachedRow of [removed, explicitlyAllowed, sidecar]) {
      const cachedForNative = { ...cachedRow, provider: "bedrock" };
      const reactivated = applyProviderConfigHints("bedrock", restrictedProvider, cachedForNative);
      expect(reactivated.webSearchToolType).toBe("text");
      expect(catalogRow("bedrock", reactivated)?.web_search_tool_type).toBe("text");
    }
  });

  test("custom-only rows resolve Responses search policy through catalog gathering", async () => {
    const providerName = "bedrock-search-custom-only";
    const modelId = "global.amazon.ergo-1.0";
    const originalFetch = globalThis.fetch;
    clearModelCache(providerName);
    globalThis.fetch = (() => { throw new Error("static custom-only fixture must not fetch"); }) as typeof fetch;
    try {
      const config = withStubbedProviderFetch({
        port: 10100,
        defaultProvider: providerName,
        modelCacheTtlMs: 0,
        providers: {
          [providerName]: {
            adapter: "openai-responses",
            baseUrl: "https://bedrock.example/v1",
            authMode: "key",
            apiKey: "non-billable-fixture",
            liveModels: false,
            models: ["unrelated-model"],
            modelCapabilities: { [modelId]: { responsesWebSearchContentTypes: false } },
          },
        },
        customModels: [{
          id: "custom-ergo",
          provider: providerName,
          modelId,
          displayName: "Custom Amazon Ergo",
          contextWindow: 96_000,
          inputModalities: ["text"],
          reasoningEfforts: ["low", "max"],
          defaultReasoningEffort: "max",
          addedAt: "2026-12-13T00:00:00.000Z",
        }],
      });
      const models = await gatherRoutedModels(config);
      const custom = models.find(model => model.provider === providerName && model.id === modelId);
      const catalog = buildCatalogEntries(null, [], models) as Array<Record<string, unknown>>;
      expect(catalog.find(entry => entry.slug === `${providerName}/${modelId}`)).toMatchObject({
        web_search_tool_type: "text",
        input_modalities: ["text"],
      });
      expect(custom).toMatchObject({
        webSearchToolType: "text",
        displayName: "Custom Amazon Ergo",
        contextWindow: 96_000,
        inputModalities: ["text"],
        reasoningEfforts: ["low", "max"],
        defaultReasoningEffort: "max",
      });
    } finally {
      globalThis.fetch = originalFetch;
      clearModelCache(providerName);
    }
  });

  test("provider-derived search type survives a custom replacement and its explicit overrides", async () => {
    const providerName = "bedrock-search-replacement";
    const modelId = "global.amazon.ergo-1.0";
    const originalFetch = globalThis.fetch;
    let fetchCount = 0;
    clearModelCache(providerName);
    globalThis.fetch = (async () => {
      fetchCount += 1;
      return Response.json({
        data: [{ id: modelId, owned_by: "fixture", context_length: 131_072, input_modalities: ["text", "image"] }],
      });
    }) as typeof fetch;
    try {
      const config = withStubbedProviderFetch({
        port: 10100,
        defaultProvider: providerName,
        modelCacheTtlMs: 0,
        providers: {
          [providerName]: {
            adapter: "openai-responses",
            baseUrl: "https://bedrock.example/v1",
            authMode: "key",
            apiKey: "non-billable-fixture",
            liveModels: true,
            models: [modelId],
            modelCapabilities: { [modelId]: { responsesWebSearchContentTypes: false } },
          },
        },
        customModels: [{
          id: "custom-ergo-replacement",
          provider: providerName,
          modelId,
          displayName: "Custom Amazon Ergo",
          contextWindow: 96_000,
          inputModalities: ["text"],
          reasoningEfforts: ["low", "max"],
          defaultReasoningEffort: "max",
          addedAt: "2026-12-13T00:00:00.000Z",
        }],
      });
      const models = await gatherRoutedModels(config);
      const custom = models.find(model => model.provider === providerName && model.id === modelId);
      expect(fetchCount).toBeGreaterThan(0);
      const catalog = buildCatalogEntries(null, [], models) as Array<Record<string, unknown>>;
      expect(catalog.find(entry => entry.slug === `${providerName}/${modelId}`)).toMatchObject({
        web_search_tool_type: "text",
        input_modalities: ["text"],
      });
      expect(custom).toMatchObject({
        webSearchToolType: "text",
        displayName: "Custom Amazon Ergo",
        contextWindow: 96_000,
        inputModalities: ["text"],
        reasoningEfforts: ["low", "max"],
        defaultReasoningEffort: "max",
      });
    } finally {
      globalThis.fetch = originalFetch;
      clearModelCache(providerName);
    }
  });

  test("custom-only chat sidecar rows keep image advertisement without Responses search metadata", async () => {
    const providerName = "fixture-chat-sidecar";
    const modelId = "sidecar-text-model";
    const originalFetch = globalThis.fetch;
    clearModelCache(providerName);
    globalThis.fetch = (() => { throw new Error("static sidecar fixture must not fetch"); }) as typeof fetch;
    try {
      const config = withStubbedProviderFetch({
        port: 10100,
        defaultProvider: providerName,
        modelCacheTtlMs: 0,
        providers: {
          [providerName]: {
            adapter: "openai-chat",
            baseUrl: "https://sidecar.example/v1",
            authMode: "key",
            apiKey: "non-billable-fixture",
            liveModels: false,
            models: ["unrelated-model"],
            modelInputModalities: { [modelId]: ["text"] },
            modelCapabilities: { [modelId]: { responsesWebSearchContentTypes: false } },
          },
        },
        customModels: [{
          id: "custom-sidecar",
          provider: providerName,
          modelId,
          inputModalities: ["text"],
          addedAt: "2026-12-13T00:00:00.000Z",
        }],
      });
      const models = await gatherRoutedModels(config);
      const custom = models.find(model => model.provider === providerName && model.id === modelId);
      expect(custom?.webSearchToolType).toBeUndefined();
      expect(custom?.inputModalities).toEqual(["text", "image"]);
      const catalog = buildCatalogEntries(null, [], models) as Array<Record<string, unknown>>;
      expect(catalog.find(entry => entry.slug === `${providerName}/${modelId}`)).toMatchObject({
        web_search_tool_type: "text_and_image",
        input_modalities: ["text", "image"],
      });
    } finally {
      globalThis.fetch = originalFetch;
      clearModelCache(providerName);
    }
  });
});

test("trusted API reconstruction keeps only the current hosted search restriction", async () => {
  const name = "openai-apikey";
  const id = "gpt-5.6";
  const provider: OcxProviderConfig = {
    adapter: "openai-responses", baseUrl: "https://api.openai.com/v1", authMode: "key",
    apiKey: "fixture", liveModels: false, models: [id],
    fetch: (async () => Response.json({ data: [] })) as typeof fetch,
  };
  const config = { port: 10100, defaultProvider: name, providers: { [name]: provider } };
  for (const customModels of [[], [{ id: "replacement", provider: name, modelId: id,
    displayName: "Custom", contextWindow: 32000, addedAt: "2026-12-13T00:00:00.000Z" }]]) {
    const gather = async () => (await gatherRoutedModels({ ...config, customModels }))
      .find(row => row.provider === name && row.id === id);
    const baseline = await gather();
    expect(baseline?.contextWindow).toBeGreaterThan(0);
    if (customModels.length) expect(baseline?.displayName).toBe("Custom");
    provider.modelCapabilities = { [id]: { responsesWebSearchContentTypes: false } };
    expect(await gather()).toEqual({ ...baseline, webSearchToolType: "text" });
    delete provider.modelCapabilities;
    expect(await gather()).toEqual(baseline);
  }
});

for (const kind of ["complete", "thin", "synthesized", "custom-only"]) {
  test("combo hosted search follows " + kind + " members across regeneration", async () => {
    const name = "combo-search-" + kind;
    const id = "restricted";
    const provider: OcxProviderConfig = {
      adapter: "openai-responses", baseUrl: "https://bedrock.example/v1", authMode: "key",
      apiKey: "fixture", liveModels: false, models: kind === "complete" || kind === "thin" ? ["other", id] : ["other"],
      modelContextWindows: kind === "complete" ? { [id]: 64000 } : {},
    };
    const target = { provider: name, model: id };
    const other = { provider: name, model: "other" };
    const config = { port: 10100, defaultProvider: name, providers: { [name]: provider },
      customModels: kind === "custom-only" ? [{ id: "only", provider: name, modelId: id, displayName: "Only",
        contextWindow: 32000, addedAt: "2026-12-13T00:00:00.000Z" }] : [],
      combos: {
        single: { strategy: "failover" as const, targets: [target] },
        mixed: { strategy: "failover" as const, targets: [other, target] },
        plain: { strategy: "failover" as const, targets: [other] },
      },
    };
    const gather = async () => (await gatherRoutedModels(config)).filter(row => row.provider === "combo");
    const baseline = await gather();
    expect(baseline).toHaveLength(3);
    provider.modelCapabilities = { [id]: { responsesWebSearchContentTypes: false } };
    const restricted = await gather();
    expect(restricted).toEqual(baseline.map(row => row.id === "plain" ? row : { ...row, webSearchToolType: "text" }));
    const catalog = buildCatalogEntries(null, [], restricted);
    expect(catalog.find(row => row.slug === "combo/mixed")?.web_search_tool_type).toBe("text");
    delete provider.modelCapabilities;
    expect(await gather()).toEqual(baseline);
  });
}

test("combo member projection clears stale search hints without a provider and on sidecars", () => {
  const target = { provider: "fixture", model: "restricted" };
  const provider: OcxProviderConfig = {
    adapter: "openai-responses", baseUrl: "https://fixture.example/v1", authMode: "key",
    modelCapabilities: { restricted: { responsesWebSearchContentTypes: false } },
  };
  const base = { provider: target.provider, id: target.model };
  for (const row of [undefined, base, { ...base, contextWindow: 64000 }]) {
    const members = new Map(row ? [["fixture/restricted", row] as const] : []);
    const member = resolveComboCatalogMember(target, members, new Map([[target.provider, provider]]));
    expect(member?.webSearchToolType).toBe("text");
    const cached = new Map([["fixture/restricted", member!]]);
    const sidecar = new Map<string, OcxProviderConfig>([[target.provider, { ...provider, adapter: "openai-chat" }]]);
    expect(resolveComboCatalogMember(target, cached, sidecar)?.webSearchToolType).toBeUndefined();
    expect(resolveComboCatalogMember(target, cached, new Map())?.webSearchToolType).toBeUndefined();
  }
});
