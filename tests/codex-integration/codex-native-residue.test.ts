import { samePath } from "../helpers/same-path";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Database } from "bun:sqlite";

import { buildCatalogEntries, readCodexCatalogPath, syncCatalogModels } from "../../src/codex/catalog";
import { buildProfileFile } from "../../src/codex/inject";
import { classifyNativeRoutedResidue } from "../../src/codex/native-residue";
import { readCodexTransitionState } from "../../src/codex/transition-state";
import { resolveCodexCoordinatorDatabasePath, resolveEffectiveUserIdentity } from "../../src/codex/user-identity";
import type { OcxConfig } from "../../src/types";
import { INVALID_HISTORY_BACKUP_FIXTURES, validHistoryBackupFixture } from "../helpers/codex-history-manifest-fixtures";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let codexHome = "";
let opencodexHome = "";
let coordinatorPath = "";
let previousCodexHome: string | undefined;
let previousOpencodexHome: string | undefined;

beforeEach(() => {
  previousCodexHome = process.env.CODEX_HOME;
  previousOpencodexHome = process.env.OPENCODEX_HOME;
  codexHome = mkdtempSync(join(tmpdir(), "ocx-native-residue-codex-"));
  opencodexHome = mkdtempSync(join(tmpdir(), "ocx-native-residue-opencodex-"));
  process.env.CODEX_HOME = codexHome;
  process.env.OPENCODEX_HOME = opencodexHome;
  coordinatorPath = resolveCodexCoordinatorDatabasePath(resolveEffectiveUserIdentity(), realpathSync.native(codexHome));
});

afterEach(() => {
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousOpencodexHome;
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    rmSync(`${coordinatorPath}${suffix}`, { force: true });
  }
  removeTreeWithRetry(codexHome);
  removeTreeWithRetry(opencodexHome);
});

function pathInCodexHome(name: string): string {
  return join(codexHome, name);
}

function canonicalPathInCodexHome(name: string): string {
  return join(realpathSync.native(codexHome), name);
}

function writeConfig(content: string): void {
  writeFileSync(pathInCodexHome("config.toml"), content);
}

function writeProfile(home = codexHome): void {
  writeFileSync(join(home, "opencodex.config.toml"), buildProfileFile(10100, null));
}

function expectRefusedInitialization(): void {
  expect(readCodexTransitionState()).toEqual({
    kind: "legacy-ambiguous",
    message: "A missing coordinator row cannot be initialized while native Codex routing residue exists.",
  });
}

function expectCleanAndReady(): void {
  expect(classifyNativeRoutedResidue()).toEqual({ kind: "clean" });
  expect(readCodexTransitionState()).toMatchObject({ kind: "ready", state: { nativeGeneration: 0, currentTxId: null } });
}

test("residue inspection detects adjacent large file identities", () => {
  const path = pathInCodexHome("config.toml");
  writeFileSync(path, 'model = "example"\n');
  const realStat = fs.statSync;
  const id = 2n ** 53n;
  let observations = 0;
  const spy = spyOn(fs, "statSync").mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
    const value = options?.bigint ? realStat(target, { bigint: true }) : realStat(target);
    if (!samePath(target, path)) return value;
    const ino = id + BigInt(observations++ > 0);
    return Object.assign(Object.create(Object.getPrototypeOf(value)), value, { ino: options?.bigint ? ino : Number(ino) });
  }) as typeof fs.statSync);
  try {
    expect(Number(id)).toBe(Number(id + 1n));
    expect(classifyNativeRoutedResidue()).toMatchObject({ kind: "indeterminate", surface: "config", reason: "surface changed while it was being observed" });
  } finally {
    spy.mockRestore();
  }
});

function routedCatalog(): string {
  const models = buildCatalogEntries(null, [], [{ provider: "fixture-provider", id: "fixture-model" }]);
  return JSON.stringify({ models }, null, 2) + "\n";
}

function sessionMeta(id: string, modelProvider: string): string {
  return JSON.stringify({
    timestamp: "2026-08-04T00:00:00.000Z",
    type: "session_meta",
    payload: { id, model_provider: modelProvider, source: "cli" },
  });
}

