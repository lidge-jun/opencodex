/** OAuth token store at ~/.opencodex/auth.json, keyed by provider name. */
import { randomUUID } from "node:crypto";
import { isLoginOnlyProviderId } from "../providers/login-only";
import { AccountSwitchRefusedError, LoginChangedDuringRemovalError } from "./store-login-only";
import { oauthCredentialSiblingsOf, oauthCredentialSlot } from "./credential-siblings";
import {
  createOAuthFileLock, createOAuthRefreshIntentLock, getAuthRefreshIntentLockPath, getAuthRefreshIntentPath,
  OAUTH_REFRESH_LOCK_WAIT_MS, OAuthFileLockError, peekOAuthRefreshIntent, readOAuthRefreshIntent,
  type OAuthFileLockGuard, type OAuthFileLockOptions, type OAuthRefreshIntent,
} from "./refresh-intent";
import {
  reserveLoginOnlyRemoval, withLoginOnlyAdmission, getAuthStoreLockPath, getAuthStorePath, loadAuthStore, mutateAuthDocument, mutateStore,
  OAuthMutationBusyError, oauthMutationTailSnapshot, peekAuthStore, REFRESHED_TOKEN_COMMIT_WAIT_MS,
  waitForAuthStoreWrites, type OAuthStoreLockOptions,
} from "./store-io";
import {
  appendKiroAccountFromDeviceLogin, bindKiroAccountUserEmail, rollbackCredentialWriteIfMatch,
  saveAccountCredential, saveCredential, saveCredentialWithReceipt, upsertCredentialByIdentity,
  type OAuthCredentialWriteReceipt,
} from "./store-login";
import {
  anthropicCredentialEvidenceKey, countLocalOAuthCredentialSlots,
  credentialGeneration as computeCredentialGeneration, isReadableAccount,
  isStorableKiroClientPart, normalizeAuthStoreBuffer, pickUsableFallbackAccount,
  type AuthStore, type AuthStoreBufferSnapshot,
} from "./store-normalize";
import {
  accountNeedsReauthForStatus, commitExchangedCredentials, markAccountNeedsReauth,
  markAccountNeedsReauthIfGeneration, markAccountRefreshAttentionIfGeneration, mergeAccountCredential,
  reconcileOAuthReauthState, resetOAuthReauthReconcileStateForTests, setUsedTokenPauses,
  type ExchangedCredentialUpdate,
} from "./store-refresh-state";
import {
  captureOAuthAccountSelection, commitOAuthAccountSelection, sameAutomaticSelectionLine, setAccountAlias,
  setAccountPaused, setActiveAccount, setAnthropicAccountPriorityForInstance, setAnthropicAccountThreshold,
  setAnthropicAccountThresholdForInstance, type SetAccountPausedResult,
} from "./store-selection-policy";
import type { OAuthCredentials, ProviderAccount, ProviderAccountSet } from "./types";

export {
  accountNeedsReauthForStatus, anthropicCredentialEvidenceKey, appendKiroAccountFromDeviceLogin,
  bindKiroAccountUserEmail, captureOAuthAccountSelection, commitExchangedCredentials,
  commitOAuthAccountSelection, countLocalOAuthCredentialSlots, createOAuthFileLock,
  createOAuthRefreshIntentLock, getAuthRefreshIntentLockPath, getAuthRefreshIntentPath,
  reserveLoginOnlyRemoval, withLoginOnlyAdmission, getAuthStoreLockPath, getAuthStorePath, isReadableAccount, isStorableKiroClientPart, loadAuthStore,
  markAccountNeedsReauth, markAccountNeedsReauthIfGeneration, markAccountRefreshAttentionIfGeneration,
  mergeAccountCredential, mutateStore, normalizeAuthStoreBuffer, OAUTH_REFRESH_LOCK_WAIT_MS,
  OAuthFileLockError, OAuthMutationBusyError, oauthMutationTailSnapshot, peekAuthStore, peekOAuthRefreshIntent,
  readOAuthRefreshIntent, reconcileOAuthReauthState, REFRESHED_TOKEN_COMMIT_WAIT_MS,
  resetOAuthReauthReconcileStateForTests, rollbackCredentialWriteIfMatch, sameAutomaticSelectionLine,
  saveAccountCredential, saveCredential, saveCredentialWithReceipt, setAccountAlias, setAccountPaused,
  setActiveAccount, setAnthropicAccountPriorityForInstance, setAnthropicAccountThreshold,
  setAnthropicAccountThresholdForInstance, setUsedTokenPauses, upsertCredentialByIdentity,
  waitForAuthStoreWrites,
};
export type {
  AuthStore, AuthStoreBufferSnapshot, ExchangedCredentialUpdate, OAuthCredentialWriteReceipt,
  OAuthFileLockGuard, OAuthFileLockOptions, OAuthRefreshIntent, OAuthStoreLockOptions, SetAccountPausedResult,
};

