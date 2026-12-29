/**
 * Refresh tokens that must never be sent again (credential-retired.sqlite).
 *
 * A record goes away once its result is stored, but a copy of the old token can return later: from a
 * vendor CLI file, a login in another process or a restored auth.json. This list outlives the record.
 * It holds hashes only, and for a rotation the hash of the token that followed. Nothing prunes it,
 * because no provider states a lifetime after which a spent token is safe to send.
 */
import { Database } from "bun:sqlite";
import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { getConfigDir } from "../../config";
import { recordOwnedConfigPath } from "../../lib/config-ownership";
import { flushDirectoryToDisk } from "../../lib/durable-sync";
import { preparePrivateSqliteDatabase } from "../../lib/private-sqlite-path";
import { isCredentialGrant } from "./grant";
import { preparePrivateHome } from "./private-directory";

export const CREDENTIAL_RETIRED_FILENAME = "credential-retired.sqlite";
const FORMAT = 1;
const BUSY_WAIT_MS = 2_000;

/** The list could not be read or written. A refresh stops here, because the answer is not known. */
export class CredentialRetiredListError extends Error {
  readonly code = "CREDENTIAL_RETIRED_LIST";
  readonly retryable = true;
  constructor(options?: ErrorOptions) {
    super("the list of used refresh tokens (" + CREDENTIAL_RETIRED_FILENAME + ") cannot be used, run 'ocx doctor'", options);
    this.name = "CredentialRetiredListError";
  }
}

export function credentialRetiredListPath(home = getConfigDir()): string {
  return join(home, CREDENTIAL_RETIRED_FILENAME);
}

function withList<T>(home: string, work: (database: Database) => T): T {
  let database: Database | undefined;
  try {
    preparePrivateHome(home);
    const path = credentialRetiredListPath(home);
    const created = !existsSync(path);
    preparePrivateSqliteDatabase(path);
    if (process.platform !== "win32") chmodSync(path, 0o600);
    database = new Database(path, { create: true });
    // EXTRA also syncs the directory after a commit, so a retired token stays retired after a power loss.
    database.exec("PRAGMA busy_timeout=" + BUSY_WAIT_MS + "; PRAGMA journal_mode=DELETE; PRAGMA synchronous=EXTRA; PRAGMA fullfsync=ON");
    const format = database.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
    if (format > FORMAT) throw new Error("written by a newer version");
    if (format < FORMAT) {
      database.exec("CREATE TABLE IF NOT EXISTS retired (hash TEXT PRIMARY KEY, successor TEXT, at INTEGER NOT NULL) WITHOUT ROWID;"
        + " PRAGMA user_version=" + FORMAT);
    }
    if (created) {
      flushDirectoryToDisk(home);
      recordOwnedConfigPath(home, path);
    }
    return work(database);
  } catch (cause) {
    throw new CredentialRetiredListError({ cause });
  } finally {
    database?.close();
  }
}

/** Throws when an existing list cannot be used. For diagnostics: it creates, hardens and migrates nothing. */
export function checkCredentialRetiredList(home = getConfigDir()): void {
  if (!existsSync(credentialRetiredListPath(home))) return;
  let database: Database | undefined;
  try {
    database = new Database(credentialRetiredListPath(home), { readwrite: true, create: false });
    database.exec("PRAGMA busy_timeout=" + BUSY_WAIT_MS);
    const format = database.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
    if (format > FORMAT) throw new Error("written by a newer version");
    // Format 0 is a list whose creation was interrupted. The next refresh completes it.
    if (format === FORMAT) lookUp(database, "");
  } catch (cause) { throw new CredentialRetiredListError({ cause }); } finally { database?.close(); }
}

/** Returns once the entry is on disk. A successor that is already known is kept. */
export function retireCredentialGrant(grant: string, successor: string | null, home = getConfigDir()): void {
  if (!isCredentialGrant(grant) || (successor !== null && !isCredentialGrant(successor))) throw new TypeError("invalid credential grant");
  withList(home, database => {
    database.query("INSERT INTO retired (hash, successor, at) VALUES (?1, ?2, ?3)"
      + " ON CONFLICT(hash) DO UPDATE SET successor = COALESCE(successor, excluded.successor)").run(grant, successor, Date.now());
  });
}

function lookUp(database: Database, grant: string): { successor: string | null } | null {
  return database.query<{ successor: string | null }, [string]>("SELECT successor FROM retired WHERE hash = ?1").get(grant);
}

export function isCredentialGrantRetired(grant: string, home = getConfigDir()): boolean {
  if (!existsSync(credentialRetiredListPath(home))) return false;
  return withList(home, database => lookUp(database, grant) !== null);
}

/** The grant that replaced this one and is not retired itself, or null when none is known. */
export function credentialGrantSuccessor(grant: string, home = getConfigDir()): string | null {
  if (!existsSync(credentialRetiredListPath(home))) return null;
  return withList(home, database => {
    const seen = new Set<string>();
    let current = grant;
    for (let entry = lookUp(database, current); entry; entry = lookUp(database, current)) {
      seen.add(current);
      if (entry.successor === null || seen.has(entry.successor)) return null;
      current = entry.successor;
    }
    return seen.size === 0 ? null : current;
  });
}
