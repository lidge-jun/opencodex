import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  type BigIntStats,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { statTimeMs } from "../lib/file-identity";
import { publishOwnerDirectory } from "../lib/owner-directory.mjs";
import { holderPidMayBeAlive, observeRecordedHolder, selfHolderIdentity, type ProcessHolderIo } from "../lib/process-holder.mjs";

const SERVICE_STATE_LOCK_WAIT_MS = 2_000;
const SERVICE_STATE_LOCK_POLL_MS = 20;
const SERVICE_STATE_LOCK_STALE_MS = 30_000;
const PROCESS_INSTANCE = randomUUID();

interface ServiceStateLockRecord {
  /**
   * 2 from this version on: the record carries its holder's identity, and its owner file is named
   * `v2-…`, which older readers do not parse and so never reclaim by a PID-only rule. 1: an older record.
   */
  readonly version: 1 | 2;
  readonly pid: number;
  readonly processInstance: string;
  readonly token: string;
  readonly createdAt: number;
  /** The holder's creation identity and scope (src/lib/process-holder.mjs); absent in older records. */
  readonly startTime?: string;
  readonly ownerScope?: object;
}

interface ServiceStateLockSnapshot {
  readonly record: ServiceStateLockRecord;
  readonly ownerPath: string;
  readonly lockIdentity: Pick<BigIntStats, "dev" | "ino">;
  readonly ownerIdentity: Pick<BigIntStats, "dev" | "ino" | "size">;
  readonly mtimeMs: number;
}

export interface ServiceStateLockHooks {
  readonly now?: () => number;
  readonly sleep?: (ms: number) => void;
  /** Test seam: decides holder liveness by PID alone, overriding a recorded identity. */
  readonly processAlive?: (pid: number) => boolean;
  /** Process identity readers (kill, procfs, scope) for a recorded holder. */
  readonly holder?: ProcessHolderIo;
  readonly beforeStaleDelete?: (lockPath: string) => void;
  readonly beforeRelease?: (lockPath: string) => void;
}

interface HeldServiceStateLock {
  depth: number;
  readonly snapshot: ServiceStateLockSnapshot;
}

const heldLocks = new Map<string, HeldServiceStateLock>();

function lockPathForStatePath(statePath: string): string {
  try { return `${realpathSync.native(statePath)}.lock`; }
  catch {
    try { return join(realpathSync.native(dirname(statePath)), `${basename(statePath)}.lock`); }
    catch { return `${statePath}.lock`; }
  }
}

/**
 * Whether a recorded holder may still run. A record carrying its holder's identity (from this version on)
 * is gone only on positive evidence: ESRCH or a differing creation identity in a proven PID space. An older
 * record, or a PID read from an incomplete owner's file name, keeps the ESRCH rule: EPERM and unknown
 * failures fail closed.
 */
function holderMayLive(
  holder: { pid: number; startTime?: string; ownerScope?: object },
  hooks: ServiceStateLockHooks,
): boolean {
  if (hooks.processAlive) return hooks.processAlive(holder.pid);
  if (holder.ownerScope === undefined) return holderPidMayBeAlive(holder.pid, hooks.holder);
  return observeRecordedHolder(holder, hooks.holder) !== "gone";
}

function sameIdentity(
  left: Pick<BigIntStats, "dev" | "ino">,
  right: Pick<BigIntStats, "dev" | "ino">,
): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function ownerFileName(record: ServiceStateLockRecord): string {
  return `v${record.version}-${record.pid}-${record.processInstance}-${record.token}.json`;
}

function parseOwnerFileName(name: string): { version: 1 | 2; pid: number; pathToken: string } | null {
  const match = /^v([12])-([1-9][0-9]*)-([0-9a-f-]+)-([0-9a-f-]+)[.]json$/i.exec(name);
  if (!match) return null;
  const pid = Number(match[2]);
  return Number.isSafeInteger(pid) && pid > 0 ? { version: match[1] === "2" ? 2 : 1, pid, pathToken: `${match[3]}-${match[4]}` } : null;
}

