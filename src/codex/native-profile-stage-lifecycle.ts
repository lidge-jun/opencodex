import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  assertCurrentIdentity, assertNoPendingRecovery, assertPathIdentity, currentProfile, keyForVault, profileError,
  requireVault, writeVault, type NativeProfileRuntime, type NativeStageCleanupResult,
} from "./native-profile-lock";
import {
  cleanupRegisteredStage, ensureStagingRoot, stagingCleanupRequiredError, sweepStagesLocked,
} from "./native-profile-stage-cleanup";
import { NATIVE_STAGE_HEARTBEAT_INTERVAL_MS, type NativeProfileStageStore, type NativeStageProof } from "./native-profile-stage-store";
import {
  assertUniqueNativeProfileLabel, encryptNativeEnvelope, MAX_NATIVE_PROFILES, nativeEnvelopeEmail, nativeIdentityHash,
  nativeIdentityHint, nextNativeProfileLabel, publicNativeProfile, readNativeEnvelope, requireFileCredentialStore,
  serializeNativeProfileMetadata, validateNativeProfileLabel, type NativeEnvelopeSnapshot,
} from "./native-profile-store";
import {
  NativeProfileError, type NativeMainProfileRecordV1, type NativeMainProfileVaultV1, type NativeProfileKey,
  type NativeProfilePublic,
} from "./native-profile-types";

type StageReservation = Awaited<ReturnType<NativeProfileStageStore["reserve"]>>;

async function verifyActiveStage(runtime: NativeProfileRuntime, stageId: string, writerToken: string): Promise<NativeStageProof> {
  const proof = runtime.stageStore.verify(stageId, writerToken);
  if (!proof.expired) return proof;
  const cleanup = await cleanupRegisteredStage(runtime, proof, "expired");
  throw new NativeProfileError(
    "STAGING_EXPIRED",
    "The native-login staging lease expired.",
    410,
    false,
    cleanup.removed ? undefined : true,
    cleanup.plaintextMayRemain,
  );
}

async function writeStageDirectoryFiles(runtime: NativeProfileRuntime, reservation: StageReservation): Promise<void> {
  mkdirSync(reservation.stagingCodexHome, { mode: 0o700 });
  await runtime.hardenPath(reservation.stagingCodexHome);
  const configPath = join(reservation.stagingCodexHome, "config.toml");
  writeFileSync(configPath, 'cli_auth_credentials_store = "file"\n', { mode: 0o600 });
  await runtime.hardenPath(configPath);
  const stageJsonPath = join(reservation.stagingCodexHome, "stage.json");
  writeFileSync(stageJsonPath, `${JSON.stringify({
    version: 2, stageId: reservation.stageId, leaseId: reservation.leaseId, homeId: runtime.context.homeId, createdAt: runtime.now(),
  }, null, 2)}\n`, { mode: 0o600 });
  await runtime.hardenPath(stageJsonPath);
}

async function abortStageReservation(runtime: NativeProfileRuntime, reservation: StageReservation | null): Promise<boolean> {
  if (!reservation) return false;
  const record = runtime.stageStore.recordForStage(reservation.stageId);
  if (!record) return false;
  try {
    const proof = runtime.stageStore.proofForRecord(record, true);
    if (!proof) {
      await runtime.stageStore.remove({ record });
      return false;
    }
    return (await cleanupRegisteredStage(runtime, proof, "cancelled")).plaintextMayRemain;
  } catch {
    return true;
  }
}

function rethrowPreparedStageError(error: unknown, plaintextMayRemain: boolean): never {
  if (error instanceof NativeProfileError) {
    throw new NativeProfileError(
      error.code, error.message, error.status, error.retryable,
      plaintextMayRemain || error.cleanupRequired === true ? true : undefined,
      plaintextMayRemain || error.plaintextMayRemain === true,
    );
  }
  if (plaintextMayRemain) throw stagingCleanupRequiredError("Native-login staging failed and plaintext may remain.");
  throw error;
}

