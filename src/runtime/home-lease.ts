/**
 * One writer per OPENCODEX_HOME (U-20a).
 *
 * `home-lease.sqlite` is the lock: the holder keeps an exclusive transaction open until it exits, and
 * the OS drops it with the process. A server holds it for its lifetime and then takes
 * `spend-ledger-owner.sqlite`, the only lock releases up to 2.100.38 know, so either version refuses the
 * other. An offline CLI command holds it for each write transaction.
 *
 * Each takeover raises `writerEpoch`. Authoritative writes check it right before they commit, so a
 * process that slept through a takeover cannot write when it wakes.
 */
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { chmodIfDrifted, getConfigDir } from "../config/paths";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import { assertPrivateSqliteEntryOrMissing, assertPrivateSqliteSidecars, preparePrivateSqliteDatabase, SQLITE_SIDECAR_SUFFIXES } from "../lib/private-sqlite-path";
import { assertNotRealHomeUnderTest } from "../lib/test-home-guard";
import { isHomeId, readManifestHomeId } from "../state/home-id";
import {
  currentHolder, describeHolder, descriptorSignature, HOME_LEASE_DESCRIPTOR_FILENAME, HOME_LEASE_DESCRIPTOR_TEMP_FILENAME,
  HOME_LOCK_UNSUPPORTED, isWriterEpoch, nextWriterEpoch, observeHolder, parseHolder, readHomeLeaseDescriptor, removeHomeLeaseDescriptor,
  sameHolder, writeHomeLeaseDescriptor, type HomeLeaseDescriptor, type HomeLeaseHolder, type HomeLeaseRole,
} from "./home-lease-descriptor";
import {
  claimNextEpoch, configTransactionOpen, FENCE_DATABASE_FILENAME, fenceSignature, holdFence, isSqliteBusy, raiseFenceInTransaction, readFence,
  readFenceInTransaction, readFenceWithoutLock, readWithoutLock,
  type FenceReading,
} from "./writer-epoch";

export const HOME_LEASE_FILENAME = "home-lease.sqlite";
/** How long a start waits for a CLI command, and a CLI command for another one. */
export const HOME_LEASE_WAIT_MS = 5_000;
const POLL_MS = 25;

export type HomeLeaseErrorCode =
  | "HOME_LEASE_BUSY"
  | "HOME_LEASE_HOLDER_RUNNING"
  | "HOME_LEASE_UNAVAILABLE"
  | "HOME_LEASE_STALE_EPOCH";

export class HomeLeaseError extends Error {
  constructor(readonly code: HomeLeaseErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "HomeLeaseError";
  }
}

/** The token writer must distinguish this refusal from a busy fence, which can clear. */
export class WriterFenceUnavailableError extends HomeLeaseError {
  constructor(options?: ErrorOptions) {
    super("HOME_LEASE_UNAVAILABLE", "The writer epoch could not be read. The write was refused.", options);
  }
}

/** An active SQLite writer can temporarily exclude a reader. Preserve the public refusal code. */
export class WriterFenceBusyError extends HomeLeaseError {
  constructor() {
    super("HOME_LEASE_UNAVAILABLE", "The writer epoch of this OpenCodex home could not be checked, so this write was refused. Retry.");
  }
}

export interface HomeLease {
  readonly writerEpoch: number;
  /** The filesystem cannot lock: this home has no exclusion, and another engine must not take it over. */
  readonly lockUnsupported: boolean;
  release(): void;
}

/** `key` compares homes; `directory` is the real path every file operation uses. */
interface Home {
  readonly key: string;
  readonly directory: string;
}

interface ActiveLease {
  readonly home: Home;
  readonly homeId: string;
  readonly holder: HomeLeaseHolder;
  readonly writerEpoch: number;
  /** Null when the filesystem cannot lock. */
  readonly database: Database | null;
  references: number;
  /** The last descriptor and fence contents shown to be compatible with this lease. */
  acceptedEvidence: string | null;
  lost: boolean;
}

/** Permission for one write: this process's own lease, or a running server's that the write joins. */
interface WriteAuthority {
  readonly home: Home;
  readonly writerEpoch: number;
  readonly lease: ActiveLease | null;
  /** The last config transaction this process opened for a write beside a server, which may have ended. */
  transaction?: Database;
}

