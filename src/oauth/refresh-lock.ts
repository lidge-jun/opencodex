import { isWriterSuperseded } from "../runtime/home-lease";
import { assertDevinCliAdoptionOwnership } from "./devin";
/**
 * Locked OAuth token refresh.
 *
 * `src/oauth/index.ts` still decides when a request needs a fresh access
 * token. This file owns the compare-and-swap refresh for xAI, Anthropic, and
 * the generic account lock, including the permanent xAI failure cache.
 */
import { AnthropicTokenError } from "./anthropic";
import { isAnthropicOAuthInstance } from "../providers/anthropic-instance";
import {
  clearAnthropicRefreshIntentBestEffort,
  clearAnthropicRefreshIntentForKnownFailure,
  clearObservedAnthropicRefreshIntent,
  resumeAnthropicRefreshIntentCleanup,
} from "./anthropic-oauth-definitions";
import { newerClaudeCredentialForInstance, captureAnthropicCredentialOwnerForInstance, claudeAdoptionSlotCurrent, claudeCredentialGenerationCurrent } from "./anthropic-continuity";
import { mergeAnthropicIdentity, type AnthropicIdentityResolver } from "./anthropic-identity";
import { KiroTokenRefreshError } from "./kiro";
import { NousTokenError, clearNousRefreshIntent, RefreshIntentIOError } from "./nous";
import { ChatGptTokenRequestError, ChatGptTokenError } from "./chatgpt";
import { CursorRefreshAmbiguousError } from "./cursor";
import { GoogleAuthError } from "./google-client";
import { XAI_LOCAL_CLI_DETACH_WARNING, XaiTokenRequestError } from "./xai";
import { GrokLegacyOAuthError } from "../providers/grok-legacy-oauth";
import { detectGrokCliToken, mayAdoptGrokDiskCredential, shouldAdoptGrokGeneration } from "./local-token-detect";
import { withRefreshCommit, type SaveRefresh } from "./refresh-commit";
import { observeOAuthRefresh } from "./refresh-outcomes";
import { logOAuthEvent } from "./log";
import { REFRESH_SKEW_MS } from "./refresh-policy";
import { mergeOAuthOrganizationName, mergeOAuthPlan } from "./plan";
import { captureConfigGeneration, sweepExpiredOnWrite } from "../lib/state-store-sweeper";
import {
  OAuthMutationBusyError,
  OAuthRefreshIntentIOError,
  createOAuthRefreshIntentLock,
  credentialGeneration,
  getAccountCredentialWithStatus,
  getAccountSet,
  markAccountNeedsReauthIfGeneration,
  markAccountRefreshAttentionIfGeneration,
  markOAuthRefreshIntentStaleOwner,
  mergeAccountCredential,
  readOAuthRefreshIntent,
  writeOAuthRefreshIntent,
  type AuthStore,
  type OAuthRefreshIntent,
  type OAuthStoreLockOptions,
} from "./store";
import {
  OAuthAccountPausedError,
  OAuthAccountUnusableError,
  OAuthLoginRequiredError,
  UnsupportedOAuthProviderError,
} from "./oauth-errors";
import {
  OAuthDiscoveryRefreshCancelledError,
  OAuthTokenRefreshStaleError,
} from "./refresh-flight-errors";
import type { OAuthCredentials } from "./types";
import type { OAuthProviderDef } from "./index";
import type { OAuthRefreshFlightEvidence } from "./refresh-flight-retirement";

