import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { captureCatalogAdmissionSnapshot } from "../../src/codex/catalog-admission";
import {
  commitCodexCatalogCandidate,
  gatherCodexCatalogCandidate,
  type CodexCatalogCandidate,
} from "../../src/codex/convergence";
import { CODEX_NATIVE_ALIAS_CATALOG_KIND, gatherRoutedModels, resetCatalogRuntimeStateForTests } from "../../src/codex/catalog";
import {
  codexRuntimeStateEpoch,
  loadPersistedCodexRuntime,
  peekCodexRuntimeProcessCache,
  persistCodexRuntime,
  resetCodexRuntimeResolveCacheForTests,
  setCodexRuntimeResolveCacheForTests,
} from "../../src/codex/runtime";
import {
  bundledCatalogCacheState,
  invalidateBundledCatalogCache,
  setBundledCatalogCacheForTests,
} from "../../src/codex/catalog/bundled";
import {
  resolveCodexCatalogSerializationDatabasePath,
  resolveCodexCoordinatorDatabasePath,
  resolveEffectiveUserIdentity,
} from "../../src/codex/user-identity";
import { clearModelCache, expireModelCache, getProviderDiscoveryStatus, getStaleCached } from "../../src/codex/model-cache";
import { saveConfig } from "../../src/config";
import { readConfigAdmissionSnapshot } from "../../src/config/diagnostics";
import { handleManagementAPI } from "../../src/server/management-api";
import type { OcxConfig } from "../../src/types";
import { ManagementRequest } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

let root = "";
let codexHome = "";
let opencodexHome = "";
let previousCodexHome: string | undefined;
let previousOpencodexHome: string | undefined;

function config(port = 10100): OcxConfig {
  return { port, providers: {}, defaultProvider: "openai" };
}

function sourceCatalog(marker = "original"): string {
  return `${JSON.stringify({
    marker,
    models: [{
      slug: "gpt-5.6-sol",
      display_name: "GPT-5.6-Sol",
      description: "Native",
      priority: 1,
      visibility: "list",
      base_instructions: "You are Codex.",
      supported_reasoning_levels: [{ effort: "medium", description: "Medium" }],
    }],
  }, null, 2)}\n`;
}

function manifest(base: string): string[] {
  const out: string[] = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const stat = lstatSync(path, { bigint: true });
      const name = relative(base, path);
      if (entry.isDirectory()) {
        out.push(`${name}|dir|${stat.mode}|${stat.mtimeNs}`);
        visit(path);
      } else {
        const bytes = readFileSync(path);
        out.push(`${name}|file|${stat.mode}|${stat.mtimeNs}|${bytes.length}|${createHash("sha256").update(bytes).digest("hex")}`);
      }
    }
  };
  visit(base);
  return out.sort();
}

async function candidate(): Promise<CodexCatalogCandidate> {
  const gathered = await gatherCodexCatalogCandidate(captureCatalogAdmissionSnapshot(config()));
  expect(gathered.kind).toBe("candidate");
  return (gathered as Extract<typeof gathered, { kind: "candidate" }>).candidate;
}

beforeEach(() => {
  previousCodexHome = process.env.CODEX_HOME;
  previousOpencodexHome = process.env.OPENCODEX_HOME;
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-convergence-")));
  codexHome = join(root, "codex");
  opencodexHome = join(root, "opencodex");
  mkdirSync(codexHome);
  mkdirSync(opencodexHome);
  process.env.CODEX_HOME = codexHome;
  process.env.OPENCODEX_HOME = opencodexHome;
  resetCatalogRuntimeStateForTests();
  resetCodexRuntimeResolveCacheForTests();
  saveConfig(config());
  writeFileSync(join(codexHome, "opencodex-catalog.json"), sourceCatalog());
});

afterEach(() => {
  const identity = resolveEffectiveUserIdentity();
  const kPath = resolveCodexCatalogSerializationDatabasePath(identity, codexHome);
  for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(`${kPath}${suffix}`, { force: true });
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousOpencodexHome;
  removeTreeWithRetry(root);
});

test("T1 gather performs no filesystem write and does not materialize a runtime probe home", async () => {
  process.env.CODEX_CLI_PATH = join(root, "must-not-execute");
  const before = manifest(root);
  const gathered = await gatherCodexCatalogCandidate(captureCatalogAdmissionSnapshot(config()));
  expect(gathered.kind).toBe("candidate");
  expect(manifest(root)).toEqual(before);
  expect(existsSync(join(root, "probe-home"))).toBe(false);
  delete process.env.CODEX_CLI_PATH;
});

