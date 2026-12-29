/**
 * Durable per-key consumption buckets for API-key budgets (`api-key-budgets.sqlite`).
 *
 * `usage.jsonl` can be compacted and every index derived from it is rebuildable, so a budget
 * computed from them could fall back to zero. This file is the budget's own ledger: one row per
 * key, UTC day, provider and model, incremented as requests finalize. A bucket keeps the provider
 * and model it was recorded under; a budget's aliases say what else it counts as for that budget
 * once a migration re-pointed it. An imported bucket whose provider is ambiguous is kept apart from
 * the observed one under the same name. See structure/api-key-policies.md.
 */
import { constants as sqliteConstants, Database } from "bun:sqlite";
import { chmodSync, existsSync } from "node:fs";
import { recordOwnedConfigPath } from "../../lib/config-ownership";
import { assertPrivateSqliteEntryOrMissing, assertPrivateSqliteSidecars, preparePrivateSqliteDatabase, SQLITE_SIDECAR_SUFFIXES } from "../../lib/private-sqlite-path";
import { assertNotRealHomeUnderTest } from "../../lib/test-home-guard";
import { hardenSecretPath } from "../../lib/windows-secret-acl";
import { assertStoreFormatSupported, StateStoreForwardFormatError } from "../../state/format-guard";
import { closeWithoutCheckpoint, readSqliteWithoutWriting, reserveReaderDescriptors } from "../../state/sqlite-version-probe";

export const API_KEY_BUDGETS_DB_FILENAME = "api-key-budgets.sqlite";
const SCHEMA_VERSION = "1";
const BUSY_TIMEOUT_MS = 250;
const RETAINED_WAL_LIMIT_BYTES = 1024 * 1024;

export interface KeyUsageTotals {
  requests: number;
  tokens: number;
  costMicroUsd: number;
  unpricedRequests: number;
}

/**
 * Consumption recorded under one provider and model. Both are budget keys. `ambiguous` marks history
 * whose logged provider may be a Codex account namespace or a provider of that name.
 */
export interface KeyUsageBucket extends KeyUsageTotals {
  provider: string;
  model: string;
  ambiguous: boolean;
}

