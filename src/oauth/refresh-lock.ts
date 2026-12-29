/**
 * Refresh of one stored OAuth account.
 *
 * src/oauth/index.ts decides when a request needs a new access token and shares one refresh between
 * callers. This file decides which token may be used and what a result means for the account. The token
 * itself is sent and stored by the credential protocol, for every provider in the same way.
 */
import { captureConfigGeneration } from "../lib/state-store-sweeper";
import { awaitsAnthropicProof, type AnthropicIdentityResolver } from "./anthropic-identity";
import { captureAnthropicCredentialOwnerForInstance, claudeAdoptionSlotCurrent, claudeCredentialGenerationCurrent, newerClaudeCredentialForInstance } from "./anthropic-continuity";
import { isAnthropicOAuthInstance, type AnthropicInstanceId } from "../providers/anthropic-instance";
import { exchangeCredential, rowsOfLogin, type CredentialRow } from "./credential-protocol";
import { classifyExchangeFailure, CredentialForeignResultError } from "./credential-protocol/exchange";
import { credentialAccount, isSameCredential } from "./credential-account";
import { credentialGrant, credentialIdentity } from "./credential-protocol/grant";
import { credentialProviderPolicy } from "./credential-protocol/provider-class";
import { isCredentialGrantRetired, retireCredentialGrant } from "./credential-protocol/retired";
import { finishCredentialRecord, withCredentialStores } from "./credential-stores";
import { assertDevinCliAdoptionOwnership } from "./devin";
import type { OAuthProviderDef } from "./index";
import { KiroTokenRefreshError, kiroCliCredentialFor, type KiroCliRunner } from "./kiro";
import { detectGrokCliToken, mayAdoptGrokDiskCredential, shouldAdoptGrokGeneration } from "./local-token-detect";
import { logOAuthEvent } from "./log";
import { mergeRefreshedCredential } from "./merge-refreshed";
import { OAuthAccountPausedError, OAuthAccountUnusableError, OAuthLoginRequiredError } from "./oauth-errors";
import { OAuthDiscoveryRefreshCancelledError, OAuthTokenRefreshStaleError } from "./refresh-flight-errors";
import type { OAuthRefreshFlightEvidence } from "./refresh-flight-retirement";
import { observeOAuthRefresh } from "./refresh-outcomes";
import { readOAuthRefreshIntent, removeOAuthRefreshIntent } from "./refresh-intent";
import { REFRESH_SKEW_MS } from "./refresh-policy";
import {
  createOAuthRefreshIntentLock, credentialGeneration, getAccountCredentialWithStatus, getAccountSet, markAccountNeedsReauthIfGeneration,
  markAccountRefreshAttentionIfGeneration, mergeAccountCredential, type AuthStore,
} from "./store";
import type { OAuthCredentials } from "./types";
import { checkUnverifiedSuccessor, CredentialAccountUncheckedError, recordedAccount, unverifiedSuccessor } from "./unverified-successor";
import { XAI_LOCAL_CLI_DETACH_WARNING } from "./xai";

export interface RefreshStoredAccountOptions {
  /** Ends the wait for another process. A token that was sent is always followed to its end. */
  signal?: AbortSignal;
  /** False once the reason for the refresh is gone. Checked right before the token is sent. */
  authorityCurrent?: () => boolean;
  requireUsableAccount?: boolean;
  flight?: OAuthRefreshFlightEvidence;
  now?: () => number;
  resolveIdentity?: AnthropicIdentityResolver;
  kiroCliRunner?: KiroCliRunner;
  /** Tests only: runs while a Claude Code login is being adopted, before the store is written. */
  beforeAdoptionPersist?: () => void | Promise<void>;
}

export interface RefreshedAccount {
  credential: OAuthCredentials;
  /** What the store holds until the save has ended. */
  base: OAuthCredentials;
  /** The login that was refreshed. It can be newer than the one that the caller read. */
  loginId?: string;
  /** False while the save goes on. Until durable settles, the credential exists in this process and in its record. */
  stored: boolean;
  durable: Promise<void>;
}

type StoredAccount = NonNullable<ReturnType<typeof getAccountCredentialWithStatus>>;

/** How often a stored login may change under one refresh before the caller has to try again. */
const MAX_ROUNDS = 4;
const STORED = Promise.resolve();
const ready = (credential: OAuthCredentials): RefreshedAccount => ({ credential, base: credential, stored: true, durable: STORED });

