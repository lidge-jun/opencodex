import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { chmodIfDrifted, getConfigDir } from "./paths";
import { hardenSecretDir, windowsSecretAclApplies } from "../lib/windows-secret-acl";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import { assertNotRealHomeUnderTest } from "../lib/test-home-guard";
import { assertWriterEpoch, configTransactionWaitMs, HomeLeaseError, withHomeCheckAuthority, withHomeWriteAuthority } from "../runtime/home-lease";
import {
  bumpConfigGenerationAtPath,
  bumpCurrentConfigGeneration,
  initializeConfigGeneration,
  observeConfigGenerationAtPath,
  readConfigGenerationAtPath,
  readConfigGenerationInTransaction,
  type ConfigGenerationObservation,
} from "../codex/generation";
import type {
  BumpConfigGeneration,
  ConfigGeneration,
  ReadConfigGeneration,
  WithExpectedConfigGenerationSync,
} from "../codex/convergence-types";

const CONFIG_MUTATION_DB_FILENAME = "config-mutation.sqlite";
const CONFIG_MUTATION_DB_SIDECARS = ["-journal", "-wal", "-shm"] as const;
/**
 * How long COMMIT may wait for readers that already hold a SHARED lock. Acquisition in a server stays at
 * busy_timeout=0 so a competing writer still fails at once. Once this connection holds RESERVED, no
 * other writer can enter, and the PENDING lock COMMIT takes stops new readers, so this bounds a
 * wait for in-flight reads only (an observer, or a loser's BEGIN IMMEDIATE probing the file).
 * Without it a transient read made COMMIT fail with SQLITE_BUSY after fn() had already applied its
 * effects, and a won claim was reported as lost.
 */
const CONFIG_MUTATION_COMMIT_WAIT_MS = 2_000;
let warnedConfigMutationDirectoryAcl = false;

export class ConfigMutationLockError extends Error {
  readonly code = "CONFIG_MUTATION_LOCK_UNAVAILABLE";

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ConfigMutationLockError";
  }
}

function configMutationDatabasePath(dir: string = getConfigDir()): string {
  // First statement on purpose: a rejected mutation must leave nothing behind, not a
  // freshly created/chmod'd directory or database. See src/lib/test-home-guard.ts.
  assertNotRealHomeUnderTest(dir);
  const windowsAcl = windowsSecretAclApplies();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } else if (!windowsAcl) {
    try { chmodIfDrifted(dir, 0o700); } catch { /* best-effort on existing dir */ }
  }
  // Windows chmod does not set a DACL and can invalidate its freshness memo.
  if (windowsAcl) {
    try {
      // Distinct timeout memo from management-token directory harden: a required
      // management-dir timeout must not poison config mutation on the same home
      // (windows-latest server-management-auth cases).
      hardenSecretDir(dir, { required: true, timeoutMemoKey: `${dir}::config-mutation` });
    } catch (error) {
      if (!warnedConfigMutationDirectoryAcl) {
        warnedConfigMutationDirectoryAcl = true;
        const diagnostics = error instanceof Error ? error.message : "ACL hardening failed";
        console.warn(
          `[opencodex] Config mutation coordination directory ACL hardening did not complete; continuing without it. ${diagnostics}`,
        );
      }
    }
  }
  const path = join(dir, CONFIG_MUTATION_DB_FILENAME);
  recordOwnedConfigPath(dir, path);
  for (const suffix of CONFIG_MUTATION_DB_SIDECARS) {
    recordOwnedConfigPath(dir, `${path}${suffix}`);
  }
  return path;
}

/** Raised when an independent config-mutation transaction is requested recursively. */
export class NestedConfigMutationError extends Error {
  constructor() {
    super("prepareConfigMutationDatabasePathForWrite must not run inside withConfigMutationLockSync");
    this.name = "NestedConfigMutationError";
  }
}

