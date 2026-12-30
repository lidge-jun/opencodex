import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { atomicWriteFileAsync } from "../config";
import { hardenSecretDirAsync, hardenSecretPathAsync } from "../lib/windows-secret-acl";
import { publishCredentialAsync, publishCredentialSync } from "../local-credentials/generation";
import { applyConfirmedMainCodexAccountTransition } from "./account-lifecycle";
import { advanceCodexCredentialMutationEpoch } from "./credential-mutation-epoch";
import { writeNativeMainAuthFileAsync } from "./native-main-auth-file";
import { assertStableLockFile, openStableLockFile, StableLockPathUnsafeError, type StableLockFile } from "./native-main-lock-file";
import { probeNativeCodexProcesses, type NativeCodexProcessProbe } from "./native-profile-processes";
import { NativeProfileStageStore } from "./native-profile-stage-store";
import {
  assertNativeProfileLockPath, assertNativeProfileMetadataLayout, assertNoLegacyNativeProfileState,
  nativeIdentityHash, OsNativeProfileKeyProvider, probeNativeProfileRecoveryState, readNativeEnvelope,
  readNativeEnvelopeResult, readNativeProfileVault, resolveNativeProfileContext, serializeNativeProfileJournal,
  serializeNativeProfileMetadata, type NativeEnvelopeSnapshot,
} from "./native-profile-store";
import {
  NativeProfileError, type NativeMainProfileRecordV1, type NativeMainProfileVaultV1, type NativeProfileErrorCode,
  type NativeProfileKey, type NativeProfileKeyProvider, type NativeProfilePublic, type NativeProfileSwitchJournalV1,
} from "./native-profile-types";

const LOCK_WAIT_MS = 5_000;
export const LEGACY_STAGE_MAX_AGE_MS = 30 * 60_000;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface PathIdentity { dev: bigint; ino: bigint; }
type AtomicWriter = (path: string, content: string) => Promise<void>;
type TransitionApplier = (fromAccountId: string, toAccountId: string) => void;
type EnvelopeReader = (path: string) => NativeEnvelopeSnapshot;
type VaultReader = () => NativeMainProfileVaultV1 | null;
type EnvelopeResultReader = (path: string) => ReturnType<typeof readNativeEnvelopeResult>;
type StableLockOpener = (path: string) => StableLockFile;
type StableLockAsserter = (path: string, file: StableLockFile) => void;

export type NativeProfileSwitchBoundary =
  | "journal-prepared" | "auth-replaced" | "vault-committed" | "runtime-transition-published" | "journal-deleted";

export interface NativeProfileManagerOptions {
  codexHome?: string;
  configDir?: string;
  keyProvider?: NativeProfileKeyProvider;
  atomicWrite?: AtomicWriter;
  hardenPath?: (path: string) => Promise<void>;
  processProbe?: () => Promise<NativeCodexProcessProbe>;
  applyTransition?: TransitionApplier;
  now?: () => number;
  randomUUID?: () => string;
  sleep?: (ms: number) => Promise<void>;
  lockWaitMs?: number;
  onLockAcquired?: () => void | Promise<void>;
  removeStageTree?: (path: string) => void;
  stageLeaseMs?: number;
  /** Test-only crash seam; production never supplies this callback. */
  onSwitchBoundary?: (boundary: NativeProfileSwitchBoundary) => void | Promise<void>;
  /** Test-only reader seams; production uses the native profile store directly. */
  readEnvelope?: EnvelopeReader;
  readVault?: VaultReader;
  readEnvelopeResult?: EnvelopeResultReader;
  /** Test-only stable-path seams; production uses the native stable-lock helpers directly. */
  stableLockOpen?: StableLockOpener;
  stableLockAssert?: StableLockAsserter;
}

export interface NativeProfileListResult {
  effectiveCodexHome: string;
  activeProfileId: string | null;
  profiles: NativeProfilePublic[];
}
export interface NativeStageCleanupResult { removed: boolean; plaintextMayRemain: boolean; }
export interface NativeStageSweepResult { removed: number; live: number; cleanupFailed: number; plaintextMayRemain: boolean; }

