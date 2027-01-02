import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OCX_CACHE_STORES,
  OcxCacheSecretError,
  OcxDbReadOnlyError,
  createOcxCacheDao,
  getCacheStorePhase,
  importAllLegacyCacheStores,
  ocxDbPathForHome,
  openOcxDb,
  resetCacheStorePhases,
  setCacheStoreDiagnosticHook,
  setCacheStorePhase,
  type OcxCacheShadowDiagnostic,
} from "../../src/index";
import {
  lookupCatalogPrice,
  refreshPriceCatalogs,
  resetPriceCatalogForTests,
  setPriceCatalogFetchForTests,
} from "../../src/usage/price-catalog";
import {
  flushReasoningSupportCache,
  isReasoningEffortLearnedUnsupported,
  metadataEffortValues,
  recordUnsupportedReasoningEffort,
  refreshReasoningMetadata,
  resetReasoningMetadataCachesForTests,
} from "../../src/providers/reasoning-metadata";
import {
  publishedAzureModelMetadata,
  refreshAzureModelMetadata,
  resetAzureModelMetadataForTests,
} from "../../src/providers/azure-model-metadata";
import {
  clearKiroAccountModels,
  readKiroAccountModels,
  refreshKiroRoster,
} from "../../src/providers/kiro-model-catalog";
import {
  readAntigravityWireSnapshot,
  writeAntigravityWireSnapshot,
} from "../../src/providers/antigravity-wire-snapshot";
import {
  loadDiscoveredNativeModels,
  recordDiscoveredNativeModels,
  resetDiscoveredNativeModelsForTests,
} from "../../src/codex/catalog/discovered-natives";
import {
  discoveredNativeOpenAiModels,
} from "../../src/codex/catalog/native-models";
import {
  rememberLiveModelIds,
  rememberedLiveModelIds,
  resetLiveModelIdsForTests,
} from "../../src/codex/live-model-ids";
import { getAccountSet, saveCredential } from "../../src/oauth/store";
import type { OcxProviderConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let root = "";
const originalFetch = globalThis.fetch;
const originalOpencodexHome = process.env.OPENCODEX_HOME;
const originalKiroDiscovery = process.env.OPENCODEX_KIRO_MODEL_DISCOVERY;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ocx-db-cache-dao-")));
  process.env.OPENCODEX_HOME = root;
  resetCacheStorePhases();
  resetPriceCatalogForTests();
  resetReasoningMetadataCachesForTests();
  resetAzureModelMetadataForTests();
  clearKiroAccountModels();
  resetDiscoveredNativeModelsForTests();
  resetLiveModelIdsForTests();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = originalOpencodexHome;
  if (originalKiroDiscovery === undefined) delete process.env.OPENCODEX_KIRO_MODEL_DISCOVERY;
  else process.env.OPENCODEX_KIRO_MODEL_DISCOVERY = originalKiroDiscovery;
  resetCacheStorePhases();
  resetPriceCatalogForTests();
  resetReasoningMetadataCachesForTests();
  resetAzureModelMetadataForTests();
  clearKiroAccountModels();
  resetDiscoveredNativeModelsForTests();
  resetLiveModelIdsForTests();
  if (root) removeTreeWithRetry(root);
});

