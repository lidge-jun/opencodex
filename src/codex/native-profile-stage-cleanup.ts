import {
  closeSync, constants as fsConstants, existsSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, realpathSync, unlinkSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { publishCredentialSync } from "../local-credentials/generation";
import {
  assertPathIdentity, assertSafeDirectory, errorCode, LEGACY_STAGE_MAX_AGE_MS, pathIdentity, profileError,
  samePath, UUID_RE, type NativeProfileRuntime, type NativeStageCleanupResult, type NativeStageSweepResult,
  type PathIdentity,
} from "./native-profile-lock";
import type { NativeStageProof, NativeStageRecordV1, NativeStageTerminalOutcome } from "./native-profile-stage-store";
import { NativeProfileError } from "./native-profile-types";

export function stagingCleanupRequiredError(
  message: string,
  options: { retryable?: boolean; cleanupRequired?: true; plaintextMayRemain?: boolean } = {},
): NativeProfileError {
  return new NativeProfileError(
    "STAGING_CLEANUP_REQUIRED",
    message,
    500,
    options.retryable ?? false,
    "cleanupRequired" in options ? options.cleanupRequired : true,
    options.plaintextMayRemain ?? true,
  );
}

export function stagePath(runtime: NativeProfileRuntime, stageId: string): string {
  if (!UUID_RE.test(stageId)) throw profileError("INVALID_REQUEST", "The staging identifier is invalid.", 400);
  return join(runtime.context.stagingRoot, stageId);
}

export function assertStagingLayout(runtime: NativeProfileRuntime, requireRoot = false): void {
  const { configDir, stagingRoot } = runtime.context;
  const missingRoot = (): void => {
    if (requireRoot) throw profileError("STAGING_NOT_FOUND", "The native-login staging root is missing.", 404);
  };
  if (!existsSync(configDir)) return missingRoot();
  const canonicalConfig = assertSafeDirectory(configDir, "The OpenCodex configuration root");
  const stagingBase = dirname(stagingRoot);
  if (!samePath(stagingBase, join(canonicalConfig, "native-main-profile-staging"))) {
    throw profileError("PROFILE_STORAGE_UNSAFE", "The native-login staging root escaped OPENCODEX_HOME.");
  }
  if (!existsSync(stagingBase)) return missingRoot();
  const canonicalBase = assertSafeDirectory(stagingBase, "The native-login staging namespace");
  if (!samePath(dirname(stagingRoot), canonicalBase)) {
    throw profileError("PROFILE_STORAGE_UNSAFE", "The native-login staging root is not contained by OPENCODEX_HOME.");
  }
  if (!existsSync(stagingRoot)) return missingRoot();
  assertSafeDirectory(stagingRoot, "The native-login staging root");
}

export async function ensureStagingRoot(runtime: NativeProfileRuntime): Promise<void> {
  const { configDir, stagingRoot } = runtime.context;
  if (!existsSync(configDir)) mkdirSync(configDir, { recursive: true, mode: 0o700 });
  assertStagingLayout(runtime, false);
  for (const [dir, label] of [
    [dirname(stagingRoot), "The native-login staging namespace"],
    [stagingRoot, "The native-login staging root"],
  ] as const) {
    if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
    assertSafeDirectory(dir, label);
    await runtime.hardenPath(dir);
  }
  assertStagingLayout(runtime, true);
}

export function deleteStage(runtime: NativeProfileRuntime, path: string, identity?: PathIdentity): void {
  if (identity) assertPathIdentity(path, identity, "The native-login staging directory");
  const authPath = join(path, "auth.json");
  let authFd: number | undefined;
  try {
    const flags = process.platform === "win32" ? fsConstants.O_RDWR : fsConstants.O_RDWR | fsConstants.O_NOFOLLOW;
    authFd = openSync(authPath, flags);
    const opened = fstatSync(authFd, { bigint: true });
    const pathEntry = lstatSync(authPath, { bigint: true });
    if (
      !opened.isFile() || !pathEntry.isFile() || pathEntry.isSymbolicLink()
      || opened.dev !== pathEntry.dev || opened.ino !== pathEntry.ino || opened.nlink !== 1n
    ) {
      throw stagingCleanupRequiredError("The staged credential file is not privately owned; plaintext may remain and requires manual cleanup.");
    }
    publishCredentialSync(() => unlinkSync(authPath));
    const unlinked = fstatSync(authFd, { bigint: true });
    if (unlinked.dev !== opened.dev || unlinked.ino !== opened.ino || unlinked.nlink !== 0n) {
      throw stagingCleanupRequiredError("The staged credential file could not be exclusively unlinked; plaintext may remain and requires manual cleanup.");
    }
    ftruncateSync(authFd, 0);
  } catch (error) {
    if (error instanceof NativeProfileError) throw error;
    if (errorCode(error) !== "ENOENT") {
      throw stagingCleanupRequiredError("The staged credential file could not be securely scrubbed; plaintext may remain and requires manual cleanup.");
    }
  } finally {
    try { if (authFd !== undefined) closeSync(authFd); } catch { /* removal below remains required */ }
  }
  if (identity) assertPathIdentity(path, identity, "The native-login staging directory");
  publishCredentialSync(() => runtime.removeStageTree(path));
}

function deleteLegacyStageById(runtime: NativeProfileRuntime, stageId: string, requirePresent = false): void {
  assertStagingLayout(runtime, true);
  const expected = resolve(stagePath(runtime, stageId));
  let stageStat: ReturnType<typeof lstatSync>;
  try {
    stageStat = lstatSync(expected);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      if (requirePresent) throw profileError("STAGING_NOT_FOUND", "The native-login staging session is missing.", 404);
      return;
    }
    throw error;
  }
  if (stageStat.isSymbolicLink() || !stageStat.isDirectory()) {
    throw new NativeProfileError("PROFILE_STORAGE_UNSAFE", "The native-login staging path is not a private directory.", 409, false, true, true);
  }
  const canonicalRoot = resolve(realpathSync.native(runtime.context.stagingRoot));
  const canonicalExpected = resolve(realpathSync.native(expected));
  const rel = relative(canonicalRoot, canonicalExpected);
  if (!rel || rel.startsWith("..") || rel.includes(sep)) {
    throw stagingCleanupRequiredError("The staging path could not be safely removed.");
  }
  deleteStage(runtime, canonicalExpected, pathIdentity(canonicalExpected));
}