const XAI_PERMANENT_FAILURE_TTL_MS=30_000;
const permanentRefreshFailures=new Map<string,number>();
interface XaiRefreshDeps { flight?: OAuthRefreshFlightEvidence; storeLock?: OAuthStoreLockOptions; intentLock?:ReturnType<typeof createOAuthRefreshIntentLock>; now?:()=>number; afterPrePersistRead?:()=>void|Promise<void>; signal?: AbortSignal; requireUsableAccount?: boolean }
interface AnthropicRefreshDeps { storeLock?: OAuthStoreLockOptions; resolveIdentity?: AnthropicIdentityResolver; intentLock?:ReturnType<typeof createOAuthRefreshIntentLock>; now?:()=>number; afterPrePersistRead?:()=>void|Promise<void>; signal?: AbortSignal; flight?: OAuthRefreshFlightEvidence; replacedStaleFlight?: OAuthRefreshFlightEvidence }
interface GenericRefreshDeps { flight?: OAuthRefreshFlightEvidence; storeLock?: OAuthStoreLockOptions; intentLock?:ReturnType<typeof createOAuthRefreshIntentLock>; afterPrePersistRead?:()=>void|Promise<void>; signal?: AbortSignal; authorityCurrent?: () => boolean; requireUsableAccount?: boolean }
function verdictKey(p:string,a:string,c:OAuthCredentials){return `${p}\0${a}\0${credentialGeneration(c)}`;}
function cached(p:string,a:string,c:OAuthCredentials,now:()=>number){const k=verdictKey(p,a,c),u=permanentRefreshFailures.get(k);if(u===undefined)return false;if(u<=now()){permanentRefreshFailures.delete(k);return false;}return true;}
export function sweepExpiredXaiPermanentFailureVerdicts(now=Date.now()):number{let removed=0;for(const[key,until]of permanentRefreshFailures){if(until>now)continue;permanentRefreshFailures.delete(key);removed+=1;}return removed;}

/** Terminal refresh failures (revoked/rotated-away grants) — retrying cannot succeed. */
function isTerminalRefreshError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return msg.includes("invalid_grant")
    || msg.includes("refresh_token_reused")
    || msg.includes("revoked")
    // GitHub Copilot refresh surfaces allowlisted OAuth codes (github-copilot.ts):
    || msg.includes("access_denied")
    || msg.includes("expired_token");
}
function terminal(error:unknown):boolean{
  if (error instanceof ChatGptTokenRequestError) return false;
  if (error instanceof CursorRefreshAmbiguousError) return false;
  // A 5xx leaves the outcome unknown, whatever its body says.
  if(error instanceof XaiTokenRequestError)return !(error.status!==undefined&&error.status>=500)&&["invalid_grant","refresh_token_reused","revoked_token"].includes(error.oauthError??"");
  if(error instanceof GrokLegacyOAuthError)return error.reason==="needs_login";
  if(error instanceof AnthropicTokenError)return (error.httpStatus===400||error.httpStatus===401)&&["invalid_grant","refresh_token_reused","revoked","revoked_token","refresh_token_revoked"].includes(error.oauthError??"");
  if(error instanceof KiroTokenRefreshError)return (error.httpStatus===400||error.httpStatus===401)&&error.oauthError!==undefined;
  if(error instanceof NousTokenError)return error.terminal===true||["invalid_grant","refresh_token_reused","revoked","revoked_token","expired_token"].includes(error.oauthError??"");
  // ChatGPT carries the pool classifier's verdict on the error itself: revoked and
  // expired grants are terminal; unknown/transient failures stay retryable.
  if(error instanceof ChatGptTokenError)return error.terminal;
  if(error instanceof GoogleAuthError)return (error.status===400||error.status===401)&&error.oauthError==="invalid_grant";
  // Local durable-write/read/cleanup failures are operational, not credential
  // death: the provider credential was never rejected or consumed. Never mark
  // the account needsReauth for broken local persistence infrastructure.
  if (error instanceof RefreshIntentIOError || error instanceof OAuthRefreshIntentIOError) return false;
  return isTerminalRefreshError(error);
}

/**
 * True when the token endpoint definitively answered and rejected the request.
 *
 * The Anthropic adapter attaches an HTTP status only to an explicit non-success response,
 * which is the retryable rejection this PR handles. Everything else (timeout, dropped
 * connection, a body that could not be read or parsed, or a local persistence fault) leaves
 * the outcome unknown: the server may already have rotated the token, and a blind replay
 * could trip refresh-token-reuse revocation. Those cases must keep the refresh intent.
 *
 * Deliberately narrower than `terminal()`, which asks whether the CREDENTIAL is dead.
 * This asks the different question of whether the ATTEMPT is known to have failed.
 */
