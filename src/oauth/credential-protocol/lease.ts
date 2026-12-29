/**
 * The exclusive right to spend one refresh token (OCP1, credential-lease/<grant>.sqlite).
 *
 * The holder keeps an exclusive SQLite transaction open. The system drops it when the process dies and
 * keeps it while the machine sleeps, so nobody has to guess from a clock whether the holder is alive.
 * Rollback-journal mode is required: in WAL mode a reader would not be excluded.
 */
import { Database } from "bun:sqlite";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { getConfigDir } from "../../config";
import { preparePrivateSqliteDatabase } from "../../lib/private-sqlite-path";
import { isCredentialGrant } from "./grant";
import { preparePrivateDirectory } from "./private-directory";

/** One limit for the lease and the locks of older versions together. */
export const CREDENTIAL_LEASE_WAIT_MS = 60_000;
const POLL_MIN_MS = 25;
const POLL_MAX_MS = 100;
const DIRECTORY = "credential-lease";

/** Another process is renewing this token. The login itself is fine. */
export class CredentialLeaseBusyError extends Error {
  readonly code = "CREDENTIAL_LEASE_BUSY";
  readonly retryable = true;
  constructor(message = "another process is still renewing this login, try again") {
    super(message);
    this.name = "CredentialLeaseBusyError";
  }
}

export interface CredentialLease {
  readonly grant: string;
  release(): void;
}

export interface CredentialLeaseOptions {
  waitMs?: number;
  signal?: AbortSignal;
  home?: string;
}

export function credentialLeasePath(grant: string, home = getConfigDir()): string {
  if (!isCredentialGrant(grant)) throw new TypeError("invalid credential grant");
  return join(home, DIRECTORY, grant + ".sqlite");
}

const isBusy = (error: unknown): boolean =>
  String((error as { code?: unknown } | null)?.code ?? "").startsWith("SQLITE_BUSY");

/**
 * Open leases of this process. An unreferenced Database is closed by the garbage collector, and that
 * drops its lock without an error. Only release() or the end of the process may end a lease.
 */
const held = new Set<Database>();

/** Undefined when somebody has it, this process included. */
export function tryCredentialLease(grant: string, home = getConfigDir()): CredentialLease | undefined {
  preparePrivateDirectory(home, DIRECTORY);
  const path = credentialLeasePath(grant, home);
  preparePrivateSqliteDatabase(path);
  if (process.platform !== "win32") chmodSync(path, 0o600);
  const database = new Database(path, { create: true });
  try {
    // First, so that a contender never blocks the event loop inside SQLite.
    database.exec("PRAGMA busy_timeout=0");
    const mode = database.query<{ journal_mode: string }, []>("PRAGMA journal_mode=DELETE").get()?.journal_mode;
    if (mode?.toLowerCase() !== "delete") throw new Error("the credential lease is not in rollback-journal mode");
    database.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    database.close();
    if (isBusy(error)) return undefined;
    throw error;
  }
  held.add(database);
  return {
    grant,
    release() {
      if (!held.delete(database)) return;
      try { database.exec("ROLLBACK"); } catch { /* closing the database releases the lock */ }
      database.close();
    },
  };
}

function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = (): void => { clearTimeout(timer); reject(signal!.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/** The signal ends the wait only. A lease that was granted is released by its owner alone. */
export async function acquireCredentialLease(grant: string, options: CredentialLeaseOptions = {}): Promise<CredentialLease> {
  const home = options.home ?? getConfigDir();
  const deadline = performance.now() + (options.waitMs ?? CREDENTIAL_LEASE_WAIT_MS);
  for (;;) {
    options.signal?.throwIfAborted();
    const lease = tryCredentialLease(grant, home);
    if (lease) return lease;
    const left = deadline - performance.now();
    if (left <= 0) throw new CredentialLeaseBusyError();
    await pause(Math.min(left, POLL_MIN_MS + Math.random() * (POLL_MAX_MS - POLL_MIN_MS)), options.signal);
  }
}
