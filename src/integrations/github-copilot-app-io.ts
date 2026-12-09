import { Database } from "bun:sqlite";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  COPILOT_APP_PROVIDER_ID as ID, COPILOT_APP_PROVIDER_NAME as NAME,
  type CopilotAppDocument, type CopilotAppModel, type CopilotAppProvider,
} from "../clients/config-export/github-copilot-app";
import { isLoopbackHostname } from "../codex/loopback-target";
import { isMissingPathError } from "../config/atomic-write";
import { type IntegrationIO, IntegrationWriteSizeError, type StatKind } from "./config-io";
import { serializeDocument } from "./serialize";

const MAX_ROWS = 10_000;
const MAX_BYTES = 4 * 1024 * 1024;
const ACTIVE_REFUSAL = "Archive the active GitHub Copilot Desktop App sessions using opencodex before removing its models.";
const UNSAFE_STORE = "GitHub Copilot Desktop App database is unreadable, busy, or has an unsupported schema or provider configuration.";
// Bun accepts raw SQLite open flags (SQLITE_OPEN_NOFOLLOW, without CREATE).
const NOFOLLOW = 0x01000000;
const PROVIDER_FIELDS = "name, type, account_id, settings_json";
const MODEL_FIELDS = "id, wire_model, display_name, max_prompt_tokens, max_output_tokens, wire_api_override, supported_reasoning_efforts, supports_vision";

function assertRegular(path: string, optional = false): boolean {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || (process.geteuid && stat.uid !== process.geteuid())) {
      throw new Error(UNSAFE_STORE);
    }
    return true;
  } catch (error) {
    if (optional && isMissingPathError(error)) return false;
    throw error;
  }
}