test("commit is fixed-order, receipt-exact, and a consumed candidate cannot be replayed", async () => {
  const gathered = await candidate();
  const first = await commitCodexCatalogCandidate(gathered, 1_000);
  expect(first).toEqual({
    kind: "committed",
    changed: true,
    writes: { keyedBackup: "written", legacyBackup: "written", catalog: "written", cache: "written" },
  });
  const after = manifest(root);
  expect(await commitCodexCatalogCandidate(gathered, 1_000)).toEqual({
    kind: "stale",
    reason: "candidate-consumed",
  });
  expect(manifest(root)).toEqual(after);
});

test("generation drift rejects before every catalog target write", async () => {
  const gathered = await candidate();
  const before = manifest(codexHome);
  saveConfig(config(20200));
  expect(await commitCodexCatalogCandidate(gathered, 1_000)).toEqual({ kind: "stale", reason: "generation" });
  expect(manifest(codexHome)).toEqual(before);
});

test.each(["during gather", "after gather"] as const)("a newer 429 %s fences the catalog candidate", async timing => {
  const name = "convergence-order";
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const upstream = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (req.headers.get("authorization") === "Bearer fixture-new-key") return new Response(null, { status: 429 });
      started.resolve();
      await release.promise;
      return Response.json({ data: [{ id: "superseded-catalog-row" }] });
    },
  });
  const provider = {
    adapter: "openai-chat", baseUrl: upstream.url.href, allowPrivateNetwork: true,
    apiKey: "fixture-old-key", liveModels: true,
  } satisfies OcxConfig["providers"][string];
  const live = { ...config(), providers: { [name]: provider } };
  saveConfig(live);
  const before = manifest(codexHome);
  const pending = gatherCodexCatalogCandidate(captureCatalogAdmissionSnapshot(live));
  try {
    await started.promise;
    if (timing === "after gather") {
      release.resolve();
      await pending;
      expect(expireModelCache(name)).toBe(true);
    }
    await gatherRoutedModels({ ...live, providers: { [name]: { ...provider, apiKey: "fixture-new-key" } } });
    expect(getProviderDiscoveryStatus(name)).toEqual({ status: "failed", reason: "http", httpStatus: 429 });
    release.resolve();
    const gathered = await pending;
    expect(gathered.kind).toBe("candidate");
    if (gathered.kind !== "candidate") throw new Error(JSON.stringify(gathered));
    expect(await commitCodexCatalogCandidate(gathered.candidate, 1_000)).toEqual({
      kind: "stale", reason: "process-local",
    });
    expect(manifest(codexHome)).toEqual(before);
    if (timing === "during gather") expect(getStaleCached(name)).toBeNull();
  } finally {
    release.resolve();
    await pending;
    upstream.stop(true);
    clearModelCache(name);
  }
});

test("a fresh identical candidate reports unchanged receipts and preserves artifacts", async () => {
  expect((await commitCodexCatalogCandidate(await candidate(), 1_000)).kind).toBe("committed");
  const gathered = await candidate();
  const before = manifest(codexHome);
  expect(await commitCodexCatalogCandidate(gathered, 1_000)).toEqual({
    kind: "committed", changed: false,
    writes: { keyedBackup: "preserved", legacyBackup: "preserved", catalog: "unchanged", cache: "unchanged" },
  });
  expect(manifest(codexHome)).toEqual(before);
});

test("home-selection drift rejects before every catalog target write", async () => {
  const gathered = await candidate();
  const other = join(root, "other-codex");
  mkdirSync(other);
  process.env.CODEX_HOME = other;
  expect(await commitCodexCatalogCandidate(gathered, 1_000)).toEqual({ kind: "stale", reason: "home-selection" });
  expect(readdirSync(other)).toEqual([]);
});

test("same-inode source drift rejects before every catalog target write", async () => {
  const gathered = await candidate();
  const path = join(codexHome, "opencodex-catalog.json");
  const inode = lstatSync(path).ino;
  writeFileSync(path, sourceCatalog("drifted"));
  expect(lstatSync(path).ino).toBe(inode);
  const drifted = readFileSync(path, "utf8");
  expect(await commitCodexCatalogCandidate(gathered, 1_000)).toEqual({ kind: "stale", reason: "source-observation" });
  expect(readFileSync(path, "utf8")).toBe(drifted);
  expect(existsSync(join(codexHome, "models_cache.json"))).toBe(false);
});

