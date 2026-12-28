import {
  createHash,
  randomUUID,
} from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  futimesSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  getConfigDir,
  atomicWriteFile,
  hardenConfigDir,
  hardenExistingSecret,
  withConfigMutationLockSync,
} from "../config";
import { assertNotRealHomeUnderTest } from "../lib/test-home-guard";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import { statTimeMs } from "../lib/file-identity";

export function getAuthRefreshIntentLockPath(provider: string, accountId: string): string {
  const safeProvider = provider.replace(/[^a-zA-Z0-9_-]/g, "_");
  const accountHash = createHash("sha256").update(accountId).digest("hex").slice(0, 24);
  return join(getConfigDir(), `auth.refresh.${safeProvider}.${accountHash}.lock`);
}
export function getAuthRefreshIntentPath(provider: string, accountId: string): string {
  return `${getAuthRefreshIntentLockPath(provider, accountId)}.json`;
}
export type OAuthRefreshIntentCleanupPending = "pre-dispatch" | "definitive-rejection";
export interface OAuthRefreshIntent {
  version: 1;
  provider: string;
  accountId: string;
  generation: string;
  createdAt: number;
  attemptId?: string;
  flightId?: string;
  staleOwner?: true;
  uncertain?: true;
  cleanupPending?: OAuthRefreshIntentCleanupPending;
}

export class OAuthRefreshIntentIOError extends Error {
  readonly code = "OAUTH_REFRESH_INTENT_IO";
  constructor(
    readonly operation: "write-intent" | "mark-cleanup-pending" | "clear-cleanup-pending" | "resume-cleanup",
    cause?: unknown,
    readonly refreshError?: unknown,
  ) {
    super(`OAuth refresh intent ${operation} failed`, cause ? { cause } : undefined);
    this.name = "OAuthRefreshIntentIOError";
  }
}

// Both compare-and-swap sites in this file — the OAuth file lock and the refresh-intent
// file — must agree on what "the same file" means, so they share one snapshot shape and
// one identity check (`snapshot`/`sameSnapshot` below) rather than two copies that can drift.
type OAuthRefreshIntentFileSnapshot = LockSnapshot;

export interface OAuthRefreshIntentMutationHooks {
  beforeMarkCommit?: () => void;
  beforeClearRecheck?: () => void;
}

class OAuthRefreshIntentChangedError extends Error {}

function uncertainOAuthRefreshIntent(provider: string, accountId: string): OAuthRefreshIntent {
  return { version: 1, provider, accountId, generation: "", createdAt: 0, uncertain: true };
}

function parseOAuthRefreshIntent(
  provider: string,
  accountId: string,
  raw: string,
): OAuthRefreshIntent {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return uncertainOAuthRefreshIntent(provider, accountId);
  }
  const value = parsed as Partial<OAuthRefreshIntent>;
  if (
    value.version !== 1
    || value.provider !== provider
    || value.accountId !== accountId
    || typeof value.generation !== "string"
    || !/^[0-9a-f]{64}$/.test(value.generation)
    || typeof value.createdAt !== "number"
    || !Number.isFinite(value.createdAt)
    || !Number.isInteger(value.createdAt)
    || value.createdAt < 0
    || (
      value.attemptId !== undefined
      && (typeof value.attemptId !== "string" || value.attemptId.length === 0 || value.attemptId.length > 128)
    )
    || (
      value.flightId !== undefined
      && (typeof value.flightId !== "string" || value.flightId.length === 0 || value.flightId.length > 128)
    )
    || (value.staleOwner !== undefined && value.staleOwner !== true)
    || (value.uncertain !== undefined && value.uncertain !== true)
    || (
      value.cleanupPending !== undefined
      && value.cleanupPending !== "pre-dispatch"
      && value.cleanupPending !== "definitive-rejection"
    )
    || (
      value.cleanupPending !== undefined
      && (
        value.attemptId === undefined
        || value.uncertain === true
        || value.staleOwner === true
      )
    )
  ) {
    return uncertainOAuthRefreshIntent(provider, accountId);
  }
  return value as OAuthRefreshIntent;
}

export function readOAuthRefreshIntent(provider: string, accountId: string): OAuthRefreshIntent | undefined {
  const path = getAuthRefreshIntentPath(provider, accountId);
  try {
    hardenConfigDir();
    hardenExistingSecret(path);
    return parseOAuthRefreshIntent(provider, accountId, readFileSync(path, "utf8"));
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    return uncertainOAuthRefreshIntent(provider, accountId);
  }
}

