/**
 * The writer-epoch fence: the newest `writerEpoch` that may write to a home, kept in
 * `config-mutation.sqlite`.
 *
 * The lease keeps its own epoch in `home-lease.sqlite`, which nobody but the holder can read while the
 * lease is held. A process that slept through a takeover therefore needs a copy it can still read.
 * Every config write already runs in a write transaction on this database, so there the check and the
 * commit are one atomic step. Releases without the lease ignore the extra table.
 */
import { constants as sqliteConstants, Database } from "bun:sqlite";
import { closeSync, existsSync, lstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { initializeConfigGeneration } from "../codex/generation";
import { isWriterEpoch, nextWriterEpoch } from "./home-lease-descriptor";

export const FENCE_DATABASE_FILENAME = "config-mutation.sqlite";
const FENCE_READ_WAIT_MS = 1_000;
/** A file changed this recently may change again without a visible difference in its timestamps. */
const SETTLED_MS = 1_000;

export function isSqliteBusy(error: unknown): boolean {
  const code = error !== null && typeof error === "object" && "code" in error ? String(error.code) : "";
  const message = error instanceof Error ? error.message : "";
  return /^SQLITE_(?:BUSY|LOCKED)/.test(code) || /database (?:is|table is) locked/i.test(message);
}

/** 0 when no lease holder has published an epoch here yet. */
export function readFenceInTransaction(database: Database): number {
  if (!database.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'home_writer_epoch'").get()) return 0;
  const row = database.query("SELECT value FROM home_writer_epoch WHERE singleton = 1").get() as { value: unknown } | null;
  return isWriterEpoch(row?.value) ? row.value : 0;
}

/** Raise the fence to `epoch`. It never moves down. */
export function raiseFenceInTransaction(database: Database, epoch: number): void {
  database.exec("CREATE TABLE IF NOT EXISTS home_writer_epoch (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), value INTEGER NOT NULL)");
  database.query("INSERT INTO home_writer_epoch (singleton, value) VALUES (1, ?) ON CONFLICT (singleton) DO UPDATE SET value = max(value, excluded.value)").run(epoch);
}

/**
 * Identity of the fence database's current contents, so an unchanged file need not be read again.
 * Null while it changed too recently to tell two changes apart, and while a WAL can hold a commit this
 * file does not show. Take it before reading the fence.
 */
export function fenceSignature(home: string): string | null {
  try {
    const path = join(home, FENCE_DATABASE_FILENAME);
    if (existsSync(`${path}-wal`)) return null;
    const stat = lstatSync(path, { bigint: true });
    const changed = stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs;
    if (Date.now() - Number(changed / 1_000_000n) < SETTLED_MS) return null;
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : null;
  }
}

/** Only a legacy file SQLite identifies as not a database can stand in for an absent fence. */
export type FenceReading = number | "busy" | "unavailable" | null;

/**
 * Read the fence and keep a read lock on it until `release`. No higher epoch can be published meanwhile, so a
 * write published in between is ordered before the takeover. Hold it for one rename, not for a whole write:
 * config commits wait for it.
 *
 * With `checkWaitMs` it takes the one config transaction instead, waiting that long. That also keeps every check
 * out, because a check holds that transaction while it runs. Nothing is written, so nothing is synced.
 */
export function holdFence(home: string, checkWaitMs?: number): { fence: FenceReading; database?: Database; release(): void } {
  const path = join(home, FENCE_DATABASE_FILENAME);
  let database: Database | undefined;
  const release = (): void => {
    try { database?.close(); } catch { /* closing ends the read transaction */ }
    database = undefined;
  };
  try {
    // Not `readonly`: Apple's SQLite then refuses this process a write lock on the same file as an I/O error
    // (SQLITE_IOERR_LOCK), which reads as a filesystem without locks instead of a busy database.
    database = new Database(path, { readwrite: true, create: false });
    database.exec(`PRAGMA busy_timeout = ${checkWaitMs ?? FENCE_READ_WAIT_MS}; BEGIN${checkWaitMs === undefined ? "" : " IMMEDIATE"}`);
    return { fence: readFenceInTransaction(database), database, release };
  } catch (error) {
    release();
    const legacy = (error as { code?: unknown })?.code === "SQLITE_NOTADB";
    return { fence: isSqliteBusy(error) ? "busy" : legacy ? null : "unavailable", release };
  }
}

export function readFence(home: string): FenceReading {
  const held = holdFence(home);
  held.release();
  return held.fence;
}

/**
 * Query a database on a filesystem that refuses locks. `immutable` reads the file without asking for one.
 * Null when it is missing or cannot be read.
 */
export function readWithoutLock<T>(path: string, read: (database: Database) => T): T | null {
  let database: Database | undefined;
  try {
    database = new Database(`${pathToFileURL(path).href}?immutable=1`, sqliteConstants.SQLITE_OPEN_READONLY | sqliteConstants.SQLITE_OPEN_URI);
    return read(database);
  } catch {
    return null;
  } finally {
    try { database?.close(); } catch { /* nothing was written */ }
  }
}

/**
 * The highest epoch published here, for a start that cannot lock; 0 when none can be read. A crash in the
 * middle of a commit can show the epoch that was being published. That is safe, because it is only higher.
 */
export function readFenceWithoutLock(home: string): number {
  const fence = readFence(home);
  return typeof fence === "number" ? fence : readWithoutLock(join(home, FENCE_DATABASE_FILENAME), readFenceInTransaction) ?? 0;
}

/** Create the database private and with the tables a first config write would have given it. */
function createFenceDatabase(path: string): void {
  try { closeSync(openSync(path, "wx", 0o600)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

/**
 * Whether a config transaction is open, for a check that publishes no epoch. Any other failure to look is
 * left to the check's own transaction on the same file, which refuses with it.
 */
export function configTransactionOpen(home: string, waitMs: number): boolean {
  const path = join(home, FENCE_DATABASE_FILENAME);
  if (!existsSync(path)) return false;
  let database: Database | undefined;
  try {
    database = new Database(path, { readwrite: true, create: false });
    database.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(waitMs))}; BEGIN IMMEDIATE; ROLLBACK`);
    return false;
  } catch (error) {
    return isSqliteBusy(error);
  } finally {
    try { database?.close(); } catch { /* closing ends any open transaction */ }
  }
}

/**
 * Choose the next epoch above both `leaseEpoch` and the fence, and publish it before anyone uses it.
 *
 * Taking the write lock also proves that no config transaction of an earlier writer is still open, so
 * `busy` means "not yet". A home without the database gets one: otherwise a lost lock file would leave no
 * trace of this epoch, and the next owner would use it again.
 *
 * Any other failure throws. An epoch below a fence that did not move would make the new owner refuse its
 * own writes while it keeps everyone else out. The exception is a file so damaged that no fence can be read
 * from it: it refuses every config write by itself, and starting beside it is what earlier releases do.
 */
export function claimNextEpoch(home: string, leaseEpoch: number, waitMs: number): number | "busy" {
  const path = join(home, FENCE_DATABASE_FILENAME);
  let database: Database | undefined;
  try {
    if (!existsSync(path)) createFenceDatabase(path);
    database = new Database(path, { readwrite: true, create: false });
    database.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(waitMs))}`);
    // A write-ahead log, which only another tool turns on, would let this commit pass a held read lock. Leaving
    // that mode needs the file to itself, so it is refused as busy while anyone holds one.
    const mode = database.query("PRAGMA journal_mode = DELETE").get() as { journal_mode: string } | null;
    if (mode?.journal_mode === "wal") return "busy";
    database.exec("BEGIN IMMEDIATE");
    initializeConfigGeneration(database);
    const next = nextWriterEpoch(leaseEpoch, readFenceInTransaction(database));
    raiseFenceInTransaction(database, next);
    database.exec("COMMIT");
    return next;
  } catch (error) {
    if (isSqliteBusy(error)) return "busy";
    const code = String((error as { code?: unknown }).code);
    if (code === "SQLITE_NOTADB" && readFence(home) === null) return nextWriterEpoch(leaseEpoch);
    throw error;
  } finally {
    try { database?.close(); } catch { /* closing ends any open transaction */ }
  }
}