test("target identity drift wins before source comparison and writes nothing", async () => {
  const gathered = await candidate();
  const path = join(codexHome, "opencodex-catalog.json");
  const moved = join(codexHome, "moved.json");
  renameSync(path, moved);
  writeFileSync(path, readFileSync(moved));
  const before = readFileSync(path, "utf8");
  expect(await commitCodexCatalogCandidate(gathered, 1_000)).toEqual({ kind: "stale", reason: "target-identity" });
  expect(readFileSync(path, "utf8")).toBe(before);
  expect(existsSync(join(codexHome, "models_cache.json"))).toBe(false);
});

test("used process-local authority drift rejects before every catalog target write", async () => {
  const runtime = { command: "/tmp/codex", version: "0.146.0", source: "environment" as const };
  setCodexRuntimeResolveCacheForTests({ runtime, failures: [] });
  setBundledCatalogCacheForTests(runtime, JSON.parse(sourceCatalog("bundled")) as never);
  const gathered = await candidate();
  invalidateBundledCatalogCache();
  expect(await commitCodexCatalogCandidate(gathered, 1_000)).toEqual({ kind: "stale", reason: "process-local" });
  expect(existsSync(join(codexHome, "models_cache.json"))).toBe(false);
});

// No await or fake timers inside this scope: even a busy commit restores real time before yielding.
function atObservedNow<T>(now: number, read: (restore: () => void) => T): T {
  const clock = spyOn(Date, "now").mockReturnValue(now);
  let restored = false;
  const restore = () => { if (!restored) { restored = true; clock.mockRestore(); } };
  try { return read(restore); } finally { restore(); }
}

function seedBoundaryRuntime(now: number) {
  const runtime = { command: join(root, "observed-runtime"), version: "0.146.0", source: "environment" as const };
  persistCodexRuntime(runtime);
  atObservedNow(now, () => {
    setCodexRuntimeResolveCacheForTests({ runtime, failures: [] });
    setBundledCatalogCacheForTests(runtime, JSON.parse(sourceCatalog("bundled-boundary")) as never);
  });
  expect(loadPersistedCodexRuntime()?.command === runtime.command).toBe(true);
  expect(loadPersistedCodexRuntime()?.selectedVersion).toBe(runtime.version);
  return runtime;
}

test.each([14_999, 15_000])("adopted runtime memo at age %i preserves the convergence stale boundary", async age => {
  const start = Date.now(); seedBoundaryRuntime(start);
  const memo = atObservedNow(start + 14_999, () => peekCodexRuntimeProcessCache());
  expect(memo.kind).toBe("available");
  const epoch = codexRuntimeStateEpoch(), bundled = bundledCatalogCacheState();
  // The real gather selects its process memo synchronously before its first await.
  const gathered = await atObservedNow(start + 14_999, () => candidate());
  expect(codexRuntimeStateEpoch()).toBe(epoch);
  const before = manifest(codexHome);
  let guardedInClockTurn = false;
  // Zero deadline means one real synchronous acquisition attempt; busy is a failure, never a retry.
  const result = await atObservedNow(start + age, restore => commitCodexCatalogCandidate(gathered, 0, {
    beforeCommit: () => { guardedInClockTurn = Date.now() === start + age; restore(); return true; },
  }));
  expect(codexRuntimeStateEpoch()).toBe(epoch);
  expect(bundledCatalogCacheState()).toEqual(bundled);
  if (age === 14_999) {
    expect(guardedInClockTurn).toBe(true);
    expect(result.kind).toBe("committed");
  } else {
    expect(guardedInClockTurn).toBe(false);
    expect(result).toEqual({ kind: "stale", reason: "process-local" });
    expect(manifest(codexHome)).toEqual(before);
  }
});

test("persisted runtime authority commits across memo expiry after a pre-admission reset", async () => {
  const start = Date.now(); seedBoundaryRuntime(start);
  const bundled = bundledCatalogCacheState();
  resetCodexRuntimeResolveCacheForTests();
  expect(atObservedNow(start + 14_999, () => peekCodexRuntimeProcessCache()).kind).toBe("unavailable");
  const epoch = codexRuntimeStateEpoch();
  const gathered = await atObservedNow(start + 14_999, () => candidate());
  let guardedInClockTurn = false;
  const result = await atObservedNow(start + 15_000, restore => commitCodexCatalogCandidate(gathered, 0, {
    beforeCommit: () => { guardedInClockTurn = Date.now() === start + 15_000; restore(); return true; },
  }));
  expect(guardedInClockTurn).toBe(true);
  expect(result.kind).toBe("committed");
  expect(codexRuntimeStateEpoch()).toBe(epoch);
  expect(bundledCatalogCacheState()).toEqual(bundled);
});

