/**
 * The cross-process lock beside a client's config file.
 *
 * Every opencodex process that rewrites "<config>" first creates "<config>.lock". The file is the lock: it is held
 * while it exists. DSH's own writer uses the same path and only tests existence, so the path and the exclusive create
 * are a contract with it. The contents are ours.
 *
 * A lock names its holder by PID, OS creation identity and PID space (src/lib/process-holder.mjs), so a lock whose
 * holder is gone can be told apart from one that is held, even after the OS gave the PID to another process.
 *
 * Contract and field list: structure/clients/integration-writer-lock.md.
 */
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { link, open, readFile, rm, writeFile } from "node:fs/promises";
import { readBoundedRegularFileSync } from "../lib/bounded-file-read";
import { holderPidMayBeAlive, observeRecordedHolder, selfHolderIdentity, type ProcessHolderIo } from "../lib/process-holder.mjs";

const LOCK_DEADLINE_MS = 2_000;
const LOCK_DELAYS_MS = [20, 40, 80, 160, 200] as const;
const LOCK_VERSION = 1;
const MAX_LOCK_BYTES = 4_096;
/**
 * How old a lock without a valid record must be before it can be recovered. A bare PID counts: it may come from
 * another PID space, where an unused PID here says nothing. Same bound as INTEGRATION_MUTATION_TERMINAL_MS.
 */
const UNPROVEN_ABANDONED_MS = 10 * 60_000;
/** Windows refuses a create or delete for a moment while a scanner or a pending delete holds the entry. */
const WINDOWS_TRANSIENT_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const WINDOWS_TRANSIENT_RETRIES = 5;

/**
 * Tokens of locks this process may have left on disk after it stopped using them, because a create or a removal
 * failed. Their record names a running process, so only this process can tell that nobody is inside.
 */
const unreleasedTokens = new Set<string>();

/** The one line of JSON a lock holds. */
export interface IntegrationWriterLockRecord {
  version: typeof LOCK_VERSION;
  /** Unique per acquisition: a holder releases only the lock carrying its own token. */
  token: string;
  pid: number;
  /** The holder's startIdentityOf(); null where the OS identity cannot be read, when only a free PID proves death. */
  processStartTime: string | null;
  /** Where the PID was issued: selfHolderIdentity().ownerScope, as digests. */
  pidSpace: object;
  /** What the lock protects, for example "integration:opencode". */
  ownerScope: string;
  acquiredAt: string;
}

export interface IntegrationWriterLockSeams {
  /** Create "path" exclusively with "payload"; EEXIST means another holder. */
  writeFile: (
    path: string,
    payload: string,
    options: { flag: "wx"; mode: 0o600 },
  ) => Promise<void>;
  removeFile: (path: string) => Promise<void>;
  now: () => number;
  delay: (milliseconds: number) => Promise<void>;
  /** What a caller that takes several locks has left for waiting. Never extends the usual wait. The first attempt is always made. */
  waitLeftMs?: () => number;
  pid: number;
  /** Process identity readers for a recorded holder. */
  holder?: ProcessHolderIo;
}

export class IntegrationWriterLockBusyError extends Error {
  constructor(readonly lockPath: string) {
    super("integration_mutation_busy");
    this.name = "IntegrationWriterLockBusyError";
  }
}

export class IntegrationWriterLockIOError extends Error {
  constructor(readonly lockPath: string, readonly operation: "acquire" | "release", cause: unknown) {
    // The management route returns Error.message to its caller. Keep the
    // private config path and OS diagnostic on typed fields/cause, not the wire.
    super(`integration writer lock ${operation} failed`, { cause });
    this.name = "IntegrationWriterLockIOError";
  }
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function isWindowsTransient(error: unknown): boolean {
  return process.platform === "win32" && WINDOWS_TRANSIENT_CODES.has(errorCode(error) ?? "");
}

/**
 * Create the lock so that it is never visible half written: a finished private file is hard-linked into place, and
 * a link refuses an existing name just as "wx" does. A file system without hard links gets a direct "wx" create.
 */
async function publishLockFile(path: string, payload: string, options: { flag: "wx"; mode: 0o600 }): Promise<void> {
  const staged = `${path}.${randomUUID()}.staged`;
  try {
    await writeFile(staged, payload, options);
    await link(staged, path);
    return;
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "EEXIST") throw error;
  } finally {
    await rm(staged, { force: true }).catch(() => { /* a private leftover that no reader treats as a lock */ });
  }
  const file = await open(path, options.flag, options.mode);
  try {
    await file.writeFile(payload);
    await file.close();
  } catch (error) {
    await file.close().catch(() => { /* the write failure is the one to report */ });
    await rm(path, { force: true }).catch(() => { /* an unattributed lock is recovered once it is old */ });
    throw error;
  }
  // This create was briefly empty. A process suspended there long enough can lose the lock before it writes.
  if (await readFile(path, "utf8") !== payload) {
    throw Object.assign(new Error("integration writer lock was replaced while it was created"), { code: "EEXIST" });
  }
}

