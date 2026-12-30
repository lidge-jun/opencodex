import { isLoginOnlyProviderId } from "../providers/login-only";
import { randomUUID } from "node:crypto";
import { loadConfig } from "../config";
import { publishOAuthAccountPauseChange } from "../lib/account-selection-events";
import { isAnthropicInstanceId } from "../providers/anthropic-instance-id";
import { anthropicOrganization, anthropicOrganizationsConflict, mergeAnthropicIdentity } from "./anthropic-identity";
import {
  findAnthropicImportSlot, findAnthropicLoginSlot, observeAnthropicLoginContinuity, observeAnthropicSlotOrganizations,
} from "./anthropic-login-slot";
import { oauthCredentialSlot } from "./credential-siblings";
import { findKiroAccountForLogin, withRetainedKiroUser } from "./kiro-account-identity";
import { mergeOAuthOrganizationName, mergeOAuthPlan, withMergedOAuthLabels } from "./plan";
import {
  assertAnthropicCredentialSource, assertAnthropicInstanceLoginConfig, assertNoCrossAnthropicRegistration,
} from "./store-anthropic-instance";
import { loadAuthStore, mutateAuthDocument, mutateStore } from "./store-io";
import {
  clearAccountReauthMarks, clearAutomaticPauseForLogin, credentialGeneration, distinctAccountId,
  isStorableKiroClientPart, isUsableAccount, newAccountId, normalizeCredential, pickUsableFallbackAccount,
  SINGLE_SLOT_PROVIDERS, type AuthStore,
} from "./store-normalize";
import type { OAuthCredentials, ProviderAccount, ProviderAccountSet } from "./types";

function rotateLoginIdentity(provider: string, account: ProviderAccount): void {
  // Existing jobs may still be bound to a login ID that predates registration IDs.
  if (isLoginOnlyProviderId(provider)) account.loginOnlyRegistrationId ??= account.loginId ?? randomUUID();
  account.loginId = randomUUID();
}

export interface OAuthCredentialWriteReceipt {
  provider: string;
  accountId: string;
  credentialGeneration: string;
  selectionRevision: string | undefined;
  previousActiveAccountId: string | undefined;
  previousAccount: ProviderAccount | undefined;
}

type AnthropicOrganizations = Awaited<ReturnType<typeof observeAnthropicSlotOrganizations>>;
type AnthropicContinuity = Awaited<ReturnType<typeof observeAnthropicLoginContinuity>>;

function registrationPersistGuard(provider: string, assertBeforePersist?: () => void): (() => void) | undefined {
  if (provider !== "anthropic2") return assertBeforePersist;
  return () => {
    assertBeforePersist?.();
    assertAnthropicInstanceLoginConfig(loadConfig(), provider);
  };
}

function assertAnthropicRegistrationInStore(store: AuthStore, provider: string, cred: OAuthCredentials): void {
  if (provider === "anthropic2") assertAnthropicInstanceLoginConfig(loadConfig(), provider);
  if (isAnthropicInstanceId(provider)) assertNoCrossAnthropicRegistration(store, provider, cred);
}

function retainAnthropicExchangeScope(fresh: OAuthCredentials, previous?: OAuthCredentials): OAuthCredentials {
  const retained = previous?.access === fresh.access ? previous.anthropicOrganizationScope : undefined;
  return retained && !fresh.anthropicOrganizationScope ? { ...fresh, anthropicOrganizationScope: retained } : fresh;
}

function assertAnthropicRefreshTokenOwnership(accounts: readonly ProviderAccount[], accountId: string, refresh: string): void {
  if (refresh && accounts.some(account => account.id !== accountId && account.credential.refresh === refresh)) {
    throw new Error("This Anthropic refresh token already belongs to another slot. Try signing in again.");
  }
}

function appendNewAccountSlot(set: ProviderAccountSet, safe: OAuthCredentials): string {
  const id = distinctAccountId(safe, set.accounts);
  set.accounts.push({ id, credential: safe, addedAt: Date.now() });
  set.activeAccountId = id;
  return id;
}

