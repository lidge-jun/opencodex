/**
 * Singleton lock for desktop-app restarts.
 *
 * Two restarts running at once are not merely wasteful, they are destructive: the
 * first quits the app and relaunches it, the second re-enumerates during that window,
 * sees the FRESHLY STARTED shell as a target, and kills it. Two
 * `ocx sync --restart-codex` runs, or one handoff racing an ssh-issued direct run,
 * are enough to produce it.
 *
 * Contended callers do not queue. Queueing would rebuild the same race one step
 * later, so a caller that cannot take the lock reports `restart_in_flight` and stops.
 *
 * Two properties make the wp5 handoff work on top of this:
 *
 * - **Own-pid reentrancy.** A lock already naming this pid counts as held, not as
 *   contention. That is what lets the detached helper run the ordinary ladder — the
 *   caller hands it a lock already made out to it, and the helper takes no special
 *   path. Without this the feature deadlocks: the caller holds the lock, discovers
 *   it is inside the tree, and spawns a helper that waits for a lock its own parent
 *   is holding.
 * - **Compare-and-delete release.** A process only ever deletes a lock naming
 *   itself. An unconditional unlink would let a late release destroy somebody else's
 *   live lock, which is exactly the mutual exclusion this file exists to provide.
 *
 * Design: `devlog/_fin/260913_cross_platform_desktop_app_restart/020_phase2_detached_self_handoff.md` §4.1.
 */
import { mkdirSync, openSync, closeSync, writeSync, readFileSync, unlinkSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { getConfigDir } from "../../config/paths";
import {
  observeRecordedHolder, ownerScope, provableOwnerScope, samePidSpace, startIdentityOf, type ProcessHolderIo,
} from "../../lib/process-holder.mjs";

/**
 * A lock written by an older version (no owner identity) older than this is stale regardless of what
 * its owner pid says. A lock that records its owner's identity is never evicted by age: that owner is
 * released only by positive evidence that it is gone.
 */
const LOCK_MAX_AGE_MS = 5 * 60_000;

export interface DesktopRestartLockRecord {
  ownerPid: number;
  createdAtMs: number;
  /** The owner's creation identity and scope (src/lib/process-holder.mjs); absent in older records. */
  startTime?: string;
  ownerScope?: object;
}

export interface DesktopRestartLockIo {
  lockPath?: string;
  /** Legacy test seam: when set, decides owner liveness by PID alone. */
  isAlive?: (pid: number) => boolean;
  now?: () => number;
  pid?: number;
  /** Process identity readers (kill, procfs, scope) for the owner observation. */
  holder?: ProcessHolderIo;
}

function readRecord(path: string): DesktopRestartLockRecord | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (typeof parsed !== "object" || parsed === null) return null;
    const view = parsed as Record<string, unknown>;
    const ownerPid = view.ownerPid;
    const createdAtMs = view.createdAtMs;
    if (typeof ownerPid !== "number" || !Number.isSafeInteger(ownerPid) || ownerPid <= 0) return null;
    if (typeof createdAtMs !== "number" || !Number.isFinite(createdAtMs)) return null;
    const { startTime, ownerScope: scope } = view;
    if (startTime !== undefined && (typeof startTime !== "string" || startTime.length > 80)) return null;
    if (scope !== undefined && (typeof scope !== "object" || scope === null || Array.isArray(scope))) return null;
    return {
      ownerPid, createdAtMs,
      ...(typeof startTime === "string" ? { startTime } : {}),
      ...(scope ? { ownerScope: scope } : {}),
    };
  } catch {
    // Unreadable or malformed: treat as absent so a corrupted file cannot wedge every
    // future restart. The staleness rules below still bound how long a real lock holds.
    return null;
  }
}

/**
 * Exclusive create ON THE LOCK PATH. This is the whole mutual exclusion.
 *
 * The obvious-looking alternative - write a staging file with `wx` and `rename` it
 * over the lock - is NOT exclusive: `wx` on a unique staging name always succeeds, and
 * both racers then rename, so both believe they hold the lock and each kills the
 * other's freshly relaunched app. The exclusivity has to come from `O_EXCL` on the
 * contended path itself.
 */
function tryCreateExclusive(path: string, record: DesktopRestartLockRecord): boolean {
  mkdirSync(dirname(path), { recursive: true });
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch {
    return false;
  }
  try {
    writeSync(fd, JSON.stringify(record));
  } finally {
    closeSync(fd);
  }
  return true;
}

/**
 * Atomic replace, used ONLY by an owner handing the lock to its helper.
 *
 * Safe there precisely because it is not the contended path: the caller already holds
 * the lock, so there is no race to lose.
 */