function openDb(path: string, write: boolean): Database {
  const dir = dirname(path);
  if (!lstatSync(dir).isDirectory()) throw new Error(UNSAFE_STORE);
  // SQLite also refuses symlinks in ancestors, including macOS's system /var
  // alias. Resolve the parent only; the database leaf still gets NOFOLLOW.
  path = join(realpathSync(dir), basename(path));
  assertRegular(path);
  for (const suffix of ["-wal", "-shm", "-journal"]) assertRegular(path + suffix, true);
  const db = new Database(path, NOFOLLOW | (write ? 0x02 : 0x01));
  try {
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA foreign_keys = ON");
    // Keep synchronous catalog fan-out responsive even when the app is writing.
    db.exec("PRAGMA busy_timeout = 150");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

type Observation = { text: string; doc: CopilotAppDocument; active: boolean };
type ModelRead = CopilotAppModel & { model_id: string };

function assertSchema(db: Database): void {
  const tables = db.query<{ name: string; type: string }, []>("PRAGMA main.table_list").all();
  for (const [table, columns] of [
    ["model_providers", `id, ${PROVIDER_FIELDS}, created_at, updated_at`],
    ["provider_models", `${MODEL_FIELDS}, provider_id, model_id, created_at, updated_at`],
    ["sessions", "provider_id, archived_at"],
  ] as const) {
    if (!tables.some(row => row.name === table && row.type === "table")) throw new Error(UNSAFE_STORE);
    const names = db.query<{ name: string; hidden: number }, []>(`PRAGMA main.table_xinfo(${table})`).all();
    const wanted = columns.split(", ");
    if ((table !== "sessions" && names.length !== wanted.length)
      || wanted.some(name => !names.some(row => row.name === name && row.hidden === 0))) throw new Error(UNSAFE_STORE);
  }
  if (db.query("SELECT 1 FROM main.sqlite_schema WHERE type = 'trigger' AND lower(tbl_name) IN ('model_providers', 'provider_models') LIMIT 1").get()) {
    throw new Error(UNSAFE_STORE);
  }
}

function validProvider(row: CopilotAppProvider): boolean {
  if (row.name !== NAME || row.type !== "custom" || row.account_id !== null || typeof row.settings_json !== "string") return false;
  const settings = JSON.parse(row.settings_json);
  if (!settings || Object.keys(settings).length !== 4 || settings.wireApi !== "responses"
    || settings.authKind !== "none" || settings.headersJson !== "{}" || typeof settings.baseUrl !== "string") return false;
  const url = new URL(settings.baseUrl);
  return url.protocol === "http:" && isLoopbackHostname(url.hostname) && !url.username && !url.password
    && !url.search && !url.hash && url.pathname === "/v1";
}

function validModel(row: CopilotAppModel): boolean {
  return typeof row.id === "string" && typeof row.wire_model === "string" && typeof row.display_name === "string"
    && [row.max_prompt_tokens, row.max_output_tokens].every(n => n === null || (Number.isSafeInteger(n) && n > 0))
    && (row.wire_api_override === null || row.wire_api_override === "responses" || row.wire_api_override === "completions")
    && (row.supported_reasoning_efforts === null || typeof row.supported_reasoning_efforts === "string")
    && (row.supports_vision === 0 || row.supports_vision === 1);
}

function observe(db: Database): Observation {
  assertSchema(db);
  if (db.query("SELECT 1 FROM main.model_providers WHERE lower(name) = ? AND id IS NOT ? LIMIT 1").get(NAME, ID)) {
    throw new Error("A different GitHub Copilot Desktop App provider is already named opencodex.");
  }
  const provider = db.query<CopilotAppProvider, [string]>(`SELECT ${PROVIDER_FIELDS} FROM main.model_providers WHERE id = ?`).get(ID);
  const rows = db.query<ModelRead, [string, number]>(`SELECT model_id, ${MODEL_FIELDS}
    FROM main.provider_models WHERE provider_id = ? ORDER BY model_id LIMIT ?`).all(ID, MAX_ROWS + 1);
  if (rows.length > MAX_ROWS || (!provider && rows.length) || (provider && !validProvider(provider))
    || rows.some(row => typeof row.model_id !== "string" || !validModel(row))
    || new Set(rows.map(row => row.model_id)).size !== rows.length) throw new Error(UNSAFE_STORE);
  const doc: CopilotAppDocument = provider ? {
    model_providers: { opencodex: provider },
    provider_models: { opencodex: Object.fromEntries(rows.map(({ model_id, ...row }) => [model_id, row])) },
  } : {};
  const text = serializeDocument(doc, "json");
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error(UNSAFE_STORE);
  const active = Boolean(db.query("SELECT 1 FROM main.sessions WHERE provider_id = ? AND archived_at IS NULL LIMIT 1").get(ID));
  return { text, doc, active };
}

function targetDoc(text: string | null): CopilotAppDocument {
  if (text === null) throw new Error("GitHub Copilot Desktop App database cannot be removed or recreated.");
  if (Buffer.byteLength(text) > MAX_BYTES) throw new IntegrationWriteSizeError("GitHub Copilot Desktop App catalog is too large.");
  const doc: CopilotAppDocument = JSON.parse(text);
  const provider = doc.model_providers?.opencodex;
  const models = doc.provider_models?.opencodex;
  if ((!provider && Object.keys(doc).length !== 0)
    || (provider && (!validProvider(provider) || !models || Object.keys(models).length > MAX_ROWS
      || !Object.values(models).every(validModel)))) throw new Error(UNSAFE_STORE);
  return doc;
}

function removesModels(current: CopilotAppDocument, next: CopilotAppDocument): boolean {
  if (current.model_providers && !next.model_providers) return true;
  const wanted = next.provider_models?.opencodex ?? {};
  return Object.entries(current.provider_models?.opencodex ?? {})
    .some(([modelId, row]) => !Object.hasOwn(wanted, modelId) || wanted[modelId]?.id !== row.id);
}

function writeRows(db: Database, current: CopilotAppDocument, next: CopilotAppDocument, now: string): void {
  const provider = next.model_providers?.opencodex;
  const wanted = next.provider_models?.opencodex ?? {};
  const existing = current.provider_models?.opencodex ?? {};
  let changes = 0;
  const remove = db.query("DELETE FROM main.provider_models WHERE provider_id = ? AND model_id = ? AND id = ?");
  for (const [modelId, row] of Object.entries(existing)) {
    if (!Object.hasOwn(wanted, modelId) || wanted[modelId]?.id !== row.id) changes += remove.run(ID, modelId, row.id).changes;
  }
  if (!provider) {
    changes += db.query("DELETE FROM main.model_providers WHERE id = ?").run(ID).changes;
  } else {
    if (JSON.stringify(provider) !== JSON.stringify(current.model_providers?.opencodex)) {
      changes += db.query(`INSERT INTO main.model_providers (id, ${PROVIDER_FIELDS}, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET settings_json=excluded.settings_json, updated_at=excluded.updated_at`)
        .run(ID, provider.name, provider.type, provider.account_id, provider.settings_json, now, now).changes;
    }
    const upsert = db.query(`INSERT INTO main.provider_models (provider_id, model_id, ${MODEL_FIELDS}, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(provider_id, model_id) DO UPDATE SET wire_model=excluded.wire_model,
        display_name=excluded.display_name, max_prompt_tokens=excluded.max_prompt_tokens, max_output_tokens=excluded.max_output_tokens,
        wire_api_override=excluded.wire_api_override, supported_reasoning_efforts=excluded.supported_reasoning_efforts,
        supports_vision=excluded.supports_vision, updated_at=excluded.updated_at`);
    for (const [modelId, row] of Object.entries(wanted)) {
      if (Object.hasOwn(existing, modelId) && JSON.stringify(row) === JSON.stringify(existing[modelId])) continue;
      changes += upsert.run(ID, modelId, row.id, row.wire_model, row.display_name, row.max_prompt_tokens,
        row.max_output_tokens, row.wire_api_override, row.supported_reasoning_efforts, row.supports_vision, now, now).changes;
    }
  }
  // Even an unexpected FK cascade into an unrelated table must roll back.
  if (db.query<{ n: number }, []>("SELECT total_changes() AS n").get()?.n !== changes) throw new Error(UNSAFE_STORE);
}

/** Present a private, deterministic row snapshot to the common journal, not the database bytes. */
export function createGithubCopilotAppIO(io: IntegrationIO, path: string): IntegrationIO {
  let latest: Observation | null = null;
  const kind = (target: string): StatKind => io.lstatKind?.(target) ?? io.statKind(target);
  return {
    ...io,
    statKind: target => target === dirname(path) && kind(path) === "missing" ? "missing" : io.statKind(target),
    readText: target => {
      if (target !== path) return io.readText(target);
      latest = null;
      if (kind(path) === "missing") return { kind: "missing" };
      try {
        using db = openDb(path, false);
        latest = db.transaction(() => observe(db))();
        return { kind: "text", text: latest.text };
      } catch {
        return { kind: "failed" };
      }
    },
    validateWrite: (before, next) => {
      try {
        if (!latest || latest.text !== before) return UNSAFE_STORE;
        const desired = targetDoc(next);
        if (latest.active && removesModels(latest.doc, desired)) return ACTIVE_REFUSAL;
        return null;
      } catch {
        return UNSAFE_STORE;
      }
    },
    mkdirp: target => { if (target !== dirname(path)) io.mkdirp(target); },
    removeFile: target => {
      if (target === path) throw new Error("GitHub Copilot Desktop App database cannot be removed.");
      io.removeFile(target);
    },
    writeText: (target, text, expected) => {
      if (target !== path) return io.writeText(target, text, expected);
      const desired = targetDoc(text);
      try {
        using db = openDb(path, true);
        db.transaction(() => {
          const current = observe(db);
          if (current.text !== expected) throw new Error("GitHub Copilot Desktop App provider changed during the operation.");
          if (current.active && removesModels(current.doc, desired)) throw new Error(ACTIVE_REFUSAL);
          writeRows(db, current.doc, desired, new Date(io.now()).toISOString());
          if (observe(db).text !== text) throw new Error(UNSAFE_STORE);
        }).immediate();
      } catch (error) {
        if (error instanceof Error && (error.message === ACTIVE_REFUSAL
          || error.message === "GitHub Copilot Desktop App provider changed during the operation.")) throw error;
        throw new Error(UNSAFE_STORE);
      }
    },
  };
}