/**
 * Prepare the shared config-mutation database path for an independent top-level
 * SQLite transaction. Callers must not invoke this while holding
 * {@link withConfigMutationLockSync}; a second `BEGIN IMMEDIATE` deliberately
 * fails busy instead of joining an uncommitted transaction.
 *
 * @throws {NestedConfigMutationError} If a config mutation lock is already held.
 */
export function prepareConfigMutationDatabasePathForWrite(): string {
  if (configMutationLockDepth > 0) {
    throw new NestedConfigMutationError();
  }
  assertWriterEpoch();
  return configMutationDatabasePath();
}

let configMutationLockDepth = 0;
let configMutationDatabase: Database | null = null;
/** The open transaction belongs to a check, which commits nothing. */
let configMutationIsCheck = false;

/**
 * Serialize synchronous config and Codex credential-generation commits across processes with an
 * OS-backed SQLite write transaction. `busy_timeout=0` in a server is deliberate: runtime request paths must
 * fail immediately under contention rather than freeze the Bun event loop. Process exit releases
 * SQLite locks without stale-owner deletion or lease recovery races.
 *
 * Reentrancy is limited to the current synchronous call stack; never return a Promise from `fn`.
 *
 * The transaction runs under the home's write authority (src/runtime/home-lease.ts): a server's own
 * lease, or for a CLI command the lease taken here or the running server's. Its writer epoch is checked
 * before `fn` and again before COMMIT.
 */
export function withConfigMutationLockSync<T>(fn: () => T, dir?: string): T {
  if (configMutationLockDepth > 0) {
    if (configMutationIsCheck) throw new Error("withConfigMutationLockSync must not run inside withConfigMutationCheckSync");
    configMutationLockDepth += 1;
    try {
      return fn();
    } finally {
      configMutationLockDepth -= 1;
    }
  }
  const path = configMutationDatabasePath(dir);
  const home = dir ?? getConfigDir();
  return underHomeAuthority(() => withHomeWriteAuthority(home, () => runConfigMutation(path, home, fn)));
}

/**
 * Run `check` while no other process can commit a config mutation, without committing one itself.
 *
 * It excludes the same config mutations as {@link withConfigMutationLockSync}. Use it when `check` changes no
 * authoritative state: an offline CLI command then locks the home without claiming a new writer epoch,
 * which would sync three commits to disk each time. A mutation started under it is refused. `loadConfig()` is
 * allowed, and can still save its backup of a damaged config, which never takes the lease. What the check
 * found can change as soon as it returns. Inside an open mutation it joins that transaction.
 */
export function withConfigMutationCheckSync<T>(check: () => T, dir?: string): T {
  if (configMutationLockDepth > 0) {
    configMutationLockDepth += 1;
    try { return check(); } finally { configMutationLockDepth -= 1; }
  }
  const path = configMutationDatabasePath(dir);
  const home = dir ?? getConfigDir();
  return underHomeAuthority(() => withHomeCheckAuthority(home, ownsEpoch => runConfigCheck(path, home, check, ownsEpoch)));
}

function underHomeAuthority<T>(run: () => T): T {
  try {
    return run();
  } catch (cause) {
    if (cause instanceof HomeLeaseError) throw new ConfigMutationLockError(cause.message, { cause });
    throw cause;
  }
}

/** Open the database with its write transaction begun. `prepare` runs inside it. */
function beginConfigTransaction(path: string, home: string, prepare?: (database: Database) => void): Database {
  let database: Database | undefined;
  let transactionOpen = false;
  try {
    database = new Database(path, { create: true });
    if (!windowsSecretAclApplies()) {
      try { chmodSync(path, 0o600); } catch { /* platform may ignore chmod */ }
    }
    database.exec(`PRAGMA busy_timeout = ${configTransactionWaitMs(home)}; BEGIN IMMEDIATE`);
    transactionOpen = true;
    prepare?.(database);
    return database;
  } catch (cause) {
    if (transactionOpen) {
      try { database?.exec("ROLLBACK"); } catch { /* close below still releases the OS lock */ }
    }
    try { database?.close(); } catch { /* acquisition already failed */ }
    const code = cause && typeof cause === "object" && "code" in cause
      ? String((cause as { code?: unknown }).code)
      : "";
    throw new ConfigMutationLockError(
      code === "SQLITE_BUSY" ? "Config mutation already in progress" : "Could not acquire config mutation transaction",
      { cause },
    );
  }
}