function rolloutPath(): string {
  return pathInCodexHome("rollout.jsonl");
}

function stateDbPath(): string {
  return canonicalPathInCodexHome("state_5.sqlite");
}

function writeRollout(provider: string): void {
  writeFileSync(rolloutPath(), sessionMeta("thread-1", provider) + "\n");
}

function createHistoryDatabase(modelProvider: "openai" | "opencodex", rolloutProviders: string[] = [modelProvider]): void {
  writeFileSync(rolloutPath(), rolloutProviders.map(provider => sessionMeta("thread-1", provider)).join("\n") + "\n");
  const database = new Database(pathInCodexHome("state_5.sqlite"));
  database.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT NOT NULL,
      model_provider TEXT NOT NULL,
      source TEXT NOT NULL,
      first_user_message TEXT NOT NULL,
      has_user_event INTEGER NOT NULL DEFAULT 0
    )
  `);
  database.query(`
    INSERT INTO threads (id, rollout_path, model_provider, source, first_user_message, has_user_event)
    VALUES (?, ?, ?, 'cli', 'routed history', 1)
  `).run("thread-1", rolloutPath(), modelProvider);
  database.close();
}

function historyBackupPath(): string {
  const databasePath = stateDbPath();
  const normalized = process.platform === "win32" ? resolve(databasePath).toLowerCase() : resolve(databasePath);
  const id = createHash("sha256").update(normalized).digest("hex").slice(0, 16);
  return join(opencodexHome, `codex-history-backup-${id}.json`);
}

function writeHistoryBackup(path: string): void {
  writeFileSync(historyBackupPath(), JSON.stringify({
    version: 1,
    stateDbPath: stateDbPath(),
    entries: {
      "thread-1": { id: "thread-1", rolloutPath: path, modelProvider: "openai", source: "cli", hasUserEvent: 1 },
    },
  }));
}

type SurfaceFixture = { name: string; surface: string; arrange: () => void };

const residueFixtures: SurfaceFixture[] = [
  { name: "injected config.toml", surface: "config", arrange: () => writeConfig('# Auto-injected by opencodex\nopenai_base_url = "http://127.0.0.1:10100/v1"\n') },
  { name: "generated profile", surface: "profile", arrange: () => writeProfile() },
  { name: "routed catalog", surface: "catalog", arrange: () => writeFileSync(pathInCodexHome("opencodex-catalog.json"), routedCatalog()) },
  { name: "routed models cache", surface: "models-cache", arrange: () => writeFileSync(pathInCodexHome("models_cache.json"), routedCatalog()) },
  { name: "restore journal", surface: "journal", arrange: () => writeFileSync(pathInCodexHome("opencodex-journal.json"), JSON.stringify({
    version: 1,
    originalConfig: Buffer.from('model = "gpt-5.5"\n').toString("base64"),
    originalProfile: null,
    pid: 12345,
    timestamp: "2026-08-04T00:00:00.000Z",
  })) },
  { name: "history backup entry", surface: "history-backup", arrange: () => {
    writeRollout("openai");
    writeHistoryBackup(rolloutPath());
  } },
];

for (const fixture of residueFixtures) {
  test(`${fixture.name} is structurally provable routed residue`, () => {
    fixture.arrange();
    expect(classifyNativeRoutedResidue()).toMatchObject({ kind: "residue", surface: fixture.surface });
  });
}

test("a bare routed history row and its matching rollout are not managed residue", () => {
  createHistoryDatabase("opencodex");
  expectCleanAndReady();
});

test("an OpenCodex atomic-write artifact is indeterminate", () => {
  writeFileSync(pathInCodexHome("config.toml.ocx.123.1.tmp"), "partial");
  expect(classifyNativeRoutedResidue()).toMatchObject({ kind: "indeterminate", surface: "partial-write" });
});

function configureCatalog(path: string): void {
  writeConfig(`model_catalog_json = ${JSON.stringify(path)}\n`);
}

function writeEmptyCatalog(path: string): void {
  writeFileSync(path, JSON.stringify({ models: [] }));
}

function prepareCustomCatalog(): string {
  const path = canonicalPathInCodexHome("nested/custom-catalog.json");
  mkdirSync(pathInCodexHome("nested"));
  configureCatalog("nested/custom-catalog.json");
  writeEmptyCatalog(path);
  return path;
}

function writeProductionCatalog(): string {
  const path = readCodexCatalogPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, routedCatalog());
  return path;
}

function fixtureProvider(model: string) {
  return { adapter: "openai-chat" as const, baseUrl: "https://fixture.invalid/v1", liveModels: false, models: [model] };
}

function syncFixtureCatalog() {
  const config: OcxConfig = { port: 10100, defaultProvider: "fixture", providers: { fixture: fixtureProvider("fixture-model") } };
  return syncCatalogModels(config);
}

function readRoutedRows(path: string): Array<Record<string, unknown>> {
  const catalog = JSON.parse(readFileSync(path, "utf8")) as { models: Array<Record<string, unknown>> };
  return catalog.models.filter(model => typeof model.description === "string" && model.description.startsWith("Routed via opencodex → "));
}

function expectRoutedCatalog(path: string): void {
  expect(classifyNativeRoutedResidue()).toEqual({ kind: "residue", surface: "catalog", path });
}

function expectCatalogResidue(path: string): void {
  expect(classifyNativeRoutedResidue()).toMatchObject({ kind: "residue", surface: "catalog", path });
}

function expectIndeterminateCatalog(path: string): void {
  expect(classifyNativeRoutedResidue()).toMatchObject({ kind: "indeterminate", surface: "catalog", path });
}

test("a routed catalog at the configured nested path refuses coordinator initialization", async () => {
  const catalogPath = prepareCustomCatalog();
  const sync = await syncFixtureCatalog();
  expect(sync).toMatchObject({ path: catalogPath, catalogWritten: true });
  expectCatalogResidue(catalogPath);
  expectRefusedInitialization();
});

test("a BOM-prefixed configured catalog refuses coordinator initialization", () => {
  writeConfig('\uFEFFmodel_catalog_json = "bom-catalog.json"\n');
  const productionTarget = writeProductionCatalog();
  expectRoutedCatalog(productionTarget);
  expectRefusedInitialization();
});

const catalogConfigShapes: Array<{ name: string; content: string; strictOnlyTargets?: string[] }> = [
  { name: "quoted key", content: '"model_catalog_json" = "quoted.json"\n', strictOnlyTargets: ["quoted.json"] },
  { name: "single-quoted value", content: "model_catalog_json = 'single.json'\n" },
  { name: "BOM prefix", content: '\uFEFFmodel_catalog_json = "bom.json"\n' },
  { name: "CRLF", content: 'model_catalog_json = "crlf.json"\r\n' },
  { name: "leading whitespace", content: '  model_catalog_json = "ws.json"\n' },
  { name: "after table header", content: '[tools]\nmodel_catalog_json = "nested.json"\n' },
  { name: "trailing comment", content: 'model_catalog_json = "cmt.json" # comment\n' },
];

for (const shape of catalogConfigShapes) {
  test(`catalog candidate coverage matches production for ${shape.name}`, () => {
    writeConfig(shape.content);
    for (const target of shape.strictOnlyTargets ?? []) {
      writeEmptyCatalog(pathInCodexHome(target));
    }
    const productionTarget = writeProductionCatalog();
    expectRoutedCatalog(productionTarget);
  });
}

const catalogPathShapes: Array<{ name: string; configuredPath: (outsideRoot: string, leaf: string) => string }> = [
  { name: "root-relative", configuredPath: (_outsideRoot, leaf) => leaf },
  { name: "nested-relative", configuredPath: (_outsideRoot, leaf) => `nested/${leaf}` },
  { name: "absolute inside CODEX_HOME", configuredPath: (_outsideRoot, leaf) => canonicalPathInCodexHome(leaf) },
  { name: "absolute outside CODEX_HOME", configuredPath: (outsideRoot, leaf) => join(outsideRoot, leaf) },
  { name: "parent-escaping relative", configuredPath: (_outsideRoot, leaf) => `../${basename(codexHome)}-${leaf}` },
];

for (const shape of catalogPathShapes) {
  test(`configured catalog classification follows the ${shape.name} path`, () => {
    const outsideRoot = mkdtempSync(join(tmpdir(), "ocx-native-residue-catalog-outside-"));
    const configuredPath = shape.configuredPath(outsideRoot, randomUUID());
    const targetPath = resolve(realpathSync.native(codexHome), configuredPath);
    try {
      mkdirSync(dirname(targetPath), { recursive: true });
      configureCatalog(configuredPath);
      expect(classifyNativeRoutedResidue(), "configured absence must fail closed").toMatchObject({
        kind: "indeterminate", surface: "catalog", path: targetPath,
      });

      writeFileSync(targetPath, routedCatalog());
      expect(classifyNativeRoutedResidue(), "routed target must be detected").toEqual({ kind: "residue", surface: "catalog", path: targetPath });
    } finally {
      rmSync(targetPath, { force: true });
      removeTreeWithRetry(outsideRoot);
    }
  });
}

const productionCatalogLeafShapes = [
  { name: "extensionless", suffix: "" },
  { name: ".txt", suffix: ".txt" },
  { name: ".json5", suffix: ".json5" },
  { name: "trailing dot", suffix: "." },
  { name: "uppercase .JSON", suffix: ".JSON" },
] as const;

for (const shape of productionCatalogLeafShapes) {
  const configuredLeaf = `${randomUUID()}${shape.suffix}`;
  test(`production writer routes the ${shape.name} configured catalog ${configuredLeaf}`, async () => {
    const catalogPath = canonicalPathInCodexHome(`nested/${configuredLeaf}`);
    mkdirSync(dirname(catalogPath), { recursive: true });
    configureCatalog(`nested/${configuredLeaf}`);
    writeEmptyCatalog(catalogPath);

    const sync = await syncFixtureCatalog();
    const routedRows = readRoutedRows(catalogPath);
    expect(sync).toMatchObject({ path: catalogPath, catalogWritten: true });
    expect(routedRows).toHaveLength(1);
    expectRoutedCatalog(catalogPath);
  });
}

function expectPartialWrite(path: string): void {
  expect(classifyNativeRoutedResidue()).toMatchObject({ kind: "indeterminate", surface: "partial-write", path });
}

test("an atomic-write artifact beside the configured catalog is indeterminate", () => {
  const catalogPath = prepareCustomCatalog();
  const artifactPath = `${catalogPath}.ocx.42.7.tmp`;
  writeFileSync(artifactPath, "partial");
  expectPartialWrite(artifactPath);
});

test("an atomic-write artifact is found before its configured target exists", () => {
  const catalogPath = canonicalPathInCodexHome("nested/pending.json");
  const artifactPath = `${catalogPath}.ocx.42.7.tmp`;
  mkdirSync(dirname(catalogPath), { recursive: true });
  configureCatalog("nested/pending.json");
  writeFileSync(artifactPath, "partial");
  expect(lstatSync(catalogPath, { throwIfNoEntry: false })).toBeUndefined();
  expectPartialWrite(artifactPath);
});

test("a configured catalog target that is not a readable regular file is indeterminate", () => {
  const catalogPath = canonicalPathInCodexHome("nested/custom-catalog.json");
  mkdirSync(catalogPath, { recursive: true });
  configureCatalog("nested/custom-catalog.json");
  expectIndeterminateCatalog(catalogPath);
});

const permissionTest = process.platform === "win32" ? test.skip : test;
permissionTest("EACCES on a configured regular catalog file is indeterminate", () => {
  const catalogPath = canonicalPathInCodexHome("permission-target.json");
  configureCatalog("permission-target.json");
  writeFileSync(catalogPath, routedCatalog());
  expect(lstatSync(catalogPath).isFile()).toBe(true);
  chmodSync(catalogPath, 0o000);
  try {
    expectIndeterminateCatalog(catalogPath);
  } finally {
    chmodSync(catalogPath, 0o600);
  }
});

test("an absent configured catalog target is indeterminate", () => {
  const catalogPath = canonicalPathInCodexHome("nested/missing-catalog.json");
  mkdirSync(pathInCodexHome("nested"));
  configureCatalog("nested/missing-catalog.json");
  expectIndeterminateCatalog(catalogPath);
});

test("the default catalog is still inspected when a custom catalog is configured", () => {
  const defaultCatalogPath = canonicalPathInCodexHome("opencodex-catalog.json");
  mkdirSync(pathInCodexHome("nested"));
  configureCatalog("nested/custom-catalog.json");
  writeEmptyCatalog(pathInCodexHome("nested/custom-catalog.json"));
  writeFileSync(defaultCatalogPath, routedCatalog());
  expectCatalogResidue(defaultCatalogPath);
});

for (const location of ["inside", "outside"] as const) {
  test(`the default catalog remains inspected with an absolute ${location} configured path`, () => {
    const outsideRoot = mkdtempSync(join(tmpdir(), "ocx-native-residue-default-outside-"));
    const configuredPath = location === "inside" ? canonicalPathInCodexHome("absolute-custom.json") : join(outsideRoot, "absolute-custom.json");
    const defaultCatalogPath = canonicalPathInCodexHome("opencodex-catalog.json");
    try {
      configureCatalog(configuredPath);
      writeEmptyCatalog(configuredPath);
      writeFileSync(defaultCatalogPath, routedCatalog());
      expectCatalogResidue(defaultCatalogPath);
    } finally {
      rmSync(configuredPath, { force: true });
      removeTreeWithRetry(outsideRoot);
    }
  });
}

function indeterminateConfig() {
  return { kind: "indeterminate", surface: "config", path: canonicalPathInCodexHome("config.toml") } as const;
}

test("every non-string TOML type for model_catalog_json is indeterminate", () => {
  const nonStringTomlValues = [
    ["number", "42"],
    ["boolean", "true"],
    ["array", '["custom.json"]'],
    ["inline table", '{ path = "custom.json" }'],
  ] as const;

  for (const [type, value] of nonStringTomlValues) {
    writeConfig(`model_catalog_json = ${value}\n`);
    expect(classifyNativeRoutedResidue(), type).toMatchObject(indeterminateConfig());
  }
});

// Bun 1.3.14 rejects TOML datetimes during parsing. Bun 1.4 yields a string,
// so the catalog surface reports an absent path. Both must refuse initialization.
test("a TOML datetime for model_catalog_json is never accepted as a usable catalog", () => {
  writeConfig("model_catalog_json = 1979-05-27T07:32:00Z\n");
  const classification = classifyNativeRoutedResidue();
  expect(classification.kind).toBe("indeterminate");
  expect(["config", "catalog"]).toContain((classification as { surface: string }).surface);
});

test("duplicate configured catalog paths are indeterminate", () => {
  writeConfig('model_catalog_json = "first.json"\nmodel_catalog_json = "second.json"\n');
  expect(classifyNativeRoutedResidue()).toMatchObject(indeterminateConfig());
});

test("an invalid sqlite_home is indeterminate instead of selecting a fallback database", () => {
  writeConfig("sqlite_home = 123\n");
  expect(classifyNativeRoutedResidue()).toMatchObject(indeterminateConfig());
});

const arbitraryComboAlias = randomUUID();

test(`production-generated arbitrary bare combo alias ${arbitraryComboAlias} is routed residue`, async () => {
  const catalogPath = canonicalPathInCodexHome("opencodex-catalog.json");
  writeEmptyCatalog(catalogPath);
  const config: OcxConfig = {
    port: 10100,
    defaultProvider: "fixture",
    providers: { fixture: { ...fixtureProvider("combo-member"), modelContextWindows: { "combo-member": 128_000 } } },
    disabledModels: ["fixture/combo-member"],
    combos: { edge: { alias: arbitraryComboAlias, targets: [{ provider: "fixture", model: "combo-member" }] } },
  };

  const sync = await syncCatalogModels(config);
  const routedRows = readRoutedRows(catalogPath);
  expect(sync).toMatchObject({ path: catalogPath, catalogWritten: true });
  expect(arbitraryComboAlias).not.toContain("/");
  expect(routedRows).toEqual([
    expect.objectContaining({ slug: arbitraryComboAlias, description: "Routed via opencodex → combo (combo).", owned_by: "combo" }),
  ]);
  expect(classifyNativeRoutedResidue()).toMatchObject({ kind: "residue", surface: "catalog" });
  expectRefusedInitialization();
});

const arbitraryForeignSlug = `${randomUUID()}/${randomUUID()}`;
const arbitraryForeignDescription = randomUUID();

test(`arbitrary foreign row ${arbitraryForeignSlug} described as ${arbitraryForeignDescription} is indeterminate`, () => {
  writeFileSync(pathInCodexHome("opencodex-catalog.json"), JSON.stringify({
    models: [{ slug: arbitraryForeignSlug, description: arbitraryForeignDescription }],
  }));
  expect(classifyNativeRoutedResidue()).toMatchObject({ kind: "indeterminate", surface: "catalog" });
});

function expectHistoryResidue(): void {
  expect(classifyNativeRoutedResidue()).toMatchObject({ kind: "residue", surface: "history", path: rolloutPath() });
}

function expectHistoryIssue(reason: string): void {
  expect(classifyNativeRoutedResidue()).toMatchObject({
    kind: "indeterminate", surface: "history", path: rolloutPath(), reason: expect.stringContaining(reason),
  });
}

test("a native-tagged history row with routed latest rollout metadata refuses coordinator initialization", () => {
  createHistoryDatabase("openai", ["openai", "opencodex"]);
  expectHistoryResidue();
  expectRefusedInitialization();
});

test("routed first rollout metadata is residue even when the latest metadata is native", () => {
  createHistoryDatabase("openai", ["opencodex", "openai"]);
  expectHistoryResidue();
});

test("an opencodex first rollout with invalid latest metadata is indeterminate", () => {
  createHistoryDatabase("openai");
  writeFileSync(rolloutPath(), sessionMeta("thread-1", "opencodex") + "\n" + sessionMeta("thread-2", "openai") + "\n");
  expectHistoryIssue("latest session_meta");
});

test("a referenced rollout with native first and latest metadata is clean", () => {
  createHistoryDatabase("openai", ["openai", "openai"]);
  expect(classifyNativeRoutedResidue()).toEqual({ kind: "clean" });
});

test("a routed rollout without a trailing newline is residue", () => {
  createHistoryDatabase("openai");
  writeFileSync(rolloutPath(), sessionMeta("thread-1", "opencodex"));
  expectHistoryResidue();
});

test("a routed rollout with a non-ASCII id split across the read chunk is residue", () => {
  createHistoryDatabase("openai");
  const boundary = 64 * 1024;
  const prefix = `{"timestamp":"2026-08-04T00:00:00.000Z","type":"session_meta","payload":{"description":"`;
  const suffix = `","id":"thread-1","model_provider":"opencodex","source":"cli"}}\n`;
  const paddingLength = boundary - Buffer.byteLength(prefix) - 1; // 🚀 straddles the 64 KiB boundary
  const content = `${prefix}${"x".repeat(paddingLength)}🚀${suffix}`;
  const emojiByteOffset = Buffer.from(content, "utf8").indexOf(Buffer.from("🚀", "utf8"));
  expect(emojiByteOffset).toBe(boundary - 1);
  writeFileSync(rolloutPath(), content);
  expectHistoryResidue();
});

