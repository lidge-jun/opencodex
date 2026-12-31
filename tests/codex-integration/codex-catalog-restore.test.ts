// Holds INV-RESTORE-01 from structure/overview.md; keep the id here if this file is split or renamed.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as codexPaths from "../../src/codex/paths";
import { restoreCodexCatalog } from "../../src/codex/catalog";
import { resolveCodexCatalogSerializationDatabasePath, resolveEffectiveUserIdentity } from "../../src/codex/user-identity";
import { flushWindowsSecretAclReapsBeforeRemoval } from "../../src/lib/windows-secret-acl";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const repoRoot = dirname(fileURLToPath(new URL("../../package.json", import.meta.url)));

function backupPathForTestCatalog(codexHome: string, opencodexHome: string, catalogName: string): string {
  const catalogPath = join(realpathSync.native(codexHome), catalogName);
  const normalized = process.platform === "win32" ? resolve(catalogPath).toLowerCase() : resolve(catalogPath);
  const backupId = createHash("sha256").update(normalized).digest("hex").slice(0, 16);
  return join(opencodexHome, `catalog-backup-${backupId}.json`);
}

function runScript(codexHome: string, opencodexHome: string, script: string): { stdout: string; stderr: string; status: number } {
  const result = spawnSync(process.execPath, ["--eval", script], {
    cwd: repoRoot,
    env: { ...process.env, CODEX_HOME: codexHome, OPENCODEX_HOME: opencodexHome },
    encoding: "utf8",
  });
  return { stderr: result.stderr?.trim() ?? "", stdout: result.stdout?.trim() ?? "", status: result.status ?? 1 };
}