function definitivelyAnswered(error: unknown): boolean {
  if (error instanceof AnthropicTokenError) return error.httpStatus !== undefined;
  return false;
}

function authoritative(stored:OAuthCredentials,active:boolean,now:()=>number):OAuthCredentials{if(stored.source!=="local-cli")return stored;const disk=detectGrokCliToken();if(!disk)return stored;const allowed=mayAdoptGrokDiskCredential(stored,disk,active);return allowed&&shouldAdoptGrokGeneration(stored,disk,now(),REFRESH_SKEW_MS)?disk:stored;}
function merged(fresh: OAuthCredentials, previous: OAuthCredentials): OAuthCredentials {
  const identity = mergeAnthropicIdentity(fresh, previous, { sameGrant: true });
  return {
    ...fresh,
    ...identity,
    plan: mergeOAuthPlan(fresh, previous),
    organizationName: mergeOAuthOrganizationName({ ...fresh, ...identity }, previous),
    // Shared: a refresh function returns "local-cli" only when the credential it hands back
    // still is the local CLI's (Devin re-reading the CLI file, Meta Muse echoing its durable
    // CLI key). Relabelling that "oauth" would stop the next forced refresh from re-reading it.
    source: fresh.source === "local-cli" ? "local-cli"
      : previous.source === "local-cli" ? "oauth" : fresh.source ?? previous.source ?? "oauth",
    ...(fresh.projectId === undefined && previous.projectId ? { projectId: previous.projectId } : {}),
    ...(fresh.apiBaseUrl === undefined && previous.apiBaseUrl ? { apiBaseUrl: previous.apiBaseUrl } : {}),
    ...(fresh.githubCopilotHost === undefined && previous.githubCopilotHost ? { githubCopilotHost: previous.githubCopilotHost } : {}),
    ...(fresh.email === undefined && previous.email ? { email: previous.email } : {}),
    ...(fresh.accountId === undefined && previous.accountId ? { accountId: previous.accountId } : {}),
    ...(fresh.kiro === undefined && previous.kiro ? { kiro: previous.kiro } : {}),
    ...(fresh.m365 === undefined && previous.m365 && fresh.accountId?.toLowerCase() === previous.accountId?.toLowerCase() ? { m365: previous.m365 } : {}),
  };
}
export async function refreshXaiAccountWithLock(
  provider: string, accountId: string, def: OAuthProviderDef, callerCredential: OAuthCredentials, deps: XaiRefreshDeps = {},
): Promise<string> {
  const writerGeneration = captureConfigGeneration();
  const now = deps.now ?? Date.now;
  return withRefreshCommit(provider, accountId, deps, async (save, _guard, admit) => {
    const row = getAccountCredentialWithStatus(provider, accountId);
    if (!row) throw new OAuthLoginRequiredError(provider);
    if (row.paused) throw new OAuthAccountPausedError();
    if (deps.requireUsableAccount && row.needsReauth) throw new OAuthAccountUnusableError(provider);
    const stored = row.credential;
    const active = getAccountSet(provider)?.activeAccountId === accountId;
    const candidate = authoritative(stored, active, now);
    const generation = credentialGeneration(candidate);
    if (generation !== credentialGeneration(callerCredential) && candidate.expires > now() + REFRESH_SKEW_MS) {
      if (generation !== credentialGeneration(stored)) {
        const outcome = await mergeAccountCredential(provider, accountId, candidate, {
          expectedGeneration: credentialGeneration(stored), afterPrePersistRead: deps.afterPrePersistRead,
        });
        if (outcome.superseded) {
          if (outcome.stored.expires > now() + REFRESH_SKEW_MS) return outcome.stored.access;
          throw new OAuthLoginRequiredError(provider);
        }
      }
      return candidate.access;
    }
    if (cached(provider, accountId, candidate, now)) throw new OAuthLoginRequiredError(provider);
    try {
      admit();
      const fresh = merged(await observeOAuthRefresh(provider, accountId, () => def.refresh(candidate.refresh, deps.signal), row), candidate);
      const outcome = await save(fresh, {
        refreshedToken: true, storeLock: deps.storeLock, expectedGeneration: generation,
        afterPrePersistRead: deps.afterPrePersistRead, keepReauthMarkedAfterDispatch: !row.needsReauth,
      }, row);
      if (outcome.superseded) {
        if (outcome.stored.expires > now() + REFRESH_SKEW_MS) return outcome.stored.access;
        throw new OAuthLoginRequiredError(provider);
      }
      permanentRefreshFailures.delete(verdictKey(provider, accountId, candidate));
      if (candidate.source === "local-cli") console.warn(XAI_LOCAL_CLI_DETACH_WARNING);
      return fresh.access;
    } catch (error) {
      if (error instanceof OAuthMutationBusyError) {
        permanentRefreshFailures.delete(verdictKey(provider, accountId, candidate));
        throw error;
      }
      if (!terminal(error)) throw error;
      const failedAt = now();
      permanentRefreshFailures.set(verdictKey(provider, accountId, candidate), failedAt + XAI_PERMANENT_FAILURE_TTL_MS);
      sweepExpiredOnWrite(failedAt);
      await markAccountNeedsReauthIfGeneration(provider, accountId, generation, writerGeneration);
      throw new OAuthLoginRequiredError(provider);
    }
  });
}