test("an oversized referenced rollout is indeterminate without being loaded", () => {
  createHistoryDatabase("openai");
  truncateSync(rolloutPath(), 64 * 1024 * 1024 + 1);
  expectHistoryIssue("inspection limit");
});

test("a BOM-prefixed rollout record is indeterminate", () => {
  createHistoryDatabase("openai");
  writeFileSync(rolloutPath(), `\uFEFF${sessionMeta("thread-1", "opencodex")}\n`);
  expectHistoryIssue("malformed rollout JSONL");
});

const invalidRollouts: Array<{ name: string; arrange: (path: string) => void }> = [
  { name: "missing", arrange: path => rmSync(path) },
  { name: "malformed", arrange: path => writeFileSync(path, "{not-json\n") },
  { name: "non-file", arrange: path => {
    rmSync(path);
    mkdirSync(path);
  } },
];

for (const fixture of invalidRollouts) {
  test(`a ${fixture.name} rollout referenced by a live history row is indeterminate`, () => {
    createHistoryDatabase("openai");
    fixture.arrange(rolloutPath());
    expect(classifyNativeRoutedResidue()).toMatchObject({ kind: "indeterminate", surface: "history", path: rolloutPath() });
    expectRefusedInitialization();
  });
}

test("a manifest-referenced routed rollout is residue", () => {
  writeRollout("opencodex");
  writeHistoryBackup(rolloutPath());
  expect(classifyNativeRoutedResidue()).toMatchObject({ kind: "residue", surface: "history-backup", path: rolloutPath() });
});