describe("Codex catalog restore", () => {
  let codexHome: string;
  let opencodexHome: string;
  let previousCodexHome: string | undefined;
  let previousOpencodexHome: string | undefined;
  let catalogDatabasePath: string;

  beforeEach(() => {
    previousCodexHome = process.env.CODEX_HOME;
    previousOpencodexHome = process.env.OPENCODEX_HOME;
    codexHome = mkdtempSync(join(tmpdir(), "ocx-catalog-home-"));
    opencodexHome = mkdtempSync(join(tmpdir(), "ocx-catalog-ocx-"));
    process.env.CODEX_HOME = codexHome;
    process.env.OPENCODEX_HOME = opencodexHome;
    // Cold Windows namespace discovery has two bounded 30s PowerShell lookups.
    // Leave 5s for filesystem work beyond the two lookup envelopes.
    catalogDatabasePath = resolveCodexCatalogSerializationDatabasePath(
      resolveEffectiveUserIdentity(), realpathSync.native(codexHome),
    );
  }, 65_000);

  afterEach(async () => {
    try {
      await flushWindowsSecretAclReapsBeforeRemoval(codexHome);
      await flushWindowsSecretAclReapsBeforeRemoval(opencodexHome);
      const databases = [catalogDatabasePath];
      const client = join(codexHome, "client");
      if (existsSync(client)) {
        databases.push(resolveCodexCatalogSerializationDatabasePath(resolveEffectiveUserIdentity(), realpathSync.native(client)));
      }
      for (const suffix of ["", "-journal", "-wal", "-shm"]) {
        for (const database of databases) rmSync(`${database}${suffix}`, { force: true });
      }
      if (existsSync(codexHome)) removeTreeWithRetry(codexHome);
      if (existsSync(opencodexHome)) removeTreeWithRetry(opencodexHome);
    } finally {
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
      if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousOpencodexHome;
    }
  });

  for (const mode of ["sync", "async"]) {
    test(`a hub keeps routed identities through ${mode} shutdown, restart and client cache sync`, () => {
      const catalogPath = join(codexHome, "opencodex-catalog.json");
      const models = [
        { slug: "gpt-5", visibility: "list" },
        { slug: "mock/first", visibility: "list" },
        { slug: "mock/second", visibility: "hide" },
      ];
      writeFileSync(catalogPath, JSON.stringify({ models }));
      const stopped = runScript(codexHome, opencodexHome, `
        import { loadConfig, saveConfig } from "./src/config";
        import { restoreNativeCodex, restoreNativeCodexAsync } from "./src/codex/inject";
        saveConfig({ ...loadConfig(), runtimeRole: "hub", codexAccountNamespaces: { work: "@main" } });
        const options = { stopping: true };
        const result = ${mode === "sync" ? "restoreNativeCodex(options)" : "await restoreNativeCodexAsync(options)"};
        console.log(JSON.stringify(result.artifacts.catalog));
      `);
      expect(stopped.status).toBe(0);
      const restarted = runScript(codexHome, opencodexHome, `
        import { loadConfig } from "./src/config";
        import { syncCodexOnStartIfEnabled } from "./src/codex/desired-state";
        import { serializePersistedCatalog } from "./src/server/catalog-download";
        const config = loadConfig();
        if ((await syncCodexOnStartIfEnabled(config.port, config)).ran) throw Error("unexpected local injection");
        console.log((await serializePersistedCatalog(config)).body);
      `);
      expect(restarted.status).toBe(0);
      expect(JSON.parse(restarted.stdout).models).toEqual(models);
      expect(JSON.parse(stopped.stdout).state).toBe("skipped");
      const client = join(codexHome, "client");
      mkdirSync(client);
      writeFileSync(join(client, "opencodex-catalog.json"), restarted.stdout);
      const synced = runScript(client, opencodexHome, `
        import { invalidateCodexModelsCache } from "./src/codex/catalog/retained-sync";
        invalidateCodexModelsCache({ allowWhenDesiredDisabled: true });
      `);
      expect(synced.status).toBe(0);
      const cache = JSON.parse(readFileSync(join(client, "models_cache.json"), "utf8"));
      expect(cache.models).toEqual(models);
      const native = { slug: "work/gpt-5", opencodex_catalog_kind: "account-selector-v1", visibility: "hide" };
      writeFileSync(catalogPath, JSON.stringify({ models: [...models, { ...native, visibility: "list" }, { slug: "mock/nested-model" }] }));
      const disabled = runScript(codexHome, opencodexHome, `
        import { loadConfig } from "./src/config";
        import { serializePersistedCatalog } from "./src/server/catalog-download";
        console.log((await serializePersistedCatalog({ ...loadConfig(), disabledModels: ["mock/first", "work/gpt-5", "mock/nested/model"] })).body);
      `);
      expect(disabled.status).toBe(0);
      expect(JSON.parse(disabled.stdout).models).toEqual([...models.filter(row => row.slug !== "mock/first"), native]);
      const omitted = runScript(codexHome, opencodexHome, `
        import { loadConfig } from "./src/config";
        import { serializePersistedCatalog } from "./src/server/catalog-download";
        console.log((await serializePersistedCatalog({ ...loadConfig(), disabledModels: ["work/gpt-5"], omitDisabledNativeModels: true })).body);
      `);
      expect(omitted.status).toBe(0);
      expect(JSON.parse(omitted.stdout).models.map((row: { slug: string }) => row.slug)).not.toContain(native.slug);
      const hidden = { slug: "gpt-6-astra", visibility: "hide", priority: 7 };
      const replacement = { slug: "work/gpt-6-astra", visibility: "list", opencodex_catalog_kind: "account-selector-v1" };
      writeFileSync(catalogPath, JSON.stringify({ models: [...models, hidden, replacement, native, { ...native, slug: "work/gpt-5.4" }, { slug: "gpt-5.4", visibility: "list" }] }));
      const changed = runScript(codexHome, opencodexHome, `
        import { loadConfig } from "./src/config";
        import { serializePersistedCatalog, catalogProjectionKey } from "./src/server/catalog-download";
        const config = loadConfig();
        const before = { ...config, disabledModels: ["work/gpt-5"] };
        const after = { ...before, codexAccountPickerEnabled: false, providers: { ...config.providers, mock: { disabled: true } } };
        console.log(JSON.stringify([
          catalogProjectionKey(before) !== catalogProjectionKey({ ...before, omitDisabledNativeModels: true }),
          catalogProjectionKey(before) !== catalogProjectionKey({ ...before, providers: after.providers }),
          JSON.parse((await serializePersistedCatalog(after)).body).models,
          JSON.parse((await serializePersistedCatalog({ ...after, disabledModels: ["gpt-6-astra"] })).body).models,
          JSON.parse((await serializePersistedCatalog({ ...config, codexAccountNamespaces: { personal: "@main" } })).body).models.find(row => row.slug === "gpt-6-astra").visibility,
          JSON.parse((await serializePersistedCatalog(config)).body).models.some(row => ["work/gpt-5.4", "gpt-5.4"].includes(row.slug)),
          JSON.parse((await serializePersistedCatalog(config)).body).models.find(row => row.slug === "work/gpt-5").visibility,
          JSON.parse((await serializePersistedCatalog(config)).body).models.find(row => row.slug === "gpt-6-astra").visibility
        ]));
      `);
      expect(changed.status).toBe(0);
      expect(JSON.parse(changed.stdout)).toEqual([true, true, [models[0], { ...hidden, visibility: "list" }], [models[0], hidden], "list", false, "list", "hide"]);
      writeFileSync(catalogPath, JSON.stringify({ models }));

      const binding = join(codexHome, "custom.json");
      writeFileSync(binding, JSON.stringify({ models }));
      writeFileSync(join(codexHome, "config.toml"), 'model_catalog_json = "custom.json"');
      const restored = runScript(codexHome, opencodexHome, `
        import { restoreNativeCodex } from "./src/codex/inject";
        console.log(JSON.stringify(restoreNativeCodex().artifacts.catalog));
      `);
      expect(restored.status).toBe(0);
      expect(realpathSync.native(JSON.parse(restored.stdout).path)).toBe(realpathSync.native(catalogPath));
      expect(JSON.parse(readFileSync(binding, "utf8")).models).toEqual(models);
      expect(JSON.parse(restored.stdout).state).toBe("skipped");
      expect(JSON.parse(readFileSync(catalogPath, "utf8")).models).toEqual(models);
    });
  }

  test("a stopped hub filters preserved routed rows against disabled models changed while offline", () => {
    const catalogPath = join(codexHome, "opencodex-catalog.json");
    const routed = { slug: "mock/offline-disabled", visibility: "list" };
    writeFileSync(catalogPath, JSON.stringify({ models: [routed] }));
    const stopped = runScript(codexHome, opencodexHome, `
      import { loadConfig, saveConfig } from "./src/config";
      import { restoreNativeCodex } from "./src/codex/inject";
      saveConfig({ ...loadConfig(), runtimeRole: "hub", disabledModels: [] });
      restoreNativeCodex({ stopping: true });
    `);
    expect(stopped.status, stopped.stderr).toBe(0);
    const restarted = runScript(codexHome, opencodexHome, `
      import { loadConfig, saveConfig } from "./src/config";
      import { serializePersistedCatalog } from "./src/server/catalog-download";
      const config = { ...loadConfig(), disabledModels: ["mock/offline-disabled"] };
      saveConfig(config);
      console.log((await serializePersistedCatalog(config)).body);
    `);
    expect(restarted.status, restarted.stderr).toBe(0);
    expect(JSON.parse(restarted.stdout).models).toEqual([]);
  });

  test("a journal-less explicit restore uses the catalog selected at preservation time", () => {
    const preserved = join(codexHome, "opencodex-catalog.json");
    const custom = join(codexHome, "new-custom.json");
    writeFileSync(preserved, JSON.stringify({ models: [{ slug: "mock/preserved" }] }));
    const stopped = runScript(codexHome, opencodexHome, `
      import { loadConfig, saveConfig } from "./src/config";
      import { restoreNativeCodex } from "./src/codex/inject";
      saveConfig({ ...loadConfig(), runtimeRole: "hub" });
      restoreNativeCodex({ stopping: true });
    `);
    expect(stopped.status, stopped.stderr).toBe(0);
    rmSync(join(codexHome, "opencodex-journal.json"), { force: true });
    writeFileSync(join(codexHome, "config.toml"), 'model_catalog_json = "new-custom.json"\n');
    writeFileSync(custom, JSON.stringify({ models: [{ slug: "mock/new-custom" }] }));
    const restored = runScript(codexHome, opencodexHome, `
      import { restoreNativeCodex } from "./src/codex/inject";
      console.log(JSON.stringify(restoreNativeCodex({ removeProviderTable: true }).artifacts.catalog));
    `);
    expect(restored.status, restored.stderr).toBe(0);
    expect(JSON.parse(restored.stdout).removed).toBe(1);
    expect(JSON.parse(readFileSync(custom, "utf8")).models).toEqual([{ slug: "mock/new-custom" }]);
  });

  test("hub projection distinguishes native and combo disable selectors for a native alias", () => {
    const projected = runScript(codexHome, opencodexHome, `
      import { loadConfig } from "./src/config";
      import { projectHubDiscoveries, catalogProjectionKey } from "./src/server/catalog-download";
      const slug = "gpt-5.6-sol";
      const catalog = { models: [{ slug, opencodex_catalog_kind: "combo-native-alias-v1", visibility: "list" }] };
      const config = { ...loadConfig(), runtimeRole: "hub", omitDisabledNativeModels: true,
        providers: { ...loadConfig().providers, vendor: {} }, combos: { saved: { alias: slug, nativeAlias: true, targets: [{ provider: "vendor", model: "a" }] } } };
      const disabled = { ...config, disabledModels: ["combo/saved"] };
      const renamed = { ...disabled, combos: { other: config.combos.saved } };
      const rows = cfg => projectHubDiscoveries(catalog, cfg).models.map(row => row.slug);
      console.log(JSON.stringify([rows({ ...config, disabledModels: [slug] }), rows(disabled), rows(renamed),
        catalogProjectionKey(disabled) !== catalogProjectionKey(renamed), rows({ ...config, combos: {}, codexAccountPickerEnabled: false }),
        projectHubDiscoveries({ models: [{ ...catalog.models[0], slug: "gpt-6-astra-minor" }] },
          { ...config, combos: {}, codexAccountNamespaces: { work: "@main" } }).models.map(row => row.slug)]));
    `);
    expect(projected.status).toBe(0);
    expect(JSON.parse(projected.stdout)).toEqual([["gpt-5.6-sol"], [], ["gpt-5.6-sol"], true, ["gpt-5.6-sol"], []]);
  });

  test("preserved rows follow current provider selections and available combo targets", () => {
    const projected = runScript(codexHome, opencodexHome, `
      import { loadConfig } from "./src/config";
      import { projectHubDiscoveries, catalogProjectionKey } from "./src/server/catalog-download";
      const config = { ...loadConfig(), runtimeRole: "hub", providers: { vendor: {}, "opencode-go": {} },
        combos: { saved: { targets: [{ provider: " vendor ", model: "a/b" }] } } };
      const catalog = { models: [{ slug: "vendor/a-b", description: "Routed via opencodex → vendor (a/b)." },
        { slug: "vendor/c", description: "Routed via opencodex → vendor (c)." }, { slug: "opencode-go/hy3-preview" },
        { slug: "combo/saved", opencodex_routed_origin: "combo-v1" }] };
      const rows = cfg => projectHubDiscoveries(catalog, cfg).models.map(row => row.slug);
      const selected = { ...config, providers: { vendor: { selectedModels: ["a/b"] } } };
      const fixed = { ...config, providers: { vendor: { liveModels: false, models: ["a/b"] } } };
      console.log(JSON.stringify([rows(selected), rows({ ...config, providers: { vendor: { disabled: true } } }),
        catalogProjectionKey(config) !== catalogProjectionKey(selected), rows(fixed),
        catalogProjectionKey(fixed) !== catalogProjectionKey({ ...config, providers: { vendor: { liveModels: false, models: ["c"] } } })]));
    `);
    expect(projected.status, projected.stderr).toBe(0);
    expect(JSON.parse(projected.stdout)).toEqual([["vendor/a-b", "combo/saved"], [], true, ["vendor/a-b", "combo/saved"], true]);
  });

  test("hub honors deleted custom definitions and re-enables built-ins from the host baseline", () => {
    const result = runScript(codexHome, opencodexHome, `
      import { writeFileSync } from "node:fs";
      import { loadConfig } from "./src/config";
      import { catalogBackupPathFor, readCodexCatalogPath } from "./src/codex/catalog/parsing";
      import { catalogProjectionKey, projectHubDiscoveries } from "./src/server/catalog-download";
      const cfg = { ...loadConfig(), runtimeRole: "hub", providers: { ...loadConfig().providers, vendor: {} },
        omitDisabledNativeModels: true, customModels: [{ provider: "vendor", modelId: "saved" }] };
      const models = [{ slug: "vendor/saved", opencodex_catalog_kind: "custom-model-v1" }];
      const before = catalogProjectionKey(cfg);
      writeFileSync(catalogBackupPathFor(readCodexCatalogPath()), JSON.stringify({ models: [{slug: "gpt-6-astra", visibility: "list"}] }));
      const rows = config => projectHubDiscoveries({ models }, config).models.map(row => row.slug);
      console.log(JSON.stringify([before !== catalogProjectionKey(cfg), rows(cfg), rows({ ...cfg, customModels: [],
        disabledModels: ["gpt-6-astra"] }), catalogProjectionKey(cfg) !== catalogProjectionKey({ ...cfg, customModels: [] }),
        ...[[], ["gpt-6-astra"]].map(disabledModels => projectHubDiscoveries({ models: [{ slug: "gpt-6-astra", visibility: "hide" }] },
          { ...cfg, disabledModels, codexAccountPickerEnabled: false, omitDisabledNativeModels: false }).models[0].visibility),
        ...[["hide"], ["list", "hide"], ["list"]].map(values => projectHubDiscoveries({ models: [
          { slug: "gpt-6-astra", visibility: "hide" }, ...values.map((visibility, i) => ({
            slug: "account-" + i + "/gpt-6-astra", visibility, opencodex_catalog_kind: "account-selector-v1" }))] },
          { ...cfg, codexAccountPickerEnabled: false, omitDisabledNativeModels: false }).models[0].visibility)]));
    `);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([true, ["vendor/saved", "gpt-6-astra"], [], true, "list", "hide", "hide", "hide", "list"]);
  });

  test("retained Reserve rows follow current opt-in and main-account mapping", () => {
    const result = runScript(codexHome, opencodexHome, `
      import { loadConfig } from "./src/config";
      import { catalogProjectionKey, projectHubDiscoveries } from "./src/server/catalog-download";
      const cfg = { ...loadConfig(), runtimeRole: "hub", hostname: "127.0.0.1", codexReserveEnabled: true,
        codexAccountNamespaces: { work: "@main" } };
      const models = [{ slug: "work/gpt-reserve", opencodex_catalog_kind: "account-selector-v1",
        opencodex_reserve_metadata_source: "gpt-5.6-luna", visibility: "list" }];
      const visible = cfg => projectHubDiscoveries({ models }, cfg).models.some(row => row.slug === models[0].slug);
      const off = { ...cfg, codexReserveEnabled: false };
      const moved = { ...cfg, codexAccountNamespaces: { work: "other" } };
      console.log(JSON.stringify([visible(cfg), visible(off), visible(moved),
        catalogProjectionKey(cfg) !== catalogProjectionKey(off), catalogProjectionKey(cfg) !== catalogProjectionKey(moved)]));
    `);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([true, false, false, true, true]);
  });

  test("retained provider rosters use registry transport and effective discovery mode", () => {
    const result = runScript(codexHome, opencodexHome, `
      import { loadConfig } from "./src/config";
      import { getProviderRegistryEntry } from "./src/providers/registry";
      import { projectHubDiscoveries } from "./src/server/catalog-download";
      function rows(name, liveModels, id, baseUrl) {
        const registry = getProviderRegistryEntry(name);
        const cfg = { ...loadConfig(), runtimeRole: "hub", providers: {
          [name]: { adapter: registry.adapter, baseUrl: baseUrl ?? registry.baseUrl, models: [registry.models[0]], liveModels } } };
        const catalog = {models: [{slug: name + "/" + id, description: "Routed via opencodex → " + name + " (" + id + ")."}]};
        return projectHubDiscoveries(catalog, cfg).models.some(row => row.slug === catalog.models[0].slug);
      }
      console.log(JSON.stringify([rows("cline-pass", true, "retired-model"),
        rows("openai-apikey", false, getProviderRegistryEntry("openai-apikey").models[1]),
        rows("openai-apikey", false, getProviderRegistryEntry("openai-apikey").models[1], "https://other.example.test/v1")]));
    `);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([false, true, false]);
  });

  test("disabling a retained reviewer clears its root stamp from the downloaded catalog", () => {
    const result = runScript(codexHome, opencodexHome, `
      import { loadConfig } from "./src/config";
      import { catalogProjectionKey, projectHubDiscoveries } from "./src/server/catalog-download";
      const cfg = { ...loadConfig(), runtimeRole: "hub", providers: { vendor: {} },
        autoReviewOverride: { enabled: true, model: "vendor/reviewer" } };
      const initial = projectHubDiscoveries({ models: [{ slug: "gpt-5", visibility: "list" },
        { slug: "vendor/reviewer", visibility: "list" }] }, cfg);
      const next = projectHubDiscoveries(initial, { ...cfg, providers: { vendor: { disabled: true } } });
      console.log(JSON.stringify([initial.models[0].auto_review_model_override, next.models[0].auto_review_model_override ?? null,
        catalogProjectionKey(cfg) !== catalogProjectionKey({ ...cfg, providers: { vendor: { modelAliases: { judge: "reviewer" } } } })]));
    `);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(["vendor/reviewer", null, true]);
  });

  test("hub preserves an enabled physical combo provider", () => {
    const projected = runScript(codexHome, opencodexHome, `
      import { loadConfig } from "./src/config";
      import { projectHubDiscoveries, catalogProjectionKey } from "./src/server/catalog-download";
      const config = { ...loadConfig(), runtimeRole: "hub", combos: {} };
      const enabled = { ...config, providers: { ...config.providers, combo: { disabled: false } } };
      const catalog = { models: [
        { slug: "deleted/test", description: "Routed via opencodex → deleted (test)." },
        { slug: "combo/test", description: "Routed via opencodex → combo (test)." },
        { slug: "fast", opencodex_routed_origin: "combo-v1" },
        { slug: "old/alias", description: "Routed via opencodex → combo (old)." },
        { slug: "combo/retired", opencodex_routed_origin: "combo-v1" },
      ] };
      const rows = cfg => projectHubDiscoveries(catalog, cfg).models.map(row => row.slug);
      console.log(JSON.stringify([rows(enabled), rows({ ...enabled, disabledModels: ["combo/test"] }),
        rows({ ...enabled, providers: { ...enabled.providers, combo: { disabled: true } } }),
        catalogProjectionKey(config) !== catalogProjectionKey(enabled),
        rows({ ...enabled, providers: { ...enabled.providers, combo: { liveModels: false, models: ["other"] } } }),
        rows({ ...enabled, providers: { ...enabled.providers, combo: { liveModels: false, models: ["test"] } } }),
        projectHubDiscoveries({ models: [{ slug: "combo/deepseek-v4-flash", description: "Routed via opencodex → combo (deepseek-v4-flash)." },
          { slug: "combo/retired", description: "Routed via opencodex → combo (retired)." }] },
          { ...enabled, providers: { combo: { adapter: "openai-chat",
            baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3" } } }).models.map(row => row.slug),
        rows({ ...enabled, providers: { ...enabled.providers, combo: { liveModels: false } }, customModels: [{ provider: "combo", modelId: "test" }] })]));
    `);
    expect(projected.status).toBe(0);
    expect(JSON.parse(projected.stdout)).toEqual([["combo/test"], [], [], true, [], ["combo/test"], ["combo/deepseek-v4-flash"], ["combo/test"]]);
  });

  test("hub preservation requires positive evidence that native Codex has no binding", () => {
    const path = join(codexHome, "config.toml");
    expect(codexPaths.hasUnboundCodexCatalog(path)).toBe(true);
    writeFileSync(path, 'model = "fixture"');
    expect(codexPaths.hasUnboundCodexCatalog(path)).toBe(true);
    writeFileSync(path, 'model_catalog_json = "opencodex-catalog.json"');
    expect(codexPaths.hasUnboundCodexCatalog(path)).toBe(false);
    writeFileSync(path, 'model_catalog_json = "unterminated');
    expect(codexPaths.hasUnboundCodexCatalog(path)).toBe(false);
    expect(codexPaths.hasUnboundCodexCatalog(codexHome)).toBe(false);
  });

  test.each([
    "released", "retained", "changed-retained", "new-journal", "invalid-journal", "exhausted",
    "before-busy", "new-catalog", "late-backup", "late-cleanup", "config-locked",
    ...(process.platform === "win32" ? [] : ["config-link", "link-retargeted"]),
  ])("stop keeps the busy catalog target (%s)", scenario => {
    const custom = join(codexHome, "custom.json");
    const fallback = join(codexHome, "opencodex-catalog.json");
    const original = JSON.stringify({ models: [{ slug: "mock/first" }, { slug: "gpt-5" }] });
    const incomingCatalog = JSON.stringify({ models: [{ slug: "other/retained" }] });
    writeFileSync(custom, original);
    writeFileSync(fallback, original);
    writeFileSync(join(codexHome, "config.toml"), 'model = "gpt-5"\n');
    const stopped = runScript(codexHome, opencodexHome, `
      import { Database } from "bun:sqlite";
      import { spyOn } from "bun:test";
      import { appendFileSync, chmodSync, existsSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
      import { acquireConfigWriteLock, releaseConfigWriteLock } from "./src/codex/config-write-lock";
      import * as atomic from "./src/config/atomic-write";
      import * as locks from "./src/codex/catalog-write-serialization";
      import { catalogBackupPathFor } from "./src/codex/catalog/parsing";
      import { loadConfig, saveConfig } from "./src/config";
      import { injectCodexConfig, restoreNativeCodexAsync } from "./src/codex/inject";
      import { JOURNAL_PATH, journaledInjectedCatalogPath } from "./src/codex/journal";
      import { readCodexCatalogPath } from "./src/codex/paths";
      import { restoreSharedClientStateAfterStop } from "./src/cli/stop-restore";
      const config = { ...loadConfig(), runtimeRole: "standalone" };
      saveConfig(config);
      const injected = await injectCodexConfig(config.port, config, { catalogPath: ${JSON.stringify(custom)} });
      if (!injected.success || !journaledInjectedCatalogPath()?.endsWith("custom.json")) throw Error(injected.message);
      const dbPath = ${JSON.stringify(catalogDatabasePath)};
      const db = new Database(dbPath, { create: true });
      if (process.platform !== "win32") chmodSync(dbPath, 0o600);
      db.exec("BEGIN IMMEDIATE");
      const scenario = ${JSON.stringify(scenario)};
      const custom = ${JSON.stringify(custom)};
      const configPath = ${JSON.stringify(join(codexHome, "config.toml"))};
      if (scenario === "config-link" || scenario === "link-retargeted") {
        renameSync(configPath, configPath + ".real");
        symlinkSync(configPath + ".real", configPath);
      }
      const edited = scenario === "retained" || scenario === "changed-retained";
      if (edited) appendFileSync(configPath, "\\n# user edit after injection\\n");
      const late = scenario.startsWith("late-");
      const backup = catalogBackupPathFor(custom);
      if (scenario === "late-backup") writeFileSync(backup, JSON.stringify({ models: [{ slug: "gpt-5" }] }));
      if (scenario === "late-cleanup" && existsSync(backup)) unlinkSync(backup);
      let retained, adopted = false;
      const serialize = locks.withCatalogWriteSerialization;
      const competing = scenario === "before-busy" && spyOn(locks, "withCatalogWriteSerialization")
        .mockImplementation((home, callback, options) => {
          const value = serialize(home, callback, options);
          if (value.kind === "unavailable" && value.reason === "busy" && options?.writer === "codex-restore") {
            writeFileSync(custom, ${JSON.stringify(incomingCatalog)});
          }
          return value;
        });
      const write = atomic.atomicWriteFile;
      const mock = spyOn(atomic, "atomicWriteFile").mockImplementation((path, content, io, hooks) => {
        if (!late || path !== custom) return write(path, content, io, hooks);
        return write(path, content, io, { ...hooks, beforeRename: (...args) => {
          hooks?.beforeRename?.(...args);
          adopted = true;
          writeFileSync(configPath, 'model_provider = "other"\\nmodel_catalog_json = "custom.json"\\n');
        } });
      });
      const incoming = scenario === "new-journal" ? readFileSync(JOURNAL_PATH, "utf8") + "\\n"
        : scenario === "invalid-journal" ? "unreadable" : null;
      const waits = [];
      let calls = 0, last, held;
      try {
        const result = await restoreSharedClientStateAfterStop(() => {}, {
          readConnection: () => ({ kind: "disconnected" }), hasLinkEvidence: async () => false,
          createGuard: () => ({ boundary: () => "restore", run: fn => fn() }),
          restoreCodex: async options => { calls++; return last = await restoreNativeCodexAsync(options); },
          stripGrok: () => ({ ok: true, changed: false, message: "No Grok block." }),
          sleep: async ms => {
            if (existsSync(JOURNAL_PATH) !== edited || !readCodexCatalogPath().endsWith("opencodex-catalog.json")) throw Error("config still routed");
            waits.push(ms);
            if (scenario === "config-locked") {
              if (held) { releaseConfigWriteLock(held); held = undefined; return; }
              const lock = await acquireConfigWriteLock(configPath, { timeoutMs: 0 });
              if (!lock.ok) throw Error("expected the config lock to be free during the delay");
              held = lock.handle;
            }
            if (scenario === "link-retargeted") {
              writeFileSync(configPath + ".other", readFileSync(configPath));
              unlinkSync(configPath);
              symlinkSync(configPath + ".other", configPath);
            }
            if (edited) {
              retained = readFileSync(JOURNAL_PATH, "utf8");
              if (JSON.parse(retained).opencodexHome || !readFileSync(configPath, "utf8").includes("# user edit")) throw Error("lost edit");
              if (scenario === "changed-retained") {
                retained += "\\n";
                writeFileSync(JOURNAL_PATH, retained);
              }
            }
            if (scenario === "new-catalog") writeFileSync(custom, ${JSON.stringify(incomingCatalog)});
            if (incoming !== null) writeFileSync(JOURNAL_PATH, incoming, { flag: "wx" });
            if (scenario !== "exhausted") db.exec("ROLLBACK");
          },
        });
        const failed = !["released", "retained", "config-link", "config-locked"].includes(scenario);
        if (late !== adopted || (adopted && !readFileSync(configPath, "utf8").includes('"other"'))) throw Error("missed adoption");
        if (edited && readFileSync(JOURNAL_PATH, "utf8") !== retained) throw Error("changed retained journal");
        const bothDelays = scenario === "exhausted" || scenario === "config-locked";
        if (result.other !== failed || calls !== 1 || waits.join() !== (bothDelays ? "150,350" : "150")) {
          throw Error(JSON.stringify({ result, calls, waits }));
        }
        if (failed && last.artifacts.history.state !== "skipped") throw Error("advanced history after a refusal");
        if (scenario === "invalid-journal") {
          if (!last.ownershipRefusal || last.artifacts.catalog.state !== "skipped") throw Error("expected ownership refusal");
        } else if (failed && last.artifacts.catalog.path !== ${JSON.stringify(custom)}) {
          throw Error("lost the original catalog");
        }
        if (incoming !== null && readFileSync(JOURNAL_PATH, "utf8") !== incoming) throw Error("changed new journal");
      } finally {
        if (held) releaseConfigWriteLock(held);
        if (competing) competing.mockRestore();
        mock.mockRestore();
        db.close();
      }
    `);
    expect(stopped.status, stopped.stderr).toBe(0);
    if (["released", "retained", "config-link", "config-locked"].includes(scenario)) {
      expect(JSON.parse(readFileSync(custom, "utf8")).models).toEqual([{ slug: "gpt-5" }]);
    } else {
      const changed = scenario === "new-catalog" || scenario === "before-busy";
      expect(readFileSync(custom, "utf8")).toBe(changed ? incomingCatalog : original);
    }
    expect(readFileSync(fallback, "utf8")).toBe(original);
  });

  test.each(["attribute-only", "content-replaced"])("stop rechecks a read-only catalog after repair (%s)", scenario => {
    const target = join(codexHome, "opencodex-catalog.json");
    writeFileSync(target, JSON.stringify({ models: [{ slug: "mock/first" }, { slug: "gpt-5" }] }));
    writeFileSync(join(codexHome, "config.toml"), 'model = "gpt-5"\n');
    const check = runScript(codexHome, opencodexHome, `
      import { spyOn } from "bun:test";
      import { chmodSync, writeFileSync } from "node:fs";
      import * as locks from "./src/codex/catalog-write-serialization";
      import * as rename from "./src/lib/windows-atomic-replace";
      import { defaultCatalogReadOnlyRepair } from "./src/lib/codex-catalog-read-only";
      import { setCatalogReadOnlyRepairForTests } from "./src/config/atomic-write";
      import { loadConfig, saveConfig } from "./src/config";
      import { injectCodexConfig, restoreNativeCodexAsync } from "./src/codex/inject";
      const config = { ...loadConfig(), runtimeRole: "standalone" };
      saveConfig(config);
      const target = ${JSON.stringify(target)};
      const replace = ${JSON.stringify(scenario)} === "content-replaced";
      const injected = await injectCodexConfig(config.port, config, { catalogPath: target });
      if (!injected.success) throw Error(injected.message);
      const original = locks.withCatalogWriteSerialization;
      let permits = 0, attempts = 0, clears = 0;
      spyOn(locks, "withCatalogWriteSerialization").mockImplementation((home, write, options) =>
        options?.writer === "codex-restore" && ++permits === 1
          ? { kind: "unavailable", reason: "busy" } : original(home, write, options));
      const realRename = rename.renameAtomicFile;
      const canonicalTarget = ${JSON.stringify(realpathSync(target))};
      spyOn(rename, "renameAtomicFile").mockImplementation((source, dest, ...rest) => {
        if ((dest === canonicalTarget || dest === target) && ++attempts === 1) throw Object.assign(new Error("read only"), { code: "EPERM" });
        return realRename(source, dest, ...rest);
      });
      const repair = defaultCatalogReadOnlyRepair("win32");
      setCatalogReadOnlyRepairForTests({ ...repair, makeWritable: path => {
        clears++;
        repair.makeWritable(path);
        if (replace) writeFileSync(path, JSON.stringify({ models: [{ slug: "other/owned" }] }));
      } });
      chmodSync(target, 0o444);
      try {
        const result = await restoreNativeCodexAsync({ stopping: true, waitForCatalogRetry: async () => permits === 1 });
        if (result.success === replace || permits !== 2 || attempts !== 2 || clears !== 1) {
          throw Error(JSON.stringify({ success: result.success, permits, attempts, clears, message: result.message }));
        }
      } finally { setCatalogReadOnlyRepairForTests(undefined); }
    `);
    expect(check.status, check.stderr).toBe(0);
    expect(JSON.parse(readFileSync(target, "utf8")).models).toEqual([{ slug: scenario === "content-replaced" ? "other/owned" : "gpt-5" }]);
  });

  test.each(["busy", "io"])("stop reports the custom target without replaying cleanup after a late %s error", reason => {
    const custom = join(codexHome, "custom.json");
    writeFileSync(custom, JSON.stringify({ models: [{ slug: "mock/first" }, { slug: "gpt-5" }] }));
    writeFileSync(join(codexHome, "config.toml"), 'model = "gpt-5"\n');
    const check = runScript(codexHome, opencodexHome, `
      import { spyOn } from "bun:test";
      import * as locks from "./src/codex/catalog-write-serialization";
      import { loadConfig, saveConfig } from "./src/config";
      import { injectCodexConfig, restoreNativeCodexAsync } from "./src/codex/inject";
      const config = { ...loadConfig(), runtimeRole: "standalone" };
      saveConfig(config);
      const target = ${JSON.stringify(custom)};
      const injected = await injectCodexConfig(config.port, config, { catalogPath: target });
      if (!injected.success) throw Error(injected.message);
      const serialize = locks.withCatalogWriteSerialization;
      let entries = 0, waits = 0;
      const busy = ${JSON.stringify(reason)} === "busy";
      const mock = spyOn(locks, "withCatalogWriteSerialization").mockImplementation((home, write, options) =>
        serialize(home, permit => {
          const value = write(permit);
          if (options?.writer !== "codex-restore") return value;
          entries++;
          throw Object.assign(new Error("late failure"), { code: busy ? "SQLITE_BUSY" : "EIO" });
        }, options));
      try {
        const result = await restoreNativeCodexAsync({ stopping: true, waitForCatalogRetry: async () => ++waits === 1 });
        const { catalog, history } = result.artifacts;
        if (entries !== 1 || waits !== 0 || result.success || history.state !== "skipped"
          || catalog.path !== target || catalog.removed !== 1 || !catalog.changed || catalog.retryable) {
          throw Error(JSON.stringify({ entries, waits, catalog }));
        }
      } finally { mock.mockRestore(); }
    `);
    expect(check.status, check.stderr).toBe(0);
    expect(JSON.parse(readFileSync(custom, "utf8")).models).toEqual([{ slug: "gpt-5" }]);
  });

  test("hub stop restores a custom catalog still bound to local Codex after journal restore", () => {
    const path = join(codexHome, "custom.json");
    const configPath = join(codexHome, "config.toml");
    const binding = 'model_catalog_json = "custom.json"';
    writeFileSync(configPath, binding + "\n");
    writeFileSync(path, JSON.stringify({ models: [{ slug: "mock/first" }, { slug: "gpt-5" }] }));
    const stopped = runScript(codexHome, opencodexHome, `
      import { loadConfig, saveConfig } from "./src/config";
      import { injectCodexConfig, restoreNativeCodex } from "./src/codex/inject";
      import { readCodexCatalogPath } from "./src/codex/paths";
      const config = {
        ...loadConfig(), runtimeRole: "hub", hostname: "100.64.0.10",
        unauthenticatedLoopbackListener: { enabled: true, port: 10102 },
      };
      saveConfig(config);
      const injected = await injectCodexConfig(config.port, config, { catalogPath: readCodexCatalogPath() });
      if (!injected.success) throw Error(injected.message);
      const result = restoreNativeCodex({ stopping: true });
      console.log(JSON.stringify(result.artifacts.catalog));
    `);
    expect(stopped.status).toBe(0);
    expect(JSON.parse(stopped.stdout).removed).toBe(1);
    expect(readFileSync(configPath, "utf8").trim()).toBe(binding);
    expect(JSON.parse(readFileSync(path, "utf8")).models).toEqual([{ slug: "gpt-5" }]);
  });

  test.each(["sync", "async"])("%s explicit restore retries both a journal-owned custom catalog and the preserved default", mode => {
    const path = join(codexHome, "custom.json");
    const preserved = join(codexHome, "opencodex-catalog.json");
    writeFileSync(preserved, JSON.stringify({ models: [{ slug: "mock/previous" }] }));
    const stop = runScript(codexHome, opencodexHome, `
      import { loadConfig, saveConfig } from "./src/config";
      import { restoreNativeCodex } from "./src/codex/inject";
      saveConfig({ ...loadConfig(), runtimeRole: "hub" });
      if (!restoreNativeCodex({ stopping: true }).success) throw Error("hub stop failed");
    `);
    expect(stop.status, stop.stderr).toBe(0);
    const configPath = join(codexHome, "config.toml");
    const binding = 'model_catalog_json = "custom.json"';
    writeFileSync(configPath, binding + "\n");
    writeFileSync(path, JSON.stringify({ models: [{ slug: "mock/first" }, { slug: "gpt-5" }] }));
    const stopped = runScript(codexHome, opencodexHome, `
      import { loadConfig, saveConfig } from "./src/config";
      import { injectCodexConfig, restoreNativeCodex, restoreNativeCodexAsync } from "./src/codex/inject";
      import { readCodexCatalogPath } from "./src/codex/paths";
      const config = {
        ...loadConfig(), runtimeRole: "hub", hostname: "100.64.0.10",
        unauthenticatedLoopbackListener: { enabled: true, port: 10102 },
      };
      saveConfig(config);
      const injected = await injectCodexConfig(config.port, config, { catalogPath: readCodexCatalogPath() });
      if (!injected.success) throw Error(injected.message);
      const { readFileSync, writeFileSync } = await import("node:fs");
      const target = readCodexCatalogPath();
      const saved = readFileSync(target);
      if ("${mode}" === "async") {
        const { openCodexCoordinatorTransaction } = require("./src/codex/transition-state");
        const { resolveCodexCoordinatorDatabasePath, resolveEffectiveUserIdentity } = require("./src/codex/user-identity");
        const db = resolveCodexCoordinatorDatabasePath(resolveEffectiveUserIdentity(), require("./src/codex/paths").getCodexHome());
        const tx = openCodexCoordinatorTransaction(db, { direction: "remove" });
        tx.commit();
        tx.close();
        const { setBeforeCoordinatorCommitForTests } = require("./src/codex/codex-write-lock");
        const { JOURNAL_PATH } = await import("./src/codex/journal");
        const journal = readFileSync(JOURNAL_PATH);
        let observed = false;
        setBeforeCoordinatorCommitForTests(() => { observed = true; throw Error("injected commit failure"); });
        try { await restoreNativeCodexAsync(); } catch (error) {
          if (!String(error).includes("injected commit failure")) throw error;
        } finally { setBeforeCoordinatorCommitForTests(undefined); }
        if (!observed || !saved.equals(readFileSync(target)) || !journal.equals(readFileSync(JOURNAL_PATH))) {
          throw Error("failed coordinator commit lost catalog recovery evidence");
        }
        const disabled = { ...config, clientIntegrations: { ...config.clientIntegrations, codex: false } };
        const { Database } = require("bun:sqlite");
        const { resolveCodexStateDbPath, CODEX_CONFIG_PATH } = require("./src/codex/paths");
        const history = new Database(resolveCodexStateDbPath());
        history.run("CREATE TABLE threads (rollout_path TEXT, model_provider TEXT, history_mode TEXT)");
        history.run("INSERT INTO threads VALUES ('fixture','opencodex','paginated')");
        history.close();
        const injectedConfig = readFileSync(CODEX_CONFIG_PATH, "utf8");
        if (!injectedConfig.includes("[model_providers.opencodex]")) {
          require("node:fs").appendFileSync(CODEX_CONFIG_PATH, ["", "# Auto-injected by opencodex",
            "[model_providers.opencodex]", 'name="OpenCodex"', 'base_url="http://127.0.0.1:10100/v1"',
            'wire_api="responses"', ""].join(String.fromCharCode(10)));
        }
        saveConfig(disabled);
        setBeforeCoordinatorCommitForTests(() => saveConfig({ ...config, clientIntegrations: { ...config.clientIntegrations, codex: true } }));
        try {
          const skipped = await restoreNativeCodexAsync({ revalidateDesiredState: true });
          if (!skipped.success || !skipped.retainedCodexProviderTable?.followUp || !skipped.artifacts.config.changed || skipped.artifacts.catalog.state !== "skipped"
              || !saved.equals(readFileSync(target)) || !readFileSync(JOURNAL_PATH).length) throw Error(JSON.stringify(skipped));
          const recovering = require("./src/codex/change-record").codexRecoveryReason();
          if (recovering !== null) throw Error("a restore that went through is reported: " + recovering);
        } finally { setBeforeCoordinatorCommitForTests(undefined); saveConfig(disabled); }
      }
      writeFileSync(target, "{");
      const restore = ${mode === "sync" ? "restoreNativeCodex" : "restoreNativeCodexAsync"};
      const failed = await restore({ removeProviderTable: true });
      if (failed.success || !failed.message.includes("catalog")) throw Error("expected failed custom cleanup");
      writeFileSync(target, saved);
      if ("${mode}" === "sync") {
        const journal = await import("./src/codex/journal");
        const { spyOn } = await import("bun:test");
        const removal = spyOn(journal, "removeJournal").mockImplementation(() => { throw Error("journal retirement fixture"); });
        try {
          const partial = await restore({ removeProviderTable: true });
          const { CODEX_CONFIG_PATH } = await import("./src/codex/paths");
          if (partial.success || !partial.message.includes("journal retirement fixture") ||
              !partial.artifacts.config.changed || !partial.artifacts.catalog.changed ||
              readFileSync(CODEX_CONFIG_PATH, "utf8").trim() !== 'model_catalog_json = "custom.json"' ||
              JSON.parse(readFileSync(target, "utf8")).models.some(row => row.slug === "mock/first")) throw Error(JSON.stringify(partial));
        } finally { removal.mockRestore(); }
      }
      const result = await restore({ removeProviderTable: true });
      console.log(JSON.stringify(result.artifacts.catalog));
    `);
    expect(stopped.status, stopped.stderr).toBe(0);
    expect(JSON.parse(stopped.stdout).removed).toBe(mode === "sync" ? 1 : 2);
    expect(JSON.parse(readFileSync(preserved, "utf8")).models).toEqual([]);
    expect(readFileSync(configPath, "utf8").trim()).toBe(binding);
    expect(JSON.parse(readFileSync(path, "utf8")).models).toEqual([{ slug: "gpt-5" }]);
  });

  test.each([["sync", false], ["async", false], ["sync", true], ["async", true]] as const)("%s external-provider restore respects catalog adoption (%s)", (mode, adopted) => {
    const path = join(codexHome, "opencodex-catalog.json");
    const custom = join(codexHome, "external.json");
    const configPath = join(codexHome, "config.toml");
    const bytes = JSON.stringify({ models: [{ slug: "mock/route" }] });
    writeFileSync(path, bytes);
    writeFileSync(custom, bytes);
    const stop = runScript(codexHome, opencodexHome, `
      import { loadConfig, saveConfig } from "./src/config";
      import { restoreNativeCodex } from "./src/codex/inject";
      saveConfig({ ...loadConfig(), runtimeRole: "hub" });
      if (!restoreNativeCodex({ stopping: true }).success) throw Error("hub stop failed");
    `);
    expect(stop.status, stop.stderr).toBe(0);
    const owned = join(codexHome, "old-journal-owned.json");
    writeFileSync(owned, bytes);
    writeFileSync(configPath, 'model_catalog_json = "old-journal-owned.json"\n');
    const injected = runScript(codexHome, opencodexHome, `
      import { loadConfig, saveConfig } from "./src/config";
      import { injectCodexConfig } from "./src/codex/inject";
      import { readCodexCatalogPath } from "./src/codex/paths";
      const cfg = { ...loadConfig(), hostname: "100.64.0.10", unauthenticatedLoopbackListener: { enabled: true, port: 10102 } };
      saveConfig(cfg);
      const injected = await injectCodexConfig(cfg.port, cfg, { catalogPath: readCodexCatalogPath() });
      if (!injected.success) throw Error(injected.message);
      if (!require("./src/codex/journal").journaledInjectedCatalogPath()?.endsWith("old-journal-owned.json")) throw Error("missing custom injection journal");
    `);
    expect(injected.status, injected.stderr).toBe(0);
    const indirect = adopted && mode === "async";
    if (indirect) (process.platform === "win32" ? linkSync : symlinkSync)(path, join(codexHome, "adopted.json"));
    const external = `model_provider = "vendor"\nmodel_catalog_json = "${indirect ? "adopted.json" : adopted ? "opencodex-catalog.json" : "external.json"}"\n`;
    writeFileSync(configPath, external);
    const restored = runScript(codexHome, opencodexHome, `
      import { restoreNativeCodex, restoreNativeCodexAsync } from "./src/codex/inject";
      const restore = ${mode === "sync" ? "restoreNativeCodex" : "restoreNativeCodexAsync"};
      const journal = await import("./src/codex/journal");
      const removal = (await import("bun:test")).spyOn(journal, "removeJournal").mockImplementation(() => {});
      try {
        const partial = await restore();
        if (partial.success || !partial.artifacts.config.retryable || partial.artifacts.catalog.removed !== ${adopted ? 0 : 1}) throw Error(JSON.stringify(partial));
        const retry = await restore();
        if (retry.success || !retry.artifacts.config.retryable || retry.artifacts.catalog.changed) throw Error(JSON.stringify(retry));
      } finally { removal.mockRestore(); }
      const result = await restore();
      if (!result.success || result.externalProvider !== "vendor" || require("node:fs").existsSync(journal.JOURNAL_PATH)) throw Error(JSON.stringify(result));
    `);
    expect(restored.status, restored.stderr).toBe(0);
    expect(existsSync(path + ".preserved-hub")).toBe(false);
    expect(JSON.parse(readFileSync(path, "utf8")).models).toEqual(adopted ? [{ slug: "mock/route" }] : []);
    expect(readFileSync(custom, "utf8")).toBe(bytes);
    expect(readFileSync(owned, "utf8")).toBe(bytes);
    expect(readFileSync(configPath, "utf8")).toBe(external);
  });

  test.each(["sync", "async"] as const)("malformed preserved catalog blocks %s history restoration", mode => {
    const path = join(codexHome, "opencodex-catalog.json");
    mkdirSync(path + ".preserved-hub");
    writeFileSync(path, "{");
    const result = runScript(codexHome, opencodexHome, `
      const { restoreNativeCodex, restoreNativeCodexAsync } = require("./src/codex/inject");
      const history = require("./src/codex/history-provider");
      const jobs = require("./src/codex/history-job");
      let calls = 0;
      const sync = (await import("bun:test")).spyOn(history, "syncCodexHistoryProvider").mockImplementation(() => {
        calls += 1;
        throw Error("history-dispatched");
      });
      const asyncJob = (await import("bun:test")).spyOn(jobs, "runCodexHistoryJob").mockImplementation(async () => {
        calls += 1;
        throw Error("history-dispatched");
      });
      try {
        const result = ${mode === "sync" ? "restoreNativeCodex" : "restoreNativeCodexAsync"}({ removeProviderTable: true });
        const value = ${mode === "sync" ? "result" : "await result"};
        console.log(JSON.stringify({ calls, catalog: value.artifacts.catalog, history: value.artifacts.history }));
      } finally {
        sync.mockRestore();
        asyncJob.mockRestore();
      }
    `);
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.calls).toBe(0);
    expect(output.catalog.state).toBe("failed");
    expect(output.history.state).toBe("skipped");
    expect(existsSync(path + ".preserved-hub")).toBe(true);
  });

  test("explicit hub restore and standalone stops still remove routed entries", () => {
    for (const stopping of [false, true]) {
      const path = join(codexHome, "opencodex-catalog.json");
      writeFileSync(path, JSON.stringify({ models: [{ slug: "mock/first" }] }));
      const restored = runScript(codexHome, opencodexHome, `
        import { loadConfig, saveConfig } from "./src/config";
        import { restoreNativeCodex } from "./src/codex/inject";
        saveConfig({ ...loadConfig(), runtimeRole: "${stopping ? "standalone" : "hub"}" });
        restoreNativeCodex({ stopping: ${stopping} });
      `);
      expect(restored.status).toBe(0);
      expect(JSON.parse(readFileSync(path, "utf8")).models).toEqual([]);
    }
  });

  test("version-1 process journals with injected hashes restore, while matching client ownership is durable", () => {
    const configPath = join(codexHome, "config.toml");
    const journalPath = join(codexHome, "opencodex-journal.json");
    const original = '# original\nmodel_provider = "openai"\n';
    const injected = '# injected\nmodel_provider = "opencodex"\n';
    writeFileSync(configPath, injected);
    writeFileSync(journalPath, JSON.stringify({
      version: 1,
      originalConfig: Buffer.from(original).toString("base64"),
      originalProfile: null,
      injectedConfigHash: createHash("sha256").update(injected).digest("hex"),
      injectedProfileHash: null,
      pid: 999_999,
      timestamp: new Date().toISOString(),
    }));
    const legacy = runScript(codexHome, opencodexHome, `
      const { reconcileJournal } = require("./src/codex/journal");
      console.log(JSON.stringify({ restored: reconcileJournal() }));
    `);
    expect(legacy.status).toBe(0);
    expect(JSON.parse(legacy.stdout).restored).toBe(true);
    expect(readFileSync(configPath, "utf8")).toBe(original);

    writeFileSync(configPath, injected);
    writeFileSync(journalPath, JSON.stringify({
      version: 1,
      originalConfig: Buffer.from(original).toString("base64"),
      originalProfile: null,
      injectedConfigHash: createHash("sha256").update(injected).digest("hex"),
      injectedProfileHash: null,
      owner: { kind: "client", apiKeyId: "client-key-1" },
      pid: 999_999,
      timestamp: new Date().toISOString(),
    }));
    const client = runScript(codexHome, opencodexHome, `
      const { reconcileJournal } = require("./src/codex/journal");
      console.log(JSON.stringify({ restored: reconcileJournal({ activeClientApiKeyId: "client-key-1" }) }));
    `);
    expect(client.status).toBe(0);
    expect(JSON.parse(client.stdout).restored).toBe(false);
    expect(readFileSync(configPath, "utf8")).toBe(injected);
    expect(existsSync(journalPath)).toBe(true);
  });

  // Restore is a filesystem contract: reuse this process's Windows identity cache
  // instead of cold-starting Bun, PowerShell and ACL setup for every case.
  test("drops routed entries without overwriting user-added native entries", () => {
    const catalogPath = join(codexHome, "catalog.json");
    writeFileSync(join(codexHome, "config.toml"), 'model_catalog_json = "catalog.json"\n', "utf8");
    writeFileSync(catalogPath, JSON.stringify({
      models: [
        { slug: "gpt-5.5" },
        { slug: "opencode-go/deepseek-v4.1-flash" },
        { slug: "user-native" },
      ],
    }, null, 2) + "\n");

    const result = restoreCodexCatalog();
    expect(result).toMatchObject({ removed: 1, kept: 2 });
    const slugs = JSON.parse(readFileSync(catalogPath, "utf8")).models.map((m: { slug: string }) => m.slug);
    expect(slugs).toEqual(["gpt-5.5", "user-native"]);
  }, { timeout: 15_000 });

  test.each([false, true])("restore excludes retired native rows with backup=%s", withBackup => {
    const catalogPath = join(codexHome, "catalog.json");
    const backupPath = backupPathForTestCatalog(codexHome, opencodexHome, "catalog.json");
    writeFileSync(join(codexHome, "config.toml"), 'model_catalog_json = "catalog.json"\n');
    const native = {
      slug: "gpt-5.5", visibility: "list", supported_in_api: true,
      shell_type: "unified_exec", comp_hash: null, base_instructions: "You are Codex.",
      model_messages: { instructions_template: "You are Codex." },
      supported_reasoning_levels: [{ effort: "high", description: "High" }],
    };
    const retired = ["gpt-5.4", "gpt-5.4-mini", "gpt-5.3-codex-spark"];
    const bare = [native, ...retired.map(slug => ({ ...native, slug }))];
    const qualified = retired.map(slug => ({
      ...native, slug: `desktop/${slug}`, opencodex_catalog_kind: "account-selector-v1",
    }));
    if (withBackup) writeFileSync(backupPath, JSON.stringify({ models: [...bare, ...qualified] }));
    writeFileSync(catalogPath, JSON.stringify({ models: [
      ...bare, { ...native, slug: "gpt-future-native" }, ...qualified,
    ] }));
    const result = { first: restoreCodexCatalog(), second: restoreCodexCatalog() };
    expect(result).toMatchObject({ first: { removed: 6, kept: 2 }, second: { removed: 0, kept: 2 } });
    const rows = JSON.parse(readFileSync(catalogPath, "utf8")).models;
    expect(rows).toEqual([native, { ...native, slug: "gpt-future-native" }]);
  }, { timeout: 15_000 });

  test("fallback restore repairs only enabled natives with unanimously visible account clones", () => {
    const catalogPath = join(codexHome, "catalog.json");
    writeFileSync(join(codexHome, "config.toml"), 'model_catalog_json = "catalog.json"\n', "utf8");
    writeFileSync(join(opencodexHome, "config.json"), JSON.stringify({
      disabledModels: ["gpt-5.6-luna", "desktop/gpt-5.5"],
    }), "utf8");
    writeFileSync(catalogPath, JSON.stringify({
      models: [
        { slug: "gpt-5.5", visibility: "hide", priority: 7 },
        { slug: "gpt-5.6-luna", visibility: "hide" },
        { slug: "gpt-5.6-terra", visibility: "hide" },
        { slug: "user-native", visibility: "hide" },
        {
          slug: "team/gpt-5.5",
          visibility: "list",
          opencodex_catalog_kind: "account-selector-v1",
        },
        {
          slug: "desktop/gpt-5.5",
          visibility: "hide",
          opencodex_catalog_kind: "account-selector-v1",
        },
        {
          slug: "team/gpt-5.6-luna",
          visibility: "list",
          opencodex_catalog_kind: "account-selector-v1",
        },
        { slug: "provider/gpt-5.6-terra", visibility: "list" },
      ],
    }, null, 2) + "\n");

    const result = { first: restoreCodexCatalog(), second: restoreCodexCatalog() };
    const resolvedCatalogPath = join(realpathSync.native(codexHome), "catalog.json");
    expect(result).toEqual({
      first: { removed: 4, kept: 4, path: resolvedCatalogPath },
      second: { removed: 0, kept: 4, path: resolvedCatalogPath },
    });
    const restored = JSON.parse(readFileSync(catalogPath, "utf8")).models as Array<Record<string, unknown>>;
    expect(restored.find(model => model.slug === "gpt-5.5")).toMatchObject({
      visibility: "list",
      priority: 7,
    });
    expect(restored.find(model => model.slug === "gpt-5.6-luna")?.visibility).toBe("hide");
    expect(restored.find(model => model.slug === "gpt-5.6-terra")?.visibility).toBe("hide");
    expect(restored.find(model => model.slug === "user-native")?.visibility).toBe("hide");
    expect(restored.some(model => String(model.slug).includes("/"))).toBe(false);
  }, { timeout: 15_000 });

  test("fallback restore leaves hidden natives untouched when current config is unreadable", () => {
    const catalogPath = join(codexHome, "catalog.json");
    const configPath = join(opencodexHome, "config.json");
    writeFileSync(join(codexHome, "config.toml"), 'model_catalog_json = "catalog.json"\n', "utf8");
    writeFileSync(configPath, "{", "utf8");
    writeFileSync(catalogPath, JSON.stringify({
      models: [
        { slug: "gpt-5.5", visibility: "hide" },
        {
          slug: "team/gpt-5.5",
          visibility: "list",
          opencodex_catalog_kind: "account-selector-v1",
        },
      ],
    }, null, 2) + "\n");

    const result = restoreCodexCatalog();
    expect(result).toMatchObject({ removed: 1, kept: 1 });
    expect(JSON.parse(readFileSync(catalogPath, "utf8")).models).toEqual([
      { slug: "gpt-5.5", visibility: "hide" },
    ]);
    expect(readFileSync(configPath, "utf8")).toBe("{");
  }, { timeout: 15_000 });

  test("backup restore repairs only later native additions with trusted visible clones", () => {
    const catalogPath = join(codexHome, "catalog.json");
    const backupPath = backupPathForTestCatalog(codexHome, opencodexHome, "catalog.json");
    writeFileSync(join(codexHome, "config.toml"), 'model_catalog_json = "catalog.json"\n', "utf8");
    writeFileSync(backupPath, JSON.stringify({
      models: [{ slug: "gpt-5.6-luna", visibility: "hide", priority: 50 }],
    }, null, 2) + "\n");
    writeFileSync(catalogPath, JSON.stringify({
      models: [
        { slug: "gpt-5.6-luna", visibility: "hide", priority: 0 },
        { slug: "gpt-5.5", visibility: "hide", priority: 7 },
        { slug: "gpt-5.6-terra", visibility: "hide" },
        {
          slug: "team/gpt-5.6-luna",
          visibility: "list",
          opencodex_catalog_kind: "account-selector-v1",
        },
        {
          slug: "team/gpt-5.5",
          visibility: "list",
          opencodex_catalog_kind: "account-selector-v1",
        },
        {
          slug: "team/gpt-5.6-terra",
          visibility: "list",
          opencodex_catalog_kind: "account-selector-v1",
        },
        {
          slug: "desktop/gpt-5.6-terra",
          visibility: "hide",
          opencodex_catalog_kind: "account-selector-v1",
        },
      ],
    }, null, 2) + "\n");

    const result = restoreCodexCatalog();
    expect(result).toMatchObject({ removed: 4, kept: 3 });
    const restored = JSON.parse(readFileSync(catalogPath, "utf8")).models as Array<Record<string, unknown>>;
    expect(restored).toEqual([
      { slug: "gpt-5.6-luna", visibility: "hide", priority: 50 },
      { slug: "gpt-5.5", visibility: "list", priority: 7 },
      { slug: "gpt-5.6-terra", visibility: "hide" },
    ]);
  }, { timeout: 15_000 });

  test("uses pristine backup while preserving native entries added after sync", () => {
    const catalogPath = join(codexHome, "catalog.json");
    const backupPath = backupPathForTestCatalog(codexHome, opencodexHome, "catalog.json");
    writeFileSync(join(codexHome, "config.toml"), 'model_catalog_json = "catalog.json"\n', "utf8");
    writeFileSync(backupPath, JSON.stringify({
      models: [
        { slug: "gpt-5.5", priority: 50 },
        { slug: "codex-mini", priority: 60 },
      ],
    }, null, 2) + "\n");
    writeFileSync(catalogPath, JSON.stringify({
      models: [
        { slug: "gpt-5.5", priority: 0, supports_websockets: true },
        { slug: "codex-mini", priority: 60, supports_websockets: true },
        { slug: "umans/umans-kimi-k2.7" },
        { slug: "user-native", priority: 10 },
      ],
    }, null, 2) + "\n");

    const result = restoreCodexCatalog();
    expect(result).toMatchObject({ removed: 1, kept: 3 });
    const restored = JSON.parse(readFileSync(catalogPath, "utf8")).models as Array<Record<string, unknown>>;
    expect(restored).toEqual([
      { slug: "gpt-5.5", priority: 50 },
      { slug: "codex-mini", priority: 60 },
      { slug: "user-native", priority: 10 },
    ]);
  }, { timeout: 15_000 });

  test("does not apply generic legacy backup to a custom catalog path", () => {
    const catalogPath = join(codexHome, "custom-catalog.json");
    writeFileSync(join(codexHome, "config.toml"), 'model_catalog_json = "custom-catalog.json"\n', "utf8");
    writeFileSync(join(opencodexHome, "catalog-backup.json"), JSON.stringify({
      models: [{ slug: "wrong-legacy", priority: 1 }],
    }, null, 2) + "\n");
    writeFileSync(catalogPath, JSON.stringify({
      models: [
        { slug: "gpt-5.5", priority: 50 },
        { slug: "umans/umans-kimi-k2.7" },
        { slug: "user-native", priority: 10 },
      ],
    }, null, 2) + "\n");

    const result = restoreCodexCatalog();
    expect(result).toMatchObject({ removed: 1, kept: 2 });
    const restored = JSON.parse(readFileSync(catalogPath, "utf8")).models as Array<Record<string, unknown>>;
    expect(restored.map(m => m.slug)).toEqual(["gpt-5.5", "user-native"]);
  }, { timeout: 15_000 });

  test("sync applies native-only subagent priority selections", () => {
    const catalogPath = join(codexHome, "catalog.json");
    writeFileSync(join(codexHome, "config.toml"), 'model_catalog_json = "catalog.json"\n', "utf8");
    writeFileSync(catalogPath, JSON.stringify({
      models: [
        { slug: "gpt-5.5", priority: 50, base_instructions: "native", visibility: "list" },
        { slug: "gpt-5.6-luna", priority: 0, base_instructions: "native", visibility: "list" },
      ],
    }, null, 2) + "\n");

    const r = runScript(codexHome, opencodexHome, `
      const { syncCatalogModels } = require("./src/codex/catalog");
      const { seedCodexModelEntitlementsForTests } = require("./src/codex/model-entitlements");
      seedCodexModelEntitlementsForTests("__main__", ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"]);
      (async () => {
        const result = await syncCatalogModels({
          port: 10100,
          providers: {},
          defaultProvider: "openai",
          subagentModels: ["gpt-5.5"],
        });
        console.log(JSON.stringify(result));
      })();
    `);

    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ added: 0 });
    const synced = JSON.parse(readFileSync(catalogPath, "utf8")).models as Array<Record<string, unknown>>;
    expect(synced.find(m => m.slug === "gpt-5.5")?.priority).toBe(0);
    expect(synced.find(m => m.slug === "gpt-5.6-luna")?.priority).toBeGreaterThan(100);
  }, { timeout: 15_000 });

  test("sync advertises documented Codex-native additions omitted by the bundled catalog", () => {
    const catalogPath = join(codexHome, "catalog.json");
    writeFileSync(join(codexHome, "config.toml"), 'model_catalog_json = "catalog.json"\n', "utf8");
    writeFileSync(join(codexHome, "auth.json"), JSON.stringify({
      tokens: { access_token: "catalog-main-access", account_id: "catalog-main-account" },
    }), "utf8");
    writeFileSync(catalogPath, JSON.stringify({
      models: [
        {
          slug: "gpt-5.5",
          priority: 0,
          base_instructions: "native",
          visibility: "list",
          context_window: 272_000,
          max_context_window: 272_000,
        },
        {
          slug: "gpt-5.4",
          priority: 2,
          base_instructions: "native",
          visibility: "list",
          context_window: 272_000,
          max_context_window: 1_000_000,
        },
      ],
    }, null, 2) + "\n");

    const r = runScript(codexHome, opencodexHome, `
      const { syncCatalogModels } = require("./src/codex/catalog");
      globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (request.method !== "GET" || url.pathname !== "/backend-api/codex/models") {
          throw new Error("unexpected fetch: " + request.method + " " + url.href);
        }
        const entitled = request.headers.get("authorization") === "Bearer catalog-main-access"
          && request.headers.get("chatgpt-account-id") === "catalog-main-account";
        const slugs = entitled ? ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"] : [];
        return Response.json({
          models: slugs.map(slug => ({ slug, supported_in_api: true, visibility: "list" })),
        });
      };
      (async () => {
        const result = await syncCatalogModels({
          port: 10100,
          providers: {},
          defaultProvider: "openai",
          subagentModels: ["gpt-5.5", "gpt-6-astra", "gpt-5.6-sol"],
        });
        console.log(JSON.stringify(result));
      })();
    `);

    expect(r.status).toBe(0);
    const synced = JSON.parse(readFileSync(catalogPath, "utf8")).models as Array<Record<string, unknown>>;
    expect(synced.map(m => m.slug)).not.toContain("gpt-5.3-codex-spark");
    expect(synced.map(m => m.slug)).toContain("gpt-6-astra");
    expect(synced.map(m => m.slug)).toContain("gpt-5.6-sol");
    expect(synced.map(m => m.slug)).toContain("gpt-5.6-terra");
    expect(synced.map(m => m.slug)).toContain("gpt-5.6-luna");
    // gpt-5.4 is no longer a native catalog member, and no surviving native has a 1M window.
    expect(synced.map(m => m.slug)).not.toContain("gpt-5.4");
    // Without a configured hard limit, sync keeps Astra's default and advertised maximum separate.
    expect(synced.find(m => m.slug === "gpt-6-astra")).toMatchObject({
      context_window: 272_000,
      max_context_window: 872_000,
      auto_compact_token_limit: 244_800,
    });
  }, { timeout: 15_000 });
});