/**
 * Preserve an already-rotated Nous refresh token (RT-B) after a terminal refresh
 * error (e.g. the returned access JWT lacked `inference:invoke`). The unusable
 * access token is NOT persisted as valid: the recovery credential carries an
 * empty access placeholder with a past expiry so it can never be routed, and the
 * account is marked needsReauth by the caller. Generation-safe: a concurrent
 * newer write wins and is never overwritten.
 */
async function preserveNousRotatedRefresh(
  save: SaveRefresh,
  row: { loginId?: string; addedAt?: number },
  rotatedRefresh: string,
  expectedGeneration: string,
  previous: OAuthCredentials,
  storeLock?: OAuthStoreLockOptions,
): Promise<{ kind: "persisted"; generation: string } | { kind: "superseded" } | { kind: "failed" }> {
  try {
    const recovery: OAuthCredentials = {
      refresh: rotatedRefresh,
      // Never persist the unusable access token: an empty placeholder with a
      // past expiry can never be observed as a valid credential.
      access: "",
      expires: 0,
      ...(previous.accountId ? { accountId: previous.accountId } : {}),
      ...(previous.email ? { email: previous.email } : {}),
      ...(previous.source ? { source: previous.source } : {}),
    };
    const outcome = await save(recovery, { expectedGeneration, refreshedToken: true, storeLock }, row);
    if (outcome.superseded) return { kind: "superseded" };
    // Return the exact generation this write produced, so the caller never
    // re-reads the store (a concurrent writer could otherwise supply a different
    // credential generation and be marked needsReauth by mistake).
    return { kind: "persisted", generation: credentialGeneration(recovery) };
  } catch (error) {
    // A store-mutation busy outcome is transient and retryable; surface it
    // unchanged so the caller can retry rather than treating it as a permanent
    // RT-B persistence failure.
    if (error instanceof OAuthMutationBusyError || error instanceof OAuthTokenRefreshStaleError || isWriterSuperseded(error)) throw error;
    return { kind: "failed" };
  }
}