export function profileError(
  code: NativeProfileErrorCode,
  message: string,
  status = 409,
  retryable = false,
): NativeProfileError {
  return new NativeProfileError(code, message, status, retryable);
}

export async function hardenNativeProfilePath(path: string): Promise<void> {
  const entry = lstatSync(path);
  if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) {
    throw profileError("PROFILE_STORAGE_UNSAFE", "A native-profile path is not a private file or directory.");
  }
  const directory = entry.isDirectory();
  try { chmodSync(path, directory ? 0o700 : 0o600); } catch { /* Windows ACL below is authoritative there. */ }
  if (process.platform !== "win32") return;
  if (directory) await hardenSecretDirAsync(path, { required: true, timeoutMemoKey: path });
  else await hardenSecretPathAsync(path, { required: true, timeoutMemoKey: path });
}

export function samePath(left: string, right: string): boolean {
  return resolve(left) === resolve(right);
}

export function pathIdentity(path: string): PathIdentity {
  const entry = lstatSync(path, { bigint: true });
  return { dev: entry.dev, ino: entry.ino };
}

export function assertPathIdentity(path: string, expected: PathIdentity, label: string): void {
  try {
    const observed = pathIdentity(path);
    if (observed.dev !== expected.dev || observed.ino !== expected.ino) throw new Error("identity changed");
  } catch {
    throw profileError("PROFILE_STORAGE_UNSAFE", `${label} was replaced during the native-profile operation.`);
  }
}

export function assertSafeDirectory(path: string, label: string): string {
  try {
    const entry = lstatSync(path);
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("entry type");
    const canonical = realpathSync.native(path);
    if (!samePath(canonical, path)) throw new Error("path substitution");
    return canonical;
  } catch {
    throw profileError("PROFILE_STORAGE_UNSAFE", `${label} is not a private canonical directory.`);
  }
}

export function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : undefined;
}

export function createNativeProfileRuntime(options: NativeProfileManagerOptions = {}) {
  const context = resolveNativeProfileContext(options);
  const write = options.atomicWrite ?? atomicWriteFileAsync;
  const initialAtomicWrite: AtomicWriter = (path, content) => publishCredentialAsync(() => write(path, content));
  let currentAtomicWrite = initialAtomicWrite;
  const hardenPath = options.hardenPath ?? hardenNativeProfilePath;
  const now = options.now ?? Date.now;
  const uuid = options.randomUUID ?? randomUUID;
  const stageStore = new NativeProfileStageStore({
    context, now, randomUUID: uuid, atomicWrite: initialAtomicWrite, hardenPath, leaseMs: options.stageLeaseMs,
  });
  return {
    context,
    keyProvider: options.keyProvider ?? new OsNativeProfileKeyProvider(),
    get atomicWrite() { return currentAtomicWrite; },
    set atomicWrite(writer: AtomicWriter) { currentAtomicWrite = writer; },
    hardenPath,
    processProbe: options.processProbe ?? probeNativeCodexProcesses,
    applyTransition: options.applyTransition ?? ((from: string, to: string) => { applyConfirmedMainCodexAccountTransition(from, to); }),
    now,
    uuid,
    sleep: options.sleep ?? ((ms: number) => Bun.sleep(ms)),
    lockWaitMs: options.lockWaitMs ?? LOCK_WAIT_MS,
    onLockAcquired: options.onLockAcquired ?? (() => {}),
    removeStageTree: options.removeStageTree ?? ((path: string) => rmSync(path, { recursive: true, force: false })),
    onSwitchBoundary: options.onSwitchBoundary ?? (() => {}),
    readEnvelope: options.readEnvelope ?? readNativeEnvelope,
    readVault: options.readVault ?? (() => readNativeProfileVault(context)),
    readEnvelopeResult: options.readEnvelopeResult ?? readNativeEnvelopeResult,
    stableLockOpen: options.stableLockOpen ?? openStableLockFile,
    stableLockAssert: options.stableLockAssert ?? assertStableLockFile,
    stageStore,
    activeRootIdentity: null as PathIdentity | null,
    activeLockFile: null as StableLockFile | null,
  };
}