test("persisted runtime replacement after gather still refuses without catalog writes", async () => {
  const start = Date.now(), runtime = seedBoundaryRuntime(start);
  resetCodexRuntimeResolveCacheForTests();
  const gathered = await atObservedNow(start + 14_999, () => candidate());
  const before = manifest(codexHome);
  persistCodexRuntime({ ...runtime, command: join(root, "replacement-runtime"), version: "0.147.0" });
  expect(loadPersistedCodexRuntime()?.selectedVersion).toBe("0.147.0");
  expect(await atObservedNow(start + 15_000, restore => commitCodexCatalogCandidate(gathered, 0, {
    beforeCommit: () => { restore(); return true; },
  })))
    .toEqual({ kind: "stale", reason: "source-observation" });
  expect(manifest(codexHome)).toEqual(before);
});

test("custom catalog runtime-support drift rejects before every catalog target write", async () => {
  const runtime = { command: "/tmp/codex", version: "0.146.0", source: "environment" as const };
  const customPath = join(codexHome, "custom-catalog.json");
  writeFileSync(join(codexHome, "config.toml"), 'model_catalog_json = "custom-catalog.json"\n');
  writeFileSync(customPath, sourceCatalog("custom"));
  setCodexRuntimeResolveCacheForTests({ runtime, failures: [] });
  setBundledCatalogCacheForTests(runtime, JSON.parse(sourceCatalog("bundled-support")) as never);

  const gathered = await candidate();
  invalidateBundledCatalogCache();

  expect(await commitCodexCatalogCandidate(gathered, 1_000))
    .toEqual({ kind: "stale", reason: "process-local" });
  expect(readFileSync(customPath, "utf8")).toBe(sourceCatalog("custom"));
  expect(existsSync(join(codexHome, "models_cache.json"))).toBe(false);
});

test("catalog-only commit never creates the native pair or routing/history artifacts", async () => {
  const gathered = await candidate();
  expect((await commitCodexCatalogCandidate(gathered, 1_000)).kind).toBe("committed");
  const nativeDb = resolveCodexCoordinatorDatabasePath(resolveEffectiveUserIdentity(), codexHome);
  expect(existsSync(nativeDb)).toBe(false);
  expect(existsSync(join(codexHome, "config.toml"))).toBe(false);
  expect(manifest(root).join("\n")).not.toContain("journal");
  expect(manifest(root).join("\n")).not.toContain("history");
});

function catalogWithRoutedArk(): string {
  const parsed = JSON.parse(sourceCatalog()) as { models: Array<Record<string, unknown>> };
  parsed.models.push({
    ...parsed.models[0],
    slug: "ark/glm-5.3",
    display_name: "ark/glm-5.3",
    description: "Routed via opencodex → ark (ark).",
    priority: 50,
  });
  return `${JSON.stringify(parsed, null, 2)}\n`;
}

test("a commit that empties a provider config.json still enables is refused and writes nothing (#6529)", async () => {
  const path = join(codexHome, "opencodex-catalog.json");
  writeFileSync(path, catalogWithRoutedArk());
  // config.json still routes through ark; the driving config, which configures no provider, is not it.
  saveConfig({
    ...config(),
    providers: { ark: { adapter: "openai-chat", baseUrl: "https://api.example.test/v1", liveModels: false, models: ["glm-5.3"] } },
  } as OcxConfig);
  const gathered = await candidate();
  expect(await commitCodexCatalogCandidate(gathered, 1_000))
    .toEqual({ kind: "refused", reason: "unbacked-routed-removal" });
  expect(readFileSync(path, "utf8")).toBe(catalogWithRoutedArk());
  expect(existsSync(join(codexHome, "models_cache.json"))).toBe(false);
});

test("a commit that empties a provider while config.json is missing is refused (#6529)", async () => {
  const path = join(codexHome, "opencodex-catalog.json");
  writeFileSync(path, catalogWithRoutedArk());
  rmSync(join(opencodexHome, "config.json"));
  const gathered = await candidate();
  expect(await commitCodexCatalogCandidate(gathered, 1_000))
    .toEqual({ kind: "refused", reason: "unbacked-routed-removal" });
  expect(readFileSync(path, "utf8")).toBe(catalogWithRoutedArk());
});

