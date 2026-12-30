import { generationAlreadyReconciled, generationWriterIsStale } from "../lib/generation-fence";
import { captureConfigGeneration, type GenerationContext } from "../lib/state-store-sweeper";
import { isAnthropicInstanceId } from "../providers/anthropic-instance-id";
import { oauthCredentialSlot } from "./credential-siblings";
import { REFRESH_SKEW_MS } from "./refresh-policy";
import { assertAnthropicCredentialSource } from "./store-anthropic-instance";
import { mutateStore, REFRESHED_TOKEN_COMMIT_WAIT_MS, type OAuthStoreLockOptions } from "./store-io";
import { credentialGeneration, normalizeCredential, type AuthStore } from "./store-normalize";
import type { OAuthCredentials, ProviderAccount } from "./types";
import { usedTokenDigest } from "./used-token-pause";

let lastReconciledGeneration = 0;
let liveOAuthAccountKeys = new Set<string>();

const oauthAccountKey = (provider: string, accountId: string): string => `${provider}\0${accountId}`;
const isStaleReauthWriter = (writerGeneration: number, provider: string, accountId: string): boolean =>
  generationWriterIsStale(writerGeneration, lastReconciledGeneration, () => liveOAuthAccountKeys.has(oauthAccountKey(provider, accountId)));

export function reconcileOAuthReauthState(context: GenerationContext): number {
  if (generationAlreadyReconciled(context.generation, lastReconciledGeneration)) return 0;
  liveOAuthAccountKeys = new Set(context.oauthAccountKeys);
  lastReconciledGeneration = context.generation;
  return 0;
}

/** Test-only isolation for suites that exercise generation reconciliation. */
export function resetOAuthReauthReconcileStateForTests(): void {
  lastReconciledGeneration = 0;
  liveOAuthAccountKeys = new Set();
}

function applyReauthReason(account: ProviderAccount, reason: "verify_account" | "tos_violation" | undefined): void {
  if (reason === undefined) return;
  account.needsReauthReason = "verify_account";
  if (reason === "tos_violation") account.needsReauthCause = "tos_violation";
}

export async function markAccountNeedsReauth(
  provider: string,
  accountId: string,
  needsReauth: boolean,
  reason?: "verify_account" | "tos_violation",
  writerGeneration = captureConfigGeneration(),
): Promise<void> {
  provider = oauthCredentialSlot(provider);
  if (isStaleReauthWriter(writerGeneration, provider, accountId)) return;
  await mutateStore(store => {
    const account = store[provider]?.accounts.find(a => a.id === accountId);
    if (!account) return;
    if (needsReauth) {
      account.needsReauth = true;
      applyReauthReason(account, reason);
    } else {
      delete account.needsReauth;
      delete account.needsReauthReason;
      delete account.needsReauthCause;
    }
  }, [provider, accountId]);
}

export async function mergeAccountCredential(
  provider: string,
  accountId: string,
  credential: OAuthCredentials,
  opts: {
    expectedGeneration?: string;
    afterPrePersistRead?: () => void | Promise<void>;
    assertOwnership?: (store: AuthStore) => void;
    assertBeforePersist?: () => void;
    keepReauthMarkedAfterDispatch?: boolean;
    refreshedToken?: boolean;
    spentRefreshToken?: string;
    interim?: boolean;
    storeLock?: OAuthStoreLockOptions;
  } = {},
): Promise<{ superseded: false; saved?: OAuthCredentials } | { superseded: true; stored: OAuthCredentials }> {
  provider = oauthCredentialSlot(provider);
  const safe = normalizeCredential(credential);
  if (!safe) throw new Error("Refusing to persist invalid OAuth credential");
  if (isAnthropicInstanceId(provider)) assertAnthropicCredentialSource(provider, safe);
  return await mutateStore(async store => {
    await opts.afterPrePersistRead?.();
    const account = store[provider]?.accounts.find(x => x.id === accountId);
    if (!account) throw new Error(`OAuth account disappeared before persist: ${provider}`);
    const previous = account.credential;
    const changed = opts.expectedGeneration !== undefined && credentialGeneration(previous) !== opts.expectedGeneration;
    const holdsSpentToken = Boolean(opts.spentRefreshToken) && previous.refresh === opts.spentRefreshToken;
    if (changed && !holdsSpentToken) return { superseded: true, stored: previous };
    opts.assertOwnership?.(store);
    const keepAccess = opts.interim === true && changed && previous.access !== "" && previous.expires > Date.now() + REFRESH_SKEW_MS;
    const saved = keepAccess
      ? { ...safe, access: previous.access, expires: previous.expires, ...(previous.apiBaseUrl ? { apiBaseUrl: previous.apiBaseUrl } : {}) }
      : safe;
    account.credential = saved;
    delete account.refreshAttentionGeneration;
    const keepMark = account.needsReauthReason === "verify_account"
      || (opts.keepReauthMarkedAfterDispatch ? !holdsSpentToken : opts.interim === true);
    if (!keepMark) {
      delete account.needsReauth;
      delete account.needsReauthReason;
    }
    return { superseded: false, saved };
  }, [provider, accountId, safe, opts.expectedGeneration], opts.refreshedToken
    ? { assertBeforePersist: opts.assertBeforePersist, waitMs: REFRESHED_TOKEN_COMMIT_WAIT_MS, lock: { waitTimeoutMs: REFRESHED_TOKEN_COMMIT_WAIT_MS, ...opts.storeLock } }
    : { lock: opts.storeLock });
}