test("a missing manifest-referenced rollout is indeterminate", () => {
  const path = pathInCodexHome("missing-rollout.jsonl");
  writeHistoryBackup(path);
  expect(classifyNativeRoutedResidue()).toMatchObject({ kind: "indeterminate", surface: "history-backup", path });
});

function expectBackupDiagnostic(reason: string): void {
  expect(classifyNativeRoutedResidue()).toMatchObject({ kind: "indeterminate", surface: "history-backup", reason });
}

test("history backup schema diagnostics preserve entry shape and provenance distinctions", () => {
  const databasePath = stateDbPath();
  const path = rolloutPath();
  writeFileSync(historyBackupPath(), JSON.stringify({ version: 1, stateDbPath: databasePath, entries: { "thread-1": null } }));
  expectBackupDiagnostic("history backup entry has an unknown shape");

  const invalidProvenance = validHistoryBackupFixture(databasePath, path);
  invalidProvenance.entries["thread-1"].id = "thread-2";
  writeFileSync(historyBackupPath(), JSON.stringify(invalidProvenance));
  expectBackupDiagnostic("history backup entry has invalid provenance metadata");
});

for (const fixture of INVALID_HISTORY_BACKUP_FIXTURES) {
  test(`a history backup with ${fixture.name} is indeterminate and not adopted`, () => {
    writeRollout("opencodex");
    const manifest = validHistoryBackupFixture(stateDbPath(), rolloutPath());
    fixture.mutate(manifest);
    writeFileSync(historyBackupPath(), JSON.stringify(manifest));
    expect(classifyNativeRoutedResidue()).toMatchObject({ kind: "indeterminate", surface: "history-backup" });
    expectRefusedInitialization();
  });
}

