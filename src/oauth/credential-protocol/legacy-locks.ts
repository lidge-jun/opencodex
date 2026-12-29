/**
 * The refresh lock files of releases before OCP1 (up to 2.100.38).
 *
 * The lease is what protects a token now. These files only tell an older process on the same home to
 * wait. It takes over a lock it believes to be 60 or 120 seconds old, and one exchange with its save can
 * last longer, so the time inside is renewed every 15 seconds.
 *
 * The lock of a Codex login is named after its token. It gets a time in the far future before the token
 * leaves, and stays when the token must not be sent again. It cannot stop any other token. The lock of an
 * auth.json account is named after the account, so it never outlives the exchange. used-token-pause.ts does
 * its work there, and from before the token leaves if the lock was abandoned once. Compatibility: remove this module in 4.0, when no supported
 * downgrade target is older than credential-lease/.
 */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, ftruncateSync, openSync, readFileSync, readSync, statSync, unlinkSync, writeSync } from "node:fs";
import { basename } from "node:path";
import { ConfigMutationLockError, getConfigDir, withConfigMutationLockSync } from "../../config";
import { recordOwnedConfigPath } from "../../lib/config-ownership";
import { isCredentialGrant } from "./grant";
import { acquireCredentialLease, tryCredentialLease, CredentialLeaseBusyError, type CredentialLease } from "./lease";
import { isOlderOwnerGone, ownerPid } from "./older-owner";
import { isCredentialGrantRetired, retireCredentialGrant } from "./retired";

export const LEGACY_LOCK_RENEW_MS = 15_000;
const POLL_MS = 50;
const ALIVE_CHECK_MS = 5_000;
/** No older version takes a lock over whose time has not come. */
const KEPT_MS = 100 * 365 * 24 * 60 * 60 * 1_000;

export interface LegacyLockFile {
  path: string;
  /** Age after which older versions take the lock over. */
  staleMs: number;
  /** Named after the token, so the file may stay. Older versions take these over under the configuration lock. */
  perToken?: boolean;
}

export interface LegacyLockOptions {
  /** The token whose lease the caller holds. */
  grant: string;
  waitMs: number;
  signal?: AbortSignal;
  heartbeatMs?: number;
}

export interface LegacyLocks {
  /** Make the locks that are named after the token last, and check all others. The token may leave only after this. */
  beforeSend(): void;
  /** Make the locks at these paths last, held before or not. Rejects until it is on disk. */
  makeLasting(files: readonly LegacyLockFile[]): Promise<void>;
  /** Gives the locks back, except the lasting ones at the paths in keep. */
  release(keep?: ReadonlySet<string>): void;
}

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";
const identity = (stat: import("node:fs").BigIntStats): string => stat.dev + ":" + stat.ino;

interface LockContent { pid?: unknown; ownerId?: unknown; acquiredAt?: unknown; createdAt?: unknown; grant?: unknown; kept?: unknown }

class Held {
  readonly #identity: string;
  constructor(readonly file: LegacyLockFile, readonly fd: number, private readonly grant: string, readonly ownerId: string, public lasting = false) {
    this.#identity = identity(fstatSync(fd, { bigint: true }));
  }
  isSameFile(): boolean {
    try { return identity(statSync(this.file.path, { bigint: true })) === this.#identity; } catch { return false; }
  }
  /** A lock is taken over in place, so the file alone does not show whose it is. */
  isMine(): boolean {
    try { return this.isSameFile() && readLock(this.file.path).ownerId === this.ownerId; } catch { return false; }
  }
  // Codex locks are read by acquiredAt, OAuth locks by createdAt. Every rewrite has the same length,
  // so a reader sees either the old or the new time and never half a file.
  write(time = Date.now(), kept: 0 | 1 = 0): void {
    const bytes = Buffer.from(JSON.stringify({ version: 1, ownerId: this.ownerId, pid: process.pid, createdAt: time, acquiredAt: time, kept, grant: this.grant }) + "\n");
    writeSync(this.fd, bytes, 0, bytes.length, 0);
    ftruncateSync(this.fd, bytes.length);
  }
  makeLasting(): void {
    if (this.lasting) return;
    if (!this.isMine()) throw new CredentialLeaseBusyError();
    this.write(Date.now() + KEPT_MS, 1);
    fsyncSync(this.fd);
    this.lasting = true;
  }
  renew(): void {
    try { if (!this.lasting && this.isMine()) this.write(); } catch { /* the next beat tries again */ }
  }
  /** The open descriptor keeps the inode number from being reused, so a match is really this lock. */
  remove(): void {
    try { if (this.isMine()) unlinkSync(this.file.path); }
    catch (error) { if (!missing(error)) console.warn("[oauth] a refresh lock could not be removed"); }
    finally { this.close(); }
  }
  close(): void { closeSync(this.fd); }
}

function create(file: LegacyLockFile, grant: string): Held | undefined {
  let fd: number;
  try { fd = openSync(file.path, "wx+", 0o600); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return undefined; throw error; }
  const lock = new Held(file, fd, grant, randomUUID());
  try { lock.write(); }
  catch (error) {
    // Not written, so it does not name its owner. Nobody else takes over a file that is this new.
    if (lock.isSameFile()) unlinkSync(file.path);
    lock.close();
    throw error;
  }
  recordOwnedConfigPath(getConfigDir(), file.path);
  return lock;
}

function readLock(path: string): LockContent {
  const bytes = readFileSync(path, "utf8");
  try { return JSON.parse(bytes) ?? {}; } catch { return {}; }
}

function readContent(fd: number): LockContent {
  const bytes = Buffer.alloc(4_096);
  // Being written, or damaged: then the file time decides.
  try { return JSON.parse(bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, 0)).toString("utf8")) ?? {}; } catch { return {}; }
}

