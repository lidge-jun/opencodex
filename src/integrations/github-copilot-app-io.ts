import { Database } from "bun:sqlite";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  COPILOT_APP_PROVIDER_ID as ID, COPILOT_APP_PROVIDER_NAME as NAME,
  type CopilotAppDocument, type CopilotAppModel, type CopilotAppProvider,
} from "../clients/config-export/github-copilot-app";
import { isLoopbackHostname } from "../codex/loopback-target";
import { isMissingPathError } from "../config/atomic-write";
import { type IntegrationIO, type IntegrationWriteRefusal, IntegrationWriteSizeError, type StatKind } from "./config-io";
import { serializeDocument } from "./serialize";

const MAX_ROWS = 10_000;
const MAX_BYTES = 4 * 1024 * 1024;
const UNSAFE_STORE = "GitHub Copilot Desktop App database is unreadable, busy, or has an unsupported schema or provider configuration.";
const UNSAFE: IntegrationWriteRefusal = { reason: "unsafe", message: UNSAFE_STORE };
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

type Observation = {
  text: string;
  doc: CopilotAppDocument;
  hasLinkedSessions: boolean;
  hasUnscopedActive: boolean;
  activeModels: ReadonlySet<string>;
};
type ProviderRead = { id: string; name: string; type: string; account_id: string | null; settings_json: string };
type ModelRead = CopilotAppModel & { model_id: string };

function assertSchema(db: Database): void {
  const tables = db.query<{ name: string; type: string }, []>("PRAGMA main.table_list").all();
  for (const [table, columns] of [
    ["model_providers", `id, ${PROVIDER_FIELDS}, created_at, updated_at`],
    ["provider_models", `${MODEL_FIELDS}, provider_id, model_id, created_at, updated_at`],
    ["sessions", "provider_id, model, archived_at"],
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
  if (typeof row.name !== "string" || row.name.toLowerCase() !== NAME
    || row.type !== "custom" || row.account_id !== null || typeof row.settings_json !== "string") return false;
  try {
    const settings = JSON.parse(row.settings_json);
    if (!settings || Object.keys(settings).length !== 4 || settings.wireApi !== "responses"
      || settings.authKind !== "none" || settings.headersJson !== "{}" || typeof settings.baseUrl !== "string") return false;
    // Whitespace between JSON tokens is fine; duplicate keys or alternate encodings
    // could conceal values that would still be written verbatim to the journal.
    const compact = row.settings_json.replace(/"(?:[^"\\]|\\.)*"|[\t\n\r ]+/g, token => token[0] === '"' ? token : "");
    if (compact !== JSON.stringify(settings)) return false;
    // Keep explicit default ports and equivalent IPv6 spellings, without accepting
    // text hidden by URL normalization.
    if (!/^http:\/\/(?:localhost\.?|127\.0\.0\.1|\[[\da-f:]+\])(?::\d{1,5})?\/v1$/i.test(settings.baseUrl)) return false;
    return isLoopbackHostname(new URL(settings.baseUrl).hostname);
  } catch {
    return false;
  }
}

function validModel(row: CopilotAppModel): boolean {
  return typeof row.id === "string" && (row.wire_model === null || typeof row.wire_model === "string")
    && typeof row.display_name === "string"
    && [row.max_prompt_tokens, row.max_output_tokens].every(n => n === null || (Number.isSafeInteger(n) && n > 0))
    && (row.wire_api_override === null || row.wire_api_override === "responses" || row.wire_api_override === "completions")
    && (row.supported_reasoning_efforts === null || typeof row.supported_reasoning_efforts === "string")
    && (row.supports_vision === 0 || row.supports_vision === 1);
}

function observe(db: Database): Observation {
  assertSchema(db);
  const providers = db.query<ProviderRead, [string, string]>(
    `SELECT id, ${PROVIDER_FIELDS} FROM main.model_providers WHERE id = ? OR lower(name) = ?`,
  ).all(ID, NAME);
  if (providers.length > 1) {
    throw new Error("Multiple GitHub Copilot Desktop App providers match opencodex.");
  }
  const found = providers[0] ?? null;
  if (found && (found.type !== "custom" || found.account_id !== null
    || !validProviderId(found.id) || typeof found.name !== "string" || typeof found.settings_json !== "string")) {
    throw new Error("A non-custom or account-bound GitHub Copilot Desktop App provider is named opencodex.");
  }
  const providerId = found?.id ?? ID;
  const provider: CopilotAppProvider | null = found
    ? { id: found.id, name: found.name, type: "custom", account_id: null, settings_json: found.settings_json }
    : null;
  const rows = db.query<ModelRead, [string, number]>(`SELECT model_id, ${MODEL_FIELDS}
    FROM main.provider_models WHERE provider_id = ? ORDER BY model_id LIMIT ?`).all(providerId, MAX_ROWS + 1);
  if (rows.length > MAX_ROWS || (!provider && rows.length)
    || rows.some(row => typeof row.model_id !== "string" || !validModel(row))
    || new Set(rows.map(row => row.model_id)).size !== rows.length) throw new Error(UNSAFE_STORE);
  const activeModels = new Set<string>();
  let hasLinkedSessions = false;
  let hasUnscopedActive = false;
  if (provider) {
    const activeRows = db.query<{ model: string | null }, [string]>(
      "SELECT DISTINCT model FROM main.sessions WHERE provider_id = ? AND archived_at IS NULL",
    ).all(providerId);
    hasLinkedSessions = activeRows.length > 0 || db.query(
      "SELECT 1 FROM main.sessions WHERE provider_id = ? LIMIT 1",
    ).get(providerId) !== null;
    const prefix = `${providerId}/`;
    for (const row of activeRows) {
      if (typeof row.model !== "string" || row.model.length === 0) hasUnscopedActive = true;
      else activeModels.add(row.model.startsWith(prefix) ? row.model.slice(prefix.length) : row.model);
    }
  }
  const doc: CopilotAppDocument = provider ? {
    model_providers: { opencodex: provider },
    provider_models: { opencodex: Object.fromEntries(rows.map(({ model_id, ...row }) => [model_id, row])) },
  } : {};
  const text = serializeDocument(doc, "json");
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error(UNSAFE_STORE);
  return { text, doc, hasLinkedSessions, hasUnscopedActive, activeModels };
}

function validProviderId(id: string | undefined): id is string {
  return typeof id === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);
}