for (const state of ["enabled", "missing", "unreadable", "salvaged"] as const) {
  test(`a refused ${state} config leaves seeded catalog and cache bytes unchanged (#6529)`, async () => {
    const path = join(codexHome, "opencodex-catalog.json");
    const cachePath = join(codexHome, "models_cache.json");
    const cacheBytes = `${JSON.stringify({
      fetched_at: "2026-01-01T00:00:00Z",
      client_version: "fixture-cache-version",
      models: JSON.parse(catalogWithRoutedArk()).models,
    }, null, 2)}\n`;
    writeFileSync(path, catalogWithRoutedArk());
    writeFileSync(cachePath, cacheBytes);
    const configPath = join(opencodexHome, "config.json");
    if (state === "enabled") saveConfig({ ...config(), providers: {
      ark: { adapter: "openai-chat", baseUrl: "https://api.example.test/v1", liveModels: false, models: ["glm-5.3"] },
    } });
    else {
      rmSync(configPath);
      if (state === "unreadable") mkdirSync(configPath);
      if (state === "salvaged") writeFileSync(configPath, '{"providers":');
    }
    const gathered = await candidate();
    expect(await commitCodexCatalogCandidate(gathered, 1_000))
      .toEqual({ kind: "refused", reason: "unbacked-routed-removal" });
    expect(readFileSync(path, "utf8")).toBe(catalogWithRoutedArk());
    expect(readFileSync(cachePath, "utf8")).toBe(cacheBytes);
  });
}

for (const slug of ["fast-chat", "vendor/flash"]) {
  for (const state of ["saved", "missing", "deleted"] as const) {
    test(`combo alias ${slug} convergence ${state} config protects exact catalog/cache bytes`, async () => {
      const path = join(codexHome, "opencodex-catalog.json");
      const cachePath = join(codexHome, "models_cache.json");
      const parsed = JSON.parse(sourceCatalog());
      parsed.models.push({ ...parsed.models[0], slug, owned_by: "combo",
        description: "Routed via opencodex → combo (combo)." });
      const catalogBytes = `${JSON.stringify(parsed, null, 2)}\n`;
      const cacheBytes = `${JSON.stringify({ fetched_at: "2026-01-01T00:00:00Z",
        client_version: "fixture-cache-version", models: parsed.models }, null, 2)}\n`;
      writeFileSync(path, catalogBytes);
      writeFileSync(cachePath, cacheBytes);
      if (state === "saved") {
        saveConfig({ ...config(), defaultProvider: "ark", providers: { ark: {
          adapter: "openai-chat", baseUrl: "https://api.example.test/v1", liveModels: false, models: ["a"],
        } }, combos: { fast: { alias: slug, targets: [{ provider: "ark", model: "a" }] } } });
        expect(readConfigAdmissionSnapshot().diagnostics.source).toBe("file");
      }
      if (state === "missing") rmSync(join(opencodexHome, "config.json"));
      const result = await commitCodexCatalogCandidate(await candidate(), 1_000);
      if (state === "deleted") {
        expect(result.kind).toBe("committed");
        for (const target of [path, cachePath]) {
          expect(JSON.parse(readFileSync(target, "utf8")).models.some((row: { slug: string }) => row.slug === slug))
            .toBe(false);
        }
      } else {
        expect(result).toEqual({ kind: "refused", reason: "unbacked-routed-removal" });
        expect(readFileSync(path, "utf8")).toBe(catalogBytes);
        expect(readFileSync(cachePath, "utf8")).toBe(cacheBytes);
      }
    });
  }
}

test("a commit drops a provider's routed rows once config.json agrees it is gone (#6529)", async () => {
  const path = join(codexHome, "opencodex-catalog.json");
  writeFileSync(path, catalogWithRoutedArk());
  const gathered = await candidate();
  expect((await commitCodexCatalogCandidate(gathered, 1_000)).kind).toBe("committed");
  const slugs = (JSON.parse(readFileSync(path, "utf8")) as { models: Array<{ slug: string }> }).models.map(m => m.slug);
  expect(slugs).toContain("gpt-5.6-sol");
  expect(slugs).not.toContain("ark/glm-5.3");
});