const indeterminateFixtures: SurfaceFixture[] = [
  { name: "malformed config TOML", surface: "config", arrange: () => writeConfig('model = "unterminated\n') },
  { name: "malformed profile TOML", surface: "profile", arrange: () => writeFileSync(pathInCodexHome("opencodex.config.toml"), "[features\n") },
  { name: "malformed catalog JSON", surface: "catalog", arrange: () => writeFileSync(pathInCodexHome("opencodex-catalog.json"), "{not-json") },
  { name: "unreadable models cache shape", surface: "models-cache", arrange: () => mkdirSync(pathInCodexHome("models_cache.json")) },
  { name: "malformed journal JSON", surface: "journal", arrange: () => writeFileSync(pathInCodexHome("opencodex-journal.json"), "{not-json") },
  { name: "partial write", surface: "partial-write", arrange: () => writeFileSync(pathInCodexHome("opencodex-catalog.json.ocx.42.7.tmp"), "") },
  { name: "malformed history database", surface: "history", arrange: () => writeFileSync(pathInCodexHome("state_5.sqlite"), "not sqlite") },
  { name: "malformed history backup", surface: "history-backup", arrange: () => writeFileSync(historyBackupPath(), "{not-json") },
];

for (const fixture of indeterminateFixtures) {
  test(`${fixture.name} is indeterminate and refuses coordinator initialization`, () => {
    fixture.arrange();
    expect(classifyNativeRoutedResidue()).toMatchObject({ kind: "indeterminate", surface: fixture.surface });
    expectRefusedInitialization();
  });
}