const activeLeases = new Map<string, ActiveLease>();
const joinedWrites: WriteAuthority[] = [];
/** Homes this process has locked for a check. No epoch was claimed there, so no write that needs one may run. */
const checkedHomes: Home[] = [];
let cliWritesTakeLease = false;
let warnedUnsupported = false;

/** Called once by the CLI entry point: from here on this process's home writes need write authority. */
export function enableCliHomeLease(): void {
  cliWritesTakeLease = true;
}

/** Test seam: undo {@link enableCliHomeLease}. */
export function setCliHomeLeaseForTests(enabled: boolean): void {
  cliWritesTakeLease = enabled;
}

/** SQLite's answers when the filesystem refuses the lock call itself, wrapped or not. A held lock is SQLITE_BUSY. */
export function isLockUnsupported(error: unknown): boolean {
  for (let current = error; current !== null && typeof current === "object"; current = (current as { cause?: unknown }).cause) {
    if ("code" in current && /^SQLITE_IOERR_(?:LOCK|RDLOCK|UNLOCK|CHECKRESERVEDLOCK)$/.test(String(current.code))) return true;
  }
  return false;
}

/**
 * Record `paths` for `ocx uninstall`. The manifest has an SQLite lock of its own, so a filesystem that
 * cannot lock cannot record them either. That must not stop a server which starts there with a warning.
 */
export function recordLockPaths(directory: string, paths: readonly string[]): void {
  try { for (const path of paths) recordOwnedConfigPath(directory, path); }
  catch (error) { if (!isLockUnsupported(error)) throw error; }
}

function homeAt(configDir: string): Home {
  let directory = resolve(configDir);
  try { directory = realpathSync.native(directory); } catch { /* acquisition creates it */ }
  return { key: process.platform === "win32" ? directory.toLowerCase() : directory, directory };
}

function prepareLeaseFiles(configDir: string): { home: Home; path: string } {
  const requested = resolve(configDir);
  // First statement before any change: tests must never lock the real user home.
  assertNotRealHomeUnderTest(requested);
  mkdirSync(requested, { recursive: true, mode: 0o700 });
  const directory = realpathSync.native(requested);
  if (process.platform !== "win32") chmodIfDrifted(directory, 0o700);
  const path = join(directory, HOME_LEASE_FILENAME);
  // Recorded while a new home is still empty, or it could not be claimed for uninstall any more.
  recordLockPaths(directory, [
    ...[path, join(directory, FENCE_DATABASE_FILENAME)].flatMap(file => [file, ...SQLITE_SIDECAR_SUFFIXES.map(suffix => file + suffix)]),
    join(directory, HOME_LEASE_DESCRIPTOR_FILENAME), join(directory, HOME_LEASE_DESCRIPTOR_TEMP_FILENAME),
  ]);
  // These files hold no secret. On Windows they inherit the home directory's own ACL.
  preparePrivateSqliteDatabase(path);
  if (process.platform !== "win32" && (lstatSync(path).mode & 0o777) !== 0o600) chmodSync(path, 0o600);
  return { home: homeAt(directory), path };
}

type LockAttempt = { kind: "locked"; database: Database } | { kind: "busy" } | { kind: "unsupported" };

/**
 * Either role keeps every other claimant out. An owner also refuses readers, see {@link lockAdmitsReaders}. A
 * check admits them, so it stays out of EXCLUSIVE locking mode. It leaves the journal mode for the next owner.
 */
function tryLock(path: string, role: "owner" | "check" = "owner"): LockAttempt {
  let database: Database | undefined;
  try {
    assertPrivateSqliteEntryOrMissing(path);
    assertPrivateSqliteSidecars(path);
    database = new Database(path, { create: true });
    if (role === "check") {
      database.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
      return { kind: "locked", database };
    }
    // EXCLUSIVE locking mode keeps the OS lock across the commit that records the new epoch.
    database.exec("PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE");
    database.query("PRAGMA journal_mode = DELETE").get();
    database.exec("BEGIN EXCLUSIVE");
    return { kind: "locked", database };
  } catch (cause) {
    try { database?.close(); } catch { /* keep the acquisition failure */ }
    if (isSqliteBusy(cause)) return { kind: "busy" };
    if (isLockUnsupported(cause)) return { kind: "unsupported" };
    throw unavailable(cause);
  }
}

/**
 * False when an owner's exclusive transaction refuses to let the lock file be read, or the filesystem cannot
 * lock. Otherwise a check holds the lock, nobody does any more, or the read failed and proves no owner.
 */
