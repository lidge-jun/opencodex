import { renameSync } from "node:fs";
import { join } from "node:path";
import { publishCredentialSync } from "../local-credentials/generation";
import {
  assertCurrentIdentity, assertNativeCodexStopped, assertOperationStorageStable, keyForVault, profileError,
  removeOptionalManagedFile, requireVault, writeAndVerifyAuthEnvelope, writeJournal, writeManagedMetadata,
  writeVault, type NativeProfileRuntime,
} from "./native-profile-lock";
import { decideNativeProfileRecovery } from "./native-profile-recovery";
import { sweepStagesLocked } from "./native-profile-stage-cleanup";
import {
  decryptNativeEnvelope, encryptNativeEnvelope, inspectNativeProfileJournal, nativeEnvelopeEmail, nativeIdentityHash,
  nativeProfileSelectorKey, probeNativeProfileRecoveryState, publicNativeProfile, readNativeEnvelopeResult,
  requireFileCredentialStore, serializeNativeProfileJournal, serializeNativeProfileMetadata,
  type NativeEnvelopeSnapshot,
} from "./native-profile-store";
import type {
  NativeMainProfileRecordV1, NativeMainProfileVaultV1, NativeProfileKey, NativeProfileSwitchJournalV1,
} from "./native-profile-types";

function recoveryOutcome(
  runtime: NativeProfileRuntime,
  action: string,
  options: { externallyRefreshed?: boolean; restartRequired?: boolean; quarantineFile?: string } = {},
): Record<string, unknown> {
  return {
    ok: true,
    recovered: true,
    action,
    ...(options.quarantineFile ? { quarantineFile: options.quarantineFile } : {}),
    externallyRefreshed: options.externallyRefreshed ?? false,
    effectiveCodexHome: runtime.context.codexHome,
    restartRequired: options.restartRequired ?? false,
  };
}

function resolveTarget(vault: NativeMainProfileVaultV1, target: string): NativeMainProfileRecordV1 {
  const selectors = new Map<string, NativeMainProfileRecordV1>();
  for (const item of vault.profiles) {
    for (const selector of [item.id, item.label]) {
      const key = nativeProfileSelectorKey(selector);
      if (selectors.has(key)) throw profileError("VAULT_INVALID", "The native-profile vault contains an ambiguous ID or label selector.");
      selectors.set(key, item);
    }
  }
  const profile = selectors.get(nativeProfileSelectorKey(target));
  if (!profile) throw profileError("PROFILE_NOT_FOUND", "The requested native profile does not exist.", 404);
  if (profile.state !== "inactive" || !profile.payload) throw profileError("INVALID_REQUEST", "The requested native profile is already active.", 400);
  return profile;
}

function buildSwitchTransactionPlan(
  runtime: NativeProfileRuntime,
  beforeVault: NativeMainProfileVaultV1,
  sourceProfile: NativeMainProfileRecordV1,
  targetProfile: NativeMainProfileRecordV1,
  source: NativeEnvelopeSnapshot,
  key: NativeProfileKey,
) {
  const timestamp = new Date(runtime.now()).toISOString();
  const sourcePayload = encryptNativeEnvelope(runtime.context, sourceProfile.id, sourceProfile.identityHash, source, key);
  const afterVault = structuredClone(beforeVault);
  const nextSource = afterVault.profiles.find(profile => profile.id === sourceProfile.id)!;
  const nextTarget = afterVault.profiles.find(profile => profile.id === targetProfile.id)!;
  nextSource.state = "inactive";
  nextSource.payload = sourcePayload;
  nextSource.updatedAt = timestamp;
  nextTarget.state = "active";
  nextTarget.payload = null;
  nextTarget.updatedAt = timestamp;
  afterVault.activeProfileId = nextTarget.id;
  afterVault.revision += 1;
  const journal: NativeProfileSwitchJournalV1 = {
    version: 1, transactionId: runtime.uuid(), homeId: runtime.context.homeId, phase: "prepared",
    sourceProfileId: sourceProfile.id, sourceIdentityHash: sourceProfile.identityHash, sourcePayload,
    targetProfileId: targetProfile.id, targetIdentityHash: targetProfile.identityHash, targetPayload: targetProfile.payload!,
    beforeVault: structuredClone(beforeVault), afterVault, createdAt: timestamp,
  };
  serializeNativeProfileMetadata(afterVault);
  for (const phase of ["prepared", "auth-replaced", "vault-committed"] as const) {
    serializeNativeProfileJournal({ ...journal, phase });
  }
  return { afterVault, nextTarget, journal };
}

