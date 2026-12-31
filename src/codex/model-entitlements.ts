import type { OcxConfig } from "../types";
import { beginCodexAccountGenerationLiveCheck, readCodexAccountRecord } from "./account-store";
import {
  ACCOUNT_GATED_NATIVE_OPENAI_MODELS,
  NATIVE_GPT6_ASTRA_MODEL,
  SUPPORTED_NATIVE_OPENAI_SLUGS,
} from "./catalog/native-models";
import { codexCredentialMutationEpoch } from "./credential-mutation-epoch";
import {
  CodexDaybreakSelectionError,
  DAYBREAK_BLUE_ALIAS,
  rosterDaybreakModels,
  selectCodexDaybreakModel,
  sortCodexDaybreakModels,
} from "./daybreak-model-choice";
import {
  cachedAccountModels,
  cachedAccountRosters,
  invalidateCodexModelEntitlementsForAccount,
  isRetiredAccountRoster,
  modelsForCredential,
  resetAccountRostersForTests,
  seedCodexModelEntitlementsForTests,
} from "./entitlement-cache";
import {
  ACCOUNT_GATED_NATIVE_MODEL_MINIMUM_CLIENT_VERSIONS,
  compareClientVersions,
  isUsableCodexClientVersion,
  memoizedPersistedRuntimeVersion,
  resetEntitlementClientVersionMemoForTests,
  resolveCodexEntitlementClientVersion,
  ultraFastEntitlementClientVersion,
} from "./entitlement-client-version";
import {
  candidateAccountIds,
  type CodexModelEntitlementCredentialSnapshot,
  type CodexModelEntitlementResolveOptions,
  credentialFingerprint,
  credentialIdentityResolver,
  DIRECT_CALLER_ACCOUNT_PREFIX,
  directCallerCredential,
} from "./entitlement-credentials";
import {
  type CodexEntitlementFreshnessOptions,
  codexEntitlementNegativeMemoForTests,
  type CodexModelEntitlementStatus,
  resetEntitlementFreshnessForTests,
} from "./entitlement-freshness";
import { type CodexModelEntitlementSnapshot, resetEntitlementSnapshotsForTests } from "./entitlement-snapshot";
import { currentMainBearerMatches, getMainAccountToken, MAIN_CODEX_ACCOUNT_ID } from "./main-account";
import { tryAcquireNativeMainProfileClaim } from "./native-main-admission";
import {
  CODEX_ROSTER_DISCOVERY_CLIENT_VERSION,
  type CodexNativeRosterDiscoveryOptions,
  type CodexNativeRosterDiscoveryOutcome,
  resetCodexNativeRosterDiscoveryForTests,
} from "./native-roster-discovery";
import {
  clearObservedCodexModelDenial,
  observedDeniedCodexAccountIdsForModel,
  recordObservedCodexModelDenial,
  setObservedDenialGenerationCheck,
  resetObservedCodexModelDenialsForTests,
} from "./observed-model-denials";

export {
  ACCOUNT_GATED_NATIVE_MODEL_MINIMUM_CLIENT_VERSIONS,
  GATED_MODEL_CLIENT_VERSION_FLOOR,
  compareClientVersionsForTests,
  composeGatedClientVersionFloorForTests,
  deriveGatedClientVersionFloor,
  isUsableCodexClientVersion,
  resolveCodexEntitlementClientVersion,
  ULTRA_FAST_CLIENT_VERSION_FLOOR,
  ultraFastEntitlementClientVersion,
} from "./entitlement-client-version";
export {
  CODEX_ROSTER_DISCOVERY_CLIENT_VERSION,
  type CodexEntitlementFreshnessOptions,
  codexEntitlementNegativeMemoForTests,
  type CodexModelEntitlementCredentialSnapshot,
  type CodexModelEntitlementResolveOptions,
  type CodexModelEntitlementSnapshot,
  type CodexModelEntitlementStatus,
  type CodexNativeRosterDiscoveryOptions,
  type CodexNativeRosterDiscoveryOutcome,
  invalidateCodexModelEntitlementsForAccount,
  resetCodexNativeRosterDiscoveryForTests,
  seedCodexModelEntitlementsForTests,
};
export { ensureCodexEntitlementFreshness, getCodexModelEntitlementStatus } from "./entitlement-freshness";
export type { CodexAvailableAccessPrograms, CodexModelEntitlementProvenance, NativeRosterCapabilities } from "./entitlement-roster";
export { isCodexModelEntitlementSnapshotCurrent, resolveCodexModelEntitlements } from "./entitlement-snapshot";
export { discoverCodexNativeRoster } from "./native-roster-discovery";