function targetDoc(text: string | null): CopilotAppDocument {
  if (text === null) throw new Error("GitHub Copilot Desktop App database cannot be removed or recreated.");
  if (Buffer.byteLength(text) > MAX_BYTES) throw new IntegrationWriteSizeError("GitHub Copilot Desktop App catalog is too large.");
  const doc: CopilotAppDocument = JSON.parse(text);
  const provider = doc.model_providers?.opencodex;
  const models = doc.provider_models?.opencodex;
  if ((!provider && Object.keys(doc).length !== 0)
    || (provider && (!validProviderId(provider.id) || !validProvider(provider) || !models || Object.keys(models).length > MAX_ROWS
      || !Object.values(models).every(validModel)))) throw new Error(UNSAFE_STORE);
  return doc;
}

function removesActiveModels(current: Observation, next: CopilotAppDocument): boolean {
  const wanted = next.provider_models?.opencodex ?? {};
  const removed = Object.keys(current.doc.provider_models?.opencodex ?? {}).filter(modelId => !Object.hasOwn(wanted, modelId));
  if (removed.length === 0) return false;
  return current.hasUnscopedActive || removed.some(modelId => current.activeModels.has(modelId));
}

function mutationRefusal(current: Observation, next: CopilotAppDocument): IntegrationWriteRefusal | null {
  const previous = current.doc.model_providers?.opencodex;
  const provider = next.model_providers?.opencodex;
  if (previous && !provider && current.hasLinkedSessions) return {
    reason: "copilot_linked_sessions",
    message: "GitHub Copilot Desktop App sessions (including archived sessions) still use the opencodex provider. It was not removed.",
  };
  if (previous && provider && previous.id !== provider.id) return UNSAFE;
  if (previous && !validProvider(previous)) return {
    reason: "copilot_unsafe_settings",
    message: "OpenCodex cannot safely back up and restore these GitHub Copilot Desktop App provider settings.",
  };
  if (removesActiveModels(current, next)) return {
    reason: "copilot_active_models",
    message: "Archive the active GitHub Copilot Desktop App sessions using models this operation would remove.",
  };
  return null;
}

class UnsafeCopilotMutationError extends Error {}