export type NativeProfileRuntime = ReturnType<typeof createNativeProfileRuntime>;

function isLockBusy(error: unknown): boolean {
  const code = errorCode(error);
  const message = error instanceof Error ? error.message : String(error);
  return code === "SQLITE_BUSY" || code === "SQLITE_LOCKED" || /database (?:is|table is) locked/i.test(message);
}

const profileLockStorageUnsafe = () => profileError("PROFILE_STORAGE_UNSAFE", "The native-profile transaction lock was replaced.");
const profileLockUnavailable = () => profileError("PROFILE_LOCK_UNAVAILABLE", "The native-profile lock is unavailable.", 503, true);

function isExplicitProfileLockStorageUnsafe(error: unknown): boolean {
  const code = errorCode(error);
  const message = error instanceof Error ? error.message : String(error);
  return error instanceof StableLockPathUnsafeError || code === "ELOOP" || code === "EISDIR" || code === "ENOTDIR"
    || message.startsWith("unsafe SQLite lock path:") || message.startsWith("SQLite lock path identity changed:");
}

function openStableProfileLockFile(runtime: NativeProfileRuntime): StableLockFile {
  try {
    return runtime.stableLockOpen(runtime.context.lockPath);
  } catch (error) {
    if (isExplicitProfileLockStorageUnsafe(error)) throw profileLockStorageUnsafe();
    throw profileLockUnavailable();
  }
}

function assertStableProfileLockFile(runtime: NativeProfileRuntime, file: StableLockFile): void {
  try {
    runtime.stableLockAssert(runtime.context.lockPath, file);
  } catch (error) {
    if (errorCode(error) === "ENOENT" || isExplicitProfileLockStorageUnsafe(error)) throw profileLockStorageUnsafe();
    throw profileLockUnavailable();
  }
}

async function ensureNativeProfileRoot(runtime: NativeProfileRuntime): Promise<PathIdentity> {
  const { context } = runtime;
  assertNativeProfileMetadataLayout(context);
  if (!existsSync(context.rootDir)) {
    try { mkdirSync(context.rootDir, { mode: 0o700 }); }
    catch (error) { if (errorCode(error) !== "EEXIST") throw error; }
  }
  const identity = pathIdentity(context.rootDir);
  const checkRoot = () => assertPathIdentity(context.rootDir, identity, "The native-profile metadata root");
  checkRoot();
  await runtime.hardenPath(context.rootDir);
  checkRoot();
  assertNativeProfileMetadataLayout(context);
  for (const name of readdirSync(context.rootDir)) {
    checkRoot();
    await runtime.hardenPath(join(context.rootDir, name));
    checkRoot();
  }
  assertNativeProfileMetadataLayout(context);
  checkRoot();
  return identity;
}