/** Observe-only intent read for diagnostics: no chmod/ACL hardening. */
export function peekOAuthRefreshIntent(provider: string, accountId: string): OAuthRefreshIntent | undefined {
  const path = getAuthRefreshIntentPath(provider, accountId);
  try {
    return parseOAuthRefreshIntent(provider, accountId, readFileSync(path, "utf8"));
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    return uncertainOAuthRefreshIntent(provider, accountId);
  }
}
export function writeOAuthRefreshIntent(provider: string, accountId: string, generation: string, createdAt = Date.now(), flightId?: string): OAuthRefreshIntent {
  const dir = getConfigDir();
  assertNotRealHomeUnderTest(dir);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  hardenConfigDir();
  const intent: OAuthRefreshIntent = {
    version: 1,
    provider,
    accountId,
    generation,
    createdAt,
    attemptId: randomUUID(),
    ...(flightId ? { flightId } : {}),
  };
  return withConfigMutationLockSync(() => {
    if (readOAuthRefreshIntent(provider, accountId) !== undefined) {
      throw new OAuthRefreshIntentIOError(
        "write-intent",
        new Error("An OAuth refresh intent already exists; refusing to overwrite its replay guard"),
      );
    }
    atomicWriteFile(getAuthRefreshIntentPath(provider, accountId), `${JSON.stringify(intent)}\n`);
    return intent;
  });
}

export function sameOAuthRefreshIntentAttempt(current: OAuthRefreshIntent, expected: OAuthRefreshIntent): boolean {
  return current.provider === expected.provider
    && current.accountId === expected.accountId
    && current.generation === expected.generation
    && current.createdAt === expected.createdAt
    && current.attemptId === expected.attemptId
    && current.flightId === expected.flightId;
}