function requireAccount(provider: string, accountId: string, options: RefreshStoredAccountOptions): StoredAccount {
  const account = getAccountCredentialWithStatus(provider, accountId);
  if (!account) throw new OAuthLoginRequiredError(provider);
  if (account.paused) throw new OAuthAccountPausedError();
  if (options.requireUsableAccount && account.needsReauth) throw new OAuthAccountUnusableError(provider);
  return account;
}

/** Claude Code may have renewed the login that this account was imported from. */
async function adoptClaudeCodeLogin(provider: AnthropicInstanceId, accountId: string, stored: OAuthCredentials, options: RefreshStoredAccountOptions): Promise<OAuthCredentials | undefined> {
  const accounts = getAccountSet(provider);
  if (!accounts) return undefined;
  const now = options.now ?? Date.now;
  const owns = captureAnthropicCredentialOwnerForInstance(provider, accounts, accountId);
  const observed = await newerClaudeCredentialForInstance(provider, stored, now(), options.signal, options.resolveIdentity, { accountId, accounts: accounts.accounts });
  if (observed.kind !== "absent" && options.signal?.aborted) throw new OAuthTokenRefreshStaleError();
  // The CLI holds a login that cannot be told apart from this one, so either token may be used up.
  if (observed.kind === "unresolved") throw new OAuthLoginRequiredError(provider);
  if (observed.kind !== "adopt" || isCredentialGrantRetired(credentialGrant(credentialProviderPolicy(provider).issuer, observed.credential.refresh))) return undefined;
  let diskCurrent: Awaited<ReturnType<typeof claudeCredentialGenerationCurrent>> | undefined;
  const outcome = await mergeAccountCredential(provider, accountId, observed.credential, {
    expectedGeneration: credentialGeneration(stored),
    afterPrePersistRead: async () => {
      await options.beforeAdoptionPersist?.();
      diskCurrent = await claudeCredentialGenerationCurrent(observed.diskGeneration, now);
    },
    assertOwnership: store => {
      if (store[provider]?.accounts.find(account => account.id === accountId)?.paused) throw new OAuthAccountPausedError();
      if (options.signal?.aborted || !owns(store, diskCurrent) || !claudeAdoptionSlotCurrent(store, provider, accountId, observed)) throw new OAuthTokenRefreshStaleError();
    },
  }).catch((error: unknown) => {
    // Logged out meanwhile. The Claude Code login must not bring the account back.
    if (!getAccountCredentialWithStatus(provider, accountId)) throw new OAuthTokenRefreshStaleError();
    throw error;
  });
  if (outcome.superseded) throw new OAuthTokenRefreshStaleError();
  await removeIntentOfReplaced(provider, accountId, stored);
  return observed.credential;
}

/**
 * An older release left an intent for the token that an adoption replaced. It writes these files under the lock taken
 * here, and one for the new token stays. A failure must not undo the adoption.
 */
async function removeIntentOfReplaced(provider: string, accountId: string, replaced: OAuthCredentials): Promise<void> {
  try {
    if (!readOAuthRefreshIntent(provider, accountId)) return;
    const guard = await createOAuthRefreshIntentLock(provider, accountId, { waitTimeoutMs: 0, mayRemove: async () => false }).acquire();
    try {
      // A damaged file names no generation. It is older than the adoption, because these files are written whole.
      const generation = readOAuthRefreshIntent(provider, accountId)?.generation;
      if (generation !== "" && generation !== credentialGeneration(replaced)) return;
      retireCredentialGrant(credentialGrant(credentialProviderPolicy(provider).issuer, replaced.refresh), null);
      removeOAuthRefreshIntent(provider, accountId);
    } finally { guard.release(); }
  } catch { console.warn("[oauth] an outdated refresh intent could not be removed"); }
}

/** The Grok CLI login that replaces the stored one of an account imported from it. */
function newerGrokCliLogin(accountId: string, stored: OAuthCredentials, now: number): OAuthCredentials | undefined {
  if (stored.source !== "local-cli") return undefined;
  const disk = detectGrokCliToken();
  const active = getAccountSet("xai")?.activeAccountId === accountId;
  if (!disk || !mayAdoptGrokDiskCredential(stored, disk, active) || !shouldAdoptGrokGeneration(stored, disk, now, REFRESH_SKEW_MS)) return undefined;
  if (credentialGeneration(disk) === credentialGeneration(stored)) return undefined;
  return isCredentialGrantRetired(credentialGrant(credentialProviderPolicy("xai").issuer, disk.refresh)) ? undefined : disk;
}

