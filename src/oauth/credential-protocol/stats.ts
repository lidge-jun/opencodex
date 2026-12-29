/**
 * How often a provider answered a refresh with a 5xx, and how often a new login followed
 * (credential-refresh-stats.sqlite). A token is never sent again after a 5xx, which can cost a login that
 * was still good. These numbers show for which provider that rule could be relaxed.
 *
 * One row for each token. It holds a hash and the provider name. Losing the file changes no refresh, so a
 * failure here is ignored.
 */
import { Database } from "bun:sqlite";
import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { getConfigDir } from "../../config";
import { recordOwnedConfigPath } from "../../lib/config-ownership";
import { preparePrivateSqliteDatabase } from "../../lib/private-sqlite-path";

export const CREDENTIAL_STATS_FILENAME = "credential-refresh-stats.sqlite";
/** Rows older than this no longer say anything about the provider. */
const KEEP_MS = 180 * 24 * 60 * 60 * 1_000;

export interface CredentialServerErrorCount {
  provider: string;
  /** Refreshes that ended with a 5xx. */
  serverErrors: number;
  /** Of these, the ones after which the user signed in again. */
  newLogins: number;
}

function update(home: string, work: (database: Database) => void): void {
  let database: Database | undefined;
  try {
    const path = join(home, CREDENTIAL_STATS_FILENAME);
    const created = !existsSync(path);
    preparePrivateSqliteDatabase(path);
    if (process.platform !== "win32") chmodSync(path, 0o600);
    database = new Database(path, { create: true });
    database.exec("PRAGMA busy_timeout=200; CREATE TABLE IF NOT EXISTS server_error"
      + " (hash TEXT PRIMARY KEY, provider TEXT NOT NULL, at INTEGER NOT NULL, new_login INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID");
    if (created) recordOwnedConfigPath(home, path);
    work(database);
  } catch { /* only a statistic */ } finally { database?.close(); }
}

export function countRefreshServerError(grant: string, provider: string, home = getConfigDir()): void {
  update(home, database => {
    database.query("DELETE FROM server_error WHERE at < ?1").run(Date.now() - KEEP_MS);
    database.query("INSERT OR IGNORE INTO server_error (hash, provider, at) VALUES (?1, ?2, ?3)").run(grant, provider, Date.now());
  });
}

/** The login that held this token was replaced by a new one. */
export function countLoginAfterServerError(grant: string, home = getConfigDir()): void {
  if (!existsSync(join(home, CREDENTIAL_STATS_FILENAME))) return;
  update(home, database => { database.query("UPDATE server_error SET new_login = 1 WHERE hash = ?1").run(grant); });
}

export function readRefreshServerErrors(home = getConfigDir()): CredentialServerErrorCount[] {
  const path = join(home, CREDENTIAL_STATS_FILENAME);
  if (!existsSync(path)) return [];
  let database: Database | undefined;
  try {
    database = new Database(path, { readwrite: true, create: false });
    database.exec("PRAGMA busy_timeout=200");
    return database.query<CredentialServerErrorCount, [number]>("SELECT provider, COUNT(*) AS serverErrors, SUM(new_login) AS newLogins"
      + " FROM server_error WHERE at >= ?1 GROUP BY provider ORDER BY provider").all(Date.now() - KEEP_MS);
  } catch { return []; } finally { database?.close(); }
}