export type CodexModelEntitlementState = "granted" | "denied" | "unknown";

function codexModelEntitlementStateForRoster(
  models: ReadonlySet<string> | undefined,
  confirmed: boolean,
  clientVersion: string | undefined,
  modelId: string,
): CodexModelEntitlementState {
  if (!models || !confirmed) return "unknown";
  // Positive evidence is authoritative regardless of which client version asked for it.
  if (models.has(modelId)) return "granted";
  const minimum = ACCOUNT_GATED_NATIVE_MODEL_MINIMUM_CLIENT_VERSIONS.get(modelId);
  if (minimum && (!clientVersion || compareClientVersions(clientVersion, minimum) < 0)) {
    return "unknown";
  }
  return "denied";
}

/** Per-account tri-state authority. Positive projections admit only `granted`. */
export function codexModelEntitlementStateForAccount(
  snapshot: CodexModelEntitlementSnapshot,
  accountId: string,
  modelId: string,
): CodexModelEntitlementState {
  return codexModelEntitlementStateForRoster(
    snapshot.modelsByAccount.get(accountId),
    snapshot.confirmedAccountIds.has(accountId),
    snapshot.clientVersionByAccount?.get(accountId),
    modelId,
  );
}

/** Roster discovery can omit credentials, so a pool refusal speaks only for the accounts it checked. */
export function modelGrantRefusalMessage(
  snapshot: CodexModelEntitlementSnapshot | undefined,
  modelId: string | undefined,
  accountId?: string,
): string {
  if (accountId !== undefined) {
    return snapshot && modelId && codexModelEntitlementStateForAccount(snapshot, accountId, modelId) === "denied"
      ? "Selected Codex account does not support this model"
      : "OpenCodex could not confirm access to this model for the selected Codex account. Check its model list.";
  }
  if (snapshot && modelId && snapshot.modelsByAccount.size > 0
    && [...snapshot.modelsByAccount.keys()].every(id => codexModelEntitlementStateForAccount(snapshot, id, modelId) === "denied")) {
    return "None of the checked Codex account model lists include this model.";
  }
  return "OpenCodex could not confirm access to this model for an eligible Codex account. Check the account model lists.";
}

type StoredDaybreakIdentity = Pick<CodexModelEntitlementCredentialSnapshot, "accountId" | "credentialIdentity">;

/** Recheck the current roster and credential after pacing/backoff, without fetching or refreshing a token. */
export function daybreakGrantStillCurrent(
  headers: Headers, model: string, stored?: StoredDaybreakIdentity,
  now = Date.now(), version = resolveCodexEntitlementClientVersion(), native = false,
): boolean {
  const credential = directCallerCredential(headers);
  if (!credential) return false;
  const source = stored ?? credential;
  const roster = cachedAccountModels(source.accountId, version);
  if (!roster?.confirmed || roster.expiresAt <= now || roster.credentialIdentity !== source.credentialIdentity
    || roster.credentialFingerprint !== credentialFingerprint(credential) || (!native && !roster.models.has(DAYBREAK_BLUE_ALIAS))
    || !roster.models.has(model) || !roster.accessProgramsByModel?.get(model)?.cyber?.includes("daybreak_blue")) return false;
  if (!stored) return true;
  if (stored.accountId === MAIN_CODEX_ACCOUNT_ID) {
    const lease = tryAcquireNativeMainProfileClaim();
    if (!lease) return false;
    try { return currentMainBearerMatches(credential.accessToken, credential.chatgptAccountId, now); }
    finally { lease.release(); }
  }
  const record = readCodexAccountRecord(stored.accountId);
  return !!record?.credential && record.deletedAt == null && record.credential.expiresAt > now
    && record.credential.accessToken === credential.accessToken && record.credential.chatgptAccountId === credential.chatgptAccountId
    && `pool:${record.generation}:${credential.chatgptAccountId}` === stored.credentialIdentity;
}

export async function hasCredentialDaybreakGrant(headers: Headers, preferred?: string, native = false): Promise<boolean> {
  try {
    await resolveCredentialDaybreakModel(headers, preferred, { native });
    return true;
  } catch (error) {
    if (error instanceof CodexDaybreakSelectionError) return false;
    throw error;
  }
}