function lockAdmitsReaders(home: Home): boolean {
  let database: Database | undefined;
  try {
    // Not `readonly`, for the reason given in holdFence().
    database = new Database(join(home.directory, HOME_LEASE_FILENAME), { readwrite: true, create: false });
    database.exec("PRAGMA busy_timeout = 0");
    database.query("SELECT 1 FROM sqlite_master").get();
    return true;
  } catch (error) {
    return !isSqliteBusy(error) && !isLockUnsupported(error);
  } finally {
    try { database?.close(); } catch { /* nothing was written */ }
  }
}

function unavailable(cause: unknown): HomeLeaseError {
  return new HomeLeaseError("HOME_LEASE_UNAVAILABLE",
    `The OpenCodex home lease (${HOME_LEASE_FILENAME}) could not be opened safely. No state was changed.`, { cause });
}

function busyError(home: Home): HomeLeaseError {
  const holder = readHomeLeaseDescriptor(home.directory);
  if (holder?.role === "cli") {
    return new HomeLeaseError("HOME_LEASE_BUSY", "An ocx command is still writing to this OpenCodex home. Retry when it has finished.");
  }
  return new HomeLeaseError("HOME_LEASE_BUSY",
    "Another OpenCodex process already owns this OpenCodex home. Use a separate OPENCODEX_HOME for an independent instance.");
}

function refusalFor(kind: "writer-open" | "holder-running"): HomeLeaseError {
  return kind === "writer-open"
    ? new HomeLeaseError("HOME_LEASE_BUSY", "Another process is still writing this OpenCodex home's configuration. Retry when it has finished.")
    : new HomeLeaseError("HOME_LEASE_HOLDER_RUNNING",
      "The previous owner of this OpenCodex home is still running although its lock is gone. Stop that process, then retry.");
}

interface LeaseRecord { homeId: string | null; writerEpoch: number; holder: HomeLeaseHolder | null }

/** A check can meet a lock file that nobody has claimed yet, which has no table. */
function readLeaseRecord(database: Database): LeaseRecord {
  if (!database.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'home_lease'").get()) {
    return { homeId: null, writerEpoch: 0, holder: null };
  }
  const row = database.query("SELECT home_id, writer_epoch, holder FROM home_lease WHERE singleton = 1").get() as
    { home_id: unknown; writer_epoch: unknown; holder: unknown } | null;
  let holder: HomeLeaseHolder | null = null;
  if (typeof row?.holder === "string") {
    try { holder = parseHolder(JSON.parse(row.holder)); } catch { /* an unreadable record names nobody */ }
  }
  return {
    homeId: isHomeId(row?.home_id) ? row.home_id : null,
    writerEpoch: isWriterEpoch(row?.writer_epoch) ? row.writer_epoch : 0,
    holder,
  };
}

/**
 * The id this home already has, wherever it was recorded, or a new one. The manifest comes first: a home
 * from before the lease has its id there. The descriptor is the only record of a lease taken without a lock.
 */
function resolveHomeId(home: Home, recorded: LeaseRecord | null, descriptor: HomeLeaseDescriptor | null): string {
  return readManifestHomeId(home.directory) ?? recorded?.homeId ?? descriptor?.homeId ?? randomUUID();
}

/** With the lock held: what earlier owners recorded, or null when one of them is still running. */
function readPreviousOwners(home: Home, database: Database, holder: HomeLeaseHolder) {
  const previous = readLeaseRecord(database);
  // A clean release clears the record and a crash leaves it. When the same process is still running, the
  // free lock proves nothing: this filesystem lost it. A holder that cannot be observed does not block
  // the start, or a home used by a crashed container could never be opened again.
  if (previous.holder && !sameHolder(previous.holder, holder) && observeHolder(previous.holder) === "running") {
    return null;
  }
  // A server that started while this filesystem could not lock left its claim only in the descriptor. If
  // locks work now, it must still be gone, and its epoch still counts.
  const unlocked = readHomeLeaseDescriptor(home.directory);
  const unlockedClaim = unlocked?.engineSwitchBlocked ? unlocked : null;
  if (unlockedClaim && !sameHolder(unlockedClaim, holder) && observeHolder(unlockedClaim) === "running") return null;
  return { previous, unlocked, unlockedClaim };
}