async function rollbackPreparedSwitch(
  runtime: NativeProfileRuntime,
  beforeVault: NativeMainProfileVaultV1,
  source: NativeEnvelopeSnapshot,
  key: NativeProfileKey,
): Promise<never> {
  try {
    await writeAndVerifyAuthEnvelope(runtime, source, nativeIdentityHash(key.key, source.accountId), key);
    await writeVault(runtime, beforeVault);
    removeOptionalManagedFile(runtime, runtime.context.journalPath);
  } catch {
    throw profileError(
      "AUTH_RESTORE_FAILED",
      "The original native login could not be verified after rollback; the encrypted recovery journal was retained.",
      500,
    );
  }
  throw profileError("SWITCH_ROLLED_BACK", "The native-login switch failed and the exact original login was restored.");
}

export async function switchProfileLocked(
  runtime: NativeProfileRuntime,
  targetSelector: string,
  confirmedStopped = false,
): Promise<Record<string, unknown>> {
  await sweepStagesLocked(runtime);
  requireFileCredentialStore(runtime.context);
  await assertNativeCodexStopped(runtime, confirmedStopped);
  if (probeNativeProfileRecoveryState(runtime.context) !== "none") await recoverProfileLocked(runtime, false);
  const beforeVault = requireVault(runtime);
  let key: NativeProfileKey | null = null;
  let source: NativeEnvelopeSnapshot | null = null;
  let target: NativeEnvelopeSnapshot | null = null;
  let journalPrepared = false;
  let committed = false;
  try {
    key = await keyForVault(runtime, beforeVault);
    source = runtime.readEnvelope(runtime.context.authPath);
    const sourceProfile = assertCurrentIdentity(beforeVault, source, key);
    const targetProfile = resolveTarget(beforeVault, targetSelector);
    target = decryptNativeEnvelope(runtime.context, targetProfile.id, targetProfile.identityHash, targetProfile.payload!, key);
    if (nativeIdentityHash(key.key, target.accountId) !== targetProfile.identityHash) {
      throw profileError("PROFILE_DECRYPT_FAILED", "The selected native profile identity does not match its encrypted record.");
    }
    const { afterVault, nextTarget, journal } = buildSwitchTransactionPlan(runtime, beforeVault, sourceProfile, targetProfile, source, key);
    await writeJournal(runtime, journal);
    journalPrepared = true;
    await runtime.onSwitchBoundary("journal-prepared");
    await writeAndVerifyAuthEnvelope(runtime, target, targetProfile.identityHash, key);
    await runtime.onSwitchBoundary("auth-replaced");
    journal.phase = "auth-replaced";
    await writeJournal(runtime, journal);
    await writeVault(runtime, afterVault);
    committed = true;
    await runtime.onSwitchBoundary("vault-committed");
    journal.phase = "vault-committed";
    await writeJournal(runtime, journal);
    runtime.applyTransition(source.accountId, target.accountId);
    await runtime.onSwitchBoundary("runtime-transition-published");
    removeOptionalManagedFile(runtime, runtime.context.journalPath);
    await runtime.onSwitchBoundary("journal-deleted");
    return {
      ok: true,
      effectiveCodexHome: runtime.context.codexHome,
      activeProfile: publicNativeProfile(nextTarget, nativeEnvelopeEmail(target)),
      restartRequired: true,
    };
  } catch (cause) {
    if (!journalPrepared) throw cause;
    if (committed) throw profileError("RECOVERY_REQUIRED", "The login changed, but final transaction cleanup requires recovery.");
    return await rollbackPreparedSwitch(runtime, beforeVault, source!, key!);
  } finally {
    source?.raw.fill(0);
    target?.raw.fill(0);
    key?.key.fill(0);
  }
}

async function currentOwnershipConfirmed(runtime: NativeProfileRuntime): Promise<boolean> {
  let key: NativeProfileKey | null = null;
  let current: NativeEnvelopeSnapshot | null = null;
  try {
    const vault = runtime.readVault();
    if (!vault) return false;
    key = await keyForVault(runtime, vault);
    current = runtime.readEnvelope(runtime.context.authPath);
    assertCurrentIdentity(vault, current, key);
    return true;
  } catch {
    return false;
  } finally {
    current?.raw.fill(0);
    key?.key.fill(0);
  }
}

async function clearRecoveryBlockLocked(runtime: NativeProfileRuntime): Promise<Record<string, unknown>> {
  if (!(await currentOwnershipConfirmed(runtime))) {
    throw profileError("RECOVERY_REQUIRED", "The quarantined recovery state remains blocked until auth.json matches the active encrypted profile.");
  }
  removeOptionalManagedFile(runtime, runtime.context.recoveryBlockPath);
  return recoveryOutcome(runtime, "confirm-current-owner");
}

