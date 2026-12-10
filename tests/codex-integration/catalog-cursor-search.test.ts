import { describe, expect, test } from "bun:test";
import { buildCatalogEntries, normalizeRoutedCatalogEntry } from "../../src/codex/catalog";
import { applyProviderConfigHints } from "../../src/codex/catalog/model-hints";
import { deriveEntry } from "../../src/codex/catalog/derive-entry";
import type { OcxProviderConfig } from "../../src/types";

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
});