export async function refreshAnthropicAccountWithLock(
  provider: string,
  accountId: string,
  def: OAuthProviderDef,
  callerCredential: OAuthCredentials,
  deps: AnthropicRefreshDeps = {},
): Promise<string> {
  if (!isAnthropicOAuthInstance(provider)) throw new UnsupportedOAuthProviderError(provider);
  const writerGeneration = captureConfigGeneration();
  const now = deps.now ?? Date.now;
  return withRefreshCommit(provider, accountId, deps, async (save, _guard, admit) => {
    const accountSet = getAccountSet(provider);
    const account = accountSet?.accounts.find(candidate => candidate.id === accountId);
    if (!accountSet || !account) throw new OAuthLoginRequiredError(provider);
    if (account.paused) throw new OAuthAccountPausedError();
    const stored = account.credential;
    const owns = captureAnthropicCredentialOwnerForInstance(provider, accountSet, accountId);
    const generation = credentialGeneration(stored);
    let pendingIntent = readOAuthRefreshIntent(provider, accountId);
    const observed = await newerClaudeCredentialForInstance(provider, stored, now(), deps.signal, deps.resolveIdentity,
      { accountId, accounts: accountSet.accounts });
    // Adoption defers its CLI re-read until it holds the writer lock, catching queued rotations.
    let diskVerified = observed.kind === "absent" || observed.kind === "adopt"
      ? undefined : await claudeCredentialGenerationCurrent(observed.diskGeneration, now);
    const assertOwner = (store: AuthStore, checkDisk = true) => {
      if (observed.kind !== "absent" && deps.signal?.aborted) throw new OAuthTokenRefreshStaleError();
      if (!owns(store, checkDisk ? diskVerified : undefined)) {
        if (store[provider]?.accounts.find(a => a.id === accountId)?.paused) throw new OAuthAccountPausedError();
        throw new OAuthTokenRefreshStaleError();
      }
    };
    assertOwner({ [provider]: getAccountSet(provider)! }, observed.kind !== "adopt");
    if (observed.kind === "adopt") {
      const diskGeneration = observed.diskGeneration;
      const outcome = await mergeAccountCredential(provider, accountId, observed.credential, {
        expectedGeneration: generation,
        afterPrePersistRead: async () => {
          await deps.afterPrePersistRead?.();
          diskVerified = await claudeCredentialGenerationCurrent(diskGeneration, now);
        },
        assertOwnership: store => {
          assertOwner(store);
          if (!claudeAdoptionSlotCurrent(store, provider, accountId, observed)) throw new OAuthTokenRefreshStaleError();
        },
      });
      // A superseding write did not adopt our candidate. Its pending intent remains owned by it.
      if (outcome.superseded) throw new OAuthTokenRefreshStaleError();
      if (pendingIntent) clearAnthropicRefreshIntentBestEffort(provider, accountId, pendingIntent);
      return observed.credential.access;
    }
    // Unknown rotation may have consumed this refresh token. Refuse without replay or changing health.
    if (observed.kind === "unresolved") throw new OAuthLoginRequiredError(provider);
    if (pendingIntent?.cleanupPending && pendingIntent.generation === generation) {
      resumeAnthropicRefreshIntentCleanup(provider, accountId, pendingIntent);
      pendingIntent = undefined;
    }
    if (observed.kind === "different"
      && (pendingIntent?.uncertain || pendingIntent?.generation === generation)) throw new OAuthLoginRequiredError(provider);
    if (!pendingIntent?.uncertain && pendingIntent?.generation === generation) {
      if (pendingIntent.staleOwner) throw new OAuthTokenRefreshStaleError();
      if (deps.replacedStaleFlight && pendingIntent.flightId === deps.replacedStaleFlight.flightId) {
        if (deps.replacedStaleFlight.dispatched) {
          markOAuthRefreshIntentStaleOwner(provider, accountId, generation, deps.replacedStaleFlight.flightId);
          throw new OAuthTokenRefreshStaleError();
        }
        if (!clearObservedAnthropicRefreshIntent(provider, accountId, pendingIntent)) {
          throw new OAuthTokenRefreshStaleError();
        }
        pendingIntent = undefined;
      }
    }
    if (pendingIntent?.uncertain || pendingIntent?.generation === generation) {
      await markAccountNeedsReauthIfGeneration(provider, accountId, generation, writerGeneration);
      throw new OAuthLoginRequiredError(provider);
    }
    if (pendingIntent && !clearObservedAnthropicRefreshIntent(provider, accountId, pendingIntent)) {
      throw new OAuthTokenRefreshStaleError();
    }
    if (account?.needsReauth) {
      throw new OAuthLoginRequiredError(provider);
    }
    if (credentialGeneration(stored) !== credentialGeneration(callerCredential) && stored.expires > now() + REFRESH_SKEW_MS) {
      return stored.access;
    }

    let refreshMayHaveReachedProvider = false;
    let attemptIntent: OAuthRefreshIntent | undefined;
    try {
      // Refuse before creating a replay guard for a request that will not be sent.
      admit();
      attemptIntent = writeOAuthRefreshIntent(provider, accountId, generation, now(), deps.flight?.flightId);
      if (deps.signal?.aborted) throw deps.signal.reason;
      // From this point on, even a synchronous client error is conservatively post-dispatch:
      // the provider may have received and rotated the refresh token before the caller learned
      // the outcome.
      refreshMayHaveReachedProvider = true;
      if (deps.flight) deps.flight.dispatched = true;
      const fresh = merged(await observeOAuthRefresh(provider, accountId, () => def.refresh(stored.refresh, deps.signal), account), stored);
      const outcome = await save(fresh, {
        refreshedToken: true,
        storeLock: deps.storeLock,
        expectedGeneration: generation,
        afterPrePersistRead: deps.afterPrePersistRead,
        assertOwnership: store => { if (!owns(store, undefined, true)) throw new OAuthTokenRefreshStaleError(); },
      }, account, attemptIntent);
      if (outcome.superseded) {
        if (attemptIntent) clearAnthropicRefreshIntentBestEffort(provider, accountId, attemptIntent);
        if (outcome.stored.expires > now() + REFRESH_SKEW_MS) return outcome.stored.access;
        throw new OAuthLoginRequiredError(provider);
      }
      // The rotated credential is durable now. A cleanup failure must not turn that committed
      // success into a refresh failure; the old-generation intent remains a conservative guard.
      if (attemptIntent) clearAnthropicRefreshIntentBestEffort(provider, accountId, attemptIntent);
      return fresh.access;
    } catch (error) {
      if (error instanceof OAuthMutationBusyError || error instanceof OAuthTokenRefreshStaleError) throw error;
      if (!terminal(error)) {
        // A non-terminal failure tells the caller to retry, but the intent outlived it, so
        // the next attempt hit the pending-intent branch above and raised
        // OAuthLoginRequiredError. One 503 locked the account out of refresh until manual
        // re-auth even after upstream recovered.
        //
        // Clear only for proven pre-dispatch failure or an explicit HTTP rejection.
        // Other transport/body failures may follow rotation and keep the replay guard.
        const requestNotSent = !refreshMayHaveReachedProvider
          || (error instanceof AnthropicTokenError && error.requestNotSent);
        if ((requestNotSent || definitivelyAnswered(error)) && attemptIntent) {
          await clearAnthropicRefreshIntentForKnownFailure(
            provider,
            accountId,
            attemptIntent,
            requestNotSent ? "pre-dispatch" : "definitive-rejection",
            error,
          );
        }
        throw error;
      }
      await markAccountNeedsReauthIfGeneration(provider, accountId, generation, writerGeneration);
      if (attemptIntent) clearAnthropicRefreshIntentBestEffort(provider, accountId, attemptIntent);
      throw new OAuthLoginRequiredError(provider);
    }
  });
}