export async function resolveCredentialDaybreakModel(
  headers: Headers,
  preferred?: string,
  options: Pick<CodexModelEntitlementResolveOptions, "fetcher" | "now" | "clientVersion"> & {
    stored?: StoredDaybreakIdentity;
    native?: boolean;
  } = {},
): Promise<string> {
  const mainReadEpoch = options.stored?.accountId === MAIN_CODEX_ACCOUNT_ID ? codexCredentialMutationEpoch() : undefined;
  const credential = directCallerCredential(headers);
  if (!credential) return selectCodexDaybreakModel([], preferred);
  const version = resolveCodexEntitlementClientVersion(options.clientVersion);
  const exact = options.stored ? { ...credential, ...options.stored } : credential;
  const fingerprint = credentialFingerprint(credential);
  const roster = await modelsForCredential(exact, options.fetcher ?? fetch, options.now ?? Date.now(),
    version, version, mainReadEpoch, fingerprint);
  if (roster.credentialFingerprint !== fingerprint || isRetiredAccountRoster(roster)) return selectCodexDaybreakModel([], preferred);
  return selectCodexDaybreakModel(rosterDaybreakModels(roster, options.native ? preferred : undefined), preferred);
}

export function cachedCodexDaybreakModelOptions(config: OcxConfig): string[] {
  const provider = config.providers.openai;
  if (!provider || provider.disabled) return [];
  const accounts = new Set(candidateAccountIds(config));
  const pool = provider.codexAccountMode !== "direct";
  const currentIdentity = credentialIdentityResolver();
  const result = new Set<string>();
  const now = Date.now();
  const version = resolveCodexEntitlementClientVersion();
  for (const [accountId, entry] of cachedAccountRosters()) {
    if (!accounts.has(accountId) || !entry.confirmed || entry.expiresAt <= now || entry.clientVersion !== version
      || config.pausedCodexAccountIds?.includes(accountId)) continue;
    const main = accountId === MAIN_CODEX_ACCOUNT_ID;
    if ((main && pool && config.codexPool?.poolOnly) || (!main && !pool)) continue;
    const lease = main ? tryAcquireNativeMainProfileClaim() : undefined;
    if (main && !lease) continue;
    try {
      if (currentIdentity(accountId) !== entry.credentialIdentity) continue;
      for (const model of rosterDaybreakModels(entry)) result.add(model);
    } finally {
      lease?.release();
    }
  }
  return sortCodexDaybreakModels(result);
}

/** A late Auto choice must not bypass the Pool roster check or trigger account selection.
 * Never refresh credentials or fetch a roster merely to upgrade a request. */
export function cachedUltraFastGrant(accountId: string, modelId: string, now: number, headers: Headers): boolean {
  const roster = cachedAccountModels(accountId, ultraFastEntitlementClientVersion());
  if (!roster?.confirmed || roster.expiresAt <= now || isRetiredAccountRoster(roster) || !roster.ultraFastModels?.has(modelId)) return false;
  const credential = directCallerCredential(headers);
  return !!credential && roster.credentialFingerprint === credentialFingerprint(credential);
}

/** Observed Ultra Fast models per configured account, read from the roster cache only. */
export function cachedCodexUltraFastModelsByAccount(config: OcxConfig): ReadonlyMap<string, readonly string[]> {
  const result = new Map<string, readonly string[]>();
  const currentIdentity = credentialIdentityResolver();
  const now = Date.now();
  const version = ultraFastEntitlementClientVersion();
  for (const accountId of candidateAccountIds(config)) {
    const entry = cachedAccountModels(accountId, version);
    if (!entry?.confirmed || entry.expiresAt <= now || isRetiredAccountRoster(entry)) continue;
    const main = accountId === MAIN_CODEX_ACCOUNT_ID;
    const lease = main ? tryAcquireNativeMainProfileClaim() : undefined;
    if (main && !lease) continue;
    try {
      if (currentIdentity(accountId) !== entry.credentialIdentity) continue;
      if (main) {
        const token = getMainAccountToken();
        if (!token || !entry.credentialFingerprint || entry.credentialFingerprint !== credentialFingerprint(token)) continue;
      }
      result.set(accountId, [...(entry.ultraFastModels ?? [])].sort());
    } finally {
      lease?.release();
    }
  }
  return result;
}

