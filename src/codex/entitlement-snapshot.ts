import type { OcxConfig } from "../types";
import { codexCredentialMutationEpoch } from "./credential-mutation-epoch";
import { isRetiredAccountRoster, modelsForCredential, retiredAccountModelsResult } from "./entitlement-cache";
import { resolveCodexEntitlementClientVersion, ultraFastEntitlementClientVersion } from "./entitlement-client-version";
import {
  accountCredentialSnapshot,
  candidateAccountIds,
  type CodexModelEntitlementCredentialSnapshot,
  type CodexModelEntitlementResolveOptions,
  currentCredentialIdentity,
} from "./entitlement-credentials";
import type { CachedAccountModels, CodexAvailableAccessPrograms, NativeRosterCapabilities } from "./entitlement-roster";
import { MAIN_CODEX_ACCOUNT_ID } from "./main-account";
import { isNativeMainCredentialUnavailableError } from "./native-main-admission";
import { loadPersistedCodexRuntime } from "./runtime";

export interface CodexModelEntitlementSnapshot {
  readonly modelsByAccount: ReadonlyMap<string, ReadonlySet<string>>;
  readonly accessProgramsByAccount?: ReadonlyMap<string, ReadonlyMap<string, CodexAvailableAccessPrograms>>;
  readonly availabilityNuxByAccount?: ReadonlyMap<string, ReadonlyMap<string, { message: string }>>;
  readonly ultraFastModelsByAccount?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly capabilitiesByAccount?: ReadonlyMap<string, ReadonlyMap<string, NativeRosterCapabilities>>;
  readonly clientVersionByAccount: ReadonlyMap<string, string>;
  readonly confirmedAccountIds: ReadonlySet<string>;
  readonly credentialIdentities: ReadonlyMap<string, string>;
}

let snapshotAccountModels = new WeakMap<CodexModelEntitlementSnapshot, readonly CachedAccountModels[]>();

export async function resolveCodexModelEntitlements(
  config: Pick<OcxConfig, "codexAccounts">,
  options: CodexModelEntitlementResolveOptions = {},
): Promise<CodexModelEntitlementSnapshot> {
  const mainReadEpoch = options.credentialMutationEpoch ?? codexCredentialMutationEpoch();
  const now = options.now ?? Date.now();
  const fetcher = options.fetcher ?? fetch;
  const trustedVersion = resolveCodexEntitlementClientVersion(null, options.loadPersistedRuntime ?? loadPersistedCodexRuntime);
  const clientVersion = options.ultraFast ? ultraFastEntitlementClientVersion(trustedVersion)
    : resolveCodexEntitlementClientVersion(options.clientVersion, options.loadPersistedRuntime ?? loadPersistedCodexRuntime);
  const allowedAccountIds = candidateAccountIds(config)
    .filter(accountId => !options.excludeAccountIds?.has(accountId));
  const credentialSnapshot = options.credentialSnapshot ?? accountCredentialSnapshot;
  const credentials = options.credentials
    ? [...options.credentials].filter(credential => !options.excludeAccountIds?.has(credential.accountId))
    : (await Promise.all(allowedAccountIds.map(async accountId => {
      try {
        return await credentialSnapshot(accountId, options);
      } catch (error) {
        options.signal?.throwIfAborted();
        // An unavailable stored main contributes no grants to this snapshot.
        if (accountId === MAIN_CODEX_ACCOUNT_ID && isNativeMainCredentialUnavailableError(error)) return null;
        throw error;
      }
    }))).filter((value): value is CodexModelEntitlementCredentialSnapshot => value !== null);
  // The credential phase is the only part the native-main lease fences. The
  // real snapshot releases it as soon as the main token settles; this boundary
  // release keeps the guarantee when a seam snapshot never invokes it.
  options.releaseNativeMainCredentialLease?.();
  const capturedResults = await Promise.all(credentials.map(async credential => ({
    credential,
    result: await modelsForCredential(
      credential,
      fetcher,
      now,
      clientVersion,
      options.ultraFast ? clientVersion : trustedVersion,
      credential.accountId === MAIN_CODEX_ACCOUNT_ID ? mainReadEpoch : options.credentialMutationEpoch,
    ),
  })));
  // A sibling fetch may have kept this snapshot pending after another account was invalidated.
  const results = capturedResults.map(({ credential, result }) => ({
    credential,
    result: isRetiredAccountRoster(result) ? retiredAccountModelsResult(result) : result,
  }));
  const snapshot: CodexModelEntitlementSnapshot = {
    modelsByAccount: new Map(results.map(({ credential, result }) => [credential.accountId, result.models])),
    ultraFastModelsByAccount: new Map(results.flatMap(({ credential, result }) =>
      result.confirmed && result.ultraFastModels ? [[credential.accountId, result.ultraFastModels] as const] : [])),
    capabilitiesByAccount: new Map(results.flatMap(({ credential, result }) => (
      result.confirmed && result.capabilitiesByModel
        ? [[credential.accountId, result.capabilitiesByModel] as const] : []
    ))),
    accessProgramsByAccount: new Map(results.flatMap(({ credential, result }) => (
      result.confirmed && result.accessProgramsByModel
        ? [[credential.accountId, result.accessProgramsByModel] as const] : []
    ))),
    availabilityNuxByAccount: new Map(results.flatMap(({ credential, result }) => (
      result.confirmed && result.availabilityNuxByModel
        ? [[credential.accountId, result.availabilityNuxByModel] as const] : []
    ))),
    clientVersionByAccount: new Map(results.map(({ credential, result }) => (
      [credential.accountId, result.clientVersion]
    ))),
    confirmedAccountIds: new Set(results.flatMap(({ credential, result }) => result.confirmed ? [credential.accountId] : [])),
    credentialIdentities: new Map(results.map(({ credential }) => [credential.accountId, credential.credentialIdentity])),
  };
  snapshotAccountModels.set(snapshot, capturedResults.map(({ result }) => result));
  return snapshot;
}

export function isCodexModelEntitlementSnapshotCurrent(snapshot: CodexModelEntitlementSnapshot): boolean {
  if (snapshotAccountModels.get(snapshot)?.some(isRetiredAccountRoster)) return false;
  for (const [accountId, identity] of snapshot.credentialIdentities) {
    // Re-read each identity at publication to catch concurrent reauthentication.
    if (currentCredentialIdentity(accountId) !== identity) return false;
  }
  return true;
}

export function resetEntitlementSnapshotsForTests(): void {
  snapshotAccountModels = new WeakMap();
}