const lockTime = (content: LockContent): number =>
  Math.max(0, ...[content.acquiredAt, content.createdAt].filter((time): time is number => typeof time === "number"));
const ownerOf = (content: LockContent): string => JSON.stringify([content.ownerId, content.pid, content.acquiredAt, content.createdAt]);

const abandonedKey = (path: string): string => createHash("sha256").update("ocx-abandoned-lock\0" + basename(path)).digest("hex");
/** Next to the used tokens, because it must be as durable and as readable for every process as they are. */
const rememberAbandonedLock = (path: string): void => { retireCredentialGrant(abandonedKey(path), null); };

/**
 * An older process that found this lock abandoned can have been suspended right before it removes the file. It then
 * removes whatever lock is there when it goes on, now or at any later time. So the lock alone protects nothing.
 */
export function wasLockAbandoned(path: string): boolean { return isCredentialGrantRetired(abandonedKey(path)); }

/** The lock of an account was left by an exchange of this version that sent another token of it. */
const namesOtherExchange = (file: LegacyLockFile, content: LockContent, grant: string): boolean =>
  !file.perToken && typeof content.grant === "string" && content.grant !== grant && isCredentialGrant(content.grant);

/**
 * Take over a lock that nobody can be holding any more. The file is never removed for that, because an older
 * process can replace it at any moment, and its new lock would be removed instead. goneOwner names an older
 * process that is known to have ended, goneGrant the token of an exchange of this version that has.
 */
function reclaim(file: LegacyLockFile, grant: string, goneOwner: string | undefined, goneGrant?: string): Held | undefined {
  let fd: number;
  try { fd = openSync(file.path, "r+"); } catch (error) { if (missing(error)) return undefined; throw error; }
  let lock: Held | undefined;
  try {
    const content = readContent(fd);
    const newest = Math.max(Number(fstatSync(fd, { bigint: true }).mtimeMs),
      ...[content.acquiredAt, content.createdAt].filter((time): time is number => typeof time === "number"));
    // Nobody holds a lasting lock. A live owner of the same token would still hold the lease that this process has now.
    // One of another token holds the lease of that one. No age replaces this proof, because the clock can be set.
    if (content.kept !== 1 && content.grant !== grant) {
      if (namesOtherExchange(file, content, grant) ? content.grant !== goneGrant : Date.now() - newest <= file.staleMs) return undefined;
    }
    // Processes of this version prove themselves with the lease of their token, an older one only by its number.
    if (content.grant === undefined && ownerOf(content) !== goneOwner) return undefined;
    const lasting = file.perToken === true && content.kept === 1;
    if (!file.perToken && Date.now() - newest > file.staleMs) rememberAbandonedLock(file.path);
    const taken = new Held(file, fd, grant, randomUUID(), lasting);
    if (!taken.isSameFile()) return undefined;
    // A lasting lock keeps its time and gets the new owner.
    if (lasting) taken.write(lockTime(content), 1); else taken.write();
    return lock = taken;
  } finally { if (!lock) closeSync(fd); }
}

/** Trying again does not help while a suspended process keeps its lock, so the message names it. */
function olderOwnerRuns(file: LegacyLockFile, alive: Map<string, number>): string | undefined {
  try {
    const content = readLock(file.path);
    return alive.has(ownerOf(content))
      ? "an older OpenCodex process (PID " + ownerPid(content) + ") may still be renewing this login, stop it and try again" : undefined;
  } catch { return undefined; }
}