async function tryAcquireLockOnce(runtime: NativeProfileRuntime): Promise<{ database: Database; lockFile: StableLockFile }> {
  const { context } = runtime;
  let candidate: Database | undefined;
  let candidateFile: StableLockFile | undefined;
  try {
    candidateFile = openStableProfileLockFile(runtime);
    assertStableProfileLockFile(runtime, candidateFile);
    candidate = new Database(context.lockPath, { create: true });
    const claim = runtime.uuid();
    candidate.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
    candidate.exec("CREATE TABLE IF NOT EXISTS ocx_native_profile_lock (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), claim TEXT NOT NULL)");
    candidate.query("INSERT INTO ocx_native_profile_lock (singleton, claim) VALUES (1, ?) ON CONFLICT(singleton) DO UPDATE SET claim = excluded.claim").run(claim);
    candidate.exec("COMMIT");
    candidate.exec("BEGIN IMMEDIATE");
    const candidateClaim = candidate.query("SELECT claim FROM ocx_native_profile_lock WHERE singleton = 1").get() as { claim?: unknown } | null;
    let verifier: Database | undefined;
    let pathClaim: { claim?: unknown } | null = null;
    try {
      assertStableProfileLockFile(runtime, candidateFile);
      verifier = new Database(context.lockPath, { readonly: true });
      pathClaim = verifier.query("SELECT claim FROM ocx_native_profile_lock WHERE singleton = 1").get() as { claim?: unknown } | null;
    } finally {
      try { verifier?.close(); } catch { /* mismatch below is authoritative */ }
    }
    assertStableProfileLockFile(runtime, candidateFile);
    if (candidateClaim?.claim !== claim || pathClaim?.claim !== claim) {
      throw profileError("PROFILE_STORAGE_UNSAFE", "The native-profile transaction lock changed during acquisition.");
    }
    try { chmodSync(context.lockPath, 0o600); } catch { /* Windows ACL below is authoritative there. */ }
    await runtime.hardenPath(context.lockPath);
    assertNativeProfileLockPath(context);
    assertStableProfileLockFile(runtime, candidateFile);
    return { database: candidate, lockFile: candidateFile };
  } catch (error) {
    let mappedError = error;
    if (!(mappedError instanceof NativeProfileError) && candidateFile) {
      try { assertStableProfileLockFile(runtime, candidateFile); }
      catch (storageError) { mappedError = storageError; }
    }
    try { candidate?.exec("ROLLBACK"); } catch { /* acquisition already failed */ }
    try { candidate?.close(); } catch { /* acquisition already failed */ }
    try { candidateFile?.close(); } catch { /* acquisition already failed */ }
    throw mappedError;
  }
}

export async function withNativeProfileLock<T>(runtime: NativeProfileRuntime, operation: () => Promise<T>): Promise<T> {
  assertNoLegacyNativeProfileState(runtime.context);
  assertNativeProfileLockPath(runtime.context);
  const deadline = runtime.now() + runtime.lockWaitMs;
  let acquired: { database: Database; lockFile: StableLockFile } | undefined;
  while (!acquired) {
    try {
      acquired = await tryAcquireLockOnce(runtime);
    } catch (error) {
      if (error instanceof NativeProfileError) throw error;
      if (!isLockBusy(error)) throw profileLockUnavailable();
      if (runtime.now() >= deadline) throw profileError("NATIVE_PROFILE_BUSY", "Another native-profile operation is still running.", 503, true);
      await runtime.sleep(50);
    }
  }
  try {
    runtime.activeLockFile = acquired.lockFile;
    runtime.activeRootIdentity = await ensureNativeProfileRoot(runtime);
    await runtime.onLockAcquired();
    assertOperationStorageStable(runtime);
    const result = await operation();
    assertOperationStorageStable(runtime);
    return result;
  } finally {
    try { acquired.database.exec("ROLLBACK"); } catch { /* close still releases the OS-backed lock */ }
    try { acquired.database.close(); } catch { /* transaction is already ending */ }
    try { acquired.lockFile.close(); } catch { /* SQLite handle already released the transaction */ }
    runtime.activeRootIdentity = null;
    runtime.activeLockFile = null;
  }
}

export function assertOperationStorageStable(runtime: NativeProfileRuntime): void {
  if (!runtime.activeRootIdentity || !runtime.activeLockFile) {
    throw profileError("PROFILE_STORAGE_UNSAFE", "Native-profile storage ownership is not active.");
  }
  assertStableProfileLockFile(runtime, runtime.activeLockFile);
  assertPathIdentity(runtime.context.rootDir, runtime.activeRootIdentity, "The native-profile metadata root");
  assertNativeProfileMetadataLayout(runtime.context);
}