describe("ocx.db Cache DAO (Layers 1-3)", () => {
  test("Layer 1 & 2 CRUD, expiry pruning, corrupt-row isolation, secret rejection, and read-only enforcement", () => {
    const dbPath = ocxDbPathForHome(root);
    const handle = openOcxDb({ path: dbPath, engine: "ts" });
    const dao = createOcxCacheDao(handle);
    const store = dao.store<{ models: Record<string, { maxTokens: number }> }>("azure-model-metadata");

    const t0 = 1_750_000_000_000;
    const first = store.put("models", { models: { "gpt-5": { maxTokens: 16_384 } } }, {
      etag: "etag-1",
      expiresAtMs: t0 + 10_000,
      updatedAtMs: t0,
    });
    const repeated = store.put("models", { models: { "gpt-5": { maxTokens: 16_384 } } }, {
      etag: "etag-1",
      expiresAtMs: t0 + 10_000,
      updatedAtMs: t0 + 5_000,
    });
    expect(repeated.updatedAtMs).toBe(first.updatedAtMs);

    expect(store.get("models", { nowUnixMs: t0 + 1_000 })?.value.models["gpt-5"]?.maxTokens).toBe(16_384);
    expect(store.get("models", { nowUnixMs: t0 + 10_001 })).toBeNull();
    expect(store.get("models", { nowUnixMs: t0 + 10_001, includeExpired: true })?.etag).toBe("etag-1");

    expect(() => dao.put("price-catalog", "bad-secret", { apiKey: "sk-123" })).toThrow(OcxCacheSecretError);
    expect(() => dao.put("price-catalog", "bad-pem", { note: "-----BEGIN PRIVATE KEY-----\nabc" })).toThrow(OcxCacheSecretError);
    expect(() =>
      dao.put("kiro-model-catalog", "safe-tokens", {
        models: [{ modelId: "claude-4", tokenLimits: { maxInputTokens: 200_000 } }],
      }),
    ).not.toThrow();

    handle.db
      .query("INSERT INTO cache_doc (namespace, doc_key, content_json, updated_at_ms) VALUES ('azure-model-metadata', 'corrupt', '{not-json', ?1)")
      .run(t0);
    expect(store.get("corrupt", { includeExpired: true })).toBeNull();
    expect(store.list({ includeExpired: true }).map(e => e.docKey)).toEqual(["models"]);

    expect(store.pruneExpired(t0 + 20_000)).toBe(1);
    expect(store.delete("corrupt")).toBe(true);
    expect(store.clear()).toBe(0);
    handle.close();

    const ro = openOcxDb({ path: dbPath, readOnly: true });
    expect(() => createOcxCacheDao(ro).put("price-catalog", "k", { ok: true })).toThrow(OcxDbReadOnlyError);
    ro.close();
  });

  test("all 6 cache stores default to legacy phase and never create ocx.db", () => {
    for (const store of OCX_CACHE_STORES) {
      expect(getCacheStorePhase(store, root)).toBe("legacy");
    }
    writeAntigravityWireSnapshot("https://example.invalid/agy", {
      version: 1,
      provider: "google-antigravity",
      families: {
        "gemini-4-hydrogen": {
          low: "gemini-4-hydrogen-low",
          medium: "gemini-4-hydrogen-medium",
          high: "gemini-4-hydrogen-high",
        },
      },
    });
    expect(existsSync(ocxDbPathForHome(root))).toBe(false);
  });
});

