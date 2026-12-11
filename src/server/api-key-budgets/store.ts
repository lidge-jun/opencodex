/**
 * Durable per-key consumption buckets for API-key budgets (`api-key-budgets.sqlite`).
 *
 * `usage.jsonl` can be compacted and every index derived from it is rebuildable, so a budget
 * computed from them could fall back to zero. This file is the budget's own ledger: one row per
 * key, UTC day, provider and model, incremented as requests finalize. A bucket keeps the provider
 * and model it was recorded under; a budget's aliases say what else it counts as for that budget
 * once a migration re-pointed it. See structure/api-key-policies.md.
 */
import { constants as sqliteConstants, Database } from "bun:sqlite";
import { chmodSync, existsSync } from "node:fs";
import { recordOwnedConfigPath } from "../../lib/config-ownership";
import { assertPrivateSqliteSidecars, preparePrivateSqliteDatabase, SQLITE_SIDECAR_SUFFIXES } from "../../lib/private-sqlite-path";
import { assertNotRealHomeUnderTest } from "../../lib/test-home-guard";
import { hardenSecretPath } from "../../lib/windows-secret-acl";

export const API_KEY_BUDGETS_DB_FILENAME = "api-key-budgets.sqlite";
const SCHEMA_VERSION = "1";
const BUSY_TIMEOUT_MS = 250;
const RETAINED_WAL_LIMIT_BYTES = 1024 * 1024;

/** One request's contribution to one bucket. Provider and model are already budget keys. */
export interface KeyUsageIncrement {
  keyId: string;
  day: string;
  provider: string;
  model: string;
  requests: number;
  tokens: number;
  costMicroUsd: number;
  unpricedRequests: number;
}

export interface KeyUsageTotals {
  requests: number;
  tokens: number;
  costMicroUsd: number;
  unpricedRequests: number;
}

/** Which buckets a budget counts. Provider and model are budget keys; absent means any. */
export interface KeyUsageQuery {
  keyId: string;
  /** The budget whose aliases apply. */
  budgetId: string;
  /** First UTC day counted, or null for every day. */
  sinceDay: string | null;
  provider?: string;
  model?: string;
}

/**
 * One key's buckets counted under another identity by one budget, since a migration re-pointed
 * that budget. Provider and model are budget keys. `from` selects the buckets (absent means any);
 * `to` replaces the fields it names, which `from` names too with a different value.
 */
export interface KeyUsageAlias {
  keyId: string;
  budgetId: string;
  from: { provider?: string; model?: string };
  to: { provider?: string; model?: string };
}

export type BudgetImportState = "pending" | "complete" | "incomplete";

/** A file at the store's path that is not this store. It is never modified. */
export class ApiKeyBudgetStoreForeignError extends Error {
  constructor() {
    super("api-key budget storage path holds a foreign database");
    this.name = "ApiKeyBudgetStoreForeignError";
  }
}