export async function refreshGenericAccountWithLock(
  provider: string,
  accountId: string,
  def: OAuthProviderDef,
  callerCredential: OAuthCredentials,
  deps: GenericRefreshDeps = {},
): Promise<string> {
  const writerGeneration = captureConfigGeneration();
  logOAuthEvent("OAuth refresh started", { provider, accountId });
  return withRefreshCommit(provider, accountId, deps, async (save, guard, admit) => {
    // Re-read under the lock: a pause committed while this caller waited must stop the refresh.
    const row = getAccountCredentialWithStatus(provider, accountId);
    if (!row) throw new OAuthLoginRequiredError(provider);
    if (row.paused) throw new OAuthAccountPausedError();
    // A usable-account caller rechecks needsReauth here: a mark committed while it waited must
    // stop the refresh before the stored refresh token is sent.
    if (deps.requireUsableAccount && row.needsReauth) throw new OAuthAccountUnusableError(provider);
    const stored = row.credential;
    if (
      credentialGeneration(stored) !== credentialGeneration(callerCredential)
      // The caller refreshes because this access token expired or was rejected.
      && stored.access !== callerCredential.access
      && stored.expires > Date.now() + REFRESH_SKEW_MS
    ) {
      logOAuthEvent("OAuth refresh joined existing operation", { provider, accountId });
      return stored.access;
    }
    let generation = credentialGeneration(stored);
    let unsavedRefresh: string | undefined;
    let spentRefreshToken: string | undefined;
    /**
     * Save a rotated refresh token while the refresh still has requests to make. The empty, expired
     * access token can never be sent, and every other field stays because the next refresh needs the
     * account's host. The save creates a new generation, which the final save must then expect.
     */
    const onRotatedRefresh = async (refreshToken: string): Promise<void> => {
      const interim: OAuthCredentials = { ...stored, refresh: refreshToken, access: "", expires: 0 };
      unsavedRefresh = refreshToken;
      spentRefreshToken = stored.refresh;
      // Only this process knows the new token until it is saved. The saves and the provider's
      // remaining requests can outlast the lock's stale age, but each of them has a deadline.
      guard.keepAlive();
      try {
        const outcome = await save(interim, {
          expectedGeneration: generation,
          refreshedToken: true,
          spentRefreshToken,
          storeLock: deps.storeLock,
          interim: true,
          keepReauthMarkedAfterDispatch: !row.needsReauth,
        }, row);
        unsavedRefresh = undefined;
        // When superseded, the old generation stays and the final save adopts the newer credential.
        if (!outcome.superseded) generation = credentialGeneration(outcome.saved ?? interim);
      } catch (error) {
        if (error instanceof OAuthTokenRefreshStaleError || isWriterSuperseded(error)) {
          unsavedRefresh = undefined;
          throw error;
        }
        // Continue: a finished refresh saves this token, and a failed one tries this save again.
        logOAuthEvent("OAuth rotated refresh token was not saved early", {
          provider, accountId, cause: error instanceof Error ? error.message : String(error),
        });
      }
    };
    try {
      if (deps.authorityCurrent && !deps.authorityCurrent()) throw new OAuthDiscoveryRefreshCancelledError();
      admit();
      const refreshed = await observeOAuthRefresh(provider, accountId, () => def.refresh(stored.refresh, deps.signal, stored, accountId, onRotatedRefresh), row)
        .catch(async (error: unknown) => {
          if (unsavedRefresh !== undefined) await onRotatedRefresh(unsavedRefresh);
          throw error;
        });
      const fresh = merged(refreshed, stored);
      const outcome = await save(fresh, {
        refreshedToken: true,
        spentRefreshToken,
        storeLock: deps.storeLock,
        expectedGeneration: generation,
        afterPrePersistRead: deps.afterPrePersistRead,
        // A mark that landed after this flight read the row is newer than the refresh: keep it.
        keepReauthMarkedAfterDispatch: !row.needsReauth,
        ...(provider === "devin" ? { assertOwnership: (store: AuthStore) => {
          if (store[provider]?.accounts.find(row => row.id === accountId)?.paused) throw new OAuthAccountPausedError();
          assertDevinCliAdoptionOwnership(store, provider, accountId, refreshed);
        } } : {}),
      }, row);
      if (outcome.superseded) {
        if (outcome.stored.expires > Date.now() + REFRESH_SKEW_MS) return outcome.stored.access;
        // Another process has saved a newer token early and is still finishing: retry, do not log in.
        if (spentRefreshToken !== undefined && outcome.stored.access === "") throw new OAuthTokenRefreshStaleError();
        throw new OAuthLoginRequiredError(provider);
      }
      logOAuthEvent("OAuth credentials rotated and persisted", { provider, accountId });
      // Best-effort bookkeeping cleanup: the rotated credential is already
      // durably persisted. A failure to unlink the old-token intent file
      // (EACCES/EPERM/EBUSY/EROFS) must not turn a committed rotation into a
      // failed refresh. The stale intent keys the OLD token, which is no longer
      // stored, so leaving it behind blocks nothing and is safe. It must also
      // never route through the generic refresh error path (no needsReauth).
      if (provider === "nous") {
        try {
          clearNousRefreshIntent(stored.refresh);
        } catch (cleanupErr) {
          logOAuthEvent("OAuth refresh intent cleanup failed (non-fatal)", {
            provider,
            accountId,
            cause: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          });
        }
      }
      return fresh.access;
    } catch (error) {
      if (error instanceof OAuthMutationBusyError) throw error;
      if (provider === "kiro" && error instanceof KiroTokenRefreshError && error.refreshAttention) {
        await markAccountRefreshAttentionIfGeneration(provider, accountId, generation, writerGeneration);
        throw error;
      }
      if (!terminal(error)) throw error;
      // Nous-specific failure-atomicity: a terminal refresh error that carries
      // an already-issued rotated refresh token (e.g. the access JWT lacked the
      // required `inference:invoke` scope) means the server consumed RT-A and
      // issued RT-B. RT-B must be preserved generation-safely BEFORE forcing
      // reauthentication; discarding it would lose the only usable refresh
      // material and force a full re-auth for no reason.
      if (provider === "nous" && error instanceof NousTokenError) {
        const rotated = error.getRotatedRefresh();
        if (rotated !== undefined && rotated !== stored.refresh) {
          const outcome = await preserveNousRotatedRefresh(
            save,
            row,
            rotated,
            generation,
            stored,
            deps.storeLock,
          );
          if (outcome.kind === "persisted") {
            // RT-A's intent is cleared only after RT-B is durably persisted;
            // cleanup itself stays best-effort (a stale RT-A intent keys a token
            // that is no longer stored).
            try {
              clearNousRefreshIntent(stored.refresh);
            } catch (cleanupErr) {
              logOAuthEvent("OAuth refresh intent cleanup failed (non-fatal)", {
                provider,
                accountId,
                cause: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
              });
            }
            // Mark exactly the generation this write produced — never a
            // credential written by a concurrent login between the merge and
            // this step.
            await markAccountNeedsReauthIfGeneration(provider, accountId, outcome.generation, writerGeneration);
          } else {
            // RT-B persistence failed or a newer generation superseded it:
            // never clear RT-A's intent (RT-A was consumed), and mark the old
            // generation needsReauth (a no-op if a newer generation won).
            await markAccountNeedsReauthIfGeneration(provider, accountId, generation, writerGeneration);
          }
          throw new OAuthLoginRequiredError(provider);
        }
      }
      await markAccountNeedsReauthIfGeneration(provider, accountId, generation, writerGeneration);
      throw new OAuthLoginRequiredError(provider);
    }
  });
}

export async function refreshAndPersistAccessToken(
  provider: string,
  accountId: string,
  def: OAuthProviderDef,
  cred: OAuthCredentials,
  signal?: AbortSignal,
  flight?: OAuthRefreshFlightEvidence,
  replacedStaleFlight?: OAuthRefreshFlightEvidence,
  authorityCurrent?: () => boolean,
  requireUsableAccount = false,
): Promise<string> {
  if (provider === "xai") return refreshXaiAccountWithLock(provider, accountId, def, cred, { signal, flight, requireUsableAccount });
  if (isAnthropicOAuthInstance(provider)) return refreshAnthropicAccountWithLock(provider, accountId, def, cred, { signal, flight, replacedStaleFlight });
  return refreshGenericAccountWithLock(provider, accountId, def, cred, { signal, flight, authorityCurrent, requireUsableAccount });
}