test("management convergence restores omitted natives and retains a configured native alias", async () => {
  const runtime = { command: "/tmp/codex", version: "0.146.0", source: "environment" as const };
  const bundled = JSON.parse(sourceCatalog("bundled")) as { models: Array<Record<string, unknown>> };
  bundled.models.push({
    ...bundled.models[0],
    slug: "gpt-5.5",
    display_name: "GPT-5.5",
  });
  persistCodexRuntime(runtime, { configDir: opencodexHome, now: () => 0 });
  setCodexRuntimeResolveCacheForTests({ runtime, failures: [] }, { discoverAlternatives: false });
  setBundledCatalogCacheForTests(runtime, bundled, { opencodexHome });

  const nativeAlias = {
    ...bundled.models[0],
    display_name: "Nova1 - Sol",
    description: "Routed via opencodex → combo (combo).",
    owned_by: "combo",
    opencodex_catalog_kind: CODEX_NATIVE_ALIAS_CATALOG_KIND,
    input_modalities: ["text", "image"],
  };
  writeFileSync(join(codexHome, "opencodex-catalog.json"), `${JSON.stringify({
    marker: "active-native-alias",
    models: [nativeAlias],
  }, null, 2)}\n`);

  const liveConfig: OcxConfig = {
    port: 10100,
    defaultProvider: "Nova1",
    providers: {
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
        codexAccountMode: "direct",
        liveModels: false,
        models: [],
      },
      Nova1: {
        adapter: "openai-chat",
        baseUrl: "https://nova.example/v1",
        liveModels: false,
        models: [],
      },
    },
    combos: {
      nova: {
        alias: "gpt-5.6-sol",
        nativeAlias: true,
        displayName: "Nova1 - Sol",
        targets: [{ provider: "Nova1", model: "codex/gpt-5.6-sol" }],
      },
    },
  };
  saveConfig(liveConfig);

  const beforeGather = manifest(root);
  const gathered = await gatherCodexCatalogCandidate(captureCatalogAdmissionSnapshot(liveConfig));
  expect(gathered.kind).toBe("candidate");
  expect(manifest(root)).toEqual(beforeGather);
  if (gathered.kind !== "candidate") throw new Error(JSON.stringify(gathered));
  expect(await commitCodexCatalogCandidate(gathered.candidate, 1_000)).toMatchObject({ kind: "committed" });

  const written = JSON.parse(readFileSync(join(codexHome, "opencodex-catalog.json"), "utf8")) as {
    models: Array<Record<string, unknown>>;
  };
  expect(written.models.find(entry => entry.slug === "gpt-5.5")).toMatchObject({
    display_name: "GPT-5.5",
  });
  expect(written.models.filter(entry => entry.slug === "gpt-5.6-sol")).toEqual([
    expect.objectContaining({
      display_name: "Nova1 - Sol",
      owned_by: "combo",
      opencodex_catalog_kind: CODEX_NATIVE_ALIAS_CATALOG_KIND,
    }),
  ]);
});

test("the total lazy adapter preserves a persisted-success route when factory construction fails", async () => {
  const live = config();
  const request = new ManagementRequest("http://localhost/api/disabled-models", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ models: ["gpt-5.6-sol"] }),
  });
  const response = await handleManagementAPI(request, new URL(request.url), live, {
    saveConfigPreservingClaudeCode: () => {},
    createManagementConvergeCodex: () => { throw new Error("factory exploded"); },
  });
  expect(response?.status).toBe(200);
  expect(await response?.json()).toMatchObject({
    ok: true,
    disabled: ["gpt-5.6-sol"],
    catalogRefresh: {
      status: "failed",
      // #1784: an escaping factory error is an internal fault, not a disk failure.
      // Reporting "disk" told the operator to check storage for a programming bug.
      reason: "internal",
      phase: "gather",
      partialWrite: false,
      cause: { kind: "unknown" },
    },
  });
});

test("a malformed convergence request is reported as request-invalid, not disk (#1784)", async () => {
  const live = config();
  const request = new ManagementRequest("http://localhost/api/disabled-models", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ models: ["gpt-5.6-sol"] }),
  });
  const response = await handleManagementAPI(request, new URL(request.url), live, {
    saveConfigPreservingClaudeCode: () => {},
    createManagementConvergeCodex: () => { throw new TypeError("scope must be an object"); },
  });

  expect(response?.status).toBe(200);
  expect(await response?.json()).toMatchObject({
    catalogRefresh: {
      status: "failed",
      reason: "request-invalid",
      cause: { kind: "invalid-request" },
    },
  });
});

test("a failure cause never carries message text, paths or identifiers (#1784)", async () => {
  const live = config();
  const request = new ManagementRequest("http://localhost/api/disabled-models", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ models: ["gpt-5.6-sol"] }),
  });
  const secret = "sk-ant-api03-" + "A".repeat(40);
  const response = await handleManagementAPI(request, new URL(request.url), live, {
    saveConfigPreservingClaudeCode: () => {},
    createManagementConvergeCodex: () => {
      const homePath = ["", "Users", "someone", ".codex", "config.toml"].join("/");
      throw new Error(`failed writing ${homePath} for ${secret}`);
    },
  });

  const body = JSON.stringify(await response?.json());
  // The cause is rebuilt from closed vocabularies, so none of this can ride out.
  expect(body).not.toContain(secret);
  expect(body).not.toContain(["", "Users", "someone"].join("/"));
  expect(body).not.toContain("failed writing");
});