function upsertLocalCliAnthropicSlot(
  set: ProviderAccountSet,
  safe: OAuthCredentials,
  anthropicOrganizations: AnthropicOrganizations | undefined,
  previousSelectionRevision: string | undefined,
): { accountId: string; pauseCleared: boolean } {
  const existing = findAnthropicImportSlot(set.accounts, safe, anthropicOrganizations, set.activeAccountId);
  if (!existing) return { accountId: appendNewAccountSlot(set, safe), pauseCleared: false };
  const merged = mergeAnthropicIdentity(safe, existing.credential);
  existing.credential = {
    ...safe, ...merged,
    plan: mergeOAuthPlan(safe, existing.credential),
    organizationName: mergeOAuthOrganizationName({ ...safe, ...merged }, existing.credential),
    accountId: safe.accountId ?? existing.credential.accountId,
    email: safe.email ?? existing.credential.email,
  };
  set.selectionRevision = previousSelectionRevision;
  clearAccountReauthMarks(existing);
  return { accountId: existing.id, pauseCleared: clearAutomaticPauseForLogin(set, existing) };
}

function upsertIdentifiedAccountSlot(
  provider: string,
  set: ProviderAccountSet,
  safe: OAuthCredentials,
  identity: string,
  opts: { preserveIdentityless?: boolean },
  anthropicOrganizations: AnthropicOrganizations | undefined,
  anthropicContinuity: AnthropicContinuity | undefined,
): { accountId: string; pauseCleared: boolean } {
  const existing = provider === "kiro"
    ? findKiroAccountForLogin(set.accounts, safe)
    : isAnthropicInstanceId(provider)
      ? findAnthropicLoginSlot(set.accounts, safe, anthropicOrganizations, set.activeAccountId, anthropicContinuity)
      : set.accounts.find(a => (a.credential.accountId ?? a.credential.email) === identity);
  if (existing) {
    const incoming = provider === "kiro" ? withRetainedKiroUser(safe, existing.credential) : safe;
    existing.credential = withMergedOAuthLabels(incoming, existing.credential);
    clearAccountReauthMarks(existing);
    const pauseCleared = clearAutomaticPauseForLogin(set, existing);
    if (existing.paused !== true) set.activeAccountId = existing.id;
    return { accountId: existing.id, pauseCleared };
  }
  const active = set.accounts.find(a => a.id === set.activeAccountId);
  const scopedAnthropicEmail = isAnthropicInstanceId(provider) && Boolean(safe.email) && anthropicOrganization(safe) !== undefined;
  const legacyUpgrade = active !== undefined && active.credential.accountId === undefined && active.credential.email === undefined
    && !scopedAnthropicEmail
    && (!isAnthropicInstanceId(provider) || !anthropicOrganizationsConflict(active.credential, safe))
    && (provider !== "kiro" || (Boolean(safe.refresh) && active.credential.refresh === safe.refresh)
      || !set.accounts.some(a => safe.accountId !== undefined && a.credential.accountId === safe.accountId));
  if (!opts.preserveIdentityless && active && legacyUpgrade) {
    active.credential = safe;
    clearAccountReauthMarks(active);
    return { accountId: active.id, pauseCleared: clearAutomaticPauseForLogin(set, active) };
  }
  return { accountId: appendNewAccountSlot(set, safe), pauseCleared: false };
}

function upsertIdentitylessAccountSlot(
  provider: string,
  set: ProviderAccountSet,
  safe: OAuthCredentials,
  preserveIdentityless?: boolean,
): { accountId: string; pauseCleared: boolean } {
  if (preserveIdentityless) return { accountId: appendNewAccountSlot(set, safe), pauseCleared: false };
  const active = set.accounts.find(a => a.id === set.activeAccountId);
  if (active && (!isAnthropicInstanceId(provider) || !anthropicOrganizationsConflict(active.credential, safe))) {
    active.credential = safe;
    clearAccountReauthMarks(active);
    return { accountId: active.id, pauseCleared: clearAutomaticPauseForLogin(set, active) };
  }
  return { accountId: appendNewAccountSlot(set, safe), pauseCleared: false };
}