export async function prepareStageLocked(runtime: NativeProfileRuntime) {
  assertNoPendingRecovery(runtime);
  const sweep = await sweepStagesLocked(runtime);
  if (sweep.plaintextMayRemain) {
    throw stagingCleanupRequiredError("An expired native-login staging session could not be securely removed.", { retryable: true });
  }
  requireFileCredentialStore(runtime.context);
  const vault = requireVault(runtime);
  let key: NativeProfileKey | null = null;
  let current: NativeEnvelopeSnapshot | null = null;
  let reservation: StageReservation | null = null;
  try {
    key = await keyForVault(runtime, vault);
    current = runtime.readEnvelope(runtime.context.authPath);
    assertCurrentIdentity(vault, current, key);
    await ensureStagingRoot(runtime);
    reservation = await runtime.stageStore.reserve(runtime.context.stagingRoot);
    await writeStageDirectoryFiles(runtime, reservation);
    await runtime.stageStore.activate(reservation);
    return {
      stageId: reservation.stageId,
      writerToken: reservation.writerToken,
      stagingCodexHome: reservation.stagingCodexHome,
      effectiveCodexHome: runtime.context.codexHome,
      leaseExpiresAt: reservation.leaseExpiresAt,
      heartbeatIntervalMs: NATIVE_STAGE_HEARTBEAT_INTERVAL_MS,
    };
  } catch (error) {
    rethrowPreparedStageError(error, await abortStageReservation(runtime, reservation));
  } finally {
    current?.raw.fill(0);
    key?.key.fill(0);
  }
}

export async function heartbeatStageLocked(
  runtime: NativeProfileRuntime,
  stageId: string,
  writerToken: string,
): Promise<{ ok: true; leaseExpiresAt: number }> {
  const proof = await verifyActiveStage(runtime, stageId, writerToken);
  return { ok: true, leaseExpiresAt: await runtime.stageStore.heartbeat(proof) };
}

function preflightImportedVaultSwitches(
  prospectiveVault: NativeMainProfileVaultV1,
  currentProfileId: string,
  currentSourcePayload: NativeMainProfileRecordV1["payload"],
): void {
  const currentActivePreflight = structuredClone(prospectiveVault);
  currentActivePreflight.revision = Number.MAX_SAFE_INTEGER;
  serializeNativeProfileMetadata(currentActivePreflight);
  for (const inactiveProfile of prospectiveVault.profiles.filter(item => item.state === "inactive")) {
    const activePlacement = structuredClone(prospectiveVault);
    activePlacement.revision = Number.MAX_SAFE_INTEGER;
    const nextCurrent = activePlacement.profiles.find(item => item.id === currentProfileId)!;
    const nextActive = activePlacement.profiles.find(item => item.id === inactiveProfile.id)!;
    nextCurrent.state = "inactive";
    nextCurrent.payload = currentSourcePayload;
    nextActive.state = "active";
    nextActive.payload = null;
    activePlacement.activeProfileId = nextActive.id;
    serializeNativeProfileMetadata(activePlacement);
  }
}