/** One request's contribution to one bucket. */
export interface KeyUsageIncrement extends Omit<KeyUsageBucket, "ambiguous"> {
  keyId: string;
  day: string;
  ambiguous?: true;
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
  ambiguous         INTEGER NOT NULL DEFAULT 0,
  requests          INTEGER NOT NULL DEFAULT 0,
  tokens            INTEGER NOT NULL DEFAULT 0,
  cost_micro_usd    INTEGER NOT NULL DEFAULT 0,
  unpriced_requests INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (key_id, day, provider, model, ambiguous)`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS usage_days (${BUCKET_COLUMNS}) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS import_days (${BUCKET_COLUMNS}) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS held_written (request_id TEXT PRIMARY KEY, written_at INTEGER NOT NULL) WITHOUT ROWID;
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

/** How long the ids of written held requests are kept, so a held request replayed late is still skipped. */
const HELD_WRITTEN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** One request's consumption, held after a failed write until it can be written once. */
export interface HeldRequestUsage {
  requestId: string;
  increments: readonly KeyUsageIncrement[];
}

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

/** Throws when a newer build wrote the store. A database without a recorded version passes. */
function assertSchemaSupported(db: Database): void {
  const columns = db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('meta')").all().map(column => column.name);
  if (!columns.includes("key") || !columns.includes("value")) return;
  const recorded = db.query<{ value: unknown }, []>("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value;
  if (recorded !== undefined && recorded !== null) assertStoreFormatSupported("api-key-budgets", Number(recorded));
}

/** Throws when another program made the database. One without any table passes. */
function assertOwnTables(db: Database): void {
  const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all()
    .map(row => row.name);
  if (tables.length > 0 && !tables.includes("usage_days")) throw new ApiKeyBudgetStoreForeignError();
}

/** Whether open() would take the file at a path, which stays untouched. A missing file passes. */
export function assertApiKeyBudgetFileSupported(path: string): void {
  // open() takes no link, no second name of a file and no file of another user.
  assertPrivateSqliteSidecars(path);
  if (!assertPrivateSqliteEntryOrMissing(path)) return;
  reserveReaderDescriptors();
  readSqliteWithoutWriting(path, db => {
    assertSchemaSupported(db);
    assertOwnTables(db);
  });
}

/**
 * Stores this process has open. Bun closes every database when the process exits, and a close can
 * checkpoint the WAL of a newer build, so what is still open by then gets its guarded close first.
 */
const openStores = new Set<ApiKeyBudgetStore>();
let closesAtExit = false;

export class ApiKeyBudgetStore {
  private constructor(private readonly db: Database, readonly path: string) {
    openStores.add(this);
    if (closesAtExit) return;
    closesAtExit = true;
    process.once("exit", () => { for (const store of openStores) store.close(); });
  }

  /**
   * Open the store at `path`. Without `create`, a missing file answers null so a process can ask
   * whether budgets were ever enabled without creating anything. A store in a newer format throws
   * `StateStoreForwardFormatError` before anything opens it for writing.
   */
  static open(configDir: string, path: string, options: { create: boolean }): ApiKeyBudgetStore | null {
    const existed = existsSync(path);
    if (!existed && !options.create) return null;
    assertNotRealHomeUnderTest(configDir);
    preparePrivateSqliteDatabase(path);
    reserveReaderDescriptors();
    if (existed) readSqliteWithoutWriting(path, assertSchemaSupported);
    const db = new Database(path, { create: true });
    try {
      db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      // Again on this connection: a newer build may have written the store since the read above.
      assertSchemaSupported(db);
      assertOwnTables(db);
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
      // The version is checked once more in the transaction that prepares the tables: a newer build
      // may have upgraded them since, and the rebuilds below drop tables without a known column.
      db.transaction(() => {
        assertSchemaSupported(db);
        // Aliases recorded before they named their budget (never released) cannot say which budget
        // they carry, so their table is recreated.
        const aliasColumns = db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('usage_aliases')").all();
        if (aliasColumns.length > 0 && !aliasColumns.some(column => column.name === "budget_id")) {
          db.exec("DROP TABLE usage_aliases");
        }
        // Buckets recorded before an imported one could be ambiguous (never released) are rebuilt:
        // forgetting the import makes the next open import the whole ledger again.
        const bucketColumns = db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('usage_days')").all();
        if (bucketColumns.length > 0 && !bucketColumns.some(column => column.name === "ambiguous")) {
          db.exec(`DROP TABLE usage_days; DROP TABLE IF EXISTS import_days;
            DELETE FROM meta WHERE key IN ('import_state', 'import_offset', 'import_identity', 'import_skip')`);
        }
        db.exec(SCHEMA);
        db.query("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', ?)").run(SCHEMA_VERSION);
        db.query("DELETE FROM held_written WHERE written_at < ?").run(Date.now() - HELD_WRITTEN_RETENTION_MS);
      }).immediate();
      // A store created here registered its names above; only a file a crash left needs this.
      if (existed) registerKeptSidecars(configDir, path);
      return new ApiKeyBudgetStore(db, path);
    } catch (error) {
      if (error instanceof StateStoreForwardFormatError) closeWithoutCheckpoint(db, path);
      else try { db.close(); } catch { /* already closed */ }
      throw error;
    }
  }

  /**
   * Every read and write checks the version in its own transaction: a newer build can upgrade the
   * store in place while this connection is open.
   */
  private read<T>(run: () => T): T {
    return this.db.transaction(() => { assertSchemaSupported(this.db); return run(); })();
  }

  private write<T>(run: () => T): T {
    return this.db.transaction(() => { assertSchemaSupported(this.db); return run(); }).immediate();
  }

  getMeta(key: string): string | undefined {
    return this.read(() => this.db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key)?.value);
  }

  setMeta(values: Record<string, string>): void {
    const statement = this.db.query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
    this.write(() => {
      for (const [key, value] of Object.entries(values)) statement.run(key, value);
    });
  }

  /**
   * Add increments to the live buckets, or to the staging table an import merges at the end.
   * `heldRequestIds` names the held requests these increments belong to, recorded as written in the
   * same transaction (`addHeldOnce`).
   */
  add(increments: readonly KeyUsageIncrement[], table: BucketTable = "usage_days", heldRequestIds: readonly string[] = []): void {
    if (increments.length === 0 && heldRequestIds.length === 0) return;
    assertPrivateSqliteSidecars(this.path);
    const statement = this.db.query(`
      INSERT INTO ${table} (key_id, day, provider, model, ambiguous, requests, tokens, cost_micro_usd, unpriced_requests)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(key_id, day, provider, model, ambiguous) DO UPDATE SET
        requests = requests + excluded.requests,
        tokens = tokens + excluded.tokens,
        cost_micro_usd = cost_micro_usd + excluded.cost_micro_usd,
        unpriced_requests = unpriced_requests + excluded.unpriced_requests`);
    const written = this.db.query("INSERT OR IGNORE INTO held_written (request_id, written_at) VALUES (?, ?)");
    this.write(() => {
      for (const increment of increments) {
        statement.run(increment.keyId, increment.day, increment.provider, increment.model, increment.ambiguous ? 1 : 0,
          increment.requests, increment.tokens, increment.costMicroUsd, increment.unpricedRequests);
      }
      for (const requestId of heldRequestIds) written.run(requestId, Date.now());
    });
  }

  /**
   * Write held requests in one transaction, each once: a request this store already recorded as
   * written is skipped. A write retried after a crash, or replayed from `usage.jsonl` after a
   * restart, therefore counts nothing twice.
   */
  addHeldOnce(requests: readonly HeldRequestUsage[]): void {
    if (requests.length === 0) return;
    const written = this.db.query<{ one: number }, [string]>("SELECT 1 AS one FROM held_written WHERE request_id = ?");
    this.write(() => {
      const pending = requests.filter(request => written.get(request.requestId) === null);
      this.add(pending.flatMap(request => request.increments), "usage_days", pending.map(request => request.requestId));
    });
  }

  /**
   * A key's consumption since `sinceDay` (null for every day), summed per recorded provider and
   * model, ambiguous history apart. Every budget of the key over the same period reads it, and the
   * runtime decides which of these a budget counts.
   */
  buckets(keyId: string, sinceDay: string | null): KeyUsageBucket[] {
    return this.read(() => this.db.query<Omit<KeyUsageBucket, "ambiguous"> & { ambiguous: number }, [string, string]>(`
      SELECT provider, model, ambiguous, SUM(requests) AS requests, SUM(tokens) AS tokens,
             SUM(cost_micro_usd) AS costMicroUsd, SUM(unpriced_requests) AS unpricedRequests
      FROM usage_days WHERE key_id = ? AND day >= ?
      GROUP BY provider, model, ambiguous`)
      .all(keyId, sinceDay ?? ""))
      .map(bucket => ({ ...bucket, ambiguous: bucket.ambiguous === 1 }));
  }

  /** Every alias recorded for a key's budgets. */
  aliases(keyId: string): KeyUsageAlias[] {
    const rows = this.read(() => this.db.query<{
      budgetId: string; fromProvider: string | null; fromModel: string | null; toProvider: string | null; toModel: string | null;
    }, [string]>(`
      SELECT budget_id AS budgetId, from_provider AS fromProvider, from_model AS fromModel,
             to_provider AS toProvider, to_model AS toModel
      FROM usage_aliases WHERE key_id = ?`).all(keyId));
    return rows.map(row => ({
      keyId,
      budgetId: row.budgetId,
      from: {
        ...(row.fromProvider !== null ? { provider: row.fromProvider } : {}),
        ...(row.fromModel !== null ? { model: row.fromModel } : {}),
      },
      to: {
        ...(row.toProvider !== null ? { provider: row.toProvider } : {}),
        ...(row.toModel !== null ? { model: row.toModel } : {}),
      },
    }));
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
    this.write(() => {
      for (const alias of aliases) {
        statement.run(alias.keyId, alias.from.provider ?? null, alias.from.model ?? null,
          alias.to.provider ?? null, alias.to.model ?? null, alias.budgetId);
      }
    });
  }

  /** Forget a staged import, so an interrupted one can start over without double counting. */
  clearImport(): void {
    this.write(() => { this.db.exec("DELETE FROM import_days"); });
  }

  /**
   * Fold the staged import into the live buckets and record how it ended, in one transaction.
   * `incomplete` keeps what was read of a history that lost rows.
   */
  commitImport(state: "complete" | "incomplete" = "complete"): void {
    assertPrivateSqliteSidecars(this.path);
    this.write(() => {
      this.db.exec(`
        INSERT INTO usage_days (key_id, day, provider, model, ambiguous, requests, tokens, cost_micro_usd, unpriced_requests)
        SELECT key_id, day, provider, model, ambiguous, requests, tokens, cost_micro_usd, unpriced_requests FROM import_days WHERE true
        ON CONFLICT(key_id, day, provider, model, ambiguous) DO UPDATE SET
          requests = requests + excluded.requests,
          tokens = tokens + excluded.tokens,
          cost_micro_usd = cost_micro_usd + excluded.cost_micro_usd,
          unpriced_requests = unpriced_requests + excluded.unpriced_requests`);
      this.db.exec("DELETE FROM import_days");
      this.db.query("INSERT INTO meta (key, value) VALUES ('import_state', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(state);
    });
  }

  close(): void {
    if (!openStores.delete(this)) return;
    try { assertSchemaSupported(this.db); }
    // A version that cannot be read may be a newer one as well.
    catch { return closeWithoutCheckpoint(this.db, this.path); }
    try { this.db.close(); } catch { /* already closed */ }
  }
}