/** Confirm the tier from the exact caller credential, without reading a stored profile. */
export async function isDirectCallerEntitledToUltraFast(headers: Headers, modelId: string): Promise<boolean> {
  const credential = directCallerCredential(headers);
  if (!credential) return false;
  const version = ultraFastEntitlementClientVersion();
  const result = await modelsForCredential(credential, fetch, Date.now(), version, version);
  return result.confirmed && !isRetiredAccountRoster(result) && result.ultraFastModels?.has(modelId) === true;
}

/** Fail-closed entitlement check for a Direct request's own forwarded ChatGPT credential. */
export async function isDirectCallerEntitledToCodexModel(
  headers: Headers,
  modelId: string,
  options: Pick<CodexModelEntitlementResolveOptions, "fetcher" | "now" | "clientVersion"> = {},
): Promise<boolean> {
  if (!ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(modelId)) return true;
  const credential = directCallerCredential(headers);
  if (!credential) return false;
  const clientVersion = resolveCodexEntitlementClientVersion(options.clientVersion);
  const result = await modelsForCredential(
    credential,
    options.fetcher ?? fetch,
    options.now ?? Date.now(),
    clientVersion,
    clientVersion,
  );
  return codexModelEntitlementStateForRoster(
    result.models,
    result.confirmed,
    result.clientVersion,
    modelId,
  ) === "granted";
}

export function entitledCodexAccountIdsForModel(
  snapshot: CodexModelEntitlementSnapshot,
  modelId: string | undefined,
): ReadonlySet<string> | undefined {
  if (!modelId || !ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(modelId)) return undefined;
  return new Set([...snapshot.modelsByAccount.keys()].flatMap(accountId => (
    codexModelEntitlementStateForAccount(snapshot, accountId, modelId) === "granted"
      ? [accountId]
      : []
  )));
}

export function availableAccountGatedNativeModels(
  snapshot: CodexModelEntitlementSnapshot,
  eligibleAccountIds?: ReadonlySet<string>,
): ReadonlySet<string> {
  return new Set([...ACCOUNT_GATED_NATIVE_OPENAI_MODELS].filter(modelId => (
    [...snapshot.modelsByAccount.keys()].some(accountId => (
      (!eligibleAccountIds || eligibleAccountIds.has(accountId))
      && codexModelEntitlementStateForAccount(snapshot, accountId, modelId) === "granted"
    ))
  )));
}

/** Native models that stay unconditionally VISIBLE while their per-account availability still varies. */
export const ENTITLEMENT_PREFERRED_NATIVE_OPENAI_MODELS: ReadonlySet<string> = new Set([
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  NATIVE_GPT6_ASTRA_MODEL,
]);

// Accounts whose OWN authenticated roster definitively omits `modelId`, read synchronously from
// evidence discovery has already gathered.
export function cachedDeniedCodexAccountIdsForModel(
  modelId: string | undefined,
  now = Date.now(),
  options: { excludeAccountIds?: ReadonlySet<string>; observedOnly?: boolean } = {},
): ReadonlySet<string> | undefined {
  if (!modelId || !SUPPORTED_NATIVE_OPENAI_SLUGS.has(modelId) || ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(modelId)) return undefined;
  const denied = new Set<string>();
  const granted = new Set<string>();
  const identityOf = credentialIdentityResolver();
  for (const [accountId, entry] of cachedAccountRosters()) {
    // A forwarded Direct credential is one request's caller, never a pool candidate.
    if (accountId.startsWith(DIRECT_CALLER_ACCOUNT_PREFIX)) continue;
    // Skip excluded accounts before the lazy identity resolver can open their backing store.
    if (options.excludeAccountIds?.has(accountId)) continue;
    if (entry.expiresAt <= now) continue;
    // An unreadable identity does not prove replacement.
    const identity = identityOf(accountId);
    if (identity !== undefined && identity !== entry.credentialIdentity) continue;
    const state = codexModelEntitlementStateForRoster(
      entry.models,
      entry.confirmed,
      entry.clientVersion,
      modelId,
    );
    if (state === "granted") granted.add(accountId);
    else if (!options.observedOnly && state === "denied" && ENTITLEMENT_PREFERRED_NATIVE_OPENAI_MODELS.has(modelId)) denied.add(accountId);
  }
  // The roster is not the only evidence, and on this path it is usually the weaker one.
  const observedDenied = observedDeniedCodexAccountIdsForModel(modelId, now, {
    ...(options.excludeAccountIds ? { excludeAccountIds: options.excludeAccountIds } : {}),
  });
  for (const accountId of observedDenied ?? []) denied.add(accountId);
  // One account holds one entry per client version, and upstream filters the roster by that version.
  for (const accountId of granted) denied.delete(accountId);
  return denied.size > 0 ? denied : undefined;
}