function exactOAuthRefreshIntentFile(
  provider: string,
  accountId: string,
): { intent: OAuthRefreshIntent; snapshot: OAuthRefreshIntentFileSnapshot } | undefined {
  const path = getAuthRefreshIntentPath(provider, accountId);
  try {
    hardenConfigDir();
    hardenExistingSecret(path);
    const file = snapshot(path);
    let intent: OAuthRefreshIntent;
    try { intent = parseOAuthRefreshIntent(provider, accountId, file.bytes); }
    catch { intent = uncertainOAuthRefreshIntent(provider, accountId); }
    return { intent, snapshot: file };
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

export function markOAuthRefreshIntentCleanupPending(
  provider: string,
  accountId: string,
  expected: OAuthRefreshIntent,
  cleanupPending: OAuthRefreshIntentCleanupPending,
  hooks: OAuthRefreshIntentMutationHooks = {},
): OAuthRefreshIntent | undefined {
  return withConfigMutationLockSync(() => {
    const path = getAuthRefreshIntentPath(provider, accountId);
    const observed = exactOAuthRefreshIntentFile(provider, accountId);
    const current = observed?.intent;
    if (
      !observed
      || !current
      || expected.attemptId === undefined
      || current.uncertain
      || current.staleOwner
      || !sameOAuthRefreshIntentAttempt(current, expected)
      || (current.cleanupPending !== undefined && current.cleanupPending !== cleanupPending)
    ) return undefined;
    const marked: OAuthRefreshIntent = { ...current, cleanupPending };
    try {
      atomicWriteFile(path, `${JSON.stringify(marked)}\n`, undefined, {
        beforeRename: hooks.beforeMarkCommit,
        validateBeforeRename: targetPath => {
          let latest: OAuthRefreshIntentFileSnapshot;
          try { latest = snapshot(targetPath); }
          catch (error) {
            throw new OAuthRefreshIntentChangedError("OAuth refresh intent changed before marker commit", { cause: error });
          }
          if (!sameSnapshot(observed.snapshot, latest)) {
            throw new OAuthRefreshIntentChangedError("OAuth refresh intent changed before marker commit");
          }
        },
      });
    } catch (error) {
      if (error instanceof OAuthRefreshIntentChangedError) return undefined;
      throw error;
    }
    return marked;
  });
}

export function clearOAuthRefreshIntentIfMatch(
  provider: string,
  accountId: string,
  expected: OAuthRefreshIntent,
  hooks: OAuthRefreshIntentMutationHooks = {},
): boolean {
  return withConfigMutationLockSync(() => {
    const path = getAuthRefreshIntentPath(provider, accountId);
    const observed = exactOAuthRefreshIntentFile(provider, accountId);
    if (!observed) return true;
    const current = observed.intent;
    if (
      current.uncertain
      || expected.uncertain
      || current.attemptId === undefined
      || expected.attemptId === undefined
      || current.uncertain !== expected.uncertain
      || current.staleOwner !== expected.staleOwner
      || current.cleanupPending !== expected.cleanupPending
      || !sameOAuthRefreshIntentAttempt(current, expected)
    ) return false;
    hooks.beforeClearRecheck?.();
    let latest: OAuthRefreshIntentFileSnapshot;
    try { latest = snapshot(path); }
    catch (error) {
      if (errorCode(error) === "ENOENT") return true;
      throw error;
    }
    if (!sameSnapshot(observed.snapshot, latest)) return false;
    try { unlinkSync(path); return true; }
    catch (error) { if (errorCode(error) === "ENOENT") return true; throw error; }
  });
}

export function markOAuthRefreshIntentStaleOwner(provider: string, accountId: string, generation: string, flightId: string): boolean {
  return withConfigMutationLockSync(() => {
    const current = readOAuthRefreshIntent(provider, accountId);
    if (
      current?.uncertain
      || current?.cleanupPending
      || current?.generation !== generation
      || current.flightId !== flightId
    ) return false;
    atomicWriteFile(getAuthRefreshIntentPath(provider, accountId), `${JSON.stringify({ ...current, staleOwner: true })}\n`);
    return true;
  });
}
export function clearOAuthRefreshIntent(provider: string, accountId: string, generation: string): boolean {
  return withConfigMutationLockSync(() => {
    const current = readOAuthRefreshIntent(provider, accountId);
    if (!current || current.generation !== generation) return false;
    try { unlinkSync(getAuthRefreshIntentPath(provider, accountId)); return true; }
    catch (error) { if (errorCode(error) === "ENOENT") return false; throw error; }
  });
}

export class OAuthFileLockError extends Error { readonly code = "OAUTH_FILE_LOCK_UNAVAILABLE"; constructor(message: string, options?: { cause?: unknown }) { super(message, options); this.name = "OAuthFileLockError"; } }
interface LockSnapshot { bytes: string; dev: bigint; ino: bigint; mtimeMs: number; mtimeNs: bigint; size: bigint }
export interface OAuthFileLockOptions { path: string; waitTimeoutMs?: number; staleAfterMs?: number; pollMinMs?: number; pollMaxMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number; random?: () => number; beforeStaleUnlink?: () => void; beforeReleaseUnlink?: () => void; beforeFailedCreateUnlink?: () => void; writeMetadata?: (fd: number, bytes: string) => void }
export interface OAuthFileLockGuard {
  readonly ownerId: string;
  /** Check the original lock file again before publishing a delayed refresh. */
  isCurrent?(): boolean;
  /** Renew the lock now and at a quarter of its stale age, until release. Use only for bounded work. */
  keepAlive(): void;
  release(): void;
}
export function errorCode(error: unknown): string | undefined { return error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : undefined; }
export function snapshot(path: string): LockSnapshot { const bytes = readFileSync(path, "utf8"); const s = statSync(path, { bigint: true }); return { bytes, dev:s.dev, ino:s.ino, mtimeMs:statTimeMs(s.mtimeNs), mtimeNs:s.mtimeNs, size:s.size }; }
function sameSnapshot(a: LockSnapshot,b: LockSnapshot): boolean { return a.bytes===b.bytes&&a.dev===b.dev&&a.ino===b.ino&&a.mtimeNs===b.mtimeNs&&a.size===b.size; }
function sameFd(a: LockSnapshot,b: import("node:fs").BigIntStats): boolean { return a.dev===b.dev&&a.ino===b.ino&&a.mtimeNs===b.mtimeNs&&a.size===b.size; }
/** Touch a lock this process created. Undefined means another owner has replaced it. */
function renewOAuthFileLock(path: string, owned: LockSnapshot, now: number): LockSnapshot | undefined {
  let fd: number;
  try { fd = openSync(path, "r+"); }
  catch (error) { if (errorCode(error) === "ENOENT") return undefined; throw error; }
  try {
    // The descriptor pins the file, so a lock that replaces it meanwhile is never touched.
    if (!sameFd(owned, fstatSync(fd, { bigint: true }))) return undefined;
    futimesSync(fd, new Date(now), new Date(now));
    const { mtimeNs } = fstatSync(fd, { bigint: true });
    return { ...owned, mtimeMs: statTimeMs(mtimeNs), mtimeNs };
  } finally { closeSync(fd); }
}
export function createOAuthFileLock(options: OAuthFileLockOptions): { acquire(): Promise<OAuthFileLockGuard> } {
 const wait=options.waitTimeoutMs??5000, stale=options.staleAfterMs??120000, min=options.pollMinMs??25,max=options.pollMaxMs??100,sleep=options.sleep??(ms=>Bun.sleep(ms)),now=options.now??Date.now,random=options.random??Math.random,write=options.writeMetadata??((fd,b)=>writeFileSync(fd,b,"utf8"));
 if(wait<0||stale<=0||min<0||max<min) throw new OAuthFileLockError("Invalid OAuth file-lock timing options");
 return { async acquire() { hardenConfigDir(); recordOwnedConfigPath(getConfigDir(),options.path); if(!existsSync(getConfigDir())) mkdirSync(getConfigDir(),{recursive:true,mode:0o700}); const ownerId=randomUUID(),started=now(); for(;;){ let fd:number|undefined; try { fd=openSync(options.path,"wx",0o600); const bytes=`${JSON.stringify({version:1,ownerId,pid:process.pid,createdAt:now()})}\n`; write(fd,bytes); const fs=fstatSync(fd,{bigint:true}); closeSync(fd); fd=undefined; let owned=snapshot(options.path); if(owned.bytes!==bytes||!sameFd(owned,fs)) throw new OAuthFileLockError("OAuth lock changed during creation"); let released=false,beat:ReturnType<typeof setInterval>|undefined;
  const renew=()=>{try{const renewed=renewOAuthFileLock(options.path,owned,now());if(renewed)owned=renewed;else clearInterval(beat);}catch{/* a busy file: the next beat tries again */}};
  return {ownerId,
    isCurrent() {
      try { return !released && sameSnapshot(owned, snapshot(options.path)); }
      catch { return false; }
    },
    keepAlive(){if(released||beat!==undefined)return;beat=setInterval(renew,stale/4);beat.unref?.();renew();},release(){if(released)return;released=true;clearInterval(beat);try{const a=snapshot(options.path);if(!sameSnapshot(owned,a))return;options.beforeReleaseUnlink?.();const b=snapshot(options.path);if(sameSnapshot(owned,b))unlinkSync(options.path);}catch(e){if(errorCode(e)!=="ENOENT")console.warn(`[oauth] lock release failed: ${e instanceof Error?e.message:String(e)}`);}}}; } catch(e) { if(fd!==undefined){let fs;try{fs=fstatSync(fd,{bigint:true});}catch{/* best effort: no identity, no cleanup */}try{closeSync(fd);}catch{/* best effort */}if(fs)try{const a=snapshot(options.path);if(sameFd(a,fs)){options.beforeFailedCreateUnlink?.();const b=snapshot(options.path);if(sameSnapshot(a,b)&&sameFd(b,fs))unlinkSync(options.path);}}catch{/* best-effort cleanup of our own failed create */}} if(errorCode(e)!=="EEXIST")throw e instanceof OAuthFileLockError?e:new OAuthFileLockError("Could not create OAuth file lock",{cause:e}); }
 try{const a=snapshot(options.path);let created=a.mtimeMs;try{const p=JSON.parse(a.bytes);if(typeof p.createdAt==="number")created=Math.max(created,p.createdAt);}catch{/* unparsable metadata: fall back to mtime */}if(now()-created>stale){options.beforeStaleUnlink?.();const b=snapshot(options.path);if(sameSnapshot(a,b))unlinkSync(options.path);continue;}}catch(e){if(errorCode(e)==="ENOENT")continue;throw new OAuthFileLockError("Could not inspect OAuth file lock",{cause:e});} const elapsed=now()-started;if(elapsed>=wait)throw new OAuthFileLockError(`Timed out after ${wait}ms waiting for OAuth file lock`);await sleep(Math.min(wait-elapsed,min+Math.floor(random()*(max-min+1)))); } } };
}
/** Wait long enough for slow IdP refreshes (e.g. Cursor 15s × 3 attempts) before timing out. */
export const OAUTH_REFRESH_LOCK_WAIT_MS = 60_000;

export function createOAuthRefreshIntentLock(provider:string,accountId:string,overrides:Partial<OAuthFileLockOptions>={}) {
  return createOAuthFileLock({
    path: getAuthRefreshIntentLockPath(provider, accountId),
    staleAfterMs: 120000,
    waitTimeoutMs: OAUTH_REFRESH_LOCK_WAIT_MS,
    ...overrides,
  });
}