type Claim = { kind: "claimed"; homeId: string; writerEpoch: number } | { kind: "holder-running" } | { kind: "writer-open" };

/** With the lock held: check that the previous holder is gone, raise the epoch, record this process. */
function claimLease(home: Home, database: Database, holder: HomeLeaseHolder, fenceWaitMs: number): Claim {
  database.exec(`CREATE TABLE IF NOT EXISTS home_lease (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    home_id TEXT NOT NULL, writer_epoch INTEGER NOT NULL, holder TEXT)`);
  const owners = readPreviousOwners(home, database, holder);
  if (!owners) return { kind: "holder-running" };
  const { previous, unlocked, unlockedClaim } = owners;
  const writerEpoch = claimNextEpoch(home.directory, Math.max(previous.writerEpoch, unlockedClaim?.writerEpoch ?? 0), fenceWaitMs);
  if (writerEpoch === "busy") return { kind: "writer-open" };
  const homeId = resolveHomeId(home, previous, unlocked);
  database.query(`INSERT INTO home_lease (singleton, home_id, writer_epoch, holder) VALUES (1, ?, ?, ?)
    ON CONFLICT (singleton) DO UPDATE SET home_id = excluded.home_id, writer_epoch = excluded.writer_epoch, holder = excluded.holder`)
    .run(homeId, writerEpoch, JSON.stringify(holder));
  database.exec("COMMIT; BEGIN EXCLUSIVE");
  return { kind: "claimed", homeId, writerEpoch };
}

function publishDescriptor(home: Home, holder: HomeLeaseHolder, homeId: string, epoch: number, lockUnsupported: boolean): void {
  try {
    writeHomeLeaseDescriptor(home.directory, describeHolder(holder, homeId, epoch, lockUnsupported));
  } catch (error) {
    // The lock is already held. A descriptor naming the previous holder is worse than none.
    try { removeHomeLeaseDescriptor(home.directory); } catch { /* nothing more to do for a descriptive file */ }
    console.warn(`⚠️  ${HOME_LEASE_DESCRIPTOR_FILENAME} could not be written (${(error as NodeJS.ErrnoException).code ?? "error"}); the home lease itself is held.`);
  }
}

/**
 * The filesystem cannot lock. A server still starts, as the plan requires, unless another one is proven
 * running. A CLI write leaves the descriptor alone: its holder may be a server on another machine.
 */
function claimWithoutLock(home: Home, holder: HomeLeaseHolder): ActiveLease {
  const previous = readHomeLeaseDescriptor(home.directory);
  if (previous && !sameHolder(previous, holder) && observeHolder(previous) === "running") throw busyError(home);
  // Locks may have worked here before. An epoch below one published then would refuse this server's own writes.
  const recorded = readWithoutLock(join(home.directory, HOME_LEASE_FILENAME), readLeaseRecord);
  let writerEpoch: number;
  try { writerEpoch = nextWriterEpoch(previous?.writerEpoch ?? 0, recorded?.writerEpoch ?? 0, readFenceWithoutLock(home.directory)); }
  catch (cause) { throw unavailable(cause); }
  const homeId = resolveHomeId(home, recorded, previous);
  if (holder.role === "server") {
    publishDescriptor(home, holder, homeId, writerEpoch, true);
    if (!warnedUnsupported) {
      warnedUnsupported = true;
      console.warn("⚠️  The filesystem holding OPENCODEX_HOME does not support file locks, so OpenCodex cannot stop a second process from writing there.");
      console.warn(`   Run one OpenCodex process per home. Switching engines is blocked for this home (${HOME_LOCK_UNSUPPORTED}).`);
    }
  }
  return { home, homeId, holder, writerEpoch, database: null, references: 1, acceptedEvidence: null, lost: false };
}

/** True when waiting cannot help: the descriptor names a server that the OS confirms is running. */
function heldByRunningServer(home: Home): boolean {
  const descriptor = readHomeLeaseDescriptor(home.directory);
  return descriptor?.role === "server" && observeHolder(descriptor) === "running";
}

/**
 * Take the lease for `role`, waiting at most {@link HOME_LEASE_WAIT_MS}. A home held by a running server is
 * refused at once unless `awaitServer` says that server is this process's exiting parent. Synchronous
 * because server startup may not suspend.
 */