function reconcileActiveAccountAfterLogin(
  updatedSet: ProviderAccountSet | undefined,
  savedAccount: ProviderAccount | undefined,
  accountId: string,
  pauseCleared: boolean,
): void {
  if (!updatedSet || !savedAccount) return;
  const activeAccount = updatedSet.accounts.find(account => account.id === updatedSet.activeAccountId);
  const activeUnusable = !activeAccount || !isUsableAccount(activeAccount);
  if (pauseCleared && isUsableAccount(savedAccount) && activeAccount?.id !== accountId && activeUnusable) {
    updatedSet.activeAccountId = accountId;
  }
  if (savedAccount.paused === true && activeUnusable) {
    const fallback = pickUsableFallbackAccount(updatedSet.accounts, accountId);
    if (fallback) updatedSet.activeAccountId = fallback.id;
  }
}

export async function saveCredentialWithReceipt(
  provider: string,
  cred: OAuthCredentials,
  opts: { preserveIdentityless?: boolean; assertBeforePersist?: () => void; explicitLogin?: boolean } = {},
): Promise<OAuthCredentialWriteReceipt | null> {
  provider = oauthCredentialSlot(provider);
  if (isAnthropicInstanceId(provider)) assertAnthropicCredentialSource(provider, cred);
  const safe = normalizeCredential(cred);
  if (!safe) return null;
  const anthropicAccounts = isAnthropicInstanceId(provider) ? loadAuthStore()[provider]?.accounts ?? [] : undefined;
  const [anthropicOrganizations, anthropicContinuity] = anthropicAccounts ? await Promise.all([
    observeAnthropicSlotOrganizations(anthropicAccounts, safe),
    observeAnthropicLoginContinuity(anthropicAccounts, safe),
  ]) : [];
  let pauseCleared = false;
  const receipt = await mutateAuthDocument(store => {
    pauseCleared = false;
    assertAnthropicRegistrationInStore(store, provider, safe);
    const set = store[provider];
    const previousActiveAccountId = set?.activeAccountId;
    const previousSelectionRevision = set?.selectionRevision;
    const previousAccounts = new Map(set?.accounts.map(account => [account.id, structuredClone(account)]) ?? []);
    if (set) set.selectionRevision = randomUUID();
    const identity = safe.accountId ?? safe.email;
    let accountId: string;
    if (!set || SINGLE_SLOT_PROVIDERS.has(provider)) {
      const id = newAccountId(safe);
      store[provider] = { activeAccountId: id, accounts: [{ id, credential: safe, addedAt: Date.now() }] };
      accountId = id;
    } else if (provider === "anthropic" && safe.source === "local-cli") {
      ({ accountId, pauseCleared } = upsertLocalCliAnthropicSlot(set, safe, anthropicOrganizations, previousSelectionRevision));
    } else if (identity) {
      ({ accountId, pauseCleared } = upsertIdentifiedAccountSlot(provider, set, safe, identity, opts, anthropicOrganizations, anthropicContinuity));
    } else {
      ({ accountId, pauseCleared } = upsertIdentitylessAccountSlot(provider, set, safe, opts.preserveIdentityless));
    }
    const updatedSet = store[provider];
    const savedAccount = updatedSet?.accounts.find(account => account.id === accountId);
    if (savedAccount && isAnthropicInstanceId(provider)) {
      assertAnthropicRefreshTokenOwnership(updatedSet.accounts, accountId, safe.refresh);
      savedAccount.credential = retainAnthropicExchangeScope(savedAccount.credential, previousAccounts.get(accountId)?.credential);
    }
    if (previousActiveAccountId !== undefined && isLoginOnlyProviderId(provider)) updatedSet.activeAccountId = previousActiveAccountId;
    else reconcileActiveAccountAfterLogin(updatedSet, savedAccount, accountId, pauseCleared);
    rotateLoginIdentity(provider, savedAccount!);
    return {
      provider, accountId, credentialGeneration: credentialGeneration(safe),
      selectionRevision: store[provider]?.selectionRevision,
      previousActiveAccountId, previousAccount: previousAccounts.get(accountId),
    };
  }, [provider, safe], {
    withConfigLock: isLoginOnlyProviderId(provider) && !!opts.assertBeforePersist,
    assertBeforePersist: registrationPersistGuard(provider, opts.assertBeforePersist),
    finalizeResult: (entry, store) => { entry.selectionRevision = store[provider]?.selectionRevision; },
  }, opts.explicitLogin);
  if (pauseCleared) publishOAuthAccountPauseChange(provider);
  try {
    const { clearGenericFailoverHealthForAccount } = await import("./generic-account-failover");
    clearGenericFailoverHealthForAccount(provider, receipt.accountId);
  } catch { /* The credential write already committed; cleanup failure must not roll back login. */ }
  return receipt;
}

