import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  buildGithubCopilotAppClientConfig, COPILOT_APP_PROVIDER_ID as PROVIDER, githubCopilotAppConfigPath,
} from "../../src/clients/config-export/github-copilot-app";
import { handleExportCommand } from "../../src/cli/export-command";
import { cleanupOwnedIntegrationsBeforeUninstall } from "../../src/cli/uninstall-integrations";
import { refreshOwnedCatalogIntegrations } from "../../src/integrations/catalog-refresh";
import { previewIntegration } from "../../src/integrations/mutation-plan";
import { cleanupRouteIntent, materializeRouteIntent } from "../../src/integrations/route-intent";
import { readIntegrationState } from "../../src/integrations/state";
import { createIntegrationStateStore } from "../../src/integrations/store";
import {
  applyIntegration, disableIntegration, disableIntegrationCoordinated, overwriteIntegration, restoreIntegration, type IntegrationWriteInput,
} from "../../src/integrations/writer";
import { projectHomeRouteIntent } from "../../src/link/route-intent";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const config = {
  port: 10100, hostname: "127.0.0.1", defaultProvider: "mock", providers: {},
} as OcxConfig;
const CUSTOM_PROVIDER = "26185c5a-574b-4b56-9708-cbb176db027c";
const SAFE_SETTINGS = '{"baseUrl":"http://127.0.0.1:10100/v1","wireApi":"responses","authKind":"none","headersJson":"{}"}';
const models = [
  { namespaced: "mock/a", provider: "mock", id: "a", contextWindow: 24_000, maxTokens: 10_000,
    reasoningEfforts: ["none", "low", "xhigh", "ultra", "max"], inputModalities: ["text", "image"] },
  { namespaced: "combo/auto", provider: "combo", id: "auto", contextWindow: 200_000, maxTokens: 16_000 },
  { namespaced: "github-copilot/b", provider: "github-copilot", id: "b" },
  { namespaced: "mock/no-limit", provider: "mock", id: "no-limit", contextWindow: 10_000, maxTokens: 10_000 },
];
const roots: string[] = [];
const openDbs: Database[] = [];
function openFixtureDb(path: string): Database {
  const db = new Database(path, { readwrite: true, create: false });
  openDbs.push(db);
  return db;
}
afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
  for (const root of roots.splice(0)) removeTreeWithRetry(root);
});