async function quarantineInvalidJournalLocked(runtime: NativeProfileRuntime): Promise<Record<string, unknown>> {
  const quarantineFile = `${runtime.context.homeId}.journal.quarantine-${runtime.uuid()}.json`;
  const quarantinePath = join(runtime.context.rootDir, quarantineFile);
  await writeManagedMetadata(runtime, runtime.context.recoveryBlockPath, serializeNativeProfileMetadata({
    version: 1, homeId: runtime.context.homeId, reason: "malformed-journal", quarantineFile, createdAt: new Date(runtime.now()).toISOString(),
  }));
  try {
    publishCredentialSync(() => renameSync(runtime.context.journalPath, quarantinePath));
    await runtime.hardenPath(quarantinePath);
    assertOperationStorageStable(runtime);
  } catch {
    throw profileError("RECOVERY_REQUIRED", "The invalid recovery journal could not be quarantined; the fail-closed recovery marker remains active.");
  }
  if (!(await currentOwnershipConfirmed(runtime))) {
    throw profileError("RECOVERY_REQUIRED", `The invalid recovery journal was quarantined as ${quarantineFile}, but current credential ownership is not confirmed.`);
  }
  removeOptionalManagedFile(runtime, runtime.context.recoveryBlockPath);
  return recoveryOutcome(runtime, "quarantine-invalid-journal", { quarantineFile });
}

async function preserveRefreshedTargetInVault(
  runtime: NativeProfileRuntime,
  journal: NativeProfileSwitchJournalV1,
  currentEnvelope: NativeEnvelopeSnapshot,
  key: NativeProfileKey,
): Promise<NativeMainProfileVaultV1> {
  const rollbackVault = structuredClone(journal.beforeVault);
  const targetProfile = rollbackVault.profiles.find(profile =>
    profile.id === journal.targetProfileId && profile.identityHash === journal.targetIdentityHash && profile.state === "inactive"
  );
  if (!targetProfile) {
    throw profileError("VAULT_INVALID", "Recovery could not preserve the refreshed target login in its inactive profile and made no credential write.");
  }
  const refreshedTargetPayload = encryptNativeEnvelope(runtime.context, targetProfile.id, targetProfile.identityHash, currentEnvelope, key);
  targetProfile.payload = refreshedTargetPayload;
  targetProfile.updatedAt = new Date(runtime.now()).toISOString();
  rollbackVault.revision += 1;
  const preservedJournal = structuredClone(journal);
  preservedJournal.targetPayload = refreshedTargetPayload;
  preservedJournal.beforeVault = structuredClone(rollbackVault);
  await writeJournal(runtime, preservedJournal);
  await writeVault(runtime, rollbackVault);
  return rollbackVault;
}

async function recoverRollbackLocked(
  runtime: NativeProfileRuntime,
  journal: NativeProfileSwitchJournalV1,
  currentEnvelope: NativeEnvelopeSnapshot,
  currentHash: string,
  key: NativeProfileKey,
): Promise<Record<string, unknown>> {
  if (currentHash === journal.sourceIdentityHash) {
    await writeVault(runtime, journal.beforeVault);
    removeOptionalManagedFile(runtime, runtime.context.journalPath);
    return recoveryOutcome(runtime, "rollback-source", { externallyRefreshed: currentEnvelope.digest !== journal.sourcePayload.envelopeSha256 });
  }
  if (currentHash !== journal.targetIdentityHash) {
    throw profileError("RECOVERY_REQUIRED", "Recovery found a third or unknown native identity and made no credential write.");
  }
  const sourceEnvelope = decryptNativeEnvelope(runtime.context, journal.sourceProfileId, journal.sourceIdentityHash, journal.sourcePayload, key);
  try {
    const externallyRefreshed = currentEnvelope.digest !== journal.targetPayload.envelopeSha256;
    const rollbackVault = externallyRefreshed
      ? await preserveRefreshedTargetInVault(runtime, journal, currentEnvelope, key)
      : journal.beforeVault;
    await writeAndVerifyAuthEnvelope(runtime, sourceEnvelope, journal.sourceIdentityHash, key);
    if (!externallyRefreshed) await writeVault(runtime, rollbackVault);
    runtime.applyTransition(currentEnvelope.accountId, sourceEnvelope.accountId);
    removeOptionalManagedFile(runtime, runtime.context.journalPath);
    return recoveryOutcome(runtime, "rollback-source", { externallyRefreshed, restartRequired: true });
  } finally {
    sourceEnvelope.raw.fill(0);
  }
}

