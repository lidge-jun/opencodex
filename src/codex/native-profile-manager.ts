import { existsSync } from "node:fs";
import {
  assertCurrentIdentity, assertNoPendingRecovery, createNativeProfileRuntime, currentProfile, keyForVault,
  UUID_RE, withNativeProfileLock, writeVault, type NativeProfileListResult, type NativeProfileManagerOptions,
  type NativeProfileRuntime, type NativeProfileSwitchBoundary, type NativeStageCleanupResult,
  type NativeStageSweepResult,
} from "./native-profile-lock";
import { stageSweepRequired, sweepStagesLocked } from "./native-profile-stage-cleanup";
import { cancelStageLocked, finishStageLocked, heartbeatStageLocked, prepareStageLocked } from "./native-profile-stage-lifecycle";
import { recoverEntryLocked, switchProfileLocked } from "./native-profile-transactions";
import {
  assertUniqueNativeProfileLabel, decryptNativeEnvelope, nativeEnvelopeEmail, nativeIdentityHash, nativeIdentityHint,
  nextNativeProfileLabel, probeNativeProfileRecoveryState, publicNativeProfile, readNativeProfileVault,
  requireFileCredentialStore, resolveNativeCredentialStoreMode, validateNativeProfileLabel,
  type NativeEnvelopeSnapshot, type NativeProfileContext,
} from "./native-profile-store";
import { NativeProfileError, type NativeMainProfileVaultV1, type NativeProfileKey, type NativeProfilePublic } from "./native-profile-types";

export type {
  NativeProfileListResult, NativeProfileManagerOptions, NativeProfileSwitchBoundary,
  NativeStageCleanupResult, NativeStageSweepResult,
};

async function inspectDoctorStagingSweep(runtime: NativeProfileRuntime): Promise<"ok" | "cleanup-required" | "unreadable"> {
  try {
    return (await sweepStagesLocked(runtime)).cleanupFailed > 0 ? "cleanup-required" : "ok";
  } catch (error) {
    return error instanceof NativeProfileError && error.code === "STAGING_CLEANUP_REQUIRED" ? "cleanup-required" : "unreadable";
  }
}

async function inspectDoctorKeyStore(
  runtime: NativeProfileRuntime,
  vaultStatus: "ok" | "missing" | "invalid",
): Promise<"available" | "missing-key" | "unavailable"> {
  try {
    const key = await runtime.keyProvider.get(runtime.context.homeId);
    if (vaultStatus !== "missing" && !key) return "missing-key";
    if (key) key.key.fill(0);
    return "available";
  } catch {
    return "unavailable";
  }
}

function inspectDoctorStagingCount(runtime: NativeProfileRuntime): number | null {
  try {
    let count = runtime.stageStore.records().length;
    if (existsSync(runtime.context.stagingRoot)) {
      const entries = Array.from(new Bun.Glob("*").scanSync({ cwd: runtime.context.stagingRoot, onlyFiles: false }));
      count += entries.filter(name => !UUID_RE.test(name) || !runtime.stageStore.recordForStage(name)).length;
    }
    return count;
  } catch {
    return null;
  }
}

function upsertRegisteredVault(
  runtime: NativeProfileRuntime,
  vault: NativeMainProfileVaultV1 | null,
  envelope: NativeEnvelopeSnapshot,
  key: NativeProfileKey,
  requested: string | undefined,
): NativeMainProfileVaultV1 {
  const identityHash = nativeIdentityHash(key.key, envelope.accountId);
  const timestamp = new Date(runtime.now()).toISOString();
  if (!vault) {
    const id = runtime.uuid();
    const label = requested ?? nextNativeProfileLabel(null);
    assertUniqueNativeProfileLabel({ profiles: [] }, label, undefined, [id]);
    return {
      version: 1, revision: 1, homeId: runtime.context.homeId, activeProfileId: id,
      profiles: [{
        id, label, identityHash, identityHint: nativeIdentityHint(identityHash),
        state: "active", payload: null, createdAt: timestamp, updatedAt: timestamp,
      }],
    };
  }
  const active = assertCurrentIdentity(vault, envelope, key);
  const label = requested ?? active.label;
  assertUniqueNativeProfileLabel(vault, label, active.id);
  active.label = label;
  active.updatedAt = timestamp;
  vault.revision += 1;
  return vault;
}

export class NativeProfileManager {
  readonly context: NativeProfileContext;
  private readonly runtime: NativeProfileRuntime;

  constructor(options: NativeProfileManagerOptions = {}) {
    this.runtime = createNativeProfileRuntime(options);
    this.context = this.runtime.context;
  }

  private get atomicWrite() { return this.runtime.atomicWrite; }
  private set atomicWrite(writer: NativeProfileRuntime["atomicWrite"]) { this.runtime.atomicWrite = writer; }