async function removeLockFile(path: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      // An already-absent lock is a successful release, as it is for DSH.
      await rm(path, { force: true });
      return;
    } catch (error) {
      if (!isWindowsTransient(error) || attempt >= WINDOWS_TRANSIENT_RETRIES) throw error;
      await Bun.sleep(LOCK_DELAYS_MS[0]);
    }
  }
}

export const defaultIntegrationWriterLockSeams: IntegrationWriterLockSeams = {
  writeFile: publishLockFile,
  removeFile: removeLockFile,
  now: () => Date.now(),
  delay: milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
  pid: process.pid,
};

interface ObservedLock {
  text: string;
  dev: bigint;
  ino: bigint;
  uid: bigint;
  mtimeNs: bigint;
}

/** One lock file, read whole. Null when it is absent, unreadable, not a regular file, or changed while being read. */
function readLock(lockPath: string): ObservedLock | null {
  try {
    const { dev, ino, uid, mtimeNs } = lstatSync(lockPath, { bigint: true });
    const lock = { text: readBoundedRegularFileSync(lockPath, MAX_LOCK_BYTES).toString("utf8"), dev, ino, uid, mtimeNs };
    const after = lstatSync(lockPath, { bigint: true });
    return dev === after.dev && ino === after.ino && mtimeNs === after.mtimeNs ? lock : null;
  } catch {
    return null;
  }
}

function sameLock(left: ObservedLock, right: ObservedLock): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.mtimeNs === right.mtimeNs && left.text === right.text;
}