test("the route inventory retains every convergence path after separating subagent routes", () => {
  const counts = Object.fromEntries([
    ["provider-routes.ts", 8],
    ["model-routes.ts", 17],
    // Save, delete, the durable revision conflict and the authoritative read converge once each. The other
    // six belong to a published write: confirmed or not, and with a config file that cannot be read back.
    ["combo-routes.ts", 10],
    // The /api/v2 convergence moved with the Codex feature routes (#9656).
    ["agent-settings-routes.ts", 0],
    ["agent-feature-routes.ts", 1],
    ["subagent-model-routes.ts", 1],
  ].map(([file, expected]) => {
    const source = readFileSync(repoPath("src", "server", "management", file as string), "utf8");
    const direct = source.match(/await convergeCodexCatalog\(\)/g)?.length ?? 0;
    const shared = source.match(/await convergeVisibleCatalogs\(\)/g)?.length ?? 0;
    if (file === "model-routes.ts") {
      const helper = source.slice(source.indexOf("const convergeVisibleCatalogs ="), source.indexOf('if (url.pathname ==='));
      expect(helper.match(/await convergeCodexCatalog\(\)/g)?.length).toBe(1);
      expect(shared).toBe(5);
    }
    const count = file === "model-routes.ts" ? direct - 1 + shared : direct;
    expect(count).toBe(expected);
    expect(source).not.toContain("refreshCodexCatalogBestEffort");
    return [file, count];
  }));
  expect(counts).toEqual({
    "provider-routes.ts": 8,
    "model-routes.ts": 17,
    "combo-routes.ts": 10,
    "agent-settings-routes.ts": 0,
    "agent-feature-routes.ts": 1,
    "subagent-model-routes.ts": 1,
  });
});

test("model-discovery settings, acknowledgements and successful ACP refreshes converge the Codex catalog", () => {
  const source = readFileSync(repoPath("src", "server", "management", "model-routes.ts"), "utf8");
  const settings = source.slice(source.indexOf('url.pathname === "/api/model-discovery" && req.method === "PUT"'), source.indexOf('url.pathname === "/api/model-discovery/acknowledge"'));
  // Sliced to the NEXT route rather than to /api/catalog: the alias routes (#2463) landed
  // between them, so a fixed far boundary would swallow their convergence calls and count
  // them as this route's.
  const refreshStart = source.indexOf('url.pathname === "/api/model-discovery/refresh"');
  const acknowledge = source.slice(source.indexOf('url.pathname === "/api/model-discovery/acknowledge"'), refreshStart);
  const refresh = source.slice(refreshStart, source.indexOf('url.pathname === "/api/aliases"'));
  expect(refresh).toContain('adapter === "agy-acp" && discovery.status === "ok"');
  expect(refresh.match(/await convergeCodexCatalog\(\)/g)?.length).toBe(1);
  expect(settings.match(/await convergeCodexCatalog\(\)/g)?.length).toBe(1);
  expect(acknowledge.match(/await convergeCodexCatalog\(\)/g)?.length).toBe(1);
});

test("all four alias write routes converge the Codex catalog", () => {
  const source = readFileSync(repoPath("src", "server", "management", "model-routes.ts"), "utf8");
  // The fourth is the #7705 alias-template route: a template changes which aliases the catalog shows.
  for (const marker of ["providerAliasMatch && req.method", "aliasTemplateMatch && req.method", "modelAliasMatch && req.method", 'url.pathname === "/api/default-aliases"']) {
    const start = source.indexOf(marker);
    expect(start).toBeGreaterThan(-1);
    expect(source.slice(start, source.indexOf("\n  if (", start + 1))).toContain("await convergeCodexCatalog()");
  }
});

/**
 * Same discipline as the reload-route assertion below: the count above went 6 -> 8 for the
 * model-preset routes (#2465), and a bare count that only ever rises stops being a contract.
 * Assert those two calls specifically, so a later bump cannot pass while some OTHER route
 * quietly gained one, or while a preset route lost its own convergence.
 *
 * Both are write paths that change which models ship to the catalog — applying a preset
 * narrows it, clearing back to "all" widens it — so each must converge for exactly the same
 * reason `PUT /api/selected-models` does.
 */
