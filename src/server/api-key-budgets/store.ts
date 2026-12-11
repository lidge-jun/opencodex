/**
 * Durable per-key consumption buckets for API-key budgets (`api-key-budgets.sqlite`).
 *
 * `usage.jsonl` can be compacted and every index derived from it is rebuildable, so a budget
 * computed from them could fall back to zero. This file is the budget's own ledger: one row per
 * key, UTC day, provider and model, incremented as requests finalize. See
 * structure/api-key-policies.md.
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
  /** First UTC day counted, or null for every day. */
  sinceDay: string | null;
  provider?: string;
  model?: string;
}

/**
 * One key's buckets re-keyed after a migration re-pointed its budgets. Provider and model are
 * budget keys. `from` selects the buckets (absent means any); `to` replaces the fields it names,
 * which `from` names too with a different value.
 */
export interface KeyUsageMove {
  keyId: string;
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
`;

type BucketTable = "usage_days" | "import_days";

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

  /** Consumption a budget counts. Model matching mirrors `budgetCoversDestination`. */
  totals(query: KeyUsageQuery): KeyUsageTotals {
    const row = this.db.query<{ requests: number; tokens: number; cost: number; unpriced: number },
      [string, string, string | null, string | null]>(`
      SELECT COALESCE(SUM(requests), 0) AS requests, COALESCE(SUM(tokens), 0) AS tokens,
             COALESCE(SUM(cost_micro_usd), 0) AS cost, COALESCE(SUM(unpriced_requests), 0) AS unpriced
      FROM usage_days
      WHERE key_id = ?1 AND day >= ?2
        AND (?3 IS NULL OR provider = ?3)
        AND (?4 IS NULL OR model = ?4 OR provider || '/' || model = ?4)`)
      .get(query.keyId, query.sinceDay ?? "", query.provider ?? null, query.model ?? null);
    return {
      requests: row?.requests ?? 0,
      tokens: row?.tokens ?? 0,
      costMicroUsd: row?.cost ?? 0,
      unpricedRequests: row?.unpriced ?? 0,
    };
  }

  /**
   * Re-key buckets, merging each into a bucket already under its new provider and model, in one
   * transaction. While the history import is pending, the moves are also recorded, because the
   * history it stages still carries the old provider and model: `commitImport` re-keys it with them.
   */
  move(moves: readonly KeyUsageMove[]): void {
    if (moves.length === 0) return;
    assertPrivateSqliteSidecars(this.path);
    this.db.transaction(() => {
      this.rekey("usage_days", moves);
      if (this.getMeta("import_state") !== "pending") return;
      const recorded = JSON.parse(this.getMeta("import_moves") ?? "[]") as KeyUsageMove[];
      this.setMeta({ import_moves: JSON.stringify([...recorded, ...moves]) });
    })();
  }

  /**
   * Apply moves to one table, inside the caller's transaction. A moved bucket never matches its own
   * `from`, so the delete leaves the merged rows.
   */
  private rekey(table: BucketTable, moves: readonly KeyUsageMove[]): void {
    const matching = "key_id = ?1 AND (?2 IS NULL OR provider = ?2) AND (?3 IS NULL OR model = ?3)";
    const copy = this.db.query(`
      INSERT INTO ${table} (key_id, day, provider, model, requests, tokens, cost_micro_usd, unpriced_requests)
      SELECT key_id, day, COALESCE(?4, provider), COALESCE(?5, model), requests, tokens, cost_micro_usd, unpriced_requests
      FROM ${table} WHERE ${matching}
      ON CONFLICT(key_id, day, provider, model) DO UPDATE SET
        requests = requests + excluded.requests,
        tokens = tokens + excluded.tokens,
        cost_micro_usd = cost_micro_usd + excluded.cost_micro_usd,
        unpriced_requests = unpriced_requests + excluded.unpriced_requests`);
    const remove = this.db.query(`DELETE FROM ${table} WHERE ${matching}`);
    for (const move of moves) {
      const selected = [move.keyId, move.from.provider ?? null, move.from.model ?? null] as const;
      copy.run(...selected, move.to.provider ?? null, move.to.model ?? null);
      remove.run(...selected);
    }
  }

  /** Forget a staged import, so an interrupted one can start over without double counting. */
  clearImport(): void {
    this.db.exec("DELETE FROM import_days");
  }

  /**
   * Re-key the staged import by the moves recorded while it was pending, fold it into the live
   * buckets and mark it complete, in one transaction.
   */
  commitImport(): void {
    assertPrivateSqliteSidecars(this.path);
    this.db.transaction(() => {
      this.rekey("import_days", JSON.parse(this.getMeta("import_moves") ?? "[]") as KeyUsageMove[]);
      this.db.exec(`
        INSERT INTO usage_days (key_id, day, provider, model, requests, tokens, cost_micro_usd, unpriced_requests)
        SELECT key_id, day, provider, model, requests, tokens, cost_micro_usd, unpriced_requests FROM import_days WHERE true
        ON CONFLICT(key_id, day, provider, model) DO UPDATE SET
          requests = requests + excluded.requests,
          tokens = tokens + excluded.tokens,
          cost_micro_usd = cost_micro_usd + excluded.cost_micro_usd,
          unpriced_requests = unpriced_requests + excluded.unpriced_requests`);
      this.db.exec("DELETE FROM import_days");
      this.db.exec("DELETE FROM meta WHERE key = 'import_moves'");
      this.db.query("INSERT INTO meta (key, value) VALUES ('import_state', 'complete') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    })();
  }

  close(): void {
    try { this.db.close(); } catch { /* already closed */ }
  }
}