const BUCKET_COLUMNS = `
  key_id            TEXT NOT NULL,
  day               TEXT NOT NULL,
  provider          TEXT NOT NULL,
  model             TEXT NOT NULL,
  requests          INTEGER NOT NULL DEFAULT 0,
  tokens            INTEGER NOT NULL DEFAULT 0,
  cost_micro_usd    INTEGER NOT NULL DEFAULT 0,
  unpriced_requests INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (key_id, day, provider, model)`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS usage_days (${BUCKET_COLUMNS}) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS import_days (${BUCKET_COLUMNS}) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS usage_aliases (
  key_id        TEXT NOT NULL,
  budget_id     TEXT NOT NULL,
  from_provider TEXT,
  from_model    TEXT,
  to_provider   TEXT,
  to_model      TEXT
);
CREATE INDEX IF NOT EXISTS usage_aliases_key ON usage_aliases (key_id, budget_id);
`;

type BucketTable = "usage_days" | "import_days";

/**
 * The recursive step of an `identities(provider, model, at_provider, at_model)` table: every
 * identity (`at_`) a recorded provider and model also counts as, through one more alias of key
 * ?1 and budget ?5. A NULL `from` field matches any value and a NULL `to` field keeps it, so
 * aliases chain: a provider renamed and then a model renamed on the new provider reach the identity
 * both name. `UNION` drops identities already reached, which also ends a cycle.
 */
const ALIAS_STEP = `
  SELECT i.provider, i.model, COALESCE(a.to_provider, i.at_provider), COALESCE(a.to_model, i.at_model)
  FROM identities i JOIN usage_aliases a ON a.key_id = ?1 AND a.budget_id = ?5
    AND (a.from_provider IS NULL OR a.from_provider = i.at_provider)
    AND (a.from_model IS NULL OR a.from_model = i.at_model)`;

/**
 * Register the store and the WAL sidecars that persist beside it, as the usage filter index does.
 * Creation registers names up front, but an existing file skips that: one left by a crash between
 * the private create and the first open was never recorded, and its kept sidecars would survive
 * uninstall. Called once the file classified as this store and was written in WAL mode, so every
 * sidecar present is its own.
 */
function registerKeptSidecars(configDir: string, path: string): void {
  recordOwnedConfigPath(configDir, path);
  for (const suffix of ["-wal", "-shm"] as const) {
    if (existsSync(path + suffix)) recordOwnedConfigPath(configDir, path + suffix);
  }
}

export class ApiKeyBudgetStore {
  private constructor(private readonly db: Database, readonly path: string) {}

  /**
   * Open the store at `path`. Without `create`, a missing file answers null so a process can ask
   * whether budgets were ever enabled without creating anything.
   */
  static open(configDir: string, path: string, options: { create: boolean }): ApiKeyBudgetStore | null {
    const existed = existsSync(path);
    if (!existed && !options.create) return null;
    assertNotRealHomeUnderTest(configDir);
    preparePrivateSqliteDatabase(path);
    const db = new Database(path, { create: true });
    try {
      db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all()
        .map(row => row.name);
      if (tables.length > 0 && !tables.includes("usage_days")) throw new ApiKeyBudgetStoreForeignError();
      // Keep the WAL sidecars across closes, as the usage index does: a journal created and removed
      // per request would churn the config directory, which on Windows re-runs its ACL hardening.
      db.fileControl(sqliteConstants.SQLITE_FCNTL_PERSIST_WAL, 1);
      db.exec(`PRAGMA journal_size_limit = ${RETAINED_WAL_LIMIT_BYTES}`);
      if (!existed) {
        // Register only names this store is about to create; an existing sidecar may belong to
        // something else and is never adopted.
        recordOwnedConfigPath(configDir, path);
        for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
          if (!existsSync(path + suffix)) recordOwnedConfigPath(configDir, path + suffix);
        }
        if (process.platform !== "win32") {
          try { chmodSync(path, 0o600); } catch { /* platform may ignore chmod */ }
        }
        hardenSecretPath(path, { required: false });
      }
      db.exec("PRAGMA journal_mode = WAL");
      // Aliases recorded before they named their budget (never released) cannot say which budget
      // they carry, so their table is recreated.
      const aliasColumns = db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('usage_aliases')").all();
      if (aliasColumns.length > 0 && !aliasColumns.some(column => column.name === "budget_id")) {
        db.exec("DROP TABLE usage_aliases");
      }
      db.exec(SCHEMA);
      db.query("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', ?)").run(SCHEMA_VERSION);
      registerKeptSidecars(configDir, path);
      return new ApiKeyBudgetStore(db, path);
    } catch (error) {
      try { db.close(); } catch { /* already closed */ }
      throw error;
    }
  }

  getMeta(key: string): string | undefined {
    return this.db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key)?.value;
  }

  setMeta(values: Record<string, string>): void {
    const statement = this.db.query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
    this.db.transaction(() => {
      for (const [key, value] of Object.entries(values)) statement.run(key, value);
    })();
  }

  /** Add increments to the live buckets, or to the staging table an import merges at the end. */
  add(increments: readonly KeyUsageIncrement[], table: BucketTable = "usage_days"): void {
    if (increments.length === 0) return;
    assertPrivateSqliteSidecars(this.path);
    const statement = this.db.query(`
      INSERT INTO ${table} (key_id, day, provider, model, requests, tokens, cost_micro_usd, unpriced_requests)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(key_id, day, provider, model) DO UPDATE SET
        requests = requests + excluded.requests,
        tokens = tokens + excluded.tokens,
        cost_micro_usd = cost_micro_usd + excluded.cost_micro_usd,
        unpriced_requests = unpriced_requests + excluded.unpriced_requests`);
    this.db.transaction(() => {
      for (const increment of increments) {
        statement.run(increment.keyId, increment.day, increment.provider, increment.model, increment.requests,
          increment.tokens, increment.costMicroUsd, increment.unpricedRequests);
      }
    })();
  }

  /**
   * Consumption a budget counts: every bucket whose recorded identity, or an identity the budget's
   * aliases map it to, the budget covers. A bucket counts once however many of its identities
   * match. Model matching mirrors `budgetCoversDestination`.
   */
  totals(query: KeyUsageQuery): KeyUsageTotals {
    const row = this.db.query<{ requests: number; tokens: number; cost: number; unpriced: number },
      [string, string, string | null, string | null, string]>(`
      WITH RECURSIVE identities(provider, model, at_provider, at_model) AS (
        SELECT DISTINCT provider, model, provider, model FROM usage_days WHERE key_id = ?1 AND day >= ?2
        UNION ${ALIAS_STEP}
      )
      SELECT COALESCE(SUM(requests), 0) AS requests, COALESCE(SUM(tokens), 0) AS tokens,
             COALESCE(SUM(cost_micro_usd), 0) AS cost, COALESCE(SUM(unpriced_requests), 0) AS unpriced
      FROM usage_days u
      WHERE u.key_id = ?1 AND u.day >= ?2 AND EXISTS (
        SELECT 1 FROM identities i
        WHERE i.provider = u.provider AND i.model = u.model
          AND (?3 IS NULL OR i.at_provider = ?3)
          AND (?4 IS NULL OR i.at_model = ?4 OR i.at_provider || '/' || i.at_model = ?4))`)
      .get(query.keyId, query.sinceDay ?? "", query.provider ?? null, query.model ?? null, query.budgetId);
    return {
      requests: row?.requests ?? 0,
      tokens: row?.tokens ?? 0,
      costMicroUsd: row?.cost ?? 0,
      unpricedRequests: row?.unpriced ?? 0,
    };
  }

  /**
   * Every identity a bucket of this key recorded under `provider` and `model` counts as for one
   * budget, its own first, as `totals` resolves them.
   */
  identities(keyId: string, budgetId: string, provider: string, model: string): Array<{ provider: string; model: string }> {
    return this.db.query<{ provider: string; model: string }, [string, string, string, null, string]>(`
      WITH RECURSIVE identities(provider, model, at_provider, at_model) AS (
        SELECT ?2, ?3, ?2, ?3
        UNION ${ALIAS_STEP}
      )
      SELECT at_provider AS provider, at_model AS model FROM identities`)
      .all(keyId, provider, model, null, budgetId);
  }

  /**
   * Record aliases in one transaction. Buckets are never rewritten: a budget left on the old
   * identity keeps counting them, and history an import commits later is aliased the same way.
   * An alias already recorded is not added again.
   */
  addAliases(aliases: readonly KeyUsageAlias[]): void {
    if (aliases.length === 0) return;
    assertPrivateSqliteSidecars(this.path);
    const statement = this.db.query(`
      INSERT INTO usage_aliases (key_id, budget_id, from_provider, from_model, to_provider, to_model)
      SELECT ?1, ?6, ?2, ?3, ?4, ?5
      WHERE NOT EXISTS (
        SELECT 1 FROM usage_aliases WHERE key_id = ?1 AND budget_id = ?6 AND from_provider IS ?2
          AND from_model IS ?3 AND to_provider IS ?4 AND to_model IS ?5)`);
    this.db.transaction(() => {
      for (const alias of aliases) {
        statement.run(alias.keyId, alias.from.provider ?? null, alias.from.model ?? null,
          alias.to.provider ?? null, alias.to.model ?? null, alias.budgetId);
      }
    })();
  }

  /** Forget a staged import, so an interrupted one can start over without double counting. */
  clearImport(): void {
    this.db.exec("DELETE FROM import_days");
  }

  /** Fold the staged import into the live buckets and mark it complete, in one transaction. */
  commitImport(): void {
    assertPrivateSqliteSidecars(this.path);
    this.db.transaction(() => {
      this.db.exec(`
        INSERT INTO usage_days (key_id, day, provider, model, requests, tokens, cost_micro_usd, unpriced_requests)
        SELECT key_id, day, provider, model, requests, tokens, cost_micro_usd, unpriced_requests FROM import_days WHERE true
        ON CONFLICT(key_id, day, provider, model) DO UPDATE SET
          requests = requests + excluded.requests,
          tokens = tokens + excluded.tokens,
          cost_micro_usd = cost_micro_usd + excluded.cost_micro_usd,
          unpriced_requests = unpriced_requests + excluded.unpriced_requests`);
      this.db.exec("DELETE FROM import_days");
      this.db.query("INSERT INTO meta (key, value) VALUES ('import_state', 'complete') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    })();
  }

  close(): void {
    try { this.db.close(); } catch { /* already closed */ }
  }
}