test("both model-preset write paths converge the Codex catalog", () => {
  const source = readFileSync(
    repoPath("src", "server", "management", "model-routes.ts"),
    "utf8",
  );
  const handlerStart = source.indexOf('url.pathname === "/api/model-presets" && req.method === "PUT"');
  expect(handlerStart).toBeGreaterThan(-1);
  const handlerBody = source.slice(handlerStart, source.indexOf("url.pathname ===", handlerStart + 1));
  // The "all" branch and the materialize branch each converge; "custom" only moves the marker,
  // so it deliberately does not.
  expect(handlerBody.match(/await convergeVisibleCatalogs\(\)/g)?.length).toBe(2);
  const customBranch = handlerBody.slice(handlerBody.indexOf('if (mode === "custom")'), handlerBody.indexOf("const preset ="));
  expect(customBranch).not.toMatch(/await converge(?:CodexCatalog|VisibleCatalogs)\(\)/);
});

/**
 * The fifteenth model-route call belongs to `PUT /api/model-settings`: it writes the per-model
 * context window, declared input modalities and reasoning ladder the catalog publishes for that
 * row, so the exported catalog is stale the moment the config is saved. Keep this route-specific
 * assertion beside the total for the same reason the preset pair above has one — otherwise a
 * later bump could satisfy the count while this route quietly lost its own convergence.
 */
test("the per-model settings route converges the Codex catalog once", () => {
  const source = readFileSync(
    repoPath("src", "server", "management", "model-routes.ts"),
    "utf8",
  );
  const handlerStart = source.indexOf('url.pathname === "/api/model-settings" && req.method === "PUT"');
  expect(handlerStart).toBeGreaterThan(-1);
  // Sliced to the next route check, as above: a fixed far boundary would swallow a later
  // route's convergence call and count it as this one's.
  const handlerBody = source.slice(handlerStart, source.indexOf("url.pathname ===", handlerStart + 1));
  expect(handlerBody.match(/await convergeCodexCatalog\(\)/g)?.length).toBe(1);
  // An unchanged request must not converge: `changed: false` is the no-op answer, and the
  // convergence sits behind it rather than before the early return.
  const earlyReturn = handlerBody.indexOf("if (!changed) return jsonResponse");
  expect(earlyReturn).toBeGreaterThan(-1);
  expect(handlerBody.indexOf("await convergeCodexCatalog()")).toBeGreaterThan(earlyReturn);
});

/**
 * The inventory above is a bare count, so raising it is the obvious way to make this file
 * green again — and a count that only ever gets raised stops being a contract. #1541's
 * seventh call is legitimate: the attested reload route adopts a provider from disk into the
 * live config, so it invalidates the same caches as the other write paths and must converge
 * the catalog for the same reason. Assert that specific call directly, so a future bump
 * cannot pass while some OTHER route quietly gained one, or while the reload route lost its own.
 */
test("the attested reload route converges the Codex catalog like the other write paths", () => {
  const source = readFileSync(
    repoPath("src", "server", "management", "provider-routes.ts"),
    "utf8",
  );
  const handlerStart = source.indexOf("LOCAL_PROVIDER_RELOAD_PATH && req.method === \"POST\"");
  expect(handlerStart).toBeGreaterThan(-1);
  // The reload handler returns before the next route check; scope the search to its body.
  const handlerBody = source.slice(handlerStart, source.indexOf("url.pathname ===", handlerStart + 1));
  expect(handlerBody).toContain("await convergeCodexCatalog()");
});

/**
 * The eighth provider-route call belongs to the atomic provider batch PUT: one commit can
 * add, edit, or remove several routed rows, so the post-commit live state must converge once.
 * Keep this route-specific assertion beside the total so the inventory cannot be satisfied
 * by an unrelated extra call while the batch route loses its own convergence.
 */
test("the atomic provider batch route converges the Codex catalog once", () => {
  const source = readFileSync(
    repoPath("src", "server", "management", "provider-routes.ts"),
    "utf8",
  );
  const handlerStart = source.indexOf('url.pathname === "/api/providers" && req.method === "PUT"');
  expect(handlerStart).toBeGreaterThan(-1);
  const handlerBody = source.slice(handlerStart, source.indexOf(
    'url.pathname === "/api/providers" && req.method === "POST"',
    handlerStart + 1,
  ));
  expect(handlerBody.match(/await convergeCodexCatalog\(\)/g)?.length).toBe(1);
});