function runConfigCheck<T>(path: string, home: string, check: () => T, ownsEpoch: boolean): T {
  const database = beginConfigTransaction(path, home, opened => { opened.exec("PRAGMA query_only = ON"); });
  configMutationLockDepth = 1;
  configMutationDatabase = database;
  configMutationIsCheck = true;
  try {
    // The open transaction keeps a takeover from publishing its epoch, so one look is enough.
    if (ownsEpoch) assertWriterEpoch(home);
    return check();
  } finally {
    configMutationLockDepth = 0;
    configMutationDatabase = null;
    configMutationIsCheck = false;
    try { database.exec("ROLLBACK"); } catch { /* close below still releases the OS lock */ }
    try { database.close(); } catch { /* the OS lock is released with the handle */ }
  }
}

function runConfigMutation<T>(path: string, home: string, fn: () => T): T {
  const database = beginConfigTransaction(path, home, opened => {
    opened.exec(`PRAGMA busy_timeout = ${CONFIG_MUTATION_COMMIT_WAIT_MS}`);
    initializeConfigGeneration(opened);
  });
  let transactionOpen = true;

  configMutationLockDepth = 1;
  configMutationDatabase = database;
  try {
    assertWriterEpoch(home, database);
    const value = fn();
    assertWriterEpoch(home, database);
    database.exec("COMMIT");
    transactionOpen = false;
    return value;
  } catch (error) {
    if (transactionOpen) {
      try { database.exec("ROLLBACK"); } catch { /* close below still releases the OS lock */ }
      transactionOpen = false;
    }
    throw error;
  } finally {
    configMutationLockDepth = 0;
    configMutationDatabase = null;
    try { database.close(); } catch { /* the OS lock is released with the handle */ }
  }
}

export function bumpGenerationForCooperatingConfigWrite(): void {
  if (!configMutationDatabase) {
    throw new Error("A cooperating config write requires the config mutation transaction.");
  }
  bumpCurrentConfigGeneration(configMutationDatabase);
}

/** A nested lock can return before SQLite commits. It cannot grant permission to dispatch. */
export function withIdleQuotaStartLock<T>(reserve: () => T): T | undefined {
  if (configMutationLockDepth > 0) return;
  return withConfigMutationLockSync(reserve);
}

/**
 * A pre-upgrade server can retain the next reset when it saves an unrelated
 * preference but drop a newer config section it never loaded. Preserve a
 * second veto on an early start inside the existing config transaction.
 * This never marks a request as successful or authorizes one.
 */
export function idleQuotaStartReserved(
  historyIdentity: string, window: "weekly" | "fiveHour", now: number,
): boolean {
  const db = configMutationDatabase;
  if (!db || !historyIdentity) return true;
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='codex_idle_quota_claims'").get()) return false;
  return !!db.query(`SELECT 1 FROM codex_idle_quota_claims
    WHERE scope = ? AND window_kind = ? AND expires_at > ?`).get(historyIdentity, window, now);
}

/** A missing JSON hold can only be recovered from this exact unexpired reservation. */
export function matchesIdleQuotaStart(
  historyIdentity: string, window: "weekly" | "fiveHour", until: number, now: number,
): boolean {
  return until > now && !!configMutationDatabase?.query(`SELECT 1 FROM codex_idle_quota_claims
    WHERE scope = ? AND window_kind = ? AND expires_at = ?`).get(historyIdentity, window, until);
}