const symlinkTest = process.platform === "win32" ? test.skip : test;
symlinkTest("an unresolvable surface symlink is indeterminate", () => {
  symlinkSync(pathInCodexHome("missing-config"), pathInCodexHome("config.toml"));
  expect(classifyNativeRoutedResidue()).toMatchObject({ kind: "indeterminate", surface: "config" });
});

test("an empty CODEX_HOME is clean and coordinator initialization succeeds", () => {
  expectCleanAndReady();
});

test("user-owned non-OpenCodex content is clean and coordinator initialization succeeds", () => {
  writeConfig('model = "gpt-5.5"\n');
  writeFileSync(pathInCodexHome("notes.txt"), "user content\n");
  for (const name of ["opencodex-catalog.json", "models_cache.json"]) {
    writeFileSync(pathInCodexHome(name), JSON.stringify({ models: [{ slug: "gpt-5.5", description: "Native GPT model" }] }));
  }
  createHistoryDatabase("openai");
  expectCleanAndReady();
});

test("CODEX_HOME is resolved at call time", () => {
  const secondHome = mkdtempSync(join(tmpdir(), "ocx-native-residue-second-codex-"));
  try {
    writeProfile(secondHome);
    expect(classifyNativeRoutedResidue()).toEqual({ kind: "clean" });
    process.env.CODEX_HOME = secondHome;
    expect(classifyNativeRoutedResidue()).toMatchObject({ kind: "residue", surface: "profile" });
  } finally {
    process.env.CODEX_HOME = codexHome;
    removeTreeWithRetry(secondHome);
  }
});