/** Adapters of long-lived keys name a dead key in their own fixed text. No provider text reaches it. */
const DEAD_KEY = /invalid_grant|refresh_token_reused|revoked|access_denied|expired_token/i;

/** A long-lived key or a login that another program renews. Nothing here sends a refresh token. */
async function refreshDurableAccount(provider: string, accountId: string, def: OAuthProviderDef, options: RefreshStoredAccountOptions): Promise<RefreshedAccount> {
  const guard = await createOAuthRefreshIntentLock(provider, accountId).acquire();
  let refused: string | undefined;
  try {
    const account = requireAccount(provider, accountId, options);
    refused = credentialGeneration(account.credential);
    if (options.authorityCurrent && !options.authorityCurrent()) throw new OAuthDiscoveryRefreshCancelledError();
    const answered = await observeOAuthRefresh(provider, accountId, () => def.refresh(account.credential.refresh, options.signal, account.credential, accountId), account);
    const credential = mergeRefreshedCredential(answered, account.credential);
    const outcome = await mergeAccountCredential(provider, accountId, credential, {
      expectedGeneration: credentialGeneration(account.credential),
      keepReauthMarkedAfterDispatch: !account.needsReauth,
      ...(provider === "devin" ? { assertOwnership: (store: AuthStore) => {
        if (store[provider]?.accounts.find(row => row.id === accountId)?.paused) throw new OAuthAccountPausedError();
        assertDevinCliAdoptionOwnership(store, provider, accountId, answered);
      } } : {}),
    });
    if (!outcome.superseded) return ready(outcome.saved ?? credential);
    if (outcome.stored.expires > Date.now() + REFRESH_SKEW_MS) return ready(outcome.stored);
    throw new OAuthLoginRequiredError(provider);
  } catch (error) {
    const dead = classifyExchangeFailure(error, credentialProviderPolicy(provider)).terminal || (error instanceof Error && DEAD_KEY.test(error.message));
    if (!dead) throw error;
    // Only the credential that was sent. A login that replaced it meanwhile is healthy.
    if (refused) await markAccountNeedsReauthIfGeneration(provider, accountId, refused);
    throw new OAuthLoginRequiredError(provider);
  } finally { guard.release(); }
}