function fixture(install = true, onDelete: "SET NULL" | "CASCADE" = "SET NULL") {
  const home = mkdtempSync(join(tmpdir(), "ocx-copilot-app-"));
  roots.push(home);
  const path = githubCopilotAppConfigPath(home);
  mkdirSync(dirname(path));
  if (install) {
    const db = new Database(path);
    try {
      db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE model_providers (id TEXT PRIMARY KEY, name TEXT, created_at TEXT, updated_at TEXT,
        type TEXT DEFAULT 'openai', settings_json TEXT DEFAULT '{}', account_id TEXT);
      CREATE TABLE provider_models (
        id TEXT PRIMARY KEY, provider_id TEXT, model_id TEXT, wire_model TEXT, display_name TEXT,
        max_prompt_tokens INTEGER, max_output_tokens INTEGER,
        wire_api_override TEXT CHECK (wire_api_override IS NULL OR wire_api_override IN ('completions','responses')),
        created_at TEXT, updated_at TEXT, supported_reasoning_efforts TEXT,
        supports_vision INTEGER NOT NULL DEFAULT 0 CHECK (supports_vision IN (0,1)), UNIQUE(provider_id, model_id)
      );
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        provider_id TEXT NULL REFERENCES model_providers(id) ON DELETE ${onDelete},
        model TEXT,
        archived_at TEXT
      );
      INSERT INTO model_providers (id, name, settings_json, account_id) VALUES ('other', 'Other', '{"other":true}', 'account');
      INSERT INTO provider_models (id, provider_id, model_id) VALUES ('other-model', 'other', 'mock/a');
      INSERT INTO sessions (id, provider_id, model) VALUES ('other-session', 'other', 'other/mock/a');
    `);
    } finally {
      db.close();
    }
  }
  const store = createIntegrationStateStore(join(home, "store"));
  const input: IntegrationWriteInput = { clientId: "github-copilot-app", config, models, port: config.port, home, env: {}, store };
  return { path, input, store };
}

test("exports GitHub Copilot Desktop App Responses settings and filters the catalog", async () => {
  const baseUrl = "http://127.0.0.1:10100/v1";
  const exported = buildGithubCopilotAppClientConfig({ baseUrl, models, config });
  expect(exported.model_providers!.opencodex.id).toBe(PROVIDER);
  expect(JSON.parse(exported.model_providers!.opencodex.settings_json)).toEqual({
    baseUrl, wireApi: "responses", authKind: "none", headersJson: "{}",
  });
  const rows = exported.provider_models!.opencodex;
  expect(Object.keys(rows)).toEqual(["combo/auto", "mock/a", "mock/no-limit"]);
  expect(rows["combo/auto"]).toMatchObject({ max_prompt_tokens: 184_000, wire_model: "combo/auto" });
  expect(rows["mock/a"]).toMatchObject({ wire_model: "mock/a", max_prompt_tokens: 14_000, max_output_tokens: 10_000,
    supported_reasoning_efforts: '["none","low","xhigh","max"]', supports_vision: 1 });
  expect(rows["mock/no-limit"]!.max_prompt_tokens).toBeNull();
  expect(() => buildGithubCopilotAppClientConfig({ baseUrl, models, config: { ...config, hostname: "0.0.0.0" } })).toThrow("loopback");
  expect(() => buildGithubCopilotAppClientConfig({ baseUrl: "http://192.0.2.1:10100/v1", models, config })).toThrow("loopback");
  const { path } = fixture(false);
  expect(await handleExportCommand(["--client", "github-copilot-app", "--out", path, "--force"])).not.toBe(0);
  expect(existsSync(path)).toBe(false);
});

test("exports only proven prompt ceilings, respecting explicit input limits and small contexts", () => {
  const rows = buildGithubCopilotAppClientConfig({
    config, baseUrl: "http://127.0.0.1:10100/v1",
    models: [
      { namespaced: "mock/explicit", provider: "mock", id: "explicit", contextWindow: 100_000, maxTokens: 4096, maxInputTokens: 20_000 },
      { namespaced: "mock/small", provider: "mock", id: "small", contextWindow: 8192, maxTokens: 4096, maxInputTokens: 6000 },
      { namespaced: "mock/input-only", provider: "mock", id: "input-only", maxInputTokens: 10_000 },
      { namespaced: "mock/unknown", provider: "mock", id: "unknown", contextWindow: 32_000, maxInputTokens: -1 },
    ],
  }).provider_models!.opencodex;
  expect(rows["mock/explicit"]?.max_prompt_tokens).toBe(20_000);
  expect(rows["mock/small"]?.max_prompt_tokens).toBe(4096);
  expect(rows["mock/input-only"]).toMatchObject({ max_prompt_tokens: 10_000, max_output_tokens: null });
  expect(rows["mock/unknown"]).toMatchObject({ max_prompt_tokens: null, max_output_tokens: null });
});

test("uses WAL transactions for preview, enable, owned refresh, disable and undo without copying other rows", async () => {
  const { path, input, store } = fixture();
  const app = openFixtureDb(path);
  expect(app.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  const owned = () => app.query(`SELECT model_id, id FROM provider_models WHERE provider_id = ? ORDER BY model_id`).all(PROVIDER);
  const plan = previewIntegration(input, { operation: "apply" });
  expect(plan).toMatchObject({ canApply: true, willChange: true, state: "absent" });
  expect(plan.changes.map(change => change.path)).toContain("provider_models.opencodex");
  expect(owned()).toEqual([]);
  expect(store.listOperations(input.clientId)).toEqual([]);
  expect(applyIntegration({ ...input, config: { ...config, hostname: "0.0.0.0" } })).toMatchObject({ ok: false, reason: "non_loopback" });
  expect(await refreshOwnedCatalogIntegrations(input, [input.clientId])).toEqual([]);
  expect(applyIntegration(input)).toMatchObject({ ok: true, changed: true });
  expect(applyIntegration(input)).toMatchObject({ ok: true, changed: false });
  expect(readIntegrationState(input)).toMatchObject({ state: "current", installed: true });
  const firstRows = owned();
  const refreshed = { ...input, models: [models[0]!, { namespaced: "mock/new", id: "new", provider: "mock" }] };
  expect(await refreshOwnedCatalogIntegrations(refreshed, [input.clientId])).toEqual([{ client: input.clientId, ok: true, changed: true }]);
  expect(owned().map(row => (row as { model_id: string }).model_id)).toEqual(["mock/a", "mock/new"]);
  const opId = store.listOperations(input.clientId)[0]!.opId;
  const snapshot = store.readSnapshot(store.findOperation(opId)!);
  expect(snapshot.kind).toBe("stored");
  if (snapshot.kind === "stored") {
    expect(snapshot.text).toContain("combo/auto");
    expect(snapshot.text).not.toContain("other-session");
    expect(snapshot.text).not.toContain("other-model");
  }
  // This unrelated edit must survive Undo, as must the existing user and app rows.
  app.exec("UPDATE model_providers SET name = 'Other updated' WHERE id = 'other'");
  expect(previewIntegration(input, { operation: "restore", opId }).canApply).toBe(true);
  expect(restoreIntegration({ ...input, opId })).toMatchObject({ ok: true, state: "current" });
  expect(owned()).toEqual(firstRows);
  expect(disableIntegration(input)).toMatchObject({ ok: true, changed: true, state: "absent" });
  expect(owned()).toEqual([]);
  expect(app.query("SELECT name FROM model_providers").all()).toEqual([{ name: "Other updated" }]);
  expect(app.query("SELECT id FROM provider_models").all()).toEqual([{ id: "other-model" }]);
  expect(app.query("SELECT id FROM sessions").all()).toEqual([{ id: "other-session" }]);
  const disableId = store.listOperations(input.clientId)[0]!.opId;
  expect(restoreIntegration({ ...input, opId: disableId })).toMatchObject({ ok: true, state: "current" });
  expect(owned()).toEqual(firstRows);
});

test.each(["rows", "database"] as const)("an uninstall after the person deleted our %s gives up the ownership and writes nothing", async gone => {
  const { path, input, store } = fixture();
  expect(applyIntegration(input)).toMatchObject({ ok: true, changed: true });
  if (gone === "database") rmSync(path);
  else {
    const app = openFixtureDb(path);
    app.query("DELETE FROM provider_models WHERE provider_id = ?").run(PROVIDER);
    app.query("DELETE FROM model_providers WHERE id = ?").run(PROVIDER);
  }
  expect(readIntegrationState(input).state).toBe("absent");
  expect(await cleanupOwnedIntegrationsBeforeUninstall({
    createStore: () => store, loadConfig: () => config, loadModels: async () => [...models], env: {}, home: input.home,
    disable: disableIntegrationCoordinated,
  })).toEqual({ attempted: 1, changed: 1 });
  expect({ records: store.readRecordsStrict(), exists: existsSync(path) }).toEqual({ records: {}, exists: gone === "rows" });
  if (gone === "rows") expect(openFixtureDb(path).query("SELECT id FROM model_providers").all()).toEqual([{ id: "other" }]);
});

// Undo of an enable leaves no managed rows, which is also the enable's own snapshot. Restoring that
// operation again is an empty-to-empty transition: it must succeed without touching any row.
test("restoring an enable onto a database that already has no managed rows changes nothing", () => {
  const { path, input, store } = fixture();
  const app = openFixtureDb(path);
  const rows = () => ({
    providers: app.query("SELECT id, name, settings_json FROM model_providers ORDER BY id").all(),
    models: app.query("SELECT id, provider_id, model_id FROM provider_models ORDER BY id").all(),
  });
  const untouched = rows();
  expect(applyIntegration(input)).toMatchObject({ ok: true, changed: true });
  const enableId = store.listOperations(input.clientId)[0]!.opId;
  expect(restoreIntegration({ ...input, opId: enableId })).toMatchObject({ ok: true });
  expect(rows()).toEqual(untouched);
  expect(previewIntegration(input, { operation: "restore", opId: enableId, confirmDrift: true }).canApply).toBe(true);
  expect(restoreIntegration({ ...input, opId: enableId, confirmDrift: true })).toMatchObject({ ok: true });
  expect(rows()).toEqual(untouched);
});

test("preserves active-session models across refresh and prunes them after archive without removing the linked provider", async () => {
  const { path, input, store } = fixture();
  const app = openFixtureDb(path);
  const enabled = applyIntegration(input);
  if (!enabled.ok) throw new Error(enabled.message);
  app.query("INSERT INTO sessions (id, provider_id, model) VALUES (?, ?, ?)").run("active", PROVIDER, `${PROVIDER}/mock/a`);
  // Provider disable and restore that drops the active model are still refused.
  expect(previewIntegration(input, { operation: "disable" }).canApply).toBe(false);
  expect(disableIntegration(input)).toMatchObject({ ok: false, reason: "copilot_linked_sessions" });
  const opId = enabled.opId!;
  expect(previewIntegration(input, { operation: "restore", opId }).canApply).toBe(false);
  expect(restoreIntegration({ ...input, opId })).toMatchObject({ ok: false, reason: "copilot_linked_sessions" });
  // Disabling mock/a and mock/no-limit while adding mock/new preserves mock/a (active) and prunes mock/no-limit (inactive).
  const refreshed = { ...input, models: [models[1]!, { namespaced: "mock/new", id: "new", provider: "mock" }] };
  expect(await refreshOwnedCatalogIntegrations(refreshed, [input.clientId])).toMatchObject([{ ok: true, changed: true }]);
  expect(app.query("SELECT model_id FROM provider_models WHERE provider_id = ? ORDER BY model_id").all(PROVIDER))
    .toEqual([{ model_id: "combo/auto" }, { model_id: "mock/a" }, { model_id: "mock/new" }]);
  expect(readIntegrationState(refreshed)).toMatchObject({ state: "current" });
  // Archiving makes mock/a prunable on refresh, but does not unlink the session.
  app.exec("UPDATE sessions SET archived_at = '2026-01-01T00:00:00.000Z' WHERE id = 'active'");
  expect(readIntegrationState(refreshed)).toMatchObject({ state: "stale" });
  expect(await refreshOwnedCatalogIntegrations(refreshed, [input.clientId])).toMatchObject([{ ok: true, changed: true }]);
  expect(app.query("SELECT model_id FROM provider_models WHERE provider_id = ? ORDER BY model_id").all(PROVIDER))
    .toEqual([{ model_id: "combo/auto" }, { model_id: "mock/new" }]);
  expect(disableIntegration(refreshed)).toMatchObject({ ok: false, reason: "copilot_linked_sessions" });
  expect(app.query("SELECT id, provider_id FROM sessions WHERE id = 'active'").get()).toEqual({ id: "active", provider_id: PROVIDER });
  expect(store.listOperations(input.clientId)).toHaveLength(3);
});

test("adopts an existing custom OpenCodex provider only via explicit overwrite while preserving its provider_id", () => {
  const { path, input } = fixture();
  const customId = CUSTOM_PROVIDER;
  const app = openFixtureDb(path);
  app.query("INSERT INTO model_providers (id, name, type, settings_json, account_id) VALUES (?, 'OpenCodex', 'custom', ?, NULL)")
    .run(customId, JSON.stringify({ baseUrl: "http://127.0.0.1:10100/v1", wireApi: "responses", authKind: "none", headersJson: "{}" }));
  app.query("INSERT INTO provider_models (id, provider_id, model_id, wire_model, display_name, supports_vision) VALUES ('legacy-1', ?, 'legacy/chat', NULL, 'Legacy Chat', 0)")
    .run(customId);
  app.query("INSERT INTO sessions (id, provider_id, model) VALUES ('keep-session', ?, ?)").run(customId, `${customId}/legacy/chat`);
  // Unowned existing custom provider is classified as conflict, never silently adopted by plain apply.
  expect(readIntegrationState(input)).toMatchObject({ state: "conflict", reason: "unowned-key" });
  expect(applyIntegration(input)).toMatchObject({ ok: false, reason: "conflict" });
  // Explicit overwrite adopts the existing provider_id in place, keeps active-session model, and adds catalog models.
  const adopted = overwriteIntegration(input);
  expect(adopted).toMatchObject({ ok: true, changed: true, state: "current" });
  if (!adopted.ok || !adopted.opId) throw new Error(adopted.message);
  expect(app.query("SELECT id, name FROM model_providers WHERE lower(name) = 'opencodex'").all())
    .toEqual([{ id: customId, name: "opencodex" }]);
  expect(app.query("SELECT model_id FROM provider_models WHERE provider_id = ? ORDER BY model_id").all(customId))
    .toEqual([{ model_id: "combo/auto" }, { model_id: "legacy/chat" }, { model_id: "mock/a" }, { model_id: "mock/no-limit" }]);
  expect(app.query("SELECT provider_id FROM sessions WHERE id = 'keep-session'").get()).toEqual({ provider_id: customId });
  // The reference export proposes the default UUID, not the adopted provider's private identity.
  const document = { model_providers: { opencodex: { id: customId } } };
  expect(buildGithubCopilotAppClientConfig({ ...input, baseUrl: "http://127.0.0.1:10100/v1", document })
    .model_providers!.opencodex.id).toBe(PROVIDER);
  const updated = applyIntegration({ ...input, models: [models[0]!] });
  if (!updated.ok || !updated.opId) throw new Error(updated.message);
  expect(restoreIntegration({ ...input, opId: updated.opId })).toMatchObject({ ok: true, state: "current" });
  expect(readIntegrationState(input)).toMatchObject({ state: "current" });
  app.query("INSERT INTO sessions (id, provider_id, model) VALUES ('combo-session', ?, ?)").run(customId, `${customId}/combo/auto`);
  expect(previewIntegration(input, { operation: "restore", opId: adopted.opId }))
    .toMatchObject({ canApply: false, refusalReason: "copilot_active_models" });
  expect(restoreIntegration({ ...input, opId: adopted.opId }))
    .toMatchObject({ ok: false, reason: "copilot_active_models" });
});

test("Undo and failed disable bookkeeping recreate the adopted provider and its models under the original UUID", () => {
  const { path, input, store } = fixture();
  const app = openFixtureDb(path);
  const previousSettings = SAFE_SETTINGS.replace("127.0.0.1:10100", "localhost:80");
  app.query("INSERT INTO model_providers (id, name, type, settings_json) VALUES (?, 'OpenCodex', 'custom', ?)")
    .run(CUSTOM_PROVIDER, previousSettings);
  const previousProvider = () => app.query("SELECT name, settings_json FROM model_providers WHERE id = ?").get(CUSTOM_PROVIDER);
  const original = { name: "OpenCodex", settings_json: previousSettings };
  const append = store.appendJournal;
  store.appendJournal = () => { throw new Error("fixture journal unavailable"); };
  expect(overwriteIntegration(input)).toMatchObject({ ok: false, reason: "write_failed", message: expect.stringContaining("rolled back") });
  expect(previousProvider()).toEqual(original);
  store.appendJournal = append;
  const adopted = overwriteIntegration(input);
  if (!adopted.ok || !adopted.opId) throw new Error(adopted.message);
  expect(restoreIntegration({ ...input, opId: adopted.opId })).toMatchObject({ ok: true, state: "conflict" });
  expect(previousProvider()).toEqual(original);
  expect(overwriteIntegration(input)).toMatchObject({ ok: true, changed: true });
  const owned = () => ({
    provider: app.query("SELECT id FROM model_providers WHERE name = 'opencodex'").get(),
    models: app.query("SELECT id, provider_id FROM provider_models WHERE provider_id <> 'other' ORDER BY model_id").all(),
  });

  const before = owned();
  expect(before.provider).toEqual({ id: CUSTOM_PROVIDER });
  const disabled = disableIntegration(input);
  if (!disabled.ok) throw new Error(disabled.message);
  expect(restoreIntegration({ ...input, opId: disabled.opId! })).toMatchObject({ ok: true, state: "current" });
  expect(owned()).toEqual(before);
  store.appendJournal = () => { throw new Error("fixture journal unavailable"); };
  const refused = disableIntegration(input);
  store.appendJournal = append;
  expect(refused).toMatchObject({ ok: false, reason: "write_failed", message: expect.stringContaining("rolled back") });
  expect(owned()).toEqual(before);
  expect(readIntegrationState(input)).toMatchObject({ state: "current" });
});

test("refuses to overwrite a provider whose previous settings cannot safely be restored", () => {
  const { path, input, store } = fixture();
  const app = openFixtureDb(path);
  app.query("INSERT INTO model_providers (id, name, type, settings_json) VALUES (?, 'OpenCodex', 'custom', '{}')")
    .run(CUSTOM_PROVIDER);
  const update = app.query("UPDATE model_providers SET settings_json = ? WHERE id = ?");
  for (const settings of ["{}", "{", SAFE_SETTINGS.replace("127.0.0.1", "192.0.2.1"),
    SAFE_SETTINGS.replace('"none"', '"bearer"'), `{"authKind":"fixture-only",${SAFE_SETTINGS.slice(1)}`,
  ]) {
    update.run(settings, CUSTOM_PROVIDER);
    expect(previewIntegration(input, { operation: "overwrite" })).toMatchObject({
      canApply: false, refusalReason: "copilot_unsafe_settings",
    });
    expect(overwriteIntegration(input)).toMatchObject({ ok: false, reason: "copilot_unsafe_settings" });
    expect(app.query("SELECT settings_json FROM model_providers WHERE id = ?").get(CUSTOM_PROVIDER)).toEqual({ settings_json: settings });
    expect(store.countSnapshots(input.clientId)).toBe(0);
    expect(store.listOperations(input.clientId)).toEqual([]);
  }
});

for (const onDelete of ["SET NULL", "CASCADE"] as const) {
  test(`refuses to delete a provider linked by archived sessions with ON DELETE ${onDelete}`, () => {
    const { path, input, store } = fixture(true, onDelete);
    const app = openFixtureDb(path);
    const enabled = applyIntegration(input);
    if (!enabled.ok || !enabled.opId) throw new Error(enabled.message);
    app.query("INSERT INTO sessions (id, provider_id, model, archived_at) VALUES ('archived', ?, 'mock/a', '2026-01-01')").run(PROVIDER);
    expect(previewIntegration(input, { operation: "disable" })).toMatchObject({
      canApply: false, refusalReason: "copilot_linked_sessions",
    });
    expect(disableIntegration(input)).toMatchObject({ ok: false, reason: "copilot_linked_sessions" });
    expect(previewIntegration(input, { operation: "restore", opId: enabled.opId })).toMatchObject({
      canApply: false, refusalReason: "copilot_linked_sessions",
    });
    expect(restoreIntegration({ ...input, opId: enabled.opId })).toMatchObject({ ok: false, reason: "copilot_linked_sessions" });
    expect(app.query("SELECT provider_id FROM sessions WHERE id = 'archived'").get()).toEqual({ provider_id: PROVIDER });
    expect(store.listOperations(input.clientId)).toHaveLength(1);
    expect(readIntegrationState(input)).toMatchObject({ state: "current" });
  });
}

test("rolls back unexpected foreign-key changes even when no session uses the provider", () => {
  const { path, input } = fixture();
  const app = openFixtureDb(path);
  expect(applyIntegration(input)).toMatchObject({ ok: true, changed: true });
  app.exec("CREATE TABLE unrelated (id TEXT REFERENCES model_providers(id) ON DELETE CASCADE)");
  app.query("INSERT INTO unrelated VALUES (?)").run(PROVIDER);
  expect(disableIntegration(input)).toMatchObject({ ok: false, reason: "write_failed" });
  expect(app.query("SELECT id FROM unrelated").all()).toEqual([{ id: PROVIDER }]);
  expect(readIntegrationState(input)).toMatchObject({ state: "current" });
});

test("does not create a database or adopt an incompatible or foreign provider store", () => {
  const { path, input } = fixture(false);
  expect(readIntegrationState(input)).toMatchObject({ state: "absent", installed: false });
  expect(applyIntegration(input)).toMatchObject({ ok: false, reason: "not_installed" });
  expect(existsSync(path)).toBe(false);
  {
    const db = new Database(path);
    try {
      db.exec("CREATE TABLE model_providers (id TEXT)");
      expect(applyIntegration(input)).toMatchObject({ ok: false, reason: "unsafe" });
    } finally {
      db.close();
    }
  }
  const foreign = fixture();
  const db = openFixtureDb(foreign.path);
  db.exec("UPDATE model_providers SET name = 'OpenCodex' WHERE id = 'other'");
  expect(overwriteIntegration(foreign.input)).toMatchObject({ ok: false, reason: "unsafe" });
  expect(db.query("SELECT id FROM model_providers").all()).toEqual([{ id: "other" }]);
  if (process.platform !== "win32") {
    const linked = fixture(false);
    symlinkSync(foreign.path, linked.path);
    expect(applyIntegration(linked.input)).toMatchObject({ ok: false, reason: "unsafe" });
  }
});

test("detects a late session inside the write transaction and leaves SQLite and ownership unchanged", () => {
  const { path, input, store } = fixture();
  const app = openFixtureDb(path);
  expect(applyIntegration(input)).toMatchObject({ ok: true });
  const capture = store.captureSnapshot.bind(store);
  store.captureSnapshot = (...args) => {
    app.query("INSERT INTO sessions (id, provider_id, model, archived_at) VALUES (?, ?, ?, '2026-01-01')")
      .run("late", PROVIDER, `${PROVIDER}/mock/a`);
    return capture(...args);
  };
  expect(disableIntegration(input)).toMatchObject({ ok: false, reason: "write_failed" });
  expect(store.listOperations(input.clientId)).toHaveLength(1);
  expect(app.query("SELECT count(*) AS n FROM provider_models WHERE provider_id = ?").get(PROVIDER)).toEqual({ n: 3 });
  expect(app.query("SELECT provider_id FROM sessions WHERE id = 'late'").get()).toEqual({ provider_id: PROVIDER });
  expect(readIntegrationState(input)).toMatchObject({ state: "current" });
});

test("Child route apply and disconnect leave locally owned Copilot Desktop settings alone", async () => {
  const { path, input, store } = fixture();
  expect(applyIntegration(input)).toMatchObject({ ok: true, changed: true });
  const app = openFixtureDb(path);
  const rows = () => app.query("SELECT * FROM provider_models ORDER BY model_id").all();
  const before = rows();
  const bound = {
    ...input, models, statePath: join(input.home!, "route-intent"),
    linkId: "lnk_0123456789abcdef",
    document: projectHomeRouteIntent(input.config, "test", "lnk_0123456789abcdef"),
  };
  const receipt = await materializeRouteIntent({
    ...bound, applyNative: async client => ({ client, outcome: "current" }),
  });
  expect(receipt.appliedRouteIntentDigest).not.toBeNull();
  expect(receipt.outcomes.map(row => row.client)).not.toContain("github-copilot-app");
  expect(rows()).toEqual(before);
  const outcomes = await cleanupRouteIntent(bound);
  expect(outcomes.map(row => row.client)).not.toContain("github-copilot-app");
  expect(readIntegrationState(input).state).toBe("current");
  expect(store.listOperations(input.clientId)).toHaveLength(1);
  expect(rows()).toEqual(before);
});