test("a missing coordinator with only the generated profile refuses initialization", () => {
  writeProfile();
  expectRefusedInitialization();
});

function createLargeHistory(): string {
  createHistoryDatabase("openai");
  const event = JSON.stringify({ type: "event_msg", payload: { message: "x".repeat(1000) } }) + "\n";
  const body = event.repeat(Math.ceil(34 * 1024 * 1024 / event.length));
  writeFileSync(rolloutPath(), sessionMeta("thread-1", "openai") + "\n" + body);
  return body;
}

function expectAggregateLimit(surface: "history" | "history-backup", failure: string): void {
  const result = classifyNativeRoutedResidue();
  expect(result.kind).toBe("indeterminate");
  if (result.kind !== "indeterminate") throw new Error(failure);
  expect(result.surface).toBe(surface);
  expect(result.reason).toContain("aggregate inspection limit");
}

test("history inspection refuses aggregate rollout work above 64 MiB", () => {
  const body = createLargeHistory();
  const second = pathInCodexHome("rollout-2.jsonl");
  writeFileSync(second, sessionMeta("thread-2", "openai") + "\n" + body);
  const db = new Database(pathInCodexHome("state_5.sqlite"));
  db.query("INSERT INTO threads VALUES (?, ?, 'openai', 'cli', 'native history', 1)").run("thread-2", second);
  db.close();
  expectAggregateLimit("history", "aggregate work must not be classified as clean");

  // Classification must leave both the rollout and native provider unchanged.
  expect(lstatSync(second).size).toBe(Buffer.byteLength(sessionMeta("thread-2", "openai") + "\n" + body));
  const verify = new Database(pathInCodexHome("state_5.sqlite"), { readonly: true });
  expect(verify.query("SELECT count(*) AS n FROM threads WHERE model_provider = 'openai'").get()).toEqual({ n: 2 });
  verify.close();
});

test("rollout budget resets for each classification", () => {
  createLargeHistory();
  expect(classifyNativeRoutedResidue()).toEqual({ kind: "clean" });
  expect(classifyNativeRoutedResidue()).toEqual({ kind: "clean" });
});

test("history and backup rollout scans share the aggregate budget", () => {
  createLargeHistory();
  writeFileSync(historyBackupPath(), JSON.stringify(validHistoryBackupFixture(stateDbPath(), canonicalPathInCodexHome("rollout.jsonl"))));
  expectAggregateLimit("history-backup", "aggregate work must fail closed");
});