/** Ordinary callers do not acquire rollback authority merely by saving a credential. */
export async function saveCredential(
  provider: string,
  cred: OAuthCredentials,
  opts: { preserveIdentityless?: boolean; assertBeforePersist?: () => void; explicitLogin?: boolean } = {},
): Promise<OAuthCredentialWriteReceipt | null> {
  return await saveCredentialWithReceipt(oauthCredentialSlot(provider), cred, opts);
}

/** Record same-session whoami email on a Kiro row saved before whoami named it. */
export async function bindKiroAccountUserEmail(
  accountId: string,
  proof: { profileArn: string; refresh: string; email: string },
): Promise<boolean> {
  return await mutateStore(store => {
    const credential = store.kiro?.accounts.find(candidate => candidate.id === accountId)?.credential;
    if (!credential || credential.email !== undefined) return false;
    if (credential.accountId !== proof.profileArn || credential.refresh !== proof.refresh) return false;
    credential.email = proof.email;
    return true;
  }, [accountId, proof]);
}

/** Native device approval always gets a new slot; no unverified identity can replace one. */
export async function appendKiroAccountFromDeviceLogin(
  cred: OAuthCredentials,
  opts: { assertBeforePersist?: () => void } = {},
): Promise<{ receipt: OAuthCredentialWriteReceipt; warning?: "duplicate_profile_arn" }> {
  const safe = normalizeCredential(cred);
  if (!safe || !safe.access || !safe.refresh) throw new Error("Invalid Kiro device credential");
  if ((safe.kiro?.clientId || safe.kiro?.clientSecret)
    && (!isStorableKiroClientPart(cred.kiro?.clientId) || !isStorableKiroClientPart(cred.kiro?.clientSecret))) {
    throw new Error("Invalid Kiro client registration");
  }
  return await mutateAuthDocument(store => {
    const set = store.kiro;
    const id = distinctAccountId(safe, set?.accounts ?? []);
    const warning = safe.kiro?.profileArn && set?.accounts.some(a => a.credential.kiro?.profileArn === safe.kiro?.profileArn
      && (!safe.email || !a.credential.email || a.credential.email.toLowerCase() === safe.email.toLowerCase()))
      ? "duplicate_profile_arn" as const : undefined;
    const account: ProviderAccount = { id, credential: safe, addedAt: Date.now(), loginId: randomUUID(), loginOrigin: "kiro-device" };
    if (set) set.accounts.push(account);
    else store.kiro = { activeAccountId: id, accounts: [account] };
    const receipt: OAuthCredentialWriteReceipt = {
      provider: "kiro", accountId: id, credentialGeneration: credentialGeneration(safe),
      selectionRevision: store.kiro.selectionRevision,
      previousActiveAccountId: set?.activeAccountId, previousAccount: undefined,
    };
    return { receipt, ...(warning ? { warning } : {}) };
  }, [safe], {
    assertBeforePersist: opts.assertBeforePersist,
    finalizeResult: (result, store) => { result.receipt.selectionRevision = store.kiro?.selectionRevision; },
  }, true);
}

/** Compensate one owned login write without deleting or selecting over concurrent work. */
export async function rollbackCredentialWriteIfMatch(receipt: OAuthCredentialWriteReceipt): Promise<"rolled-back" | "stale"> {
  return await mutateStore(store => {
    const set = store[receipt.provider];
    const index = set?.accounts.findIndex(account => account.id === receipt.accountId) ?? -1;
    if (!set || index < 0) return "stale" as const;
    if (credentialGeneration(set.accounts[index]!.credential) !== receipt.credentialGeneration) return "stale" as const;
    if (set.activeAccountId === receipt.accountId && set.selectionRevision !== receipt.selectionRevision) return "stale" as const;
    if (receipt.previousAccount) set.accounts[index] = structuredClone(receipt.previousAccount);
    else set.accounts.splice(index, 1);
    if (set.accounts.length === 0) {
      delete store[receipt.provider];
      return "rolled-back" as const;
    }
    if (set.activeAccountId === receipt.accountId) {
      const previousStillExists = receipt.previousActiveAccountId
        && set.accounts.some(account => account.id === receipt.previousActiveAccountId);
      set.activeAccountId = previousStillExists ? receipt.previousActiveAccountId! : set.accounts[0]!.id;
    }
    return "rolled-back" as const;
  }, [receipt]);
}