export function credentialGeneration(cred: OAuthCredentials): string {
  return computeCredentialGeneration(cred);
}

export function getCredential(provider: string): OAuthCredentials | null {
  const set = loadAuthStore()[oauthCredentialSlot(provider)];
  if (!set) return null;
  return set.accounts.find(a => a.id === set.activeAccountId)?.credential ?? null;
}

export function getAccountSet(provider: string): ProviderAccountSet | null {
  return loadAuthStore()[oauthCredentialSlot(provider)] ?? null;
}

export function listAccounts(provider: string): ProviderAccount[] {
  return loadAuthStore()[oauthCredentialSlot(provider)]?.accounts ?? [];
}

export function listLiveOAuthAccountKeys(providerNames: ReadonlySet<string>): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const [provider, accountSet] of Object.entries(loadAuthStore())) {
    // A login-only account never has a config row, so it is live as long as it is stored.
    if (!providerNames.has(provider) && !isLoginOnlyProviderId(provider)
      && !oauthCredentialSiblingsOf(provider).some(row => providerNames.has(row))) continue;
    for (const account of accountSet.accounts) keys.add(`${provider}\0${account.id}`);
  }
  return keys;
}

export function getAccountCredential(provider: string, accountId: string): OAuthCredentials | null {
  return loadAuthStore()[oauthCredentialSlot(provider)]?.accounts.find(a => a.id === accountId)?.credential ?? null;
}

/** Credential plus reauth/pause status and incarnation metadata from a single store read. */
export function getAccountCredentialWithStatus(
  provider: string,
  accountId: string,
): { credential: OAuthCredentials; needsReauth: boolean; paused: boolean; loginId?: string; addedAt?: number } | null {
  const account = loadAuthStore()[oauthCredentialSlot(provider)]?.accounts.find(a => a.id === accountId);
  if (!account?.credential) return null;
  return {
    credential: account.credential,
    needsReauth: account.needsReauth === true,
    paused: account.paused === true,
    ...(account.loginId !== undefined ? { loginId: account.loginId } : {}),
    ...(account.addedAt !== undefined ? { addedAt: account.addedAt } : {}),
  };
}

/** Remove the ACTIVE account; promote the first usable survivor when available. */
export async function removeCredential(provider: string): Promise<"removed" | "not-found"> {
  provider = oauthCredentialSlot(provider);
  return await mutateStore(store => {
    const set = store[provider];
    if (!set) return "not-found" as const;
    set.accounts = set.accounts.filter(a => a.id !== set.activeAccountId);
    if (set.accounts.length === 0) {
      delete store[provider];
      return "removed" as const;
    }
    set.activeAccountId = pickUsableFallbackAccount(set.accounts)?.id ?? set.accounts[0]!.id;
    return "removed" as const;
  }, [provider], { scrubLegacyBackup: result => result === "removed" ? [provider] : [] });
}