async function takeOver(file: LegacyLockFile, grant: string, alive: Map<string, number>): Promise<Held | undefined> {
  let goneOwner: string | undefined;
  let ended: CredentialLease | undefined;
  try {
    const content = readLock(file.path);
    const stale = Date.now() - Math.max(lockTime(content), Number(statSync(file.path, { bigint: true }).mtimeMs)) > file.staleMs;
    if (content.grant === undefined && stale) {
      const owner = ownerOf(content);
      // Asking the system for a process can be slow, and an answer that it lives stays true for a while.
      if ((alive.get(owner) ?? 0) > performance.now()) return undefined;
      if (isOlderOwnerGone(content)) goneOwner = owner; else { alive.set(owner, performance.now() + ALIVE_CHECK_MS); return undefined; }
    }
    if (namesOtherExchange(file, content, grant)) {
      // Another token of the same account. Its exchange holds that lease until its process ends. Only tried, because
      // this caller already holds a lease.
      ended = await acquireCredentialLease(content.grant as string, { waitMs: 0 }).catch(() => undefined);
      if (!ended) return undefined;
    }
  } catch (error) { if (missing(error)) return undefined; throw error; }
  if (!file.perToken) try { return reclaim(file, grant, goneOwner, ended?.grant); } finally { ended?.release(); }
  try { return withConfigMutationLockSync(() => reclaim(file, grant, goneOwner)); }
  catch (error) { if (error instanceof ConfigMutationLockError) return undefined; throw error; }
}

function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = (): void => { clearTimeout(timer); reject(signal!.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/** Take every lock, in path order so that two processes cannot wait for each other. */
export async function acquireLegacyLocks(files: readonly LegacyLockFile[], options: LegacyLockOptions): Promise<LegacyLocks> {
  const deadline = performance.now() + options.waitMs;
  const held: Held[] = [];
  const alive = new Map<string, number>();
  const beat = setInterval(() => { for (const lock of held) lock.renew(); }, options.heartbeatMs ?? LEGACY_LOCK_RENEW_MS);
  beat.unref?.();
  try {
    const unique = [...new Map(files.map(file => [file.path, file])).values()].sort((a, b) => a.path < b.path ? -1 : 1);
    for (const file of unique) {
      for (;;) {
        options.signal?.throwIfAborted();
        const lock = create(file, options.grant) ?? await takeOver(file, options.grant, alive);
        if (lock) { held.push(lock); break; }
        const left = deadline - performance.now();
        if (left <= 0) throw new CredentialLeaseBusyError(olderOwnerRuns(file, alive));
        await pause(Math.min(left, POLL_MS), options.signal);
      }
    }
  } catch (error) {
    clearInterval(beat);
    // A lock that was lasting before still stops the token it is named after.
    for (const lock of held.reverse()) if (lock.lasting) lock.close(); else lock.remove();
    throw error;
  }
  return {
    beforeSend() {
      for (const lock of held) {
        if (lock.file.perToken) try { lock.makeLasting(); } catch { throw new CredentialLeaseBusyError(); }
        if (!lock.isMine()) throw new CredentialLeaseBusyError();
      }
    },
    async makeLasting(files) {
      for (const file of files) {
        let lock = held.find(entry => entry.file.path === file.path);
        if (lock && !lock.isMine()) { held.splice(held.indexOf(lock), 1); lock.close(); lock = undefined; }
        if (!lock) {
          lock = create(file, options.grant) ?? await takeOver(file, options.grant, alive);
          if (!lock) throw new CredentialLeaseBusyError();
          held.push(lock);
        }
        lock.makeLasting();
      }
    },
    release(keep) {
      clearInterval(beat);
      for (const lock of held.splice(0).reverse()) {
        if (lock.lasting && keep?.has(lock.file.path)) lock.close(); else lock.remove();
      }
    },
  };
}

/** The token that a lasting lock was made for. */
export function lastingLegacyLock(path: string): string | undefined {
  try {
    const { kept, grant } = JSON.parse(readFileSync(path, "utf8")) as LockContent;
    return kept === 1 && typeof grant === "string" ? grant : undefined;
  } catch { return undefined; }
}

/**
 * Make the lock of a token that must not be sent before a login with it is stored. A running refresh makes its lock
 * lasting before its token leaves. If somebody works on this token without such a lock, the login has to be tried
 * again: it can be a drain or a recovery that does not have the lock file, or a process that is killed before it
 * looks at the logins again.
 */
export function blockTokenLock(path: string, grant: string, staleMs = 60_000): void {
  const file: LegacyLockFile = { path, staleMs, perToken: true };
  let lock = create(file, grant);
  if (!lock) {
    let content: LockContent = {};
    try { content = readLock(path); } catch (error) { if (!missing(error)) throw error; }
    if (content.kept === 1) return;
    const lease = typeof content.grant === "string" ? tryCredentialLease(grant) : undefined;
    if (typeof content.grant === "string" && !lease) throw new CredentialLeaseBusyError();
    try {
      const gone = content.grant === undefined && isOlderOwnerGone(content);
      lock = create(file, grant) ?? (lease || gone ? reclaim(file, grant, ownerOf(content)) : undefined);
    } finally { lease?.release(); }
    // An older process can have read the token already, and it removes its lock when it is done.
    if (!lock) throw new CredentialLeaseBusyError();
  }
  try { lock.makeLasting(); } catch (error) { lock.remove(); throw error; }
  lock.close();
}