export async function assertNativeCodexStopped(runtime: NativeProfileRuntime, confirmedStopped: boolean): Promise<void> {
  const processState = await runtime.processProbe();
  if (processState.status === "busy") {
    throw profileError("CODEX_BUSY", `Close the ${processState.count} detected native Codex process(es) before switching.`);
  }
  if (processState.status === "unknown" && !confirmedStopped) {
    throw profileError("CODEX_PROCESS_CHECK_UNAVAILABLE", "Codex process state could not be confirmed; close Codex and retry with explicit confirmation.");
  }
}

export async function keyForVault(runtime: NativeProfileRuntime, vault: NativeMainProfileVaultV1 | null): Promise<NativeProfileKey> {
  const existing = await runtime.keyProvider.get(runtime.context.homeId);
  if (existing) return existing;
  if (vault) throw profileError("KEYRING_KEY_MISSING", "The OS credential-store key for this vault is missing.");
  return runtime.keyProvider.create(runtime.context.homeId);
}

export async function writeManagedMetadata(runtime: NativeProfileRuntime, path: string, serialized: string): Promise<void> {
  assertOperationStorageStable(runtime);
  await runtime.atomicWrite(path, serialized);
  assertOperationStorageStable(runtime);
}

export const writeVault = (runtime: NativeProfileRuntime, vault: NativeMainProfileVaultV1) =>
  writeManagedMetadata(runtime, runtime.context.vaultPath, serializeNativeProfileMetadata(vault));

export const writeJournal = (runtime: NativeProfileRuntime, journal: NativeProfileSwitchJournalV1) =>
  writeManagedMetadata(runtime, runtime.context.journalPath, serializeNativeProfileJournal(journal));

export function removeOptionalManagedFile(runtime: NativeProfileRuntime, path: string): void {
  assertOperationStorageStable(runtime);
  try { publishCredentialSync(() => unlinkSync(path)); }
  catch (error) { if (errorCode(error) !== "ENOENT") throw error; }
}

export function assertNoPendingRecovery(runtime: NativeProfileRuntime): void {
  if (probeNativeProfileRecoveryState(runtime.context) === "none") return;
  throw profileError(
    "RECOVERY_REQUIRED",
    "A native-profile recovery journal is pending. Run `ocx account main recover` or `ocx account main recover --rollback --yes` before registering or adding profiles.",
  );
}

export function requireVault(runtime: NativeProfileRuntime): NativeMainProfileVaultV1 {
  const vault = runtime.readVault();
  if (!vault) throw profileError("PROFILE_NOT_FOUND", "Register the current native login before adding or switching profiles.", 404);
  return vault;
}

export function currentProfile(vault: NativeMainProfileVaultV1): NativeMainProfileRecordV1 {
  const profile = vault.profiles.find(item => item.id === vault.activeProfileId && item.state === "active");
  if (!profile) throw profileError("VAULT_INVALID", "The native-profile vault has no active owner.");
  return profile;
}

export function assertCurrentIdentity(
  vault: NativeMainProfileVaultV1,
  envelope: NativeEnvelopeSnapshot,
  key: NativeProfileKey,
): NativeMainProfileRecordV1 {
  const active = currentProfile(vault);
  if (nativeIdentityHash(key.key, envelope.accountId) !== active.identityHash) {
    throw profileError(
      "ACTIVE_PROFILE_MISMATCH",
      "The physical native login changed outside OpenCodex; recover or register the expected login before continuing.",
    );
  }
  return active;
}

export async function writeAndVerifyAuthEnvelope(
  runtime: NativeProfileRuntime,
  envelope: NativeEnvelopeSnapshot,
  expectedIdentityHash: string,
  key: NativeProfileKey,
): Promise<void> {
  assertOperationStorageStable(runtime);
  await writeNativeMainAuthFileAsync(runtime.context.authPath, envelope.text, runtime.atomicWrite);
  const observed = runtime.readEnvelope(runtime.context.authPath);
  try {
    if (observed.digest !== envelope.digest || nativeIdentityHash(key.key, observed.accountId) !== expectedIdentityHash) {
      throw new Error("auth read-back mismatch");
    }
  } finally {
    observed.raw.fill(0);
  }
  advanceCodexCredentialMutationEpoch();
}