// Keep the denial store independent of account storage.
setObservedDenialGenerationCheck(beginCodexAccountGenerationLiveCheck);

export function recordCodexModelDenialEvidence(
  accountId: string | null | undefined,
  modelId: string | undefined,
  generation: number | null | undefined,
  now = Date.now(),
): void {
  if (!accountId || !modelId) return;
  if (!SUPPORTED_NATIVE_OPENAI_SLUGS.has(modelId) || ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(modelId)) return;
  // Stored main has no Pool generation. Request-owned credentials have no account id.
  if (recordObservedCodexModelDenial(accountId, modelId, typeof generation === "number" ? generation : undefined, now)) {
    // A cached grant predates this accepted refusal, on both initial and alternate sends.
    // Keep later roster grants authoritative without letting a stale credential erase them.
    invalidateCodexModelEntitlementsForAccount(accountId);
  }
}

/** Drop the refusal evidence for a pair the account has just served successfully. */
export function clearCodexModelDenialEvidence(
  accountId: string | null | undefined,
  modelId: string | undefined,
  generation: number | null | undefined,
): void {
  if (!accountId || !modelId) return;
  // Mirror of the write: an account-scoped success clears account-scoped evidence. It cannot
  clearObservedCodexModelDenial(accountId, modelId, typeof generation === "number" ? generation : undefined);
}

export function cachedAvailableAccountGatedNativeModels(
  now = Date.now(),
  eligibleAccountIds?: ReadonlySet<string>,
  clientVersion?: string | null,
): ReadonlySet<string> {
  const version = isUsableCodexClientVersion(clientVersion) ? clientVersion.trim() : null;
  const identityOf = credentialIdentityResolver();
  return new Set([...ACCOUNT_GATED_NATIVE_OPENAI_MODELS].filter(modelId => (
    [...cachedAccountRosters()].some(([accountId, entry]) => {
      if ((eligibleAccountIds && !eligibleAccountIds.has(accountId))
        || accountId.startsWith(DIRECT_CALLER_ACCOUNT_PREFIX)
        || (version !== null && entry.clientVersion !== version)
        || entry.expiresAt <= now) return false;
      if (codexModelEntitlementStateForRoster(
        entry.models,
        entry.confirmed,
        entry.clientVersion,
        modelId,
      ) !== "granted") return false;
      const identity = identityOf(accountId);
      return identity === undefined || identity === entry.credentialIdentity;
    })
  )));
}

export function resetCodexModelEntitlementCacheForTests(): void {
  resetAccountRostersForTests();
  resetEntitlementSnapshotsForTests();
  resetEntitlementFreshnessForTests();
  resetEntitlementClientVersionMemoForTests();
  resetObservedCodexModelDenialsForTests();
}

export function memoizeRuntimeVersionForTests(
  loadRuntime: () => { selectedVersion?: string | null } | null,
  now: number,
): string | null {
  return memoizedPersistedRuntimeVersion(loadRuntime, now);
}

export const REPEATED_MODEL_REFUSAL_MESSAGE = "The automatically selected Codex account previously refused this model and no usable alternative was selected. Refresh model access or select an account explicitly.";

export function repeatsObservedModelRefusal(
  fixedAccountId: string | undefined,
  pinnedAccountId: string | undefined,
  accountId: string,
  deniedModelAccountIds: ReadonlySet<string> | undefined,
  observedDeniedModelAccountIds: ReadonlySet<string> | undefined,
): boolean {
  return fixedAccountId === undefined && pinnedAccountId !== accountId
    && deniedModelAccountIds?.has(accountId) === true && observedDeniedModelAccountIds?.has(accountId) === true;
}

/** Refusal when an Ultra Fast turn has no eligible Pool account; names every remedy. */
export const ULTRA_FAST_UNAVAILABLE_MESSAGE = "No eligible Codex account is available for Ultra Fast. Check the account roster grant, ultraFastAccountIds allowlist, and exhausted usage windows.";