export interface ExchangedCredentialUpdate {
  provider: string;
  accountId: string;
  loginId?: string;
  expectedGeneration: string;
  credential(stored: OAuthCredentials): OAuthCredentials | undefined;
  partial: boolean;
  clearMark: boolean;
  needsLogin?: boolean;
}

export async function setUsedTokenPauses(
  changes: readonly { provider: string; accountId: string; generation: string; paused: boolean }[],
): Promise<void> {
  await mutateStore(store => {
    for (const change of changes) {
      const account = store[oauthCredentialSlot(change.provider)]?.accounts.find(entry => entry.id === change.accountId);
      if (!account || credentialGeneration(account.credential) !== change.generation) continue;
      if (change.paused) account.usedTokenPause = { token: usedTokenDigest(account.credential.refresh), at: Date.now() };
      else delete account.usedTokenPause;
    }
  });
}

export async function commitExchangedCredentials(updates: readonly ExchangedCredentialUpdate[]): Promise<void> {
  await mutateStore(store => {
    for (const update of updates) {
      const provider = oauthCredentialSlot(update.provider);
      const account = store[provider]?.accounts.find(entry => entry.id === update.accountId);
      if (!account || account.loginId !== update.loginId || credentialGeneration(account.credential) !== update.expectedGeneration) continue;
      const updated = update.credential(account.credential);
      if (!updated) continue;
      const credential = normalizeCredential(updated);
      if (!credential) throw new Error("Refusing to persist invalid OAuth credential");
      if (isAnthropicInstanceId(provider)) assertAnthropicCredentialSource(provider, credential);
      if (credential.refresh === account.credential.refresh) delete account.usedTokenPause;
      account.credential = credential;
      delete account.refreshAttentionGeneration;
      if (update.clearMark && !update.partial && account.needsReauthReason !== "verify_account") {
        delete account.needsReauth;
        delete account.needsReauthReason;
      }
      if (update.needsLogin) account.needsReauth = true;
    }
  }, [], { waitMs: REFRESHED_TOKEN_COMMIT_WAIT_MS, lock: { waitTimeoutMs: REFRESHED_TOKEN_COMMIT_WAIT_MS } });
}

export async function markAccountNeedsReauthIfGeneration(
  provider: string,
  accountId: string,
  generation: string,
  writerGeneration = captureConfigGeneration(),
  reason?: "verify_account" | "tos_violation",
  isCurrent?: (store: AuthStore) => boolean,
): Promise<boolean> {
  provider = oauthCredentialSlot(provider);
  if (isStaleReauthWriter(writerGeneration, provider, accountId)) return false;
  return await mutateStore(store => {
    const account = store[provider]?.accounts.find(x => x.id === accountId);
    if (!account?.credential || account.paused || credentialGeneration(account.credential) !== generation) return false;
    if (isStaleReauthWriter(writerGeneration, provider, accountId)) return false;
    if (isCurrent && !isCurrent(store)) return false;
    account.needsReauth = true;
    applyReauthReason(account, reason);
    return true;
  }, [provider, accountId, generation]);
}

/** Attention is projected only; refresh selection continues to use the stored terminal flag. */
export function accountNeedsReauthForStatus(provider: string, account: ProviderAccount, now = Date.now()): boolean {
  return account.needsReauth === true || (provider === "kiro" && account.credential.expires <= now
    && account.refreshAttentionGeneration === credentialGeneration(account.credential));
}

export async function markAccountRefreshAttentionIfGeneration(
  provider: string,
  accountId: string,
  generation: string,
  writerGeneration = captureConfigGeneration(),
): Promise<boolean> {
  if (provider !== "kiro") return false;
  return await mutateStore(store => {
    const account = store[provider]?.accounts.find(a => a.id === accountId);
    if (!account || account.paused || credentialGeneration(account.credential) !== generation) return false;
    if (isStaleReauthWriter(writerGeneration, provider, accountId)) return false;
    account.refreshAttentionGeneration = generation;
    return true;
  }, [provider, accountId, generation]);
}
