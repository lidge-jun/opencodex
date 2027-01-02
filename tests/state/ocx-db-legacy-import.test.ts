import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LEGACY_CACHE_IMPORTERS,
  OcxLegacyImportCredentialStoreError,
  canonicalCacheJson,
  createJsonStateDocImporter,
  importAllLegacyCacheStores,
  importLegacyStore,
  ocxDbPathForHome,
  openOcxDb,
  previewLegacyStoreImport,
  type OcxDbHandle,
  type OcxLegacyStoreImporter,
} from "../../src/index";
import { removeTreeWithRetry } from "../helpers/remove-tree";

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function snapshotCacheRows(handle: OcxDbHandle): unknown[] {
  return handle.db
    .query("SELECT namespace, doc_key, content_json, etag, expires_at_ms, updated_at_ms FROM cache_doc ORDER BY namespace, doc_key")
    .all();
}

function snapshotStateRows(handle: OcxDbHandle): unknown[] {
  return handle.db
    .query("SELECT store_id, doc_key, schema_version, generation, payload_json, content_sha256, updated_at_ms, updated_by_engine FROM state_doc ORDER BY store_id, doc_key")
    .all();
}

let root = "";
let handle: OcxDbHandle | null = null;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ocx-db-import-")));
  handle = openOcxDb({ path: ocxDbPathForHome(root), engine: "ts" });
});

afterEach(() => {
  handle?.close();
  handle = null;
  if (root) removeTreeWithRetry(root);
});