export function acquireHomeLease(options: { configDir?: string; role: HomeLeaseRole; awaitServer?: boolean; waitMs?: number }): HomeLease {
  const configDir = options.configDir ?? getConfigDir();
  assertNotRealHomeUnderTest(resolve(configDir));
  const existing = activeLeases.get(homeAt(configDir).key);
  if (existing) {
    if (existing.holder.role !== options.role) throw busyError(existing.home);
    existing.references += 1;
    return leaseFor(existing);
  }
  let prepared: { home: Home; path: string };
  try { prepared = prepareLeaseFiles(configDir); }
  catch (cause) { throw unavailable(cause); }
  const { home, path } = prepared;
  const holder = currentHolder(options.role);
  const deadline = Date.now() + (options.waitMs ?? HOME_LEASE_WAIT_MS);
  for (;;) {
    const attempt = tryLock(path);
    if (attempt.kind === "unsupported") {
      const active = claimWithoutLock(home, holder);
      activeLeases.set(home.key, active);
      return leaseFor(active);
    }
    let refusal: HomeLeaseError;
    if (attempt.kind === "busy") {
      refusal = busyError(home);
      if (!options.awaitServer && heldByRunningServer(home)) throw refusal;
    } else {
      let claim: Claim;
      try { claim = claimLease(home, attempt.database, holder, POLL_MS); }
      catch (cause) { closeLock(attempt.database); throw unavailable(cause); }
      if (claim.kind === "claimed") {
        publishDescriptor(home, holder, claim.homeId, claim.writerEpoch, false);
        const active: ActiveLease = {
          home, homeId: claim.homeId, holder, writerEpoch: claim.writerEpoch, database: attempt.database, references: 1,
          acceptedEvidence: null, lost: false,
        };
        activeLeases.set(home.key, active);
        return leaseFor(active);
      }
      closeLock(attempt.database);
      refusal = refusalFor(claim.kind);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw refusal;
    Bun.sleepSync(Math.min(POLL_MS, remaining));
  }
}

function closeLock(database: Database): unknown {
  let failure: unknown;
  try { if (database.inTransaction) database.exec("ROLLBACK"); } catch (error) { failure = error; }
  try { database.close(); } catch (error) { failure ??= error; }
  return failure;
}

function leaseFor(active: ActiveLease): HomeLease {
  let released = false;
  return Object.freeze({
    writerEpoch: active.writerEpoch,
    lockUnsupported: active.database === null,
    release(): void {
      if (released) return;
      released = true;
      active.references -= 1;
      if (active.references === 0) releaseLease(active);
    },
  });
}

function releaseLease(active: ActiveLease): void {
  const { directory } = active.home;
  const superseded = active.lost || hasSuccessor(active.home, active.writerEpoch, active.holder, readFence(directory));
  activeLeases.delete(active.home.key);
  if (!superseded) {
    try {
      const descriptor = readHomeLeaseDescriptor(directory);
      if (descriptor && sameHolder(descriptor, active.holder)) {
        // Without locks the descriptor is the only record of this epoch, and the next owner must go above it.
        if (active.database) removeHomeLeaseDescriptor(directory);
        else writeHomeLeaseDescriptor(directory, { ...descriptor, released: true });
      }
    } catch { /* a descriptive file; the lock below decides */ }
  }
  if (!active.database) return;
  let failure: unknown;
  // Clearing the record tells the next owner that this process, still running, gave the home up. A lost
  // lock may belong to that owner by now, so its database is not written.
  if (!superseded) {
    try { active.database.exec("UPDATE home_lease SET holder = NULL WHERE singleton = 1; COMMIT"); }
    catch (error) { if (existsSync(join(directory, HOME_LEASE_FILENAME))) failure = error; }
  }
  failure = closeLock(active.database) ?? failure;
  if (failure !== undefined) {
    throw new HomeLeaseError("HOME_LEASE_UNAVAILABLE", "The OpenCodex home lease could not be released cleanly.", { cause: failure });
  }
}

/**
 * Evidence that a later writer took the home over: a higher published fence, or a descriptor that names
 * another process with a higher epoch. A missing, torn or hand-edited descriptor is not evidence.
 */
function hasSuccessor(home: Home, writerEpoch: number, self: HomeLeaseHolder | null, fence: FenceReading): boolean {
  if (typeof fence === "number" && fence > writerEpoch) return true;
  const descriptor = readHomeLeaseDescriptor(home.directory);
  return descriptor !== null && descriptor.writerEpoch > writerEpoch && !(self && sameHolder(descriptor, self));
}

/** What a takeover changes, the fence first. Null when it cannot be compared later. */
function evidenceSignature(home: Home): string | null {
  const descriptor = descriptorSignature(home.directory);
  const fence = fenceSignature(home.directory);
  return descriptor === null || fence === null ? null : `${descriptor}|${fence}`;
}

function staleEpochError(): HomeLeaseError {
  return new HomeLeaseError("HOME_LEASE_STALE_EPOCH",
    "Another OpenCodex process took over this OpenCodex home, so this write was refused. Restart this process before using it again.");
}

/** Whether a write failed because this process no longer owns the home. Retrying it cannot help. */
export function isWriterSuperseded(error: unknown): boolean {
  for (let current = error; current instanceof Error; current = current.cause) {
    if (current instanceof HomeLeaseError && current.code === "HOME_LEASE_STALE_EPOCH") return true;
  }
  return false;
}

/** `fence`: the published epoch when the caller already read it and holds a lock on it. */
function assertAuthority(authority: WriteAuthority, fence?: FenceReading): void {
  const { home, lease } = authority;
  if (lease?.lost) throw staleEpochError();
  // Taken before the evidence is read, so a change during the read is seen by the next check.
  const signature = lease ? evidenceSignature(home) : null;
  if (fence === undefined && signature !== null && signature === lease?.acceptedEvidence) return;
  const published = fence === undefined ? readFence(home.directory) : fence;
  if (hasSuccessor(home, authority.writerEpoch, lease?.holder ?? null, published)) {
    if (lease) lease.lost = true;
    throw staleEpochError();
  }
  if (published === "unavailable" && lease?.database !== null) {
    throw new WriterFenceUnavailableError();
  }
  if (published === "busy") throw new WriterFenceBusyError();
  if (lease) lease.acceptedEvidence = signature;
}

function authorityFor(home: Home): WriteAuthority | null {
  if (checkedHomes.some(checked => checked.key === home.key)) throw new Error("A check of the OpenCodex home may not write to it.");
  const lease = activeLeases.get(home.key);
  if (lease) return { home, writerEpoch: lease.writerEpoch, lease };
  return joinedWrites.findLast(write => write.home.key === home.key) ?? null;
}

/**
 * Refuse unless this process may still write to the home. Call it right before an authoritative commit.
 * Returns the epoch being written under, or null in a process that takes no part in the lease.
 *
 * `transaction` is the open write transaction on the config mutation database, when there is one: the
 * fence is then read inside it and cannot move before the commit.
 */
export function assertWriterEpoch(configDir = getConfigDir(), transaction?: Database): number | null {
  const authority = authorityFor(homeAt(configDir));
  if (!authority) return null;
  if (transaction) authority.transaction = transaction;
  const fence = transaction ? readFenceInTransaction(transaction) : undefined;
  assertAuthority(authority, fence);
  // The database was damaged when the lease was taken, or replaced since.
  if (transaction && authority.lease?.database && fence! < authority.writerEpoch) raiseFenceInTransaction(transaction, authority.writerEpoch);
  return authority.writerEpoch;
}

/**
 * {@link assertWriterEpoch} for a write outside the config transaction, right before the rename that
 * publishes it. No takeover can complete until the returned function runs, so call it as soon as the
 * rename is done.
 *
 * A write that joined a server already holds the config transaction here, see {@link withHomePublicationAuthority}.
 */
export function holdWriterEpoch(configDir = getConfigDir()): () => void {
  const authority = authorityFor(homeAt(configDir));
  if (!authority) return () => {};
  const { transaction } = authority;
  if (transaction && transactionOpen(transaction)) {
    assertAuthority(authority, readFenceInTransaction(transaction));
    return () => {};
  }
  const held = holdFence(authority.home.directory);
  try {
    assertAuthority(authority, held.fence);
    // Without a fence the config database is damaged, and no check can run on it either.
    if (!authority.lease && held.fence !== null) throw new Error("A write beside a server must run in withHomePublicationAuthority.");
  }
  catch (error) { held.release(); throw error; }
  return held.release;
}

function transactionOpen(database: Database): boolean {
  try { return database.inTransaction; } catch { return false; /* closed */ }
}

/**
 * How long this process may wait for the config transaction. A server must not block its event loop. A command
 * waits, because the server it joined can exit at any time and a check can then hold that transaction.
 */
export function configTransactionWaitMs(configDir: string): number {
  if (!cliWritesTakeLease || activeLeases.get(homeAt(configDir).key)?.holder.role === "server") return 0;
  return HOME_LEASE_WAIT_MS;
}

/**
 * Join the write authority of the server that holds this home, or null when it cannot be joined.
 *
 * Config writes of one engine are already ordered by `config-mutation.sqlite` and picked up by the
 * running server, so a command with no management route may still write there. Another engine offers no
 * such guarantee, and a descriptor that is unreadable or names an exited process does not say who holds
 * the lock, so neither is joined. Nor is a server whose descriptor outlived it while a check holds the lock.
 */
function joinRunningServer(home: Home): WriteAuthority | "other-engine" | null {
  // Before the descriptor, so that a server which takes over in between is joined under its own epoch.
  if (lockAdmitsReaders(home)) return null;
  const descriptor = readHomeLeaseDescriptor(home.directory);
  if (!descriptor || descriptor.role !== "server" || observeHolder(descriptor) === "exited") return null;
  // Again, because that server can have exited meanwhile and a check can have locked the home.
  if (lockAdmitsReaders(home)) return null;
  if (descriptor.engine !== "ts") return "other-engine";
  return { home, writerEpoch: descriptor.writerEpoch, lease: null };
}

/** `takeHome` makes one attempt at the free home. While it is busy, join its server or try again. */
function acquireAuthority<T extends { end(): void }>(configDir: string, takeHome: () => T): T | { authority: WriteAuthority; end(): void } {
  const deadline = Date.now() + HOME_LEASE_WAIT_MS;
  for (;;) {
    try {
      return takeHome();
    } catch (error) {
      if (!(error instanceof HomeLeaseError) || (error.code !== "HOME_LEASE_BUSY" && error.code !== "HOME_LEASE_HOLDER_RUNNING")) throw error;
      const joined = error.code === "HOME_LEASE_BUSY" ? joinRunningServer(homeAt(configDir)) : null;
      if (joined === "other-engine") {
        throw new HomeLeaseError("HOME_LEASE_BUSY",
          "This OpenCodex home belongs to a running server of another engine. Use a command that goes through its management API, or stop it first.");
      }
      if (joined) {
        joinedWrites.push(joined);
        return { authority: joined, end: () => { joinedWrites.splice(joinedWrites.lastIndexOf(joined), 1); } };
      }
      if (Date.now() >= deadline) throw error;
      Bun.sleepSync(POLL_MS);
    }
  }
}

function acquireWriteAuthority(configDir: string): { authority: WriteAuthority; end(): void } {
  return acquireAuthority(configDir, () => {
    const lease = acquireHomeLease({ configDir, role: "cli", waitMs: 0 });
    return { authority: authorityFor(homeAt(configDir))!, end: () => lease.release() };
  });
}

/**
 * One attempt to lock a free home without claiming it. The refusals are those of {@link acquireHomeLease}.
 * The epoch, the holder record and the descriptor stay as they are, because they order writes and a check
 * makes none. Recording them costs three synced commits, which made a stop with 34 checks seconds slower.
 * The lock admits readers, so a command does not mistake a descriptor left by a crash for the lock's owner.
 */
function lockHomeForCheck(configDir: string): { authority: null; end(): void } {
  let prepared: { home: Home; path: string };
  try { prepared = prepareLeaseFiles(configDir); }
  catch (cause) { throw unavailable(cause); }
  const { home, path } = prepared;
  const attempt = tryLock(path, "check");
  if (attempt.kind === "busy") throw busyError(home);
  const holder = currentHolder("cli");
  const database = attempt.kind === "locked" ? attempt.database : null;
  if (database) {
    let refusal: HomeLeaseError | null = null;
    try {
      if (!readPreviousOwners(home, database, holder)) refusal = refusalFor("holder-running");
      else if (configTransactionOpen(home.directory, POLL_MS)) refusal = refusalFor("writer-open");
    } catch (cause) { refusal = unavailable(cause); }
    if (refusal) { closeLock(database); throw refusal; }
  } else {
    const previous = readHomeLeaseDescriptor(home.directory);
    if (previous && !sameHolder(previous, holder) && observeHolder(previous) === "running") throw busyError(home);
  }
  checkedHomes.push(home);
  return {
    authority: null,
    end: () => {
      checkedHomes.splice(checkedHomes.lastIndexOf(home), 1);
      if (database) closeLock(database);
    },
  };
}

/**
 * Run one authoritative write to `configDir`.
 *
 * A server writes under its own lease. A CLI process takes the lease for this write only, so a command
 * that goes on to start a server never blocks it, or joins the running server. A process that neither
 * holds a lease nor entered through the CLI runs `write` as before.
 */
export function withHomeWriteAuthority<T>(configDir: string, write: () => T): T {
  const held = authorityFor(homeAt(configDir));
  if (held || !cliWritesTakeLease) {
    // Opening the transaction can fail even when the cached file signature has not changed.
    if (held) assertAuthority(held, readFence(held.home.directory));
    return write();
  }
  const { authority, end } = acquireWriteAuthority(configDir);
  try {
    assertAuthority(authority);
    return write();
  } finally {
    end();
  }
}

/**
 * {@link withHomeWriteAuthority} for a write that ends in a {@link holdWriterEpoch} rename.
 *
 * The server that a write joined can exit at any time, and a check can then lock the home. Such a write therefore
 * holds the config transaction, which a check keeps open while it runs. It takes the transaction before `publish`
 * takes the credential publication fence, because a config save takes the two in that order.
 */
export function withHomePublicationAuthority<T>(configDir: string, publish: () => T): T {
  return withHomeWriteAuthority(configDir, () => {
    const authority = authorityFor(homeAt(configDir));
    if (!authority || authority.lease || (authority.transaction && transactionOpen(authority.transaction))) return publish();
    const held = holdFence(authority.home.directory, HOME_LEASE_WAIT_MS);
    try {
      assertAuthority(authority, held.fence);
      authority.transaction = held.database;
      return publish();
    } finally { held.release(); }
  });
}

/**
 * Run a check that must exclude other owners of `configDir` but makes no authoritative write itself.
 *
 * It waits for the same owners and open config transactions as {@link withHomeWriteAuthority}, joins the same
 * server and has the same refusals. A CLI process only locks a free home here instead of claiming it, so
 * `ownsEpoch` is false and a write that asks for the epoch is refused until the check ends. It waits for the
 * publication of a joined write, see {@link withHomePublicationAuthority}.
 */
export function withHomeCheckAuthority<T>(configDir: string, check: (ownsEpoch: boolean) => T): T {
  if (!cliWritesTakeLease || authorityFor(homeAt(configDir))) return withHomeWriteAuthority(configDir, () => check(true));
  const { authority, end } = acquireAuthority(configDir, () => lockHomeForCheck(configDir));
  try {
    if (authority) assertAuthority(authority);
    return check(authority !== null);
  } finally {
    end();
  }
}

/** Probe fresh write authority just before spending a refresh grant. Never hold it over network I/O. */
export function assertRefreshAdmission(home: string, epoch: number | null): void {
  if (home !== getConfigDir() || homeLeaseSnapshot(home).writerEpoch !== epoch) throw staleEpochError();
  withHomeWriteAuthority(home, () => {});
}

/** The id of a home this process holds, for the state manifest. */
export function heldHomeId(configDir = getConfigDir()): string | null {
  return activeLeases.get(homeAt(configDir).key)?.homeId ?? null;
}

/** The same for a folder whose real path is already known, without asking the file system. */
export function heldHomeIdOf(realDirectory: string): string | null {
  return activeLeases.get(process.platform === "win32" ? realDirectory.toLowerCase() : realDirectory)?.homeId ?? null;
}

/** For diagnostics and for a later engine switch, which must refuse a home whose lock cannot be trusted. */
export function homeLeaseSnapshot(configDir = getConfigDir()): {
  readonly state: "held" | "unheld" | "unsupported" | "lost";
  readonly writerEpoch: number | null;
  readonly engineSwitchBlocked: typeof HOME_LOCK_UNSUPPORTED | null;
} {
  const lease = activeLeases.get(homeAt(configDir).key);
  if (!lease) return { state: "unheld", writerEpoch: null, engineSwitchBlocked: null };
  return {
    state: lease.lost ? "lost" : lease.database ? "held" : "unsupported",
    writerEpoch: lease.writerEpoch,
    engineSwitchBlocked: lease.database ? null : HOME_LOCK_UNSUPPORTED,
  };
}