function readLockSnapshot(lockPath: string): ServiceStateLockSnapshot | null {
  let lockIdentity: BigIntStats;
  let entries: string[];
  try {
    lockIdentity = lstatSync(lockPath, { bigint: true });
    if (!lockIdentity.isDirectory()) return null;
    entries = readdirSync(lockPath);
  } catch {
    return null;
  }
  if (entries.length !== 1 || !parseOwnerFileName(entries[0]!)) return null;
  const ownerPath = join(lockPath, entries[0]!);
  try {
    const ownerIdentity = lstatSync(ownerPath, { bigint: true });
    if (!ownerIdentity.isFile() || ownerIdentity.size > 4096) return null;
    const value = JSON.parse(readFileSync(ownerPath, "utf8")) as Partial<ServiceStateLockRecord>;
    if ((value.version !== 1 && value.version !== 2) || !Number.isSafeInteger(value.pid) || (value.pid ?? 0) <= 0
      || typeof value.processInstance !== "string" || value.processInstance.length === 0
      || typeof value.token !== "string" || value.token.length === 0
      || (value.startTime !== undefined && (typeof value.startTime !== "string" || value.startTime.length === 0 || value.startTime.length > 80))
      || (value.ownerScope !== undefined && (typeof value.ownerScope !== "object" || value.ownerScope === null || Array.isArray(value.ownerScope)))
      || (value.version === 2) !== (value.ownerScope !== undefined)
      || typeof value.createdAt !== "number" || !Number.isFinite(value.createdAt)) return null;
    const record = value as ServiceStateLockRecord;
    if (entries[0] !== ownerFileName(record)) return null;
    const currentLock = lstatSync(lockPath, { bigint: true });
    const currentOwner = lstatSync(ownerPath, { bigint: true });
    if (!currentLock.isDirectory() || !sameIdentity(lockIdentity, currentLock)
      || !currentOwner.isFile() || !sameIdentity(ownerIdentity, currentOwner)
      || currentOwner.size !== ownerIdentity.size) return null;
    return { record, ownerPath, lockIdentity, ownerIdentity, mtimeMs: statTimeMs(ownerIdentity.mtimeNs) };
  } catch {
    return null;
  }
}

function sameLock(left: ServiceStateLockSnapshot, right: ServiceStateLockSnapshot): boolean {
  return left.record.token === right.record.token
    && left.record.pid === right.record.pid
    && left.record.processInstance === right.record.processInstance
    && sameIdentity(left.lockIdentity, right.lockIdentity)
    && sameIdentity(left.ownerIdentity, right.ownerIdentity)
    && left.ownerIdentity.size === right.ownerIdentity.size;
}

/**
 * A lock directory without one complete owner record. Published whole from this version on, such a
 * directory comes from an older writer, which keeps the older rule; a `v2-` owner file that cannot be
 * read keeps the lock (`identified`).
 */
function parsedIncompleteOwner(lockPath: string): { ownerPath: string | null; pid: number | null; mtimeMs: number; identified?: true } | null {
  try {
    const lock = lstatSync(lockPath);
    if (!lock.isDirectory()) return null;
    const entries = readdirSync(lockPath);
    if (entries.length === 0) return { ownerPath: null, pid: null, mtimeMs: lock.mtimeMs };
    if (entries.length !== 1) return null;
    const parsed = parseOwnerFileName(entries[0]!);
    if (!parsed) return null;
    const ownerPath = join(lockPath, entries[0]!);
    const owner = lstatSync(ownerPath);
    if (!owner.isFile()) return null;
    return { ownerPath, pid: parsed.pid, mtimeMs: owner.mtimeMs, ...(parsed.version === 2 ? { identified: true as const } : {}) };
  } catch {
    return null;
  }
}