describe("ocx.db read-only legacy importer framework", () => {
  test("dry-run previews cache_doc and state_doc imports without writing DB or mutating source files", () => {
    const now = 1_750_000_000_000;
    const pricePath = join(root, "price-catalog-cache.json");
    writeFileSync(
      pricePath,
      JSON.stringify({
        version: 1,
        sources: {
          "models-dev": {
            fetchedAt: now - 1000,
            prices: {
              "claude-4": { cost4: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, vendor: "anthropic", vendorModelId: "claude-4" },
            },
          },
        },
        missCooldown: { "missing-model": now + 60_000 },
      }),
    );
    const statePath = join(root, "companion.json");
    writeFileSync(statePath, JSON.stringify({ theme: "dark", layout: { density: "compact" } }));

    const priceShaBefore = sha256File(pricePath);
    const stateShaBefore = sha256File(statePath);

    const cachePreview = previewLegacyStoreImport(LEGACY_CACHE_IMPORTERS["price-catalog"], {
      homeDir: root,
      nowUnixMs: now,
    });
    expect(cachePreview.dryRun).toBe(true);
    expect(cachePreview.store).toBe("price-catalog");
    expect(cachePreview.target).toBe("cache_doc");
    expect(cachePreview.rowCount).toBe(2);
    expect(cachePreview.rejectedCount).toBe(0);
    expect(cachePreview.insertedCount).toBe(0);
    expect(cachePreview.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(cachePreview.files[0]?.sha256).toBe(priceShaBefore);

    const stateImporter = createJsonStateDocImporter({ store: "companion-settings", filename: "companion.json" });
    const stateDryRun = importLegacyStore(handle!, stateImporter, {
      homeDir: root,
      dryRun: true,
      nowUnixMs: now,
    });
    expect(stateDryRun.dryRun).toBe(true);
    expect(stateDryRun.rowCount).toBe(2);
    expect(stateDryRun.rejectedCount).toBe(0);
    expect(snapshotCacheRows(handle!)).toEqual([]);
    expect(snapshotStateRows(handle!)).toEqual([]);
    expect(sha256File(pricePath)).toBe(priceShaBefore);
    expect(sha256File(statePath)).toBe(stateShaBefore);
  });

  test("running twice produces bit-for-bit identical rows in cache_doc and state_doc without mutating sources", () => {
    const now = 1_750_000_000_000;
    const azurePath = join(root, "azure-model-metadata-cache.json");
    writeFileSync(
      azurePath,
      JSON.stringify({
        version: 1,
        fetchedAt: now - 5_000,
        models: { "gpt-5": { input: ["text", "image"], contextWindow: 200_000, maxTokens: 16_384 } },
      }),
    );
    const statePath = join(root, "feature-safety.json");
    writeFileSync(statePath, JSON.stringify({ entries: { flagA: { enabled: true }, flagB: { enabled: false } } }));

    const azureSha = sha256File(azurePath);
    const stateSha = sha256File(statePath);

    const firstCache = importLegacyStore(handle!, LEGACY_CACHE_IMPORTERS["azure-model-metadata"], {
      homeDir: root,
      nowUnixMs: now,
    });
    const cacheRowsAfterFirst = snapshotCacheRows(handle!);
    const secondCache = importLegacyStore(handle!, LEGACY_CACHE_IMPORTERS["azure-model-metadata"], {
      homeDir: root,
      nowUnixMs: now + 90_000,
    });
    expect(firstCache.rowCount).toBe(1);
    expect(firstCache.insertedCount).toBe(1);
    expect(firstCache.unchangedCount).toBe(0);
    expect(secondCache.rowCount).toBe(1);
    expect(secondCache.insertedCount).toBe(0);
    expect(secondCache.updatedCount).toBe(0);
    expect(secondCache.unchangedCount).toBe(1);
    expect(secondCache.sha256).toBe(firstCache.sha256);
    expect(snapshotCacheRows(handle!)).toEqual(cacheRowsAfterFirst);

    const stateImporter = createJsonStateDocImporter({
      store: "feature-safety",
      filename: "feature-safety.json",
      entriesField: "entries",
    });
    const firstState = importLegacyStore(handle!, stateImporter, { homeDir: root, nowUnixMs: now });
    const stateRowsAfterFirst = snapshotStateRows(handle!);
    const secondState = importLegacyStore(handle!, stateImporter, { homeDir: root, nowUnixMs: now + 90_000 });
    expect(firstState.insertedCount).toBe(2);
    expect(secondState.insertedCount).toBe(0);
    expect(secondState.updatedCount).toBe(0);
    expect(secondState.unchangedCount).toBe(2);
    expect(secondState.sha256).toBe(firstState.sha256);
    expect(snapshotStateRows(handle!)).toEqual(stateRowsAfterFirst);

    writeFileSync(statePath, JSON.stringify({ entries: { flagA: { enabled: false }, flagB: { enabled: false } } }));
    const thirdState = importLegacyStore(handle!, stateImporter, { homeDir: root, nowUnixMs: now + 120_000 });
    expect(thirdState.updatedCount).toBe(1);
    expect(thirdState.unchangedCount).toBe(1);
    const gens = handle!.db
      .query<{ doc_key: string; generation: number }, []>(
        "SELECT doc_key, generation FROM state_doc WHERE store_id = 'feature-safety' ORDER BY doc_key",
      )
      .all();
    expect(gens).toEqual([
      { doc_key: "flagA", generation: 2 },
      { doc_key: "flagB", generation: 1 },
    ]);

    expect(sha256File(azurePath)).toBe(azureSha);
    expect(sha256File(statePath)).not.toBe(stateSha);
  });

  test("isolates corrupted entries across all 6 cache stores and state_doc without blocking valid entries", () => {
    const now = 1_750_000_000_000;
    const kiroGoodId = "a".repeat(64);
    const kiroBadId = "b".repeat(64);
    const agyKey = "c".repeat(64);

    writeFileSync(
      join(root, "price-catalog-cache.json"),
      JSON.stringify({
        version: 1,
        sources: {
          "models-dev": {
            fetchedAt: now - 1_000,
            prices: {
              "good-model": { cost4: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2.5 }, vendor: "openai", vendorModelId: "good-model" },
              "bad-model": { cost4: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, vendor: "openai", vendorModelId: "bad-model" },
            },
          },
          openrouter: { fetchedAt: "not-a-timestamp", prices: {} },
        },
        missCooldown: { ok: now + 30_000, broken: "NaN" },
      }),
    );

    writeFileSync(
      join(root, "reasoning-metadata-cache.json"),
      JSON.stringify({
        version: 2,
        fetchedAt: now - 1_000,
        source: "https://models.dev/api.json",
        providers: {
          opencode: {
            "valid-model": { reasoning: true, options: [{ type: "effort", values: ["low", "high"] }] },
            "corrupt-model": { reasoning: "yes", options: "bad" },
          },
          brokenProvider: "not-an-object",
        },
      }),
    );
    writeFileSync(
      join(root, "reasoning-support-cache.json"),
      JSON.stringify({
        version: 2,
        rows: {
          "[\"opencode\",\"digest\",\"valid-model\",\"xhigh\"]": { effort: "xhigh", at: now - 2_000, evidence: "unsupported" },
          "[\"opencode\",\"digest\",\"bad-model\",\"high\"]": { effort: 123, at: "invalid" },
        },
      }),
    );

    writeFileSync(
      join(root, "azure-model-metadata-cache.json"),
      JSON.stringify({
        version: 1,
        fetchedAt: now - 1_000,
        models: {
          "gpt-5": { input: ["text"], contextWindow: 128_000, maxTokens: 8_192 },
          "bad-entry": { input: [], contextWindow: -5 },
        },
      }),
    );

    writeFileSync(join(root, `kiro-models-${kiroBadId}.json`), "{corrupt json");
    writeFileSync(
      join(root, `kiro-models-${kiroGoodId}.json`),
      JSON.stringify({
        observedAt: now - 1_000,
        models: [
          { modelId: "claude-sonnet-4", tokenLimits: { maxInputTokens: 200_000 } },
          { modelId: "" },
        ],
      }),
    );

    writeFileSync(
      join(root, `antigravity-wire-${agyKey}.json`),
      JSON.stringify({
        version: 1,
        provider: "google-antigravity",
        families: {
          "gemini-4-hydrogen": {
            low: "gemini-4-hydrogen-low",
            medium: "gemini-4-hydrogen-medium",
            high: "gemini-4-hydrogen-high",
            xhigh: "gemini-4-hydrogen-xhigh",
          },
          "broken-family": { low: "wrong", medium: "wrong", high: "wrong" },
        },
      }),
    );

    writeFileSync(
      join(root, "discovered-native-models.json"),
      JSON.stringify({
        version: 1,
        models: [
          {
            slug: "gpt-9-nova",
            row: {
              slug: "gpt-9-nova",
              display_name: "GPT-9 Nova",
              supported_in_api: true,
              visibility: "list",
              supported_reasoning_levels: [{ effort: "high", description: "High" }],
              auto_compact_token_limit: 180_000,
            },
            firstSeenAt: now - 10_000,
            lastSeenAt: now - 1_000,
            clientVersion: "0.99.0",
          },
          { slug: "broken-native", row: { slug: "mismatch" }, firstSeenAt: now - 10_000, lastSeenAt: now - 1_000, clientVersion: "0.99.0" },
        ],
      }),
    );

    writeFileSync(
      join(root, "live-model-ids.json"),
      JSON.stringify({
        version: 1,
        providers: [
          { name: "openrouter", destination: "d".repeat(64), ids: ["openai/gpt-5", "plain-no-slash"] },
          { name: "corrupt-provider", destination: "", ids: [42] },
        ],
      }),
    );

    const reports = importAllLegacyCacheStores(handle!, { homeDir: root, nowUnixMs: now });
    const byStore = new Map(reports.map(r => [r.store, r]));

    expect(byStore.get("price-catalog")?.rowCount).toBe(2);
    expect(byStore.get("price-catalog")?.rejectedCount).toBe(3);

    expect(byStore.get("reasoning-metadata")?.rowCount).toBe(2);
    expect(byStore.get("reasoning-metadata")?.rejectedCount).toBe(3);

    expect(byStore.get("azure-model-metadata")?.rowCount).toBe(1);
    expect(byStore.get("azure-model-metadata")?.rejectedCount).toBe(1);

    expect(byStore.get("kiro-model-catalog")?.rowCount).toBe(1);
    expect(byStore.get("kiro-model-catalog")?.rejectedCount).toBe(2);

    expect(byStore.get("antigravity-wire-snapshot")?.rowCount).toBe(1);
    expect(byStore.get("antigravity-wire-snapshot")?.rejectedCount).toBe(1);

    expect(byStore.get("codex-discovered-models")?.rowCount).toBe(2);
    expect(byStore.get("codex-discovered-models")?.rejectedCount).toBe(3);

    const statePath = join(root, "partial-state.json");
    writeFileSync(statePath, JSON.stringify({ good: { ok: true }, bad: { ok: false }, alsoGood: { count: 2 } }));
    const stateImporter = createJsonStateDocImporter({
      store: "companion-settings",
      filename: "partial-state.json",
      validateEntry: key => key !== "bad",
    });
    const stateReport = importLegacyStore(handle!, stateImporter, { homeDir: root, nowUnixMs: now });
    expect(stateReport.rowCount).toBe(2);
    expect(stateReport.rejectedCount).toBe(1);
    expect(stateReport.rejected[0]?.entryKey).toBe("bad");
  });

  test("refuses credential stores by store id, path, or row scope, preserves __proto__ keys, and refuses symlinks", () => {
    const authImporter = createJsonStateDocImporter({ store: "auth", filename: "auth.json" });
    writeFileSync(join(root, "auth.json"), JSON.stringify({ note: "never" }));
    expect(() => importLegacyStore(handle!, authImporter, { homeDir: root })).toThrow(
      OcxLegacyImportCredentialStoreError,
    );

    const disguisedPathImporter = createJsonStateDocImporter({ store: "companion-settings", filename: "auth.json" });
    expect(() => importLegacyStore(handle!, disguisedPathImporter, { homeDir: root })).toThrow(
      OcxLegacyImportCredentialStoreError,
    );

    const disguisedScopePath = join(root, "disguised-scope.json");
    writeFileSync(disguisedScopePath, JSON.stringify({ ok: true }));
    const disguisedScopeImporter: OcxLegacyStoreImporter = {
      store: "companion-settings",
      target: "state_doc",
      resolveFiles: dir => [join(dir, "disguised-scope.json")],
      parseFile: file => ({
        rows: [{ target: "state_doc", storeId: "auth", docKey: "k", schemaVersion: 1, payload: JSON.parse(file.text) }],
        rejected: [],
      }),
    };
    expect(() => importLegacyStore(handle!, disguisedScopeImporter, { homeDir: root })).toThrow(
      OcxLegacyImportCredentialStoreError,
    );

    const parsedProto = JSON.parse('{"__proto__":{"polluted":true},"a":1}') as Record<string, unknown>;
    const canonical = canonicalCacheJson(parsedProto);
    expect(canonical).toBe('{"__proto__":{"polluted":true},"a":1}');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const mixedPath = join(root, "mixed.json");
    writeFileSync(
      mixedPath,
      JSON.stringify({
        safe: { maxTokens: 4096, tokenLimits: { maxInputTokens: 200_000 } },
        leaked: { apiKey: "sk-test-secret" },
      }),
    );
    const mixedImporter = createJsonStateDocImporter({ store: "companion-settings", filename: "mixed.json" });
    const mixedReport = importLegacyStore(handle!, mixedImporter, { homeDir: root });
    expect(mixedReport.rowCount).toBe(1);
    expect(mixedReport.rejectedCount).toBe(1);
    expect(mixedReport.rejected[0]?.reason).toContain("apiKey");

    const targetPath = join(root, "real-target.json");
    const linkPath = join(root, "symlink-source.json");
    writeFileSync(targetPath, JSON.stringify({ ok: true }));
    symlinkSync(targetPath, linkPath);
    const linkImporter: OcxLegacyStoreImporter = {
      store: "companion-settings",
      target: "state_doc",
      resolveFiles: dir => [join(dir, "symlink-source.json")],
      parseFile: file => ({
        rows: [{ target: "state_doc", storeId: "companion-settings", docKey: "k", schemaVersion: 1, payload: JSON.parse(file.text) }],
        rejected: [],
      }),
    };
    const linkReport = importLegacyStore(handle!, linkImporter, { homeDir: root });
    expect(linkReport.rowCount).toBe(0);
    expect(linkReport.rejectedCount).toBe(1);
    expect(linkReport.rejected[0]?.reason).toContain("symbolic link");
  });
});