describe("6 cache stores: shadow and db phases with offline restart and corrupt-DB fallback", () => {
  test("price-catalog: shadow mirrors to ocx.db; db phase survives offline restart and recovers from corrupt DB via refetch", async () => {
    const feedFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("models.dev")) {
        return new Response(
          JSON.stringify({
            anthropic: { models: { "claude-4-sonnet": { cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 } } } },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          data: [{ id: "openai/gpt-5-mini", pricing: { prompt: "0.000001", completion: "0.000004" } }],
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    setPriceCatalogFetchForTests(feedFetch);
    setCacheStorePhase("price-catalog", "shadow", root);
    const shadowStatus = await refreshPriceCatalogs({ configDir: root, force: true });
    expect(shadowStatus["models-dev"].ok).toBe(true);
    expect(existsSync(join(root, "price-catalog-cache.json"))).toBe(true);
    expect(existsSync(ocxDbPathForHome(root))).toBe(true);

    rmSync(join(root, "price-catalog-cache.json"), { force: true });
    rmSync(ocxDbPathForHome(root), { force: true });
    resetPriceCatalogForTests();
    setPriceCatalogFetchForTests(feedFetch);
    setCacheStorePhase("price-catalog", "db", root);

    const dbStatus = await refreshPriceCatalogs({ configDir: root, force: true });
    expect(dbStatus["models-dev"].ok).toBe(true);
    expect(existsSync(join(root, "price-catalog-cache.json"))).toBe(false);
    expect(existsSync(ocxDbPathForHome(root))).toBe(true);

    resetPriceCatalogForTests();
    setPriceCatalogFetchForTests((async () => { throw new Error("offline"); }) as typeof fetch);
    expect(lookupCatalogPrice("claude-4-sonnet", root)?.cost4.input).toBe(3);
    expect(lookupCatalogPrice("openai/gpt-5-mini", root)?.cost4.output).toBe(4);

    const diagnostics: OcxCacheShadowDiagnostic[] = [];
    setCacheStoreDiagnosticHook(ev => diagnostics.push(ev));
    writeFileSync(ocxDbPathForHome(root), "corrupt-sqlite-bytes");
    resetPriceCatalogForTests();
    expect(lookupCatalogPrice("claude-4-sonnet", root)).toBeNull();
    expect(diagnostics.some(d => d.store === "price-catalog" && d.operation === "read" && !d.ok)).toBe(true);

    rmSync(ocxDbPathForHome(root), { force: true });
    setPriceCatalogFetchForTests(feedFetch);
    const refetched = await refreshPriceCatalogs({ configDir: root, force: true });
    expect(refetched["models-dev"].ok).toBe(true);
    expect(lookupCatalogPrice("claude-4-sonnet", root)?.cost4.input).toBe(3);
  });

  test("reasoning-metadata: db phase persists metadata and v2 support across offline restart and falls back on corrupt DB", async () => {
    const provider: OcxProviderConfig = {
      adapter: "openai-chat",
      baseUrl: "https://opencode.ai/zen/v1",
      apiKey: "test-reasoning-key",
    };
    const mockFetch = (async () =>
      new Response(
        JSON.stringify({
          opencode: {
            api: "https://opencode.ai/zen/v1",
            models: {
              "claude-opus-4": {
                reasoning: true,
                reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh"] }],
              },
            },
          },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;

    globalThis.fetch = mockFetch;
    setCacheStorePhase("reasoning-metadata", "db", root);
    const refreshed = await refreshReasoningMetadata({ force: true });
    expect(refreshed.ok).toBe(true);
    expect(recordUnsupportedReasoningEffort(provider, "claude-opus-4", "xhigh", "unsupported")).toBe(true);
    await flushReasoningSupportCache();
    expect(existsSync(join(root, "reasoning-metadata-cache.json"))).toBe(false);
    expect(existsSync(join(root, "reasoning-support-cache.json"))).toBe(false);

    resetReasoningMetadataCachesForTests();
    globalThis.fetch = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    expect(metadataEffortValues(provider, "claude-opus-4")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(isReasoningEffortLearnedUnsupported(provider, "claude-opus-4", "xhigh")).toBe(true);

    writeFileSync(ocxDbPathForHome(root), "corrupt-reasoning-db");
    resetReasoningMetadataCachesForTests();
    expect(metadataEffortValues(provider, "claude-opus-4")).toBeUndefined();
    expect(isReasoningEffortLearnedUnsupported(provider, "claude-opus-4", "xhigh")).toBe(false);

    globalThis.fetch = mockFetch;
    const failedWhileCorrupt = await refreshReasoningMetadata({ force: true });
    expect(failedWhileCorrupt.ok).toBe(false);
    expect(metadataEffortValues(provider, "claude-opus-4")).toBeUndefined();

    rmSync(ocxDbPathForHome(root), { force: true });
    const recovered = await refreshReasoningMetadata({ force: true });
    expect(recovered.ok).toBe(true);
    expect(metadataEffortValues(provider, "claude-opus-4")).toEqual(["low", "medium", "high", "xhigh"]);
  });

  test("azure-model-metadata: db phase persists across offline restart and falls back to refetch on corrupt DB", async () => {
    const azureUrl = "https://contoso.openai.azure.com/openai/v1";
    const mockFetch = (async () =>
      new Response(
        JSON.stringify({
          azure: {
            models: {
              "gpt-5": { modalities: { input: ["text", "image"] }, limit: { context: 256_000, output: 16_384 } },
            },
          },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;

    globalThis.fetch = mockFetch;
    setCacheStorePhase("azure-model-metadata", "db", root);
    await refreshAzureModelMetadata(azureUrl, root);
    expect(existsSync(join(root, "azure-model-metadata-cache.json"))).toBe(false);

    resetAzureModelMetadataForTests();
    globalThis.fetch = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    expect(publishedAzureModelMetadata("gpt-5", root)).toEqual({
      input: ["text", "image"],
      contextWindow: 256_000,
      maxTokens: 16_384,
    });

    writeFileSync(ocxDbPathForHome(root), "corrupt-azure-db");
    resetAzureModelMetadataForTests();
    expect(publishedAzureModelMetadata("gpt-5", root)).toBeUndefined();

    rmSync(ocxDbPathForHome(root), { force: true });
    globalThis.fetch = mockFetch;
    await refreshAzureModelMetadata(azureUrl, root);
    expect(publishedAzureModelMetadata("gpt-5", root)?.contextWindow).toBe(256_000);
  });

  test("kiro-model-catalog: db phase persists across offline restart and falls back to refetch on corrupt DB", async () => {
    process.env.OPENCODEX_KIRO_MODEL_DISCOVERY = "1";
    await saveCredential("kiro", {
      email: "user@example.com",
      access: "access-token-placeholder",
      refresh: "refresh-token-placeholder",
      expires: Date.now() + 3_600_000,
      kiro: {
        profileArn: "arn:aws:codewhisperer:us-east-1:123456789012:profile/demo",
        apiRegion: "us-east-1",
      },
    });
    const account = getAccountSet("kiro")!.accounts[0]!;

    const provider: OcxProviderConfig = {
      adapter: "kiro",
      authMode: "oauth",
      baseUrl: "https://q.us-east-1.amazonaws.com",
      liveModels: true,
    };
    const resolved = {
      hostname: "q.us-east-1.amazonaws.com",
      addresses: [{ address: "1.1.1.1", family: 4 as const }],
      privateNetwork: false,
    };
    const okDeps = {
      resolveAddresses: async () => resolved,
      pinnedPost: async () =>
        new Response(
          JSON.stringify({
            models: [{ modelId: "claude-sonnet-4", tokenLimits: { maxInputTokens: 200_000 } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    };
    const offlineDeps = {
      resolveAddresses: async () => resolved,
      pinnedPost: async () => { throw new Error("offline"); },
    };

    setCacheStorePhase("kiro-model-catalog", "db", root);
    const liveCount = await refreshKiroRoster(provider, true, okDeps);
    expect(liveCount).toBe(1);
    expect(readKiroAccountModels(account)).toEqual([{ modelId: "claude-sonnet-4", contextWindow: 200_000 }]);

    clearKiroAccountModels();
    await refreshKiroRoster(provider, true, offlineDeps);
    expect(readKiroAccountModels(account)).toEqual([{ modelId: "claude-sonnet-4", contextWindow: 200_000 }]);

    writeFileSync(ocxDbPathForHome(root), "corrupt-kiro-db");
    clearKiroAccountModels();
    await refreshKiroRoster(provider, true, offlineDeps);
    expect(readKiroAccountModels(account)).toBeUndefined();

    rmSync(ocxDbPathForHome(root), { force: true });
    await refreshKiroRoster(provider, true, okDeps);
    expect(readKiroAccountModels(account)).toEqual([{ modelId: "claude-sonnet-4", contextWindow: 200_000 }]);
  });

  test("antigravity-wire-snapshot: shadow and db phases preserve durability and corrupt-DB fallback", () => {
    const dest = "https://cloudcode-pa.googleapis.com/v1internal";
    const snapshot = {
      version: 1 as const,
      provider: "google-antigravity",
      families: {
        "gemini-4-hydrogen": {
          low: "gemini-4-hydrogen-low",
          medium: "gemini-4-hydrogen-medium",
          high: "gemini-4-hydrogen-high",
          xhigh: "gemini-4-hydrogen-xhigh",
        },
      },
    };

    setCacheStorePhase("antigravity-wire-snapshot", "db", root);
    writeAntigravityWireSnapshot(dest, snapshot);
    expect(readAntigravityWireSnapshot(dest)).toEqual(snapshot);

    writeFileSync(ocxDbPathForHome(root), "corrupt-agy-db");
    expect(readAntigravityWireSnapshot(dest)).toBeUndefined();
    expect(() => writeAntigravityWireSnapshot(dest, snapshot)).toThrow();

    setCacheStorePhase("antigravity-wire-snapshot", "sqlite_primary", root);
    expect(() => writeAntigravityWireSnapshot(dest, snapshot)).toThrow();

    setCacheStorePhase("antigravity-wire-snapshot", "shadow", root);
    expect(() => writeAntigravityWireSnapshot(dest, snapshot)).not.toThrow();
    expect(readAntigravityWireSnapshot(dest)).toEqual(snapshot);
  });

  test("codex-discovered-models (discovered-natives + live-model-ids): shadow and db phases survive offline restart and corrupt DB", () => {
    const now = Date.now();
    const futureSlug = "gpt-9-nova";
    const nativeRow = {
      slug: futureSlug,
      display_name: "GPT-9 Nova",
      supported_in_api: true,
      visibility: "list",
      supported_reasoning_levels: [{ effort: "high", description: "High" }],
    };

    setCacheStorePhase("codex-discovered-models", "shadow", root);
    recordDiscoveredNativeModels([nativeRow], "0.99.0", now);
    rememberLiveModelIds("openrouter", "dest-hash-1", ["openai/gpt-5", "anthropic/claude-4"], root);
    expect(existsSync(join(root, "discovered-native-models.json"))).toBe(true);
    expect(existsSync(join(root, "live-model-ids.json"))).toBe(true);
    expect(existsSync(ocxDbPathForHome(root))).toBe(true);

    rmSync(join(root, "discovered-native-models.json"), { force: true });
    rmSync(join(root, "live-model-ids.json"), { force: true });
    rmSync(ocxDbPathForHome(root), { force: true });
    resetDiscoveredNativeModelsForTests();
    resetLiveModelIdsForTests();

    setCacheStorePhase("codex-discovered-models", "db", root);
    recordDiscoveredNativeModels([nativeRow], "0.99.0", now);
    rememberLiveModelIds("openrouter", "dest-hash-1", ["openai/gpt-5", "anthropic/claude-4"], root);
    expect(existsSync(join(root, "discovered-native-models.json"))).toBe(false);
    expect(existsSync(join(root, "live-model-ids.json"))).toBe(false);

    resetDiscoveredNativeModelsForTests();
    resetLiveModelIdsForTests();
    loadDiscoveredNativeModels(now + 1000);
    expect(discoveredNativeOpenAiModels()).toContain(futureSlug);
    expect(rememberedLiveModelIds("openrouter", () => "dest-hash-1")).toEqual(["anthropic/claude-4", "openai/gpt-5"]);

    writeFileSync(ocxDbPathForHome(root), "corrupt-codex-db");
    resetDiscoveredNativeModelsForTests();
    resetLiveModelIdsForTests();
    loadDiscoveredNativeModels(now + 2000);
    expect(discoveredNativeOpenAiModels()).toEqual([]);
    expect(rememberedLiveModelIds("openrouter", () => "dest-hash-1")).toEqual([]);

    rmSync(ocxDbPathForHome(root), { force: true });
    mkdirSync(root, { recursive: true });
    recordDiscoveredNativeModels([nativeRow], "0.99.0", now + 3000);
    rememberLiveModelIds("openrouter", "dest-hash-1", ["openai/gpt-5"], root);
    expect(discoveredNativeOpenAiModels()).toContain(futureSlug);
    expect(rememberedLiveModelIds("openrouter", () => "dest-hash-1")).toEqual(["openai/gpt-5"]);

    setCacheStorePhase("codex-discovered-models", "sqlite_primary", root);
    const afterRetention = now + 3000 + 15 * 24 * 60 * 60 * 1000;
    recordDiscoveredNativeModels([], "0.99.0", afterRetention);
    const verifyHandle = openOcxDb({ path: ocxDbPathForHome(root), readOnly: true });
    const pruned = createOcxCacheDao(verifyHandle).get<{ models: unknown[] }>(
      "codex-discovered-models",
      "discovered-natives",
      { includeExpired: true },
    );
    verifyHandle.close();
    expect(pruned?.value.models).toEqual([]);
  });

  test("imported legacy cache files are immediately readable by cache modules in db phase after legacy deletion", () => {
    const now = Date.now();
    const futureSlug = "gpt-9-imported";
    const destHash = "e".repeat(64);
    const agyDest = "https://cloudcode-pa.googleapis.com/v1internal";
    const agyKey = new Bun.CryptoHasher("sha256").update(agyDest).digest("hex");

    const priceFile = join(root, "price-catalog-cache.json");
    const azureFile = join(root, "azure-model-metadata-cache.json");
    const agyFile = join(root, `antigravity-wire-${agyKey}.json`);
    const nativeFile = join(root, "discovered-native-models.json");
    const liveFile = join(root, "live-model-ids.json");

    writeFileSync(
      priceFile,
      JSON.stringify({
        version: 1,
        sources: {
          "models-dev": {
            fetchedAt: now - 5_000,
            prices: { "claude-4-imported": { cost4: { input: 5, output: 20, cacheRead: 0.5, cacheWrite: 6 }, vendor: "anthropic", vendorModelId: "claude-4-imported" } },
          },
        },
      }),
    );
    writeFileSync(
      azureFile,
      JSON.stringify({ version: 1, fetchedAt: now - 5_000, models: { "gpt-5-azure": { input: ["text"], contextWindow: 128_000 } } }),
    );
    writeFileSync(
      agyFile,
      JSON.stringify({
        version: 1,
        provider: "google-antigravity",
        families: { "gemini-4-hydrogen": { low: "gemini-4-hydrogen-low", medium: "gemini-4-hydrogen-medium", high: "gemini-4-hydrogen-high" } },
      }),
    );
    writeFileSync(
      nativeFile,
      JSON.stringify({
        version: 1,
        models: [{
          slug: futureSlug,
          row: { slug: futureSlug, display_name: "GPT-9 Imported", supported_in_api: true, visibility: "list", supported_reasoning_levels: [{ effort: "high", description: "High" }] },
          firstSeenAt: now - 10_000,
          lastSeenAt: now - 1_000,
          clientVersion: "0.99.0",
        }],
      }),
    );
    writeFileSync(
      liveFile,
      JSON.stringify({ version: 1, providers: [{ name: "openrouter", destination: destHash, ids: ["openai/gpt-5"] }] }),
    );

    const handle = openOcxDb({ path: ocxDbPathForHome(root), engine: "ts" });
    const reports = importAllLegacyCacheStores(handle, { homeDir: root, nowUnixMs: now });
    handle.close();
    expect(reports.reduce((sum, r) => sum + r.rowCount, 0)).toBe(5);

    for (const file of [priceFile, azureFile, agyFile, nativeFile, liveFile]) rmSync(file, { force: true });
    for (const store of OCX_CACHE_STORES) setCacheStorePhase(store, "db", root);

    expect(lookupCatalogPrice("claude-4-imported", root)?.cost4.output).toBe(20);
    expect(publishedAzureModelMetadata("gpt-5-azure", root)?.contextWindow).toBe(128_000);
    expect(readAntigravityWireSnapshot(agyDest)?.families["gemini-4-hydrogen"]?.high).toBe("gemini-4-hydrogen-high");
    loadDiscoveredNativeModels(now + 1000);
    expect(discoveredNativeOpenAiModels()).toContain(futureSlug);
    expect(rememberedLiveModelIds("openrouter", () => destHash)).toEqual(["openai/gpt-5"]);
  });
});