function reclaimStaleLock(lockPath: string, hooks: ServiceStateLockHooks): boolean {
  const now = hooks.now ?? Date.now;
  const snapshot = readLockSnapshot(lockPath);
  const incomplete = snapshot ? null : parsedIncompleteOwner(lockPath);
  if (!snapshot && !incomplete) return false;
  if (incomplete?.identified) return false;
  const ownerPath = snapshot?.ownerPath ?? incomplete!.ownerPath;
  const createdAt = snapshot ? Math.max(snapshot.record.createdAt, snapshot.mtimeMs) : incomplete!.mtimeMs;
  if (now() - createdAt <= SERVICE_STATE_LOCK_STALE_MS) return false;
  const holder = snapshot ? snapshot.record : incomplete!.pid === null ? null : { pid: incomplete!.pid };
  if (holder && holderMayLive(holder, hooks)) return false;
  if (snapshot) {
    const current = readLockSnapshot(lockPath);
    if (!current || !sameLock(snapshot, current)) return false;
  }
  hooks.beforeStaleDelete?.(lockPath);
  try {
    // The owner filename contains the holder's PID, process-instance nonce and token. A
    // successor has a different name, so this unlink cannot delete the successor's owner.
    if (ownerPath) unlinkSync(ownerPath);
    rmdirSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

function acquireOne(lockPath: string, hooks: ServiceStateLockHooks, waitMs: number): ServiceStateLockSnapshot {
  const held = heldLocks.get(lockPath);
  if (held) { held.depth += 1; return held.snapshot; }
  const now = hooks.now ?? Date.now;
  const sleep = hooks.sleep ?? (ms => Bun.sleepSync(ms));
  const deadline = now() + waitMs;
  if (!existsSync(dirname(lockPath))) mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  for (;;) {
    const record: ServiceStateLockRecord = {
      version: 2,
      pid: process.pid,
      processInstance: PROCESS_INSTANCE,
      token: randomUUID(),
      createdAt: now(),
      ...selfHolderIdentity(hooks.holder),
    };
    const ownerPath = join(lockPath, ownerFileName(record));
    let published = false;
    try {
      published = publishOwnerDirectory(lockPath, ownerFileName(record), `${JSON.stringify(record)}\n`);
      if (!published) throw Object.assign(new Error("service state lock is held"), { code: "EEXIST" });
      const snapshot = readLockSnapshot(lockPath);
      // An older writer can enter a directory published over its own empty mkdir (rename replaces an
      // empty directory): neither record then verifies, and both back off as for a held lock.
      if (!snapshot || snapshot.record.token !== record.token) throw Object.assign(new Error("service state lock ownership could not be verified"), { code: "EEXIST" });
      heldLocks.set(lockPath, { depth: 1, snapshot });
      return snapshot;
    } catch (error) {
      if (published) {
        try { unlinkSync(ownerPath); } catch { /* incomplete owner may remain for dead-PID recovery */ }
        try { rmdirSync(lockPath); } catch { /* another entry or uncertain owner remains */ }
      }
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      if (reclaimStaleLock(lockPath, hooks)) continue;
      if (now() >= deadline) {
        throw new Error(`another process owns the service state lock at ${lockPath}; nothing was written`);
      }
      sleep(SERVICE_STATE_LOCK_POLL_MS);
    }
  }
}

function releaseOne(lockPath: string, hooks: ServiceStateLockHooks): void {
  const held = heldLocks.get(lockPath);
  if (!held) return;
  held.depth -= 1;
  if (held.depth > 0) return;
  heldLocks.delete(lockPath);
  hooks.beforeRelease?.(lockPath);
  try {
    const current = readLockSnapshot(lockPath);
    if (!current || !sameLock(held.snapshot, current)) return;
    unlinkSync(held.snapshot.ownerPath);
    rmdirSync(lockPath);
  } catch { /* a verified future holder or stale recovery owns cleanup */ }
}

export function assertServiceStateLocksOwned(statePaths: readonly string[]): void {
  for (const path of statePaths) {
    const lockPath = lockPathForStatePath(path);
    const held = heldLocks.get(lockPath);
    const current = readLockSnapshot(lockPath);
    if (!held || !current || !sameLock(held.snapshot, current)) {
      throw new Error(`service state lock ownership changed before commit: ${lockPath}`);
    }
  }
}

export function withServiceStateLocks<T>(
  statePaths: readonly string[],
  run: () => T,
  options: { readonly waitMs?: number; readonly hooks?: ServiceStateLockHooks } = {},
): T {
  const hooks = options.hooks ?? {};
  const lockPaths = [...new Set(statePaths.map(lockPathForStatePath))].sort();
  const acquired: string[] = [];
  try {
    for (const lockPath of lockPaths) {
      acquireOne(lockPath, hooks, options.waitMs ?? SERVICE_STATE_LOCK_WAIT_MS);
      acquired.push(lockPath);
    }
    return run();
  } finally {
    for (const lockPath of acquired.reverse()) releaseOne(lockPath, hooks);
  }
}