function parseLock(text: string): Record<string, unknown> | null {
  // DSH writes this form, and so did opencodex before the record existed. Opencodex's own locks need it for one
  // release (remove in 2.102.0); DSH (@deepseek-ai/dsh-atomic-write) needs it for as long as it shares the path.
  if (/^[1-9]\d{0,9}\r?\n$/.test(text)) return { pid: Number(text) };
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function isRecord(value: Record<string, unknown>): boolean {
  return value.version === LOCK_VERSION
    && typeof value.token === "string" && value.token.length > 0
    && Number.isSafeInteger(value.pid) && (value.pid as number) > 0
    && (value.processStartTime === null || typeof value.processStartTime === "string")
    && typeof value.pidSpace === "object" && value.pidSpace !== null;
}

/**
 * The lock at "lockPath" when its holder is gone, else null. Anything uncertain is null: a lock that cannot be read
 * or belongs to another user, a record from a newer version, and a holder that cannot be observed all keep the hold.
 *
 * A version 1 record is judged on evidence alone. The other two forms carry too little to prove anything, so age
 * decides as well; a writer paused for longer than that age while creating its lock is the accepted risk.
 */
function abandonedLock(lockPath: string, holderIo?: ProcessHolderIo): ObservedLock | null {
  const lock = readLock(lockPath);
  if (!lock || (typeof process.geteuid === "function" && lock.uid !== BigInt(process.geteuid()))) return null;
  const value = parseLock(lock.text);
  if (value && isRecord(value)) {
    if (unreleasedTokens.has(value.token as string)) return lock;
    const holder = { pid: value.pid, startTime: value.processStartTime, ownerScope: value.pidSpace };
    return observeRecordedHolder(holder, holderIo) === "gone" ? lock : null;
  }
  if (typeof value?.version === "number" && value.version > LOCK_VERSION) return null;
  // Empty, truncated or unknown: a writer may still be creating it, until it is too old for that.
  if (Date.now() - Number(lock.mtimeNs / 1_000_000n) < UNPROVEN_ABANDONED_MS) return null;
  return Number.isSafeInteger(value?.pid) && holderPidMayBeAlive(value!.pid as number, holderIo) ? null : lock;
}

function newRecord(ownerScope: string, seams: IntegrationWriterLockSeams): { token: string; payload: string } {
  const identity = selfHolderIdentity(seams.holder);
  const record: IntegrationWriterLockRecord = {
    version: LOCK_VERSION,
    token: randomUUID(),
    pid: seams.pid,
    processStartTime: identity.startTime ?? null,
    pidSpace: identity.ownerScope,
    ownerScope,
    acquiredAt: new Date().toISOString(),
  };
  return { token: record.token, payload: `${JSON.stringify(record)}\n` };
}

/**
 * Create a lock. False when another holder has it.
 *
 * A create can report a failure after it made the lock: a network file system answers EEXIST for its own link, or a
 * scanner refuses the read-back. The lock then carries our token and nobody else can take it, so it is ours.
 */
async function createLock(
  lockPath: string,
  record: { token: string; payload: string },
  seams: IntegrationWriterLockSeams,
): Promise<boolean> {
  try {
    await seams.writeFile(lockPath, record.payload, { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    const lock = readLock(lockPath);
    if (lock && parseLock(lock.text)?.token === record.token) return true;
    if (errorCode(error) === "EEXIST") return false;
    throw error;
  }
}

/** Remove a lock this process created, unless someone removed it by hand and another holder took its place. */
async function releaseLock(lockPath: string, token: string, seams: IntegrationWriterLockSeams): Promise<void> {
  const current = readLock(lockPath);
  if (current && parseLock(current.text)?.token !== token) return;
  try {
    await seams.removeFile(lockPath);
  } catch (error) {
    unreleasedTokens.add(token);
    throw error;
  }
}

/**
 * Remove a lock whose holder is gone. True when this call removed it, or an abandoned claim that was in the way.
 *
 * Deciding and removing are two steps, and another process can recover the lock between them. So the removal happens
 * only while holding "<lock>.takeover", and only if the same file is still there and still abandoned. A gone holder
 * cannot release its lock and nobody else may remove it without the claim, so the lock judged is the lock removed.
 *
 * A claim is a lock like any other: when its holder died, the same rule recovers it one level down.
 */
async function removeAbandonedLock(
  lockPath: string,
  ownerScope: string,
  seams: IntegrationWriterLockSeams,
): Promise<boolean> {
  const observed = abandonedLock(lockPath, seams.holder);
  if (!observed) return false;
  const claimPath = `${lockPath}.takeover`;
  const claim = newRecord(ownerScope, seams);
  let claimed = false;
  try {
    claimed = await createLock(claimPath, claim, seams);
  } catch (error) {
    if (!isWindowsTransient(error)) throw error;
  } finally {
    if (!claimed) unreleasedTokens.add(claim.token);
  }
  if (!claimed) {
    // One abandoned file fewer is progress: the caller looks at the lock again before it waits or gives up.
    return removeAbandonedLock(claimPath, ownerScope, seams);
  }
  try {
    const current = abandonedLock(lockPath, seams.holder);
    if (!current || !sameLock(observed, current)) return false;
    await seams.removeFile(lockPath);
    return true;
  } finally {
    await releaseLock(claimPath, claim.token, seams);
  }
}

/** The lock and any takeover claim beside it, for a person who has to clear them by hand. */
function describeLockFiles(lockPath: string): string {
  const files: string[] = [];
  for (let path = lockPath; existsSync(path); path = `${path}.takeover`) {
    const lock = readLock(path);
    const pid = lock && parseLock(lock.text)?.pid;
    files.push(`${path} (${Number.isSafeInteger(pid) ? `process ${pid}` : "unidentified process"})`);
  }
  return files.join(", ") || lockPath;
}

async function acquireLock(lockPath: string, ownerScope: string, seams: IntegrationWriterLockSeams): Promise<string> {
  const startedAt = seams.now();
  const deadlineMs = Math.min(LOCK_DEADLINE_MS, seams.waitLeftMs?.() ?? LOCK_DEADLINE_MS);
  // One token for every attempt, so a lock an earlier attempt did make is recognized by the next one.
  const record = newRecord(ownerScope, seams);
  let delayIndex = 0;
  let transientFailures = 0;
  for (;;) {
    try {
      if (await createLock(lockPath, record, seams)) return record.token;
    } catch (error) {
      if (!isWindowsTransient(error) || transientFailures++ >= WINDOWS_TRANSIENT_RETRIES) {
        unreleasedTokens.add(record.token);
        throw new IntegrationWriterLockIOError(lockPath, "acquire", error);
      }
    }
    try {
      if (await removeAbandonedLock(lockPath, ownerScope, seams)) continue;
    } catch (error) {
      unreleasedTokens.add(record.token);
      throw new IntegrationWriterLockIOError(lockPath, "acquire", error);
    }
    const elapsedMs = seams.now() - startedAt;
    if (elapsedMs >= deadlineMs) {
      unreleasedTokens.add(record.token);
      // The typed error carries no path to the client. A person clearing a lock by hand needs one.
      console.warn(`[integrations] still locked: ${describeLockFiles(lockPath)}. If no opencodex or client process is writing, delete every file named here.`);
      throw new IntegrationWriterLockBusyError(lockPath);
    }
    const backoffMs = LOCK_DELAYS_MS[Math.min(delayIndex, LOCK_DELAYS_MS.length - 1)]!;
    // Keep the final retry inside the deadline.
    const delayMs = Math.min(backoffMs, deadlineMs - elapsedMs);
    delayIndex += 1;
    await seams.delay(delayMs);
  }
}

/**
 * Hold "<config>.lock" around one complete transaction.
 *
 * A held lock is never removed: a contender waits up to two seconds and then reports busy. "ownerScope" says what is
 * being protected and is recorded for whoever reads the lock.
 */
export async function withIntegrationWriterLock<T>(
  configPath: string,
  ownerScope: string,
  operation: () => Promise<T>,
  seams: IntegrationWriterLockSeams = defaultIntegrationWriterLockSeams,
): Promise<T> {
  const lockPath = `${configPath}.lock`;
  const token = await acquireLock(lockPath, ownerScope, seams);

  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    outcome = { ok: true, value: await operation() };
  } catch (error) {
    outcome = { ok: false, error };
  }
  try {
    await releaseLock(lockPath, token, seams);
  } catch (error) {
    // Cleanup cannot replace the protected operation's actual failure.
    if (!outcome.ok) throw outcome.error;
    throw new IntegrationWriterLockIOError(lockPath, "release", error);
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}