async function recoverForwardLocked(
  runtime: NativeProfileRuntime,
  journal: NativeProfileSwitchJournalV1,
  currentEnvelope: NativeEnvelopeSnapshot,
  currentHash: string,
  key: NativeProfileKey,
): Promise<Record<string, unknown>> {
  const observation = currentHash === journal.sourceIdentityHash
    ? { identity: "source" as const, digest: currentEnvelope.digest === journal.sourcePayload.envelopeSha256 ? "exact" as const : "changed" as const }
    : currentHash === journal.targetIdentityHash
      ? { identity: "target" as const, digest: currentEnvelope.digest === journal.targetPayload.envelopeSha256 ? "exact" as const : "changed" as const }
      : { identity: "other" as const, digest: "unknown" as const };
  const decision = decideNativeProfileRecovery(journal.phase, observation);
  if (decision.action === "manual-recovery") {
    throw profileError("RECOVERY_REQUIRED", "Recovery found a third or unknown native identity and made no credential write.");
  }
  if (decision.action === "rollback-source") {
    await writeVault(runtime, journal.beforeVault);
    removeOptionalManagedFile(runtime, runtime.context.journalPath);
    return recoveryOutcome(runtime, decision.action, { externallyRefreshed: decision.externallyRefreshed });
  }
  const sourceEnvelope = decryptNativeEnvelope(runtime.context, journal.sourceProfileId, journal.sourceIdentityHash, journal.sourcePayload, key);
  try {
    await writeVault(runtime, journal.afterVault);
    runtime.applyTransition(sourceEnvelope.accountId, currentEnvelope.accountId);
    removeOptionalManagedFile(runtime, runtime.context.journalPath);
    return recoveryOutcome(runtime, decision.action, { externallyRefreshed: decision.externallyRefreshed, restartRequired: true });
  } finally {
    sourceEnvelope.raw.fill(0);
  }
}

export async function recoverProfileLocked(runtime: NativeProfileRuntime, rollback: boolean): Promise<Record<string, unknown>> {
  const inspection = inspectNativeProfileJournal(runtime.context);
  const recoveryState = probeNativeProfileRecoveryState(runtime.context);
  if (inspection.status === "invalid" || recoveryState === "unreadable") {
    throw profileError("RECOVERY_REQUIRED", "The native-profile recovery state is invalid and requires explicit confirmed rollback quarantine.");
  }
  if (recoveryState === "manual") {
    if (inspection.status !== "missing") throw profileError("RECOVERY_REQUIRED", "Manual native-profile recovery remains pending.");
    return clearRecoveryBlockLocked(runtime);
  }
  const journal = inspection.status === "valid" ? inspection.journal : null;
  if (!journal) return { ok: true, recovered: false, externallyRefreshed: false, effectiveCodexHome: runtime.context.codexHome };
  let key: NativeProfileKey | null = null;
  let current: ReturnType<typeof readNativeEnvelopeResult> | null = null;
  try {
    key = await keyForVault(runtime, journal.beforeVault);
    current = readNativeEnvelopeResult(runtime.context.authPath);
    if (current.status !== "ok") {
      throw profileError("RECOVERY_REQUIRED", "Recovery stopped because the current native login is not readable and confirmed.");
    }
    const currentHash = nativeIdentityHash(key.key, current.envelope.accountId);
    return rollback
      ? await recoverRollbackLocked(runtime, journal, current.envelope, currentHash, key)
      : await recoverForwardLocked(runtime, journal, current.envelope, currentHash, key);
  } finally {
    if (current?.status === "ok") current.envelope.raw.fill(0);
    key?.key.fill(0);
  }
}

export async function recoverEntryLocked(
  runtime: NativeProfileRuntime,
  rollback = false,
  confirmedStopped = false,
): Promise<Record<string, unknown>> {
  requireFileCredentialStore(runtime.context);
  const inspection = inspectNativeProfileJournal(runtime.context);
  if (inspection.status === "invalid") {
    if (!rollback) throw profileError("RECOVERY_REQUIRED", "The invalid native-profile recovery journal requires recover --rollback --yes.");
    await assertNativeCodexStopped(runtime, confirmedStopped);
    return quarantineInvalidJournalLocked(runtime);
  }
  if (rollback && inspection.status === "valid") await assertNativeCodexStopped(runtime, confirmedStopped);
  return recoverProfileLocked(runtime, rollback);
}