export { AccountSwitchRefusedError, LoginChangedDuringRemovalError };
/** Remove by id. Check consent under the writer lock before promoting a survivor. */
export async function removeAccount(
  provider: string, accountId: string, preventSwitch = false,
  expected?: Pick<ProviderAccount, "loginId" | "loginOnlyRegistrationId">,
  beforeAutomaticSwitch?: () => void,
): Promise<boolean> {
  provider = oauthCredentialSlot(provider);
  let promoting = false;
  return await mutateAuthDocument((store, fields) => {
    const removedOpaque = fields.removeOpaqueAccount(provider, accountId);
    const set = store[provider];
    if (!set) return removedOpaque;
    const before = set.accounts.length;
    if (expected) {
      const current = set.accounts.find(account => account.id === accountId);
      if (!current) return false;
      if (current.loginId !== expected.loginId || current.loginOnlyRegistrationId !== expected.loginOnlyRegistrationId) {
        throw new LoginChangedDuringRemovalError();
      }
    }
    if (preventSwitch && before > 1 && set.activeAccountId === accountId) throw new AccountSwitchRefusedError();
    set.accounts = set.accounts.filter(a => a.id !== accountId);
    if (set.accounts.length === before) return removedOpaque;
    if (set.accounts.length === 0) {
      delete store[provider];
      return true;
    }
    if (set.activeAccountId === accountId) {
      promoting = true;
      set.activeAccountId = pickUsableFallbackAccount(set.accounts)?.id ?? set.accounts[0]!.id;
    }
    return true;
  }, [provider, accountId, expected], {
    scrubLegacyBackup: removed => removed ? [provider] : [],
    withConfigLock: !!beforeAutomaticSwitch,
    assertBeforePersist: () => { if (promoting) beforeAutomaticSwitch?.(); },
  });
}

/** Replacing a set also scrubs the downgrade backup if any prior account was removed. */
export async function replaceProviderAccountSet(provider: string, set: ProviderAccountSet | null): Promise<void> {
  provider = oauthCredentialSlot(provider);
  await mutateAuthDocument((store, fields) => {
    if (!set || set.accounts.length === 0) {
      const cleared = store[provider] !== undefined || fields.hasOpaqueProvider(provider);
      fields.clearProvider(provider);
      delete store[provider];
      return cleared;
    }
    const removed = store[provider]?.accounts.some(old => !set.accounts.some(row => row.id === old.id));
    const next = structuredClone(set);
    delete next.selectionRevision;
    delete next.priorityRevision;
    delete next.manualSelectionRevision;
    for (const row of next.accounts) {
      delete row.credentialRevision;
      // Restoring a snapshot starts a new registration. It cannot reopen prior jobs.
      if (isLoginOnlyProviderId(provider)) row.loginOnlyRegistrationId = randomUUID();
    }
    store[provider] = next;
    return removed;
  }, [provider, set], { scrubLegacyBackup: cleared => cleared ? [provider] : [] });
}

export type ProviderCredentialRekeyOutcome = "moved" | "absent" | "conflict";

export async function releaseProviderAccountSetUnlessRetained(
  provider: string,
  retain: () => boolean,
): Promise<"released" | "retained"> {
  provider = oauthCredentialSlot(provider);
  return mutateAuthDocument<"released" | "retained">((store, fields) => {
    if (retain()) return "retained";
    fields.clearProvider(provider);
    delete store[provider];
    return "released";
  }, [provider], { scrubLegacyBackup: outcome => outcome === "released" ? [provider] : [] });
}

/** Move a provider's whole account set to a different provider key. */
export async function rekeyProviderCredentials(from: string, to: string): Promise<ProviderCredentialRekeyOutcome> {
  return await mutateAuthDocument((store, fields) => {
    const source = store[from];
    if (!source) return "absent";
    if (store[to] || fields.hasOpaqueProvider(to)) return "conflict";
    store[to] = source;
    delete store[from];
    return "moved";
  }, [from, to], { scrubLegacyBackup: result => result === "moved" ? [from] : [] });
}
