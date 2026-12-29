/**
 * Read the version of a SQLite store before the store opens it for writing.
 *
 * A writable open is already a change: it can create sidecars, replay a WAL and checkpoint it on
 * close. These reads leave the database and its WAL byte for byte as they are. They go through
 * SQLite even for the version in the file header, because closing a plain descriptor on POSIX drops
 * every lock this process holds on the file, including one of an open write transaction.
 */
import { constants as sqliteConstants, Database } from "bun:sqlite";
import { closeSync, openSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";

const READ_ONLY_URI = sqliteConstants.SQLITE_OPEN_READONLY | sqliteConstants.SQLITE_OPEN_URI;
const BUSY_TIMEOUT_MS = 250;

function fileSize(path: string): number | undefined {
  return statSync(path, { throwIfNoEntry: false })?.size;
}

/**
 * The address of a database file. SQLite accepts no host in it, so a Windows network path follows an
 * empty one. It is built from the path, because a URL drops the host "localhost".
 */
export function sqliteFileUri(path: string, windows = process.platform === "win32"): string {
  if (!windows || !/^[\\/]{2}[^\\/?.]/.test(path)) return pathToFileURL(path).href;
  return "file:////" + path.slice(2).split(/[\\/]/).map(encodeURIComponent).join("/");
}

function readWith<T>(path: string, mode: string, read: (database: Database) => T): T {
  const database = new Database(sqliteFileUri(path) + "?" + mode, READ_ONLY_URI);
  try {
    database.exec("PRAGMA busy_timeout = " + BUSY_TIMEOUT_MS);
    return read(database);
  } finally { database.close(); }
}

/**
 * Query an existing database read-only. A WAL that holds data has to be read, since the newest
 * version may exist only there. Without WAL data the main file is complete.
 */
export function readSqliteWithoutWriting<T>(path: string, read: (database: Database) => T): T {
  const wal = fileSize(path + "-wal");
  // readonly_shm keeps the WAL index as it is too, and needs one to exist. A WAL left without its
  // index makes SQLite create a new index beside it; the database and the WAL still stay the same.
  if (wal !== undefined && fileSize(path + "-shm") !== undefined) return readWith(path, "readonly_shm=1", read);
  if (wal) return readWith(path, "mode=ro", read);
  try { return readWith(path, "immutable=1", read); }
  catch (error) {
    // An immutable read takes no lock, so it can see another process's commit half written.
    if (!String((error as { code?: unknown } | null)?.code).startsWith("SQLITE_CORRUPT")) throw error;
    return readWith(path, "mode=ro", read);
  }
}

/** A reader opens the database, its WAL and the WAL index. One more leaves room for another thread. */
const RESERVED_DESCRIPTORS = process.platform === "win32" ? 0 : 4;
const reserved: number[] = [];
let reserving = true;

/**
 * For a worker that only reads. Descriptors belong to the process, so what a worker sets aside would stay open
 * after its thread ended.
 */
export function reserveNoReaderDescriptors(): void { reserving = false; }

/**
 * Set file descriptors aside for `closeWithoutCheckpoint`, which may have to open a reader when the
 * process has none left. Called before a store opens its database for writing.
 */
export function reserveReaderDescriptors(): void {
  if (!reserving) return;
  try { while (reserved.length < RESERVED_DESCRIPTORS) reserved.push(openSync("/dev/null", "r")); }
  catch { /* none to spare now; the next store that opens tries again */ }
}

/** The user_version of the database at a path, or undefined when no database is there yet. */
export function readSqliteUserVersion(path: string): number | undefined {
  reserveReaderDescriptors();
  if (!fileSize(path)) return undefined;
  return readSqliteWithoutWriting(path, database =>
    database.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version);
}

/** Connections no reader could protect yet. The reference also keeps garbage collection from closing them. */
const leftOpen = new Map<Database, string>();
let retriesAtExit = false;

/**
 * Close a writable connection to a database that a newer build has upgraded. The last connection to
 * close checkpoints the WAL into the database. A read-only one that outlives this one prevents that.
 * When none can be opened, even with the reserved file descriptors, the connection stays open until
 * the next call or the exit of the process, where Bun would close it unprotected. The caller may not
 * close the connection itself.
 */
export function closeWithoutCheckpoint(database: Database, path: string): void {
  leftOpen.set(database, path);
  closeLeftOpen();
  if (leftOpen.size === 0 || retriesAtExit) return;
  retriesAtExit = true;
  process.once("exit", closeLeftOpen);
}

function closeLeftOpen(): void {
  for (const [connection, file] of leftOpen) {
    let closed = closeBehindReader(connection, file);
    if (!closed && reserved.length > 0) {
      for (const descriptor of reserved.splice(0)) closeSync(descriptor);
      closed = closeBehindReader(connection, file);
      reserveReaderDescriptors();
    }
    if (closed) leftOpen.delete(connection);
  }
}

/** Whether the connection could be closed while a reader held the database. */
function closeBehindReader(connection: Database, path: string): boolean {
  try {
    // SQLite leaves the WAL of a database alone that is no longer at its path.
    if (fileSize(path) === undefined) connection.close();
    else readSqliteWithoutWriting(path, reader => {
      reader.query("SELECT name FROM sqlite_master LIMIT 1").get();
      connection.close();
    });
    return true;
  } catch { return false; }
}