/** Atomically insert or replace an identity-bearing credential and report the disposition. */
export async function upsertCredentialByIdentity(provider: string, cred: OAuthCredentials): Promise<"inserted" | "updated"> {
  provider = oauthCredentialSlot(provider);
  if (isAnthropicInstanceId(provider)) assertAnthropicCredentialSource(provider, cred);
  const safe = normalizeCredential(cred);
  if (!safe || (!safe.accountId && !safe.email)) throw new Error("Refusing to persist OAuth credential without verified identity");
  return await mutateStore(store => {
    assertAnthropicRegistrationInStore(store, provider, safe);
    const set = store[provider];
    const matchesEmailOnly = (account: ProviderAccount): boolean => !account.credential.accountId
      && Boolean(safe.email && account.credential.email && account.credential.email.trim().toLowerCase() === safe.email.trim().toLowerCase());
    const existing = safe.accountId
      ? set?.accounts.find(account => account.credential.accountId === safe.accountId) ?? set?.accounts.find(matchesEmailOnly)
      : set?.accounts.find(matchesEmailOnly);
    if (existing && set) {
      existing.credential = safe;
      clearAccountReauthMarks(existing);
      set.activeAccountId ??= existing.id;
      return "updated";
    }
    const id = newAccountId(safe);
    const account: ProviderAccount = { id, credential: safe, addedAt: Date.now() };
    if (set) {
      set.accounts.push(account);
      set.activeAccountId ??= id;
    } else {
      store[provider] = { activeAccountId: id, accounts: [account] };
    }
    return "inserted";
  }, [provider, safe], { assertBeforePersist: registrationPersistGuard(provider) });
}

export async function saveAccountCredential(
  provider: string,
  accountId: string,
  cred: OAuthCredentials,
  opts: {
    assertBeforePersist?: () => void; rotateLoginId?: boolean; clearAutomaticPause?: boolean;
    assertAccounts?: (accounts: readonly ProviderAccount[]) => void;
  } = {},
): Promise<boolean> {
  provider = oauthCredentialSlot(provider);
  if (isAnthropicInstanceId(provider)) assertAnthropicCredentialSource(provider, cred);
  const safe = normalizeCredential(cred);
  if (!safe) return false;
  let written = false;
  let pauseCleared = false;
  await mutateStore(store => {
    written = false;
    pauseCleared = false;
    assertAnthropicRegistrationInStore(store, provider, safe);
    const set = store[provider];
    const account = set?.accounts.find(a => a.id === accountId);
    if (!set || !account) return;
    opts.assertAccounts?.(set.accounts);
    if (isAnthropicInstanceId(provider)) {
      assertAnthropicRefreshTokenOwnership(set.accounts, accountId, safe.refresh);
      account.credential = retainAnthropicExchangeScope(safe, account.credential);
    } else {
      account.credential = safe;
    }
    written = true;
    if (opts.rotateLoginId) rotateLoginIdentity(provider, account);
    clearAccountReauthMarks(account);
    if (opts.clearAutomaticPause === true && clearAutomaticPauseForLogin(set, account)) pauseCleared = true;
    const active = set.accounts.find(a => a.id === set.activeAccountId);
    if (!isLoginOnlyProviderId(provider) && active?.paused === true && account.paused !== true && account.id !== active.id) {
      set.activeAccountId = account.id;
      set.selectionRevision = randomUUID();
    }
  }, [provider, accountId, safe], {
    withConfigLock: isLoginOnlyProviderId(provider) && !!opts.assertBeforePersist,
    assertBeforePersist: registrationPersistGuard(provider, opts.assertBeforePersist),
  });
  if (pauseCleared) publishOAuthAccountPauseChange(provider);
  return written;
}