export async function refreshStoredAccount(
  provider: string, accountId: string, def: OAuthProviderDef, callerCredential: OAuthCredentials, options: RefreshStoredAccountOptions = {},
): Promise<RefreshedAccount> {
  const policy = credentialProviderPolicy(provider);
  const now = options.now ?? Date.now;
  const writerGeneration = captureConfigGeneration();
  // The caller holds an access token that still looks valid, so the provider must have refused it.
  const refused = callerCredential.expires > now() + REFRESH_SKEW_MS ? callerCredential.access : undefined;
  logOAuthEvent("OAuth refresh started", { provider, accountId });

  const isOwn = (row: CredentialRow): boolean => row.store === "auth" && row.provider === provider && row.account === accountId;
  const renewedByOther = (stored: OAuthCredentials): boolean => credentialGeneration(stored) !== credentialGeneration(callerCredential)
    && stored.access !== "" && stored.access !== callerCredential.access && stored.expires > now() + REFRESH_SKEW_MS;

  /** The new refresh token of this operation's own exchange. */
  let received: string | undefined;

  /** One exchange of one token for this account and every row that shares it. */
  const exchange = async (account: StoredAccount, sent: OAuthCredentials, deferMark: boolean, mustProve?: { account: string | undefined }) => {
    const base = credentialGeneration(account.credential);
    let unproven = false;
    // The proof of a stored account belongs to its access token and is lost with it. So the new token waits in the record
    // until the whole answer is there, also when the answer names the account already.
    const isUnverified = isAnthropicOAuthInstance(provider) && (mustProve !== undefined || awaitsAnthropicProof(account.credential, undefined));
    // The token of a vendor CLI works only with the client that it was issued to.
    const cliClient = sent !== account.credential && sent.kiro ? { kiro: sent.kiro } : undefined;
    let answered: OAuthCredentials | undefined;
    const result = await withCredentialStores(policy.issuer, sent.refresh, stores => exchangeCredential({
      policy, refreshToken: sent.refresh, stores, signal: options.signal, deferMark,
      select(rows) {
        const current = requireAccount(provider, accountId, options);
        const own = rows.find(isOwn);
        if (!own || own.generation !== base || current.loginId !== account.loginId || !isSameCredential(provider, current.credential, account.credential)) return [];
        if (options.authorityCurrent && !options.authorityCurrent()) throw new OAuthDiscoveryRefreshCancelledError();
        // Another row gets the result only when it is proven to be the same account.
        return rowsOfLogin(rows, own, credentialGrant(policy.issuer, sent.refresh));
      },
      onDispatch() { if (options.flight) options.flight.dispatched = true; },
      async send(attempt) {
        const fresh = await observeOAuthRefresh(provider, accountId, () => def.refresh(sent.refresh, attempt.signal, sent, accountId,
          (refresh, facts) => {
            received = refresh;
            return attempt.rotated({ refresh, access: "", expires: 0, partial: true,
              ...(facts?.needsLogin ? { needsLogin: true } : {}),
              ...(isUnverified ? { unverified: true } : {}), ...(cliClient ? { extra: cliClient } : {}) });
          }), account);
        answered = fresh.kiro ? fresh : { ...fresh, ...cliClient };
        // Throws when the answer proves another account. Its token must not reach this row.
        try { mergeRefreshedCredential(answered, account.credential); }
        catch (cause) { throw new CredentialForeignResultError(answered.refresh, { cause }); }
        const { refresh, access, expires, ...extra } = answered;
        const proven = credentialAccount(provider, answered);
        if (mustProve?.account !== undefined && proven !== undefined && mustProve.account !== credentialIdentity(policy.issuer, proven)) throw new CredentialForeignResultError(refresh);
        unproven = mustProve !== undefined && proven === undefined;
        return { refresh, access, expires, partial: false, ...(unproven ? { unverified: true } : {}), extra };
      },
    }), options.signal);
    if (result.kind !== "exchanged") return result;
    if (unproven) throw new CredentialAccountUncheckedError();
    logOAuthEvent("OAuth credentials rotated", { provider, accountId });
    return { kind: result.kind, credential: mergeRefreshedCredential(answered!, account.credential), base: account.credential, loginId: account.loginId, stored: result.stored, durable: result.durable };
  };

  /** The refresh token must not be sent. Its access token still works until it expires. */
  const finishWithoutExchange = async (account: StoredAccount): Promise<RefreshedAccount> => {
    const { credential } = account;
    if (credential.access !== "" && credential.access !== refused && credential.expires > now()) return ready(credential);
    await markAccountNeedsReauthIfGeneration(provider, accountId, credentialGeneration(credential), writerGeneration);
    throw new OAuthLoginRequiredError(provider);
  };

  /** The token of the Kiro CLI was refused as well. After any other failure it is worth another try. */
  const isRefusedCliToken = (error: unknown): error is KiroTokenRefreshError => error instanceof KiroTokenRefreshError && error.httpStatus !== 429
    && (error.httpStatus === 400 || classifyExchangeFailure(error, policy).kind === "refused");

  /** Kiro: a refused or used stored token may have been replaced in the Kiro CLI. */
  const throughKiroCli = async (account: StoredAccount): Promise<RefreshedAccount | "changed" | undefined> => {
    if (provider !== "kiro") return undefined;
    const sent = await kiroCliCredentialFor(account.credential, { cliRunner: options.kiroCliRunner, signal: options.signal });
    const result = sent && await exchange(account, sent, true);
    if (result?.kind === "exchanged") return result;
    // Another process can have done the same meanwhile. Its result is then in the store.
    const current = getAccountCredentialWithStatus(provider, accountId);
    return result?.kind === "changed" || (current && credentialGeneration(current.credential) !== credentialGeneration(account.credential)) ? "changed" : undefined;
  };

  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const account = requireAccount(provider, accountId, options);
    const stored = account.credential;
    if (renewedByOther(stored)) {
      logOAuthEvent("OAuth refresh joined existing operation", { provider, accountId });
      return ready(stored);
    }
    if (policy.class === "durable" || (provider === "github-copilot" && !stored.refresh.startsWith("ghr_"))) return await refreshDurableAccount(provider, accountId, def, options);

    if (isAnthropicOAuthInstance(provider)) {
      const adopted = await adoptClaudeCodeLogin(provider, accountId, stored, options);
      if (adopted) return ready(adopted);
      if (account.needsReauth) throw new OAuthLoginRequiredError(provider);
    }
    let sent = stored;
    if (provider === "xai") {
      const disk = newerGrokCliLogin(accountId, stored, now());
      if (disk && disk.access !== callerCredential.access && disk.expires > now() + REFRESH_SKEW_MS) {
        const outcome = await mergeAccountCredential(provider, accountId, disk, { expectedGeneration: credentialGeneration(stored) });
        if (!outcome.superseded) return ready(disk);
        continue;
      }
      sent = disk ?? stored;
    }

    try {
      const result = await exchange(account, sent, provider === "kiro");
      if (result.kind === "changed") continue;
      if (result.kind === "held") {
        const waiting = unverifiedSuccessor(policy.issuer, sent.refresh);
        if (waiting) {
          const checked = await checkUnverifiedSuccessor(policy.issuer, waiting, now(), options.resolveIdentity)
            || await exchange(account, { ...sent, refresh: waiting.next.refresh }, false, { account: recordedAccount(waiting, provider, accountId) });
          if (checked === true || checked.kind === "exchanged") for (const grant of waiting.records) await finishCredentialRecord(grant);
          if (checked === true || checked.kind === "changed") continue;
          if (checked.kind === "exchanged") return checked;
        }
        const renewed = await throughKiroCli(account).catch((error: unknown) => {
          if (!isRefusedCliToken(error)) throw error;
          return undefined;
        });
        if (renewed === "changed") continue;
        return renewed ?? await finishWithoutExchange(account);
      }
      if (sent.source === "local-cli" && provider === "xai") console.warn(XAI_LOCAL_CLI_DETACH_WARNING);
      return result;
    } catch (error) {
      // The access token that is stored may still work until the check succeeds.
      if (error instanceof CredentialAccountUncheckedError && stored.access !== "" && stored.access !== refused && stored.expires > now()) return ready(stored);
      const renewed = await afterFailure(account, error);
      if (renewed !== "changed") return renewed;
    }
  }
  throw new OAuthTokenRefreshStaleError();

  /** "changed": another process stored a login meanwhile, so the stored account has to be read again. */
  async function afterFailure(account: StoredAccount, error: unknown): Promise<RefreshedAccount | "changed"> {
    const failure = classifyExchangeFailure(error, policy);
    if (provider === "kiro" && error instanceof KiroTokenRefreshError && error.httpStatus === 400) {
      let second: Awaited<ReturnType<typeof throughKiroCli>>;
      try { second = await throughKiroCli(account); }
      catch (cliError) {
        // A caller that left proves nothing about the CLI's token. The next refresh asks for it again.
        options.signal?.throwIfAborted();
        if (!isRefusedCliToken(cliError)) throw cliError;
        // The answer about the stored token says more than another plain refusal of the CLI's token.
        if (!error.refreshAttention || cliError.httpStatus !== 400 || cliError.oauthError !== undefined) error = cliError;
      }
      if (second) return second;
    }
    if (error instanceof KiroTokenRefreshError && error.refreshAttention) {
      await markAccountRefreshAttentionIfGeneration(provider, accountId, credentialGeneration(account.credential), writerGeneration);
    }
    if (!failure.terminal && !classifyExchangeFailure(error, policy).terminal && !(error instanceof CredentialForeignResultError)) throw error;
    const current = getAccountCredentialWithStatus(provider, accountId);
    if (current && current.loginId === account.loginId) {
      const { refresh, access, expires } = current.credential;
      // The row may hold the new refresh token already, when only the rest of the answer was unusable.
      if (refresh !== account.credential.refresh && refresh !== received) {
        // Another process stored a newer login, for example from the vendor CLI. The answer was not about that one.
        if (access !== "" && access !== refused && expires > now() + REFRESH_SKEW_MS) return ready(current.credential);
        throw new OAuthTokenRefreshStaleError();
      }
      await markAccountNeedsReauthIfGeneration(provider, accountId, credentialGeneration(current.credential), writerGeneration);
    }
    throw new OAuthLoginRequiredError(provider);
  }
}