function writeRecord(path: string, record: DesktopRestartLockRecord): void {
  mkdirSync(dirname(path), { recursive: true });
  const staging = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}`;
  const fd = openSync(staging, "wx", 0o600);
  try {
    writeSync(fd, JSON.stringify(record));
  } finally {
    closeSync(fd);
  }
  renameSync(staging, path);
}

export type DesktopRestartLockAcquisition =
  | { acquired: true; record: DesktopRestartLockRecord }
  | { acquired: false; heldBy: number; reason?: "identity_unavailable" };

/**
 * A record naming `pid` with that process's own creation identity and scope, or null when either cannot
 * be established. A process the lock cannot identify could never prove it holds the lock (`namesSelf`),
 * so it is never written as an owner; the older PID-only form is never written.
 */
function recordFor(pid: number, now: number, io: DesktopRestartLockIo): DesktopRestartLockRecord | null {
  const startTime = startIdentityOf(pid, io.holder);
  const scope = provableOwnerScope(io.holder?.ownScope ?? ownerScope(), io.holder?.platform ?? process.platform);
  return startTime && scope ? { ownerPid: pid, createdAtMs: now, startTime, ownerScope: scope } : null;
}

/**
 * Whether `record` names this very process: the same PID and, for a record that carries an identity, the
 * same PID space and creation identity. A number alone is not enough when the record carries a scope:
 * it may come from another PID namespace sharing this home.
 */
function namesSelf(record: DesktopRestartLockRecord, self: number, io: DesktopRestartLockIo): boolean {
  // An older record carries no identity, so its number alone never names this process; it is bounded by age.
  if (record.ownerPid !== self || record.ownerScope === undefined) return false;
  if (!samePidSpace(record.ownerScope, io.holder?.ownScope ?? ownerScope())) return false;
  return record.startTime !== undefined && record.startTime === startIdentityOf(self, io.holder);
}

function ownerGone(record: DesktopRestartLockRecord, io: DesktopRestartLockIo, now: number): boolean {
  const gone = io.isAlive
    ? !io.isAlive(record.ownerPid)
    : observeRecordedHolder({ pid: record.ownerPid, startTime: record.startTime, ownerScope: record.ownerScope }, io.holder) === "gone";
  return gone || (record.ownerScope === undefined && now - record.createdAtMs > LOCK_MAX_AGE_MS);
}

/**
 * Take the lock, or report who holds it.
 *
 * Staleness needs positive evidence that the owner is gone: its PID unused, or naming another process
 * by creation identity (#9230). A refused signal (EPERM) or an unreadable identity keeps the lock, which
 * fails in the safe direction — a restart that did not happen, rather than two at once. Only a record
 * from an older version, which carries no identity, is still bounded by age.
 */
export function acquireDesktopRestartLock(
  io: DesktopRestartLockIo = {},
): DesktopRestartLockAcquisition {
  const path = io.lockPath ?? defaultLockPath();
  const now = io.now ?? Date.now;
  const self = io.pid ?? process.pid;
  // Without its own identity this process could neither release nor hand on a lock it took.
  const record = recordFor(self, now(), io);
  if (!record) return { acquired: false, heldBy: 0, reason: "identity_unavailable" };

  const existing = readRecord(path);
  if (existing) {
    // Own-pid reentrancy: a lock handed to us, or one we already hold.
    if (namesSelf(existing, self, io)) return { acquired: true, record: existing };
    if (!ownerGone(existing, io, now())) return { acquired: false, heldBy: existing.ownerPid };
    // Stale. Clear it and then compete for the exclusive create like anyone else rather
    // than writing straight over it: two processes can observe the same stale lock, and
    // only O_EXCL decides which of them actually gets it.
    try {
      unlinkSync(path);
    } catch {
      /* somebody else cleared it first, which is fine - the create below still decides */
    }
  }

  if (tryCreateExclusive(path, record)) return { acquired: true, record };

  const winner = readRecord(path);
  if (winner && namesSelf(winner, self, io)) return { acquired: true, record: winner };
  if (winner) {
    // Lost the race fairly. Reporting contention is the honest answer; retrying would be
    // the queue this deliberately avoids, and queueing rebuilds the same race one step
    // later.
    return { acquired: false, heldBy: winner.ownerPid };
  }

  // The file exists but names nobody: truncated, corrupt, or left behind by a writer
  // that died between creating it and writing it. Without this it would block every
  // future restart forever, reported as contention with an owner of 0 - a lock nobody
  // holds and nobody can clear. Remove it and make exactly one more attempt, so a real
  // winner that appears in between still keeps the lock.
  try {
    unlinkSync(path);
  } catch {
    /* somebody else cleared it first */
  }
  if (tryCreateExclusive(path, record)) return { acquired: true, record };
  const successor = readRecord(path);
  if (successor && namesSelf(successor, self, io)) return { acquired: true, record: successor };
  return { acquired: false, heldBy: successor?.ownerPid ?? 0 };
}

/**
 * Hand the lock to a process that does not exist yet as far as the lock is concerned.
 *
 * Called only after a successful helper spawn. Doing it before would strand the lock
 * on a pid that never came into being, and the next restart would have to wait out
 * the staleness window for no reason.
 */
export function transferDesktopRestartLock(
  toPid: number,
  io: DesktopRestartLockIo = {},
): boolean {
  const path = io.lockPath ?? defaultLockPath();
  const now = io.now ?? Date.now;
  const self = io.pid ?? process.pid;
  const existing = readRecord(path);
  if (!existing || !namesSelf(existing, self, io)) return false;
  const record = recordFor(toPid, now(), io);
  // A helper the lock cannot identify could never prove it holds the lock, and a later process given
  // its number must not inherit it: refuse, and the helper stays a no-op (handoff.ts).
  if (!record) return false;
  try {
    writeRecord(path, record);
    return true;
  } catch {
    return false;
  }
}

/** Who currently holds the lock, or null when nobody does or it is unreadable. */
export function readDesktopRestartLockOwner(io: DesktopRestartLockIo = {}): number | null {
  return readRecord(io.lockPath ?? defaultLockPath())?.ownerPid ?? null;
}

/** Compare-and-delete. Never removes a lock owned by another process. */
export function releaseDesktopRestartLock(io: DesktopRestartLockIo = {}): void {
  const path = io.lockPath ?? defaultLockPath();
  const self = io.pid ?? process.pid;
  const existing = readRecord(path);
  if (!existing || !namesSelf(existing, self, io)) return;
  try {
    unlinkSync(path);
  } catch {
    /* already gone */
  }
}

export function defaultLockPath(): string {
  // getConfigDir owns OPENCODEX_HOME resolution, including ~ expansion and the caching
  // every other consumer sees. Re-deriving it here would drift from it.
  return join(getConfigDir(), "desktop-restart.lock");
}