/** Called once for the winning reservation, never during speculative config rebases. */
export function recordIdleQuotaStart(
  historyIdentity: string, window: "weekly" | "fiveHour", until: number, now: number,
): void {
  const db = configMutationDatabase;
  if (!db || !historyIdentity || !Number.isSafeInteger(until) || until <= now) {
    throw new Error("Idle quota reservation requires a valid config transaction and deadline");
  }
  db.exec(`CREATE TABLE IF NOT EXISTS codex_idle_quota_claims (
    scope TEXT NOT NULL, window_kind TEXT NOT NULL, expires_at INTEGER NOT NULL,
    PRIMARY KEY (scope, window_kind)
  ) WITHOUT ROWID`);
  db.query("DELETE FROM codex_idle_quota_claims WHERE expires_at <= ?").run(now);
  const result = db.query("INSERT INTO codex_idle_quota_claims (scope, window_kind, expires_at) VALUES (?, ?, ?)")
    .run(historyIdentity, window, until);
  if (result.changes !== 1) throw new Error("Idle quota reservation was not inserted");
}

export const readConfigGeneration: ReadConfigGeneration = () => {
  try {
    return readConfigGenerationAtPath(configMutationDatabasePath());
  } catch {
    return { kind: "unavailable", reason: "database" };
  }
};

export function observeConfigGeneration(): ConfigGenerationObservation {
  return observeConfigGenerationAtPath(join(getConfigDir(), CONFIG_MUTATION_DB_FILENAME));
}

/**
 * Read the generation from the transaction that is open RIGHT NOW.
 *
 * The observer cannot do this job. On the very first acquisition the
 * `BEGIN IMMEDIATE` that creates the table has not committed yet, so a separate
 * read-only connection cannot read a generation from it — measured, not
 * assumed. A caller that compared a pre-lock observation against an observer
 * re-read would therefore refuse every first write as stale.
 *
 * Throwing when no transaction is open is deliberate. Being called outside the
 * lock is broken plumbing, and returning a typed "unavailable" would let that
 * bug arrive disguised as an environmental failure — retried forever, on a
 * machine where nothing is wrong.
 */
export function readConfigGenerationInCurrentMutationTransaction(): ConfigGeneration {
  if (configMutationLockDepth < 1 || !configMutationDatabase) {
    throw new Error(
      "readConfigGenerationInCurrentMutationTransaction requires an open config mutation transaction.",
    );
  }
  return readConfigGenerationInTransaction(configMutationDatabase);
}

export const bumpConfigGeneration: BumpConfigGeneration = expected => {
  try {
    return bumpConfigGenerationAtPath(configMutationDatabasePath(), expected);
  } catch {
    return { kind: "unavailable", reason: "database" };
  }
};

export function configGenerationFailureReason(error: unknown): "busy" | "database" {
  const cause = error instanceof ConfigMutationLockError ? error.cause : error;
  if (cause instanceof HomeLeaseError) return cause.code === "HOME_LEASE_BUSY" ? "busy" : "database";
  const code = cause && typeof cause === "object" && "code" in cause
    ? String((cause as { code?: unknown }).code)
    : "";
  const message = cause instanceof Error ? cause.message : "";
  return code === "SQLITE_BUSY"
    || code === "SQLITE_LOCKED"
    || /database (?:is|table is) locked/i.test(message)
    ? "busy"
    : "database";
}

export const withExpectedConfigGenerationSync: WithExpectedConfigGenerationSync = (
  expected,
  commit,
) => {
  let callbackThrew = false;
  let callbackError: unknown;
  try {
    return withConfigMutationLockSync(() => {
      const database = configMutationDatabase;
      if (!database) throw new Error("Config mutation transaction database is unavailable.");
      const current = readConfigGenerationInTransaction(database);
      if (current.value !== expected.value) return { kind: "conflict", current };
      try {
        return { kind: "matched", generation: current, value: commit() };
      } catch (error) {
        callbackThrew = true;
        callbackError = error;
        throw error;
      }
    });
  } catch (error) {
    if (callbackThrew && error === callbackError) throw error;
    return { kind: "unavailable", reason: configGenerationFailureReason(error) };
  }
};