  /** Without a label, a new profile gets the next free `account-N` and a registered one keeps its label. */
  async register(labelInput?: string): Promise<{ effectiveCodexHome: string; profile: NativeProfilePublic }> {
    return withNativeProfileLock(this.runtime, async () => {
      assertNoPendingRecovery(this.runtime);
      requireFileCredentialStore(this.context);
      const requested = labelInput?.trim() ? validateNativeProfileLabel(labelInput) : undefined;
      let envelope: NativeEnvelopeSnapshot | null = null;
      let key: NativeProfileKey | null = null;
      try {
        envelope = this.runtime.readEnvelope(this.context.authPath);
        const existingVault = this.runtime.readVault();
        key = await keyForVault(this.runtime, existingVault);
        const vault = upsertRegisteredVault(this.runtime, existingVault, envelope, key, requested);
        await writeVault(this.runtime, vault);
        return { effectiveCodexHome: this.context.codexHome, profile: publicNativeProfile(currentProfile(vault), nativeEnvelopeEmail(envelope)) };
      } finally {
        envelope?.raw.fill(0);
        key?.key.fill(0);
      }
    });
  }

  async list(): Promise<NativeProfileListResult> {
    const vault = readNativeProfileVault(this.context);
    const emails = vault ? await this.profileEmails(vault) : undefined;
    return {
      effectiveCodexHome: this.context.codexHome,
      activeProfileId: vault?.activeProfileId ?? null,
      profiles: vault?.profiles.map(profile => publicNativeProfile(profile, emails?.get(profile.id))) ?? [],
    };
  }

  /** Display only: an address that cannot be read or does not belong to the recorded identity is left out. */
  private async profileEmails(vault: NativeMainProfileVaultV1): Promise<Map<string, string>> {
    const emails = new Map<string, string>();
    let key: NativeProfileKey | null = null;
    try {
      key = vault.profiles.length > 0 ? await this.runtime.keyProvider.get(this.context.homeId) : null;
    } catch { /* the list still works while the OS credential store is unavailable */ }
    if (!key) return emails;
    try {
      for (const profile of vault.profiles) {
        let envelope: NativeEnvelopeSnapshot | null = null;
        try {
          envelope = profile.payload
            ? decryptNativeEnvelope(this.context, profile.id, profile.identityHash, profile.payload, key)
            : this.runtime.readEnvelope(this.context.authPath);
          const email = nativeIdentityHash(key.key, envelope.accountId) === profile.identityHash ? nativeEnvelopeEmail(envelope) : undefined;
          if (email) emails.set(profile.id, email);
        } catch { /* one unreadable envelope does not hide the others */ } finally {
          envelope?.raw.fill(0);
        }
      }
    } finally {
      key.key.fill(0);
    }
    return emails;
  }

  async doctor(): Promise<Record<string, unknown>> {
    return withNativeProfileLock(this.runtime, async () => {
      let stagingSweep = await inspectDoctorStagingSweep(this.runtime);
      const mode = (() => {
        try { return resolveNativeCredentialStoreMode(this.context); } catch { return "unknown"; }
      })();
      const auth = this.runtime.readEnvelopeResult(this.context.authPath);
      try {
        let vault: NativeMainProfileVaultV1 | null = null;
        let vaultStatus: "ok" | "missing" | "invalid" = "missing";
        try {
          vault = this.runtime.readVault();
          vaultStatus = vault ? "ok" : "missing";
        } catch {
          vaultStatus = "invalid";
        }
        const keyStore = await inspectDoctorKeyStore(this.runtime, vaultStatus);
        const stagingCount = inspectDoctorStagingCount(this.runtime);
        if (stagingCount === null) stagingSweep = "unreadable";
        const recoveryState = probeNativeProfileRecoveryState(this.context);
        return {
          effectiveCodexHome: this.context.codexHome, credentialStoreMode: mode, supported: mode === "file",
          authStatus: auth.status, keyStore, vaultStatus,
          profileCount: vaultStatus === "invalid" ? null : vault?.profiles.length ?? 0,
          activeProfileId: vault?.activeProfileId ?? null,
          recoveryPending: recoveryState !== "none", recoveryState, stagingSweep, stagingCount,
        };
      } finally {
        if (auth.status === "ok") auth.envelope.raw.fill(0);
      }
    });
  }

  stageSweepRequired(): boolean { return stageSweepRequired(this.runtime); }
  sweepStages(): Promise<NativeStageSweepResult> { return withNativeProfileLock(this.runtime, () => sweepStagesLocked(this.runtime)); }
  prepareStage() { return withNativeProfileLock(this.runtime, () => prepareStageLocked(this.runtime)); }
  heartbeatStage(stageId: string, writerToken: string) { return withNativeProfileLock(this.runtime, () => heartbeatStageLocked(this.runtime, stageId, writerToken)); }
  finishStage(stageId: string, writerToken: string, labelInput?: string) { return withNativeProfileLock(this.runtime, () => finishStageLocked(this.runtime, stageId, writerToken, labelInput)); }
  cancelStage(stageId: string, writerToken: string) { return withNativeProfileLock(this.runtime, () => cancelStageLocked(this.runtime, stageId, writerToken)); }
  switch(targetSelector: string, confirmedStopped = false) { return withNativeProfileLock(this.runtime, () => switchProfileLocked(this.runtime, targetSelector, confirmedStopped)); }
  recover(rollback = false, confirmedStopped = false) { return withNativeProfileLock(this.runtime, () => recoverEntryLocked(this.runtime, rollback, confirmedStopped)); }
}