export async function cleanupRegisteredStage(
  runtime: NativeProfileRuntime,
  proof: NativeStageProof,
  outcome: Exclude<NativeStageTerminalOutcome, null>,
): Promise<NativeStageCleanupResult> {
  let stageRemoved = false;
  let plaintextMayRemain = true;
  try {
    deleteStage(runtime, proof.path, proof.identity);
    stageRemoved = true;
    plaintextMayRemain = false;
  } catch (error) {
    plaintextMayRemain = error instanceof NativeProfileError ? error.plaintextMayRemain !== false : false;
  }
  if (stageRemoved) {
    try {
      await runtime.stageStore.remove(proof);
      return { removed: true, plaintextMayRemain: false };
    } catch {
      try { await runtime.stageStore.markCleanupRequired(proof, outcome); } catch { /* the cleanup result remains authoritative */ }
      return { removed: false, plaintextMayRemain: false };
    }
  }
  try { await runtime.stageStore.markCleanupRequired(proof, outcome); } catch { /* preserve the plaintext signal */ }
  return { removed: false, plaintextMayRemain };
}

async function sweepRegisteredStageRecord(
  runtime: NativeProfileRuntime,
  record: NativeStageRecordV1,
  counts: NativeStageSweepResult,
): Promise<void> {
  if (record.state === "open" && runtime.now() <= record.leaseExpiresAt) {
    counts.live += 1;
    return;
  }
  const outcome = record.terminalOutcome ?? (record.state === "creating" ? "cancelled" : "expired");
  let proof: NativeStageProof | null;
  try {
    proof = runtime.stageStore.proofForRecord(record, record.state === "creating");
  } catch {
    counts.cleanupFailed += 1;
    counts.plaintextMayRemain = true;
    try { await runtime.stageStore.markCleanupRequired({ record }, outcome); }
    catch { /* fail closed and report the unresolved plaintext boundary */ }
    return;
  }
  if (!proof) {
    try {
      await runtime.stageStore.remove({ record });
      counts.removed += 1;
    } catch {
      counts.cleanupFailed += 1;
    }
    return;
  }
  const cleanup = await cleanupRegisteredStage(runtime, proof, outcome);
  if (cleanup.removed) counts.removed += 1;
  else counts.cleanupFailed += 1;
  counts.plaintextMayRemain ||= cleanup.plaintextMayRemain;
}

function sweepLegacyStageEntry(runtime: NativeProfileRuntime, name: string, counts: NativeStageSweepResult): void {
  const path = stagePath(runtime, name);
  let createdAt: number;
  try {
    const entry = lstatSync(path);
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      counts.cleanupFailed += 1;
      counts.plaintextMayRemain = true;
      return;
    }
    createdAt = entry.mtimeMs;
    try {
      const metadata = JSON.parse(readFileSync(join(path, "stage.json"), "utf8")) as Record<string, unknown>;
      if (typeof metadata.createdAt === "number") createdAt = metadata.createdAt;
    } catch { /* mtime bounds legacy crash residue */ }
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    counts.cleanupFailed += 1;
    counts.plaintextMayRemain = true;
    return;
  }
  if (runtime.now() - createdAt <= LEGACY_STAGE_MAX_AGE_MS) {
    counts.live += 1;
    return;
  }
  try {
    deleteLegacyStageById(runtime, name);
    counts.removed += 1;
  } catch (error) {
    counts.cleanupFailed += 1;
    counts.plaintextMayRemain ||= error instanceof NativeProfileError ? error.plaintextMayRemain !== false : true;
  }
}

export async function sweepStagesLocked(runtime: NativeProfileRuntime): Promise<NativeStageSweepResult> {
  const counts: NativeStageSweepResult = { removed: 0, live: 0, cleanupFailed: 0, plaintextMayRemain: false };
  const records = runtime.stageStore.records();
  const registeredHere = new Set(
    records.filter(record => samePath(record.stagingRoot, runtime.context.stagingRoot)).map(record => record.stageId),
  );
  for (const record of records) await sweepRegisteredStageRecord(runtime, record, counts);
  if (existsSync(runtime.context.stagingRoot)) {
    assertStagingLayout(runtime, true);
    for (const name of readdirSync(runtime.context.stagingRoot)) {
      if (!UUID_RE.test(name) || registeredHere.has(name)) continue;
      sweepLegacyStageEntry(runtime, name, counts);
    }
  }
  return counts;
}

/** Lock-free presence check: absence skips the sweep; any entry or stat failure keeps it fail-closed. */
export function stageSweepRequired(runtime: NativeProfileRuntime): boolean {
  for (const path of [runtime.context.stageRegistryPath, runtime.context.stagingRoot]) {
    try {
      lstatSync(path);
      return true;
    } catch (error) {
      if (errorCode(error) !== "ENOENT") return true;
    }
  }
  return false;
}