async function importStagedProfileLocked(
  runtime: NativeProfileRuntime,
  ownedStage: NativeStageProof,
  labelInput?: string,
): Promise<{ effectiveCodexHome: string; profile: NativeProfilePublic; plaintextMayRemain: false }> {
  let target: NativeEnvelopeSnapshot | null = null;
  let current: NativeEnvelopeSnapshot | null = null;
  let key: NativeProfileKey | null = null;
  try {
    assertNoPendingRecovery(runtime);
    requireFileCredentialStore(runtime.context);
    const requested = labelInput?.trim() ? validateNativeProfileLabel(labelInput) : undefined;
    target = readNativeEnvelope(join(ownedStage.path, "auth.json"));
    assertPathIdentity(ownedStage.path, ownedStage.identity, "The native-login staging directory");
    current = readNativeEnvelope(runtime.context.authPath);
    const vault = requireVault(runtime);
    if (vault.profiles.length >= MAX_NATIVE_PROFILES) {
      throw profileError("INVALID_REQUEST", "Native profiles are limited to 32 entries.", 400);
    }
    key = await keyForVault(runtime, vault);
    assertCurrentIdentity(vault, current, key);
    const id = runtime.uuid();
    const label = requested ?? nextNativeProfileLabel(vault);
    assertUniqueNativeProfileLabel(vault, label, undefined, [id]);
    const identityHash = nativeIdentityHash(key.key, target.accountId);
    if (vault.profiles.some(profile => profile.identityHash === identityHash)) {
      throw profileError("PROFILE_ALREADY_EXISTS", "That native identity is already registered.");
    }
    const timestamp = new Date(runtime.now()).toISOString();
    const active = currentProfile(vault);
    const currentSourcePayload = encryptNativeEnvelope(runtime.context, active.id, active.identityHash, current, key);
    const profile: NativeMainProfileRecordV1 = {
      id, label, identityHash, identityHint: nativeIdentityHint(identityHash), state: "inactive",
      payload: encryptNativeEnvelope(runtime.context, id, identityHash, target, key),
      createdAt: timestamp, updatedAt: timestamp,
    };
    const prospectiveVault = structuredClone(vault);
    prospectiveVault.profiles.push(profile);
    prospectiveVault.revision += 1;
    preflightImportedVaultSwitches(prospectiveVault, active.id, currentSourcePayload);
    await writeVault(runtime, prospectiveVault);
    return { effectiveCodexHome: runtime.context.codexHome, profile: publicNativeProfile(profile, nativeEnvelopeEmail(target)), plaintextMayRemain: false };
  } finally {
    target?.raw.fill(0);
    current?.raw.fill(0);
    key?.key.fill(0);
  }
}

function throwStageImportFailure(operationError: unknown, cleanup: NativeStageCleanupResult): never {
  if (operationError instanceof NativeProfileError) {
    throw new NativeProfileError(
      operationError.code, operationError.message, operationError.status, operationError.retryable,
      cleanup.removed ? operationError.cleanupRequired : true, cleanup.plaintextMayRemain,
    );
  }
  throw new NativeProfileError(
    "INTERNAL_ERROR",
    cleanup.removed ? "The native profile import failed." : "The native profile import failed and its staging session could not be securely removed.",
    500, false, cleanup.removed ? undefined : true, cleanup.plaintextMayRemain,
  );
}

export async function finishStageLocked(
  runtime: NativeProfileRuntime,
  stageId: string,
  writerToken: string,
  labelInput?: string,
): Promise<{ effectiveCodexHome: string; profile: NativeProfilePublic; plaintextMayRemain: false }> {
  const ownedStage = await verifyActiveStage(runtime, stageId, writerToken);
  let operationFailed = false;
  let operationError: unknown;
  let importCommitted = false;
  let result: { effectiveCodexHome: string; profile: NativeProfilePublic; plaintextMayRemain: false } | undefined;
  try {
    result = await importStagedProfileLocked(runtime, ownedStage, labelInput);
    importCommitted = true;
  } catch (error) {
    operationFailed = true;
    operationError = error;
  }
  const cleanup = await cleanupRegisteredStage(runtime, ownedStage, importCommitted ? "imported" : "rejected");
  if (operationFailed) throwStageImportFailure(operationError, cleanup);
  if (!cleanup.removed) {
    throw stagingCleanupRequiredError(
      importCommitted
        ? "The native profile was imported, but its staging session could not be securely removed. Do not retry the import; cancel it explicitly."
        : "The native-login staging session could not be securely removed; cancel it explicitly.",
      { cleanupRequired: importCommitted ? undefined : true, plaintextMayRemain: cleanup.plaintextMayRemain },
    );
  }
  return result!;
}

export async function cancelStageLocked(
  runtime: NativeProfileRuntime,
  stageId: string,
  writerToken: string,
): Promise<NativeStageCleanupResult> {
  const proof = runtime.stageStore.verify(stageId, writerToken, true, true);
  const cleanup = await cleanupRegisteredStage(runtime, proof, proof.record.terminalOutcome ?? "cancelled");
  if (!cleanup.removed) {
    throw stagingCleanupRequiredError("The native-login staging session could not be securely removed.", {
      retryable: true, plaintextMayRemain: cleanup.plaintextMayRemain,
    });
  }
  return cleanup;
}