function writeRows(db: Database, current: CopilotAppDocument, next: CopilotAppDocument, now: string): void {
  const previous = current.model_providers?.opencodex;
  const provider = next.model_providers?.opencodex;
  if (!previous && !provider) {
    // Restoring an empty projection onto an empty one (an enable that was already undone) owns no rows.
    if (Object.keys(current.provider_models?.opencodex ?? {}).length || Object.keys(next.provider_models?.opencodex ?? {}).length) {
      throw new Error(UNSAFE_STORE);
    }
    return;
  }
  const beforeChanges = db.query<{ n: number }, []>("SELECT total_changes() AS n").get()?.n ?? 0;
  const providerId = provider?.id ?? previous?.id;
  if (!providerId || (previous && provider && provider.id !== previous.id)) throw new Error(UNSAFE_STORE);
  if (!previous && (db.query("SELECT 1 FROM main.provider_models WHERE provider_id = ? LIMIT 1").get(providerId)
    || db.query("SELECT 1 FROM main.sessions WHERE provider_id = ? LIMIT 1").get(providerId))) throw new Error(UNSAFE_STORE);
  const wanted = next.provider_models?.opencodex ?? {};
  const existing = current.provider_models?.opencodex ?? {};
  let changes = 0;
  const countChange = (actual: number): void => {
    if (actual !== 1) throw new Error(UNSAFE_STORE);
    changes += 1;
  };
  const remove = db.query("DELETE FROM main.provider_models WHERE provider_id = ? AND model_id = ? AND id = ?");
  for (const [modelId, row] of Object.entries(existing)) {
    if (!Object.hasOwn(wanted, modelId)) countChange(remove.run(providerId, modelId, row.id).changes);
  }
  if (!provider) {
    countChange(db.query("DELETE FROM main.model_providers WHERE id = ?").run(providerId).changes);
  } else {
    if (!previous) {
      countChange(db.query(`INSERT INTO main.model_providers (id, ${PROVIDER_FIELDS}, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(providerId, provider.name, provider.type, provider.account_id, provider.settings_json, now, now).changes);
    } else if (JSON.stringify(provider) !== JSON.stringify(previous)) {
      countChange(db.query("UPDATE main.model_providers SET name = ?, settings_json = ?, updated_at = ? WHERE id = ?")
        .run(provider.name, provider.settings_json, now, providerId).changes);
    }
    const upsert = db.query(`INSERT INTO main.provider_models (provider_id, model_id, ${MODEL_FIELDS}, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(provider_id, model_id) DO UPDATE SET id=excluded.id, wire_model=excluded.wire_model,
        display_name=excluded.display_name, max_prompt_tokens=excluded.max_prompt_tokens, max_output_tokens=excluded.max_output_tokens,
        wire_api_override=excluded.wire_api_override, supported_reasoning_efforts=excluded.supported_reasoning_efforts,
        supports_vision=excluded.supports_vision, updated_at=excluded.updated_at`);
    for (const [modelId, row] of Object.entries(wanted)) {
      if (Object.hasOwn(existing, modelId) && JSON.stringify(row) === JSON.stringify(existing[modelId])) continue;
      countChange(upsert.run(providerId, modelId, row.id, row.wire_model, row.display_name, row.max_prompt_tokens,
        row.max_output_tokens, row.wire_api_override, row.supported_reasoning_efforts, row.supports_vision, now, now).changes);
    }
  }
  const afterChanges = db.query<{ n: number }, []>("SELECT total_changes() AS n").get()?.n ?? 0;
  // Even an unexpected FK cascade into an unrelated table must roll back.
  if (afterChanges - beforeChanges !== changes) throw new Error(UNSAFE_STORE);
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
        const db = openDb(path, false);
        try {
          latest = db.transaction(() => observe(db))();
          return { kind: "text", text: latest.text };
        } finally {
          db.close();
        }
      } catch {
        return { kind: "failed" };
      }
    },
    validateWrite: (before, next) => {
      try {
        if (!latest || latest.text !== before) return UNSAFE;
        return mutationRefusal(latest, targetDoc(next));
      } catch {
        return UNSAFE;
      }
    },
    readActiveModels: () => [...(latest?.activeModels ?? [])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    mkdirp: target => { if (target !== dirname(path)) io.mkdirp(target); },
    removeFile: target => {
      if (target === path) throw new Error("GitHub Copilot Desktop App database cannot be removed.");
      io.removeFile(target);
    },
    writeText: (target, text, expected) => {
      if (target !== path) return io.writeText(target, text, expected);
      const desired = targetDoc(text);
      try {
        const db = openDb(path, true);
        try {
          db.transaction(() => {
            const current = observe(db);
            if (current.text !== expected) throw new UnsafeCopilotMutationError("GitHub Copilot Desktop App provider changed during the operation.");
            const refusal = mutationRefusal(current, desired);
            if (refusal) throw new UnsafeCopilotMutationError(refusal.message);
            writeRows(db, current.doc, desired, new Date(io.now()).toISOString());
            if (observe(db).text !== text) throw new Error(UNSAFE_STORE);
          }).immediate();
        } finally {
          db.close();
        }
      } catch (error) {
        if (error instanceof UnsafeCopilotMutationError) throw error;
        throw new Error(UNSAFE_STORE);
      }
    },
  };
}
