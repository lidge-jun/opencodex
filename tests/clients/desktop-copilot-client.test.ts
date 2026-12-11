import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  buildGithubCopilotAppClientConfig, COPILOT_APP_PROVIDER_ID as PROVIDER, githubCopilotAppConfigPath,
} from "../../src/clients/config-export/github-copilot-app";
import { handleExportCommand } from "../../src/cli/export-command";
import { refreshOwnedCatalogIntegrations } from "../../src/integrations/catalog-refresh";
import { previewIntegration } from "../../src/integrations/mutation-plan";
import { cleanupRouteIntent, materializeRouteIntent } from "../../src/integrations/route-intent";
import { readIntegrationState } from "../../src/integrations/state";
import { createIntegrationStateStore } from "../../src/integrations/store";
import {
  applyIntegration, disableIntegration, overwriteIntegration, restoreIntegration, type IntegrationWriteInput,
} from "../../src/integrations/writer";
import { projectHomeRouteIntent } from "../../src/link/route-intent";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const config = {
  port: 10100, hostname: "127.0.0.1", defaultProvider: "mock", providers: {},
} as OcxConfig;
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

function fixture(install = true) {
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
        provider_id TEXT NULL REFERENCES model_providers(id) ON DELETE SET NULL,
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
  expect(JSON.parse(exported.model_providers!.opencodex.settings_json)).toEqual({
    baseUrl, wireApi: "responses", authKind: "none", headersJson: "{}",
  });
  const rows = exported.provider_models!.opencodex;
  expect(Object.keys(rows)).toEqual(["combo/auto", "mock/a", "mock/no-limit"]);
  expect(rows["combo/auto"]).toMatchObject({ max_prompt_tokens: 184_000, wire_model: "combo/auto" });
  expect(rows["mock/a"]).toMatchObject({ wire_model: "mock/a", max_prompt_tokens: 16_384, max_output_tokens: 10_000,
    supported_reasoning_efforts: '["none","low","xhigh","max"]', supports_vision: 1 });
  expect(rows["mock/no-limit"]!.max_prompt_tokens).toBeNull();
  expect(() => buildGithubCopilotAppClientConfig({ baseUrl, models, config: { ...config, hostname: "0.0.0.0" } })).toThrow("loopback");
  expect(() => buildGithubCopilotAppClientConfig({ baseUrl: "http://192.0.2.1:10100/v1", models, config })).toThrow("loopback");
  const { path } = fixture(false);
  expect(await handleExportCommand(["--client", "github-copilot-app", "--out", path, "--force"])).not.toBe(0);
  expect(existsSync(path)).toBe(false);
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

test("preserves active-session models across refresh, refuses provider disable and active restores, and disables cleanly after archive", async () => {
  const { path, input, store } = fixture();
  const app = openFixtureDb(path);
  const enabled = applyIntegration(input);
  if (!enabled.ok) throw new Error(enabled.message);
  app.query("INSERT INTO sessions (id, provider_id, model) VALUES (?, ?, ?)").run("active", PROVIDER, `${PROVIDER}/mock/a`);
  // Provider disable and restore that drops the active model are still refused.
  expect(previewIntegration(input, { operation: "disable" }).canApply).toBe(false);
  expect(disableIntegration(input)).toMatchObject({ ok: false, reason: "unsafe" });
  const opId = enabled.opId!;
  expect(previewIntegration(input, { operation: "restore", opId }).canApply).toBe(false);
  expect(restoreIntegration({ ...input, opId })).toMatchObject({ ok: false, reason: "unsafe" });
  // Disabling mock/a and mock/no-limit while adding mock/new preserves mock/a (active) and prunes mock/no-limit (inactive).
  const refreshed = { ...input, models: [models[1]!, { namespaced: "mock/new", id: "new", provider: "mock" }] };
  expect(await refreshOwnedCatalogIntegrations(refreshed, [input.clientId])).toMatchObject([{ ok: true, changed: true }]);
  expect(app.query("SELECT model_id FROM provider_models WHERE provider_id = ? ORDER BY model_id").all(PROVIDER))
    .toEqual([{ model_id: "combo/auto" }, { model_id: "mock/a" }, { model_id: "mock/new" }]);
  expect(readIntegrationState(refreshed)).toMatchObject({ state: "current" });
  // Archiving the session makes mock/a prunable on the next refresh and allows clean disable with ON DELETE SET NULL.
  app.exec("UPDATE sessions SET archived_at = '2026-01-01T00:00:00.000Z' WHERE id = 'active'");
  expect(readIntegrationState(refreshed)).toMatchObject({ state: "stale" });
  expect(await refreshOwnedCatalogIntegrations(refreshed, [input.clientId])).toMatchObject([{ ok: true, changed: true }]);
  expect(app.query("SELECT model_id FROM provider_models WHERE provider_id = ? ORDER BY model_id").all(PROVIDER))
    .toEqual([{ model_id: "combo/auto" }, { model_id: "mock/new" }]);
  expect(disableIntegration(refreshed)).toMatchObject({ ok: true, changed: true, state: "absent" });
  expect(app.query("SELECT id, provider_id FROM sessions WHERE id = 'active'").get()).toEqual({ id: "active", provider_id: null });
  expect(store.listOperations(input.clientId).length).toBeGreaterThanOrEqual(3);
});

test("adopts an existing custom OpenCodex provider only via explicit overwrite while preserving its provider_id", () => {
  const { path, input } = fixture();
  const customId = "26185c5a-574b-4b56-9708-cbb176db027c";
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
  expect(overwriteIntegration(input)).toMatchObject({ ok: true, changed: true, state: "current" });
  expect(app.query("SELECT id, name FROM model_providers WHERE lower(name) = 'opencodex'").all())
    .toEqual([{ id: customId, name: "opencodex" }]);
  expect(app.query("SELECT model_id FROM provider_models WHERE provider_id = ? ORDER BY model_id").all(customId))
    .toEqual([{ model_id: "combo/auto" }, { model_id: "legacy/chat" }, { model_id: "mock/a" }, { model_id: "mock/no-limit" }]);
  expect(app.query("SELECT provider_id FROM sessions WHERE id = 'keep-session'").get()).toEqual({ provider_id: customId });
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
    app.query("INSERT INTO sessions (id, provider_id, model) VALUES (?, ?, ?)").run("late", PROVIDER, `${PROVIDER}/mock/a`);
    return capture(...args);
  };
  expect(disableIntegration(input)).toMatchObject({ ok: false, reason: "write_failed" });
  expect(store.listOperations(input.clientId)).toHaveLength(1);
  expect(app.query("SELECT count(*) AS n FROM provider_models WHERE provider_id = ?").get(PROVIDER)).toEqual({ n: 3 });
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
