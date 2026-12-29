import { isSameCredential } from "./credential-account";
import { isRetryableCredentialRefusal } from "./credential-protocol/exchange";
import { CredentialLeaseBusyError } from "./credential-protocol/lease";
import { refreshStoredAccount } from "./refresh-lock";
export { refreshStoredAccount };
export { startCredentialRecovery } from "./credential-stores";
import { settleAfterLogin } from "./credential-stores";
import {
  OAuthDiscoveryRefreshCancelledError,
  OAuthTokenRefreshStaleError,
} from "./refresh-flight-errors";
export { OAuthTokenRefreshStaleError };
import { GoogleAuthError, googleLoginGuard } from "./google-client";
import { MuseLoginError, museLoginErrorMessage } from "./meta-muse-errors";
import { oauthConfig, OAUTH_PROVIDERS, type OAuthProviderDef } from "./provider-table";
export { OAUTH_PROVIDERS, type OAuthProviderDef };
import { DEPRECATED_OAUTH_PROVIDER_ALIASES } from "./deprecated-provider-aliases";
export { DEPRECATED_OAUTH_PROVIDER_ALIASES };
import type { KiroOAuthMetadata, OAuthController, OAuthCredentials } from "./types";
import { colabPlanLabels } from "./colab-plans";
import { GOOGLE_COLAB_PROVIDER_ID, isLoginOnlyProviderId } from "../providers/login-only";
import { mapFill } from "../providers/resolved-model-policy-merge";
import { initializeProviderModelSelection } from "../providers/initial-model-selection";
import type { OcxConfig, OcxProviderConfig, RefreshPolicy } from "../types";
import { assertPersistedConfigNotNewer } from "../config/persisted-mutation";
import { getDefaultConfig, initializePersistedConfigIfMissing, loadConfig, mutatePersistedConfig, observeInitialConfigState, oneTimeConfigMigrationsAllowed, saveConfig } from "../config";
import { resolveProviderApiKey } from "../providers/key-store";
import { projectEmail } from "../lib/privacy";
import { KiroTokenRefreshError, environmentKiroRoutingMetadata, settleKiroLoginTransaction } from "./kiro";
import { KiroUserIdentityUnavailableError } from "./kiro-account-identity";
import { precheckOAuthReauthIdentity } from "./reauth-precheck";
import {
  OAuthMutationBusyError,
  createOAuthRefreshIntentLock,
  credentialGeneration,
  getAccountCredentialWithStatus,
  getAccountSet,
  getCredential,
  markAccountNeedsReauthIfGeneration, accountNeedsReauthForStatus, markAccountRefreshAttentionIfGeneration,
  mergeAccountCredential,
  normalizeAuthStoreBuffer,
  readOAuthRefreshIntent,
  removeAccount,
  removeCredential,
  reserveLoginOnlyRemoval,
  rollbackCredentialWriteIfMatch,
  saveAccountCredential,
  saveCredential,
  saveCredentialWithReceipt,
  type OAuthCredentialWriteReceipt,
  type OAuthRefreshIntent,
  type AuthStore,
} from "./store";
import { XAI_LOCAL_CLI_DETACH_WARNING, XaiTokenRequestError } from "./xai";
import { ANTHROPIC_OAUTH_BETA, AnthropicTokenError } from "./anthropic";
import { isAnthropicOAuthInstance, anthropicInstanceRowShapeMatches } from "../providers/anthropic-instance";
import { captureModelsOAuthTarget, guardModelsOAuthRequest, mayResolveModelsOAuth } from "./model-discovery-auth";
import { assertAnthropicInstanceLoginConfig, AnthropicInstanceCollisionError,
 } from "./anthropic-oauth-definitions";
import { NousTokenError } from "./nous";
import { ChatGptTokenRequestError, ChatGptTokenError, type ChatGPTLoginFlow } from "./chatgpt";
import { AntigravityProjectDiscoveryError } from "./antigravity-discovery-diagnostics";
import { assertDevinCliAdoptionOwnership } from "./devin";
import { validateDevinApiBaseUrl } from "./devin/api-base";
import { resolveCopilotCredentialApiBaseUrl } from "./github-copilot";
import { M365BrowserUnavailableError } from "./m365-copilot-browser";
import { WORKBUDDY_CONFIG_URL, workBuddyHeaders } from "../providers/workbuddy";
import { DshProfileUnavailableError, publicDshLoginErrorMessage } from "./dsh";
import { ANTIGRAVITY_DISCOVERY_UA } from "../adapters/google-antigravity-wire";
import { isOAuthCredentialSiblingOf, oauthCredentialSlot } from "./credential-siblings";
import { observeOAuthRefresh } from "./refresh-outcomes";
import { apiKeyPoolEntryId, sanitizeApiKeyValue } from "../providers/api-keys";
import { preservableApiKeyPool } from "./api-key-pool-preserve";
import { assertProviderAvailable, unavailableProviders, effectiveGoogleMode, getProviderRegistryEntry, mergeRegistryStaticHeaders, providerMatchesRegistryTransport, withoutRegistryStaticHeaderCopies } from "../providers/registry";
import { resolveProviderHeaders } from "../providers/provider-header-resolve";
import { providerModelsUrl, resolveProviderModelDiscoveryUrl } from "../providers/model-discovery";
import { resolveProviderTransport } from "../providers/xai-transport";
import { detectGrokCliToken, mayAdoptGrokDiskCredential, shouldAdoptGrokGeneration } from "./local-token-detect";
import { logOAuthEvent } from "./log";
import { MAX_OAUTH_TOKEN_REFRESH_WAITERS, retireSettledOAuthRefreshFlight, tokenRefreshWaiters, type OAuthRefreshFlightEvidence } from "./refresh-flight-retirement";
export { MAX_OAUTH_TOKEN_REFRESH_WAITERS };
import { captureConfigGeneration, sweepExpiredOnWrite } from "../lib/state-store-sweeper";
import { admitLoginFlow, classifyLoginCodeError, clearManualCodeSlot, CodeLoginUnsupportedError, ensureManualCodeSlot, kiroLoginSettling, latestLoginFlowKey, loginAbort, loginFlowProvider, loginState, recordStartedLoginFlow, settleLoginFlow, waitForManualLoginCode, type LoginCodeError, type OAuthLoginHint } from "./login-flow-state";
export { cancelLoginFlow, clearLoginState, CodeLoginUnsupportedError, isCodeLoginFlow, loginFlowAccountId, reconcileOAuthFlowState, submitLoginCode, submitManualLoginCode, waitForLoginSettled } from "./login-flow-state";
export type { LoginCodeError, LoginFlowState } from "./login-flow-state";
import { randomUUID } from "node:crypto";
export {
  CODEX_HEALTH_AUTH_FAILED_NOTE,
  CODEX_HEALTH_MANAGEMENT_API_UNAVAILABLE_NOTE,
  CODEX_HEALTH_UNAVAILABLE_NOTE,
  MASKED_ACCOUNT_FALLBACK,
  collectOAuthHealthEntries,
  collectOAuthHealthEntriesForCli,
  detectOAuthWarning,
  oauthAccountHealthFields,
  oauthHealthLabel,
  oauthHealthSummary,
  projectCodexAccountHealth,
  projectOAuthAccountHealth,
  projectStoredOAuthAccountHealth,
  type CodexHealthSource,
  type OAuthAccountHealth,
  type OAuthAccountHealthFields,
  type OAuthCliHealthReport,
  type OAuthHealthEntry,
  type OAuthHealthLabel,
} from "./health";
export { OAUTH_REFRESH_LOCK_WAIT_MS, peekAuthStore, peekOAuthRefreshIntent } from "./store";
import { codexAccountNamespaceProviderCollisionError } from "../codex/account-namespace-match";
import { REFRESH_SKEW_MS } from "./refresh-policy";
import { newerClaudeCredentialForInstance, captureAnthropicCredentialOwnerForInstance, claudeAdoptionSlotCurrent, claudeCredentialGenerationCurrent } from "./anthropic-continuity";
import { anthropicSubscriptionLabel } from "../providers/anthropic-subscription";
import { mergeOAuthOrganizationName, normalizeOAuthPlan, mergeOAuthPlan, oauthOrganizationNameSummary, withMergedOAuthLabels } from "./plan";
import { mergeAnthropicIdentity, type AnthropicIdentityResolver } from "./anthropic-identity";
import { anthropicReauthSlotGuard, observeAnthropicSlotOrganizations } from "./anthropic-login-slot";
import { AnthropicCrossInstanceDuplicateError, AnthropicLocalCliImportError, assertAnthropicCredentialSource } from "./store-anthropic-instance";
export interface OAuthAccessSnapshot {
  /** Private M365 discovery session; never projected into account summaries. */
  m365?: import("./types").M365CopilotWebSession;
  workbuddy?: import("./types").WorkBuddyOAuthMetadata;
  provider: string;
  accountId: string;
  generation: string;
  accessToken: string;
  /** Cloud Code Assist project selected during Antigravity login. */
  projectId?: string;
  /** Safe request-routing subset; refresh-only Kiro client secrets never leave the credential store. */
  kiro?: Pick<KiroOAuthMetadata, "profileArn" | "apiRegion" | "ssoRegion" | "authType">;
  /**
   * Allowlisted origin for this account. Copilot and Devin pin credentials to regional or tenant
   * hosts. Routing, discovery, refresh and failover use the same snapshot so a concurrent switch
   * cannot pair one account's token with another account's origin (#2568d).
   */
  apiBaseUrl?: string;
  /**
   * The upstream's own user id for providers that sign requests with it (Zed's `user_id`).
   * `accountId` is the local store slot key, a hash, and must never stand in for it.
   */
  providerUserId?: string;
}

export interface ObservedOAuthAccessSnapshot extends OAuthAccessSnapshot {
  /** Retained for callers that predate `apiBaseUrl` moving onto the base snapshot. */
  apiBaseUrl?: string;
}

export type OAuthActiveTokenObservation =
  | { readonly kind: "available"; readonly snapshot: ObservedOAuthAccessSnapshot }
  | { readonly kind: "paused" }
  | { readonly kind: "missing" }
  | { readonly kind: "malformed" }
  | { readonly kind: "needs-reauth" }
  | { readonly kind: "expired" }
  | { readonly kind: "near-expiry" }
  | { readonly kind: "unsupported" };

const MAX_OAUTH_TOKEN_REFRESH_FLIGHTS = 32;
const OAUTH_TOKEN_REFRESH_FLIGHT_STALE_MS = 120_000;
interface OAuthTokenRefreshFlight extends OAuthRefreshFlightEvidence { promise: Promise<OAuthAccessSnapshot>; startedAt: number; abort: AbortController; settled?: boolean; pendingSave?: { expires: number; generation: string; awaitedBy(stored: OAuthCredentials): boolean }; loginId?: string; requireUsable?: boolean }
const tokenRefreshes = new Map<string, OAuthTokenRefreshFlight>();
const refreshFlightKey = (provider: string, accountId: string): string => `${provider}\u0000${accountId}`;
export class OAuthTokenRefreshBusyError extends Error {
  readonly code = "OAUTH_TOKEN_REFRESH_BUSY";
  readonly retryable = true;
  constructor() { super("OAuth token refresh capacity reached"); this.name = "OAuthTokenRefreshBusyError"; }
}
/**
 * The refresh was refused locally or lost its turn to another owner. The login is fine, so a client
 * gets a 503 and may retry shortly. An Anthropic stale error is not one of these: that provider keeps
 * unknown refresh outcomes on disk, where only a new login may help and a retry could go on forever.
 */
export function isRetryableOAuthRefreshRefusal(error: unknown, provider: string): boolean {
  return error instanceof OAuthTokenRefreshBusyError || isRetryableCredentialRefusal(error)
    || (error instanceof OAuthTokenRefreshStaleError && !isAnthropicOAuthInstance(provider));
}
/** Focused owner-identity tests only. Synthetic owners retain no account data. */
export function seedOAuthTokenRefreshFlightsForTests(rows: Array<{ key: string; startedAt?: number; flightId?: string; dispatched?: boolean }>): {
  promises: Promise<OAuthAccessSnapshot>[];
  cleanup: () => void;
} {
  const inserted: OAuthTokenRefreshFlight[] = [];
  const promises = rows.map(({ key, startedAt, flightId, dispatched }) => {
    const abort = new AbortController();
    const promise = new Promise<OAuthAccessSnapshot>((_resolve, reject) => {
      abort.signal.addEventListener("abort", () => reject(abort.signal.reason), { once: true });
    });
    const flight: OAuthTokenRefreshFlight = { promise, startedAt: startedAt ?? Date.now(), abort, flightId: flightId ?? randomUUID(), dispatched: dispatched ?? false };
    abort.signal.addEventListener("abort", () => { flight.settled = true; }, { once: true });
    tokenRefreshes.set(key, flight);
    inserted.push(flight);
    return promise;
  });
  return {
    promises,
    cleanup() {
      for (const [key, flight] of tokenRefreshes) {
        if (!inserted.includes(flight)) continue;
        tokenRefreshes.delete(key);
        flight.abort.abort(new Error("test cleanup"));
      }
    },
  };
}

export interface LoginOpts {
  forceLogin?: boolean;
  /** When set, persist into this account slot and require matching identity. */
  reauthAccountId?: string;
  /**
   * ChatGPT and xAI: `device` selects the device grant instead of the
   * localhost callback flow, for hosts with no browser or no loopback
   * listener (#3366). Ignored by every other provider.
   */
  flow?: ChatGPTLoginFlow;
  /** Code-display login: no callback server; completes from a pasted code (needs `codeRedirectUri`). */
  codeMode?: boolean;
  /** Publish this sibling row (see credential-siblings.ts) instead of the login's own row. */
  publishRow?: string;
  /**
   * `false` hands the credential to `onCredentialPersisted` without writing the provider's own row.
   * For a caller that stores it elsewhere, such as a Codex pool login. Only `chatgpt` supports it:
   * the other providers publish a config row that needs the stored credential.
   */
  persistToStore?: boolean;
}

export interface LoginFlowLifecycle {
  flowId?: string;
  /** Protect this flow's outcome from automatic cleanup while its outer login owns it. */
  retainOutcome?: () => boolean;
  /** Internal handoff of this flow's credential after its store write, or without one for `persistToStore: false`. */
  onCredentialPersisted?: (credential: OAuthCredentials) => void;
  /** Runs after background credential/config persistence settles, before status becomes done. */
  onSettled?: () => void | Promise<void>;
}

export function isOAuthProvider(name: string): boolean {
  return name in OAUTH_PROVIDERS;
}

export function isPublicOAuthProvider(name: string): boolean {
  return name !== "chatgpt" && isOAuthProvider(name);
}

/**
 * Whether a login publishes a `config.providers` row. The ChatGPT login belongs to the Codex account
 * pool and a login-only sign-in serves no models, so neither reads or writes provider config.
 */
function oauthLoginWritesProviderRow(name: string): boolean {
  return name !== "chatgpt" && OAUTH_PROVIDERS[name]?.loginOnly !== true;
}

/**
 * Remove one stored account. A login-only feature may need the credential for cleanup.
 * A committed removal with incomplete cleanup must never be repeated against the next account.
 */
export async function removeOAuthAccount(provider: string, accountId: string, preventSwitch = false): Promise<{ removed: boolean; warning?: string; cleanupIncomplete?: true }> {
  const reservation = preventSwitch || isLoginOnlyProviderId(provider)
    ? await reserveLoginOnlyRemoval(provider, accountId, preventSwitch)
    : undefined;
  if (reservation === null) return { removed: false };
  try {
    // Only the transaction knows whether removal actually promotes a survivor.
    const beforeSwitch = provider === GOOGLE_COLAB_PROVIDER_ID && !preventSwitch
      ? (await import("../colab/state")).pauseForColabPromotion : undefined;
    const remove = () => removeAccount(provider, accountId, preventSwitch, reservation?.target, beforeSwitch);
    const { value: removed, ...cleanup } = await OAUTH_PROVIDERS[provider]?.endSignIn?.(accountId, remove) ?? { value: await remove() };
    return { removed, ...cleanup };
  } finally {
    reservation?.release();
  }
}

/** Sign out of the account in use. A login-only one is named first, because the user may switch while its feature lets go of it. */
export async function signOutOfOAuthAccount(provider: string, remove = removeCredential, preventSwitch = false): Promise<{ outcome: "removed" | "not-found"; warning?: string; cleanupIncomplete?: true }> {
  if (!isLoginOnlyProviderId(provider)) return { outcome: await remove(provider) };
  const accountId = getAccountSet(provider)?.activeAccountId;
  if (accountId === undefined) return { outcome: "not-found" };
  const { removed, ...cleanup } = await removeOAuthAccount(provider, accountId, preventSwitch);
  return { outcome: removed ? "removed" : "not-found", ...cleanup };
}

/**
 * Whether the sign-in of a login-only account has ended. An old token is renewed to find out, but
 * without a quick answer the stored state counts: the user who switches should not have to wait.
 */
export async function loginOnlySignInEnded(provider: string, accountId: string, waitMs = 5_000): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, waitMs);
  // A refused renewal marks the account, and any other failure says nothing about the sign-in.
  void getLoginOnlyAccessSnapshot(provider, { accountId }).then(() => resolve(), () => resolve());
  await promise;
  clearTimeout(timer);
  return getAccountCredentialWithStatus(provider, accountId)?.needsReauth === true;
}

/** Providers that can log in from a displayed code, with no inbound port and no browser here. */
export function supportsCodeLoginMode(name: string): boolean {
  return OAUTH_PROVIDERS[name]?.codeRedirectUri !== undefined;
}

/** Providers that can log in with a device grant: a URL and a short code, approved in any browser. */
export function supportsDeviceLoginMode(name: string): boolean {
  return OAUTH_PROVIDERS[name]?.deviceLogin === true;
}

function isRefreshPolicy(value: unknown): value is RefreshPolicy {
  return value === "proactive" || value === "lazy-only" || value === "disabled";
}

/**
 * The effective proactive-refresh policy for a provider: the user's per-provider
 * `config.providers[provider].refreshPolicy` if set, else the provider def's risk-tiered default,
 * else "lazy-only". The guardian acts only when this resolves to "proactive".
 */
export function resolveRefreshPolicy(provider: string, config: OcxConfig): RefreshPolicy {
  const override = config.providers[provider]?.refreshPolicy;
  if (isRefreshPolicy(override)) return override;
  // Resolve through the alias map so a lingering `devin-cli` row inherits
  // devin's "disabled" policy. Without it the row would fall to "lazy-only"
  // and the guardian would attempt refreshes Cognition has no endpoint for,
  // marking the account needsReauth on a durable key that cannot refresh.
  const def = OAUTH_PROVIDERS[DEPRECATED_OAUTH_PROVIDER_ALIASES[provider] ?? provider];
  return def?.defaultRefreshPolicy ?? "lazy-only";
}

/** The discovered project id stored on an OAuth credential (Antigravity CCA), if any. */
export function getOAuthCredentialProjectId(provider: string): string | undefined {
  return getCredential(provider)?.projectId;
}

/** Allowlisted Copilot API origin resolved from the active credential's host. */
export function getOAuthCredentialApiBaseUrl(provider: string): string | undefined {
  const credential = getCredential(provider);
  return credential ? resolveCopilotCredentialApiBaseUrl(credential) : undefined;
}

/** Provider ids that support real OAuth login (drives the GUI's "Log in with …" buttons). */
export function listOAuthProviders(): string[] {
  return Object.keys(OAUTH_PROVIDERS).filter(isPublicOAuthProvider);
}
import { OAuthAccountUnusableError, OAuthLoginSupersededError, OAuthAccountPausedError, OAuthLoginRequiredError, OAuthProviderNamespaceCollisionError, OAuthProviderPublicationError, OAuthReauthIdentityMismatchError, OAuthReauthIdentityUnverifiedError, UnsupportedOAuthProviderError } from "./oauth-errors";
export { OAuthAccountPausedError, OAuthLoginRequiredError, OAuthProviderNamespaceCollisionError, OAuthProviderPublicationError, OAuthReauthIdentityMismatchError, OAuthReauthIdentityUnverifiedError, UnsupportedOAuthProviderError } from "./oauth-errors";
/** Project arbitrary OAuth failures onto the small, stable public error vocabulary. */
export function publicOAuthErrorPresentation(error: unknown): import("../lib/client-error-body").ProxyErrorPresentation | undefined {
  if (error instanceof OAuthLoginRequiredError) return "oauth_login";
  if (error instanceof AntigravityProjectDiscoveryError) return "discovery";
  if (error instanceof MuseLoginError && error.kind === "validation-http" && error.status !== undefined) return "muse_http";
  return undefined;
}

export function publicOAuthAuthenticationErrorMessage(error: unknown): string {
  if (error instanceof AntigravityProjectDiscoveryError) return error.publicMessage;
  if (error instanceof M365BrowserUnavailableError) return error.message;
  if (error instanceof MuseLoginError) return museLoginErrorMessage(error.kind, error.status);
  if (error instanceof GoogleAuthError) return error.publicMessage;
  if (error instanceof DshProfileUnavailableError) return publicDshLoginErrorMessage(error)!;
  if (error instanceof OAuthMutationBusyError) {
    return error.message === "OAuth mutation queue wait timed out"
      ? "OAuth mutation queue wait timed out"
      : "OAuth mutation queue is busy";
  }
  if (
    (error instanceof OAuthLoginRequiredError && isOAuthProvider(error.provider))
    || error instanceof OAuthAccountPausedError
    || error instanceof OAuthProviderPublicationError
    || error instanceof OAuthProviderNamespaceCollisionError
    // Reauth identity outcomes carry fixed, account-free remediation text. Dropping them to the
    // generic message hides WHICH failure the user must fix (sign in with the selected account).
    || error instanceof OAuthReauthIdentityMismatchError
    || error instanceof OAuthReauthIdentityUnverifiedError
    || error instanceof OAuthTokenRefreshBusyError
    || error instanceof OAuthTokenRefreshStaleError
    || error instanceof AnthropicInstanceCollisionError
    || error instanceof AnthropicCrossInstanceDuplicateError
    || error instanceof AnthropicLocalCliImportError
    // Fixed, account-free text: a Kiro login that could not name its user left the existing
    // organization account in place, and the user must confirm the signed-in CLI user (#6641).
    || error instanceof KiroUserIdentityUnavailableError
  ) return error.message;
  return "OAuth authentication failed. Check the OpenCodex account status and retry.";
}

function accessSnapshot(provider: string, accountId: string, cred: OAuthCredentials, oauthProvider = provider): OAuthAccessSnapshot {
  // Derived, not read back: a stored `authType` is trusted when present, but a credential imported
  // before the field existed still routes correctly because the client pair implies SSO OIDC.
  const kiroAuthType = cred.kiro?.authType
    ?? (cred.kiro?.clientId && cred.kiro?.clientSecret ? "aws_sso_oidc" as const : undefined);
  const storedKiroRouting = {
    ...(cred.kiro?.profileArn ? { profileArn: cred.kiro.profileArn } : {}),
    ...(cred.kiro?.apiRegion ? { apiRegion: cred.kiro.apiRegion } : {}),
    ...(cred.kiro?.ssoRegion ? { ssoRegion: cred.kiro.ssoRegion } : {}),
  };
  // `authType` is a property OF the account, not routing the environment can substitute for, so it
  // is merged after the environment fallback decision rather than counting as stored routing.
  // Folding it into `storedKiroRouting` would make a client-pair-only credential look non-empty
  // and silently disable `environmentKiroRoutingMetadata()` for it.
  const kiroAuthTypeRouting = kiroAuthType ? { authType: kiroAuthType } : {};
  // Validated here, not at the call site: an unvalidated origin from a legacy or crafted
  // credential must never travel with a bearer, and dropping it makes the transport fall back to
  // the canonical host rather than to whatever the previous account was using.
  // The host rides on the OAuth definition the snapshot was resolved through, not the routed
  // slot name: a custom provider reusing the Devin definition keeps its stored tenant URL.
  const accountApiBaseUrl = oauthProvider === "github-copilot"
    ? resolveCopilotCredentialApiBaseUrl(cred)
    : oauthProvider === "devin" || oauthProvider === "devin-cli"
      ? validateDevinApiBaseUrl(cred.apiBaseUrl)
      : undefined;
  return {
    provider,
    accountId,
    generation: credentialGeneration(cred),
    accessToken: cred.access,
    ...(oauthProvider === "workbuddy-ai" && cred.workbuddy ? { workbuddy: { ...cred.workbuddy } } : {}),
    ...(oauthProvider === "m365-copilot" && cred.m365 ? { m365: { ...cred.m365 } } : {}),
    ...(cred.projectId ? { projectId: cred.projectId } : {}),
    ...(accountApiBaseUrl ? { apiBaseUrl: accountApiBaseUrl } : {}),
    ...(oauthProvider === "zed" && cred.accountId ? { providerUserId: cred.accountId } : {}),
    // Stored account metadata remains authoritative. Metadata-less legacy/environment credentials
    // may use explicit environment routing, but never borrow the currently signed-in local CLI account.
    ...(provider === "kiro"
      ? {
          kiro: {
            ...(Object.keys(storedKiroRouting).length > 0
              ? storedKiroRouting
              : environmentKiroRoutingMetadata() ?? {}),
            ...kiroAuthTypeRouting,
          },
        }
      : {}),
  };
}

/**
 * Observe the active OAuth token from an auth-store buffer supplied by its filesystem owner.
 * Missing, malformed, reauth-required, and expiring credentials are typed no-token outcomes;
 * this path never refreshes, locks, hardens, backs up, or persists credentials.
 */
export function observeActiveOAuthAccessToken(
  provider: string,
  authStoreBuffer: Uint8Array | null,
  now = Date.now(),
): OAuthActiveTokenObservation {
  const authStore = normalizeAuthStoreBuffer(authStoreBuffer);
  if (authStore.kind === "absent") return { kind: "missing" };
  if (authStore.kind === "malformed") return { kind: "malformed" };
  if (!isOAuthProvider(oauthCredentialSlot(provider)) || isLoginOnlyProviderId(provider)) return { kind: "unsupported" };

  const accountSet = authStore.store[oauthCredentialSlot(provider)];
  const account = accountSet?.accounts.find(candidate => candidate.id === accountSet.activeAccountId);
  if (!account) return { kind: "missing" };
  if (account.paused === true) return { kind: "paused" };
  if (account.needsReauth) return { kind: "needs-reauth" };
  if (account.credential.expires <= now) return { kind: "expired" };
  if (account.credential.expires <= now + REFRESH_SKEW_MS) return { kind: "near-expiry" };

  const apiBaseUrl = provider === "github-copilot"
    ? resolveCopilotCredentialApiBaseUrl(account.credential)
    : undefined;
  return {
    kind: "available",
    snapshot: {
      ...accessSnapshot(provider, account.id, account.credential),
      ...(apiBaseUrl ? { apiBaseUrl } : {}),
    },
  };
}

async function resolveAccessSnapshotForAccount(
  provider: string,
  accountId: string,
  rejectedGeneration?: string,
  requireUsableAccount = false,
  oauthProvider = provider,
  authorityCurrent?: () => boolean,
  retryCancelledDiscovery = true,
): Promise<OAuthAccessSnapshot> {
  // A sibling row resolves, refreshes and single-flights under its owner's login, then keeps its own label.
  const slot = oauthCredentialSlot(provider);
  if (slot !== provider) return { ...await resolveAccessSnapshotForAccount(slot, accountId, rejectedGeneration, requireUsableAccount, oauthProvider === provider ? slot : oauthProvider, authorityCurrent, retryCancelledDiscovery), provider };
  const def = OAUTH_PROVIDERS[oauthProvider];
  if (!def) throw new UnsupportedOAuthProviderError(oauthProvider);
  // One store read answers both questions. A caller that opts in gets the account REJECTED
  // when it needs reauthentication, which a bare credential read cannot detect: a revoked
  // account keeps a readable credential, so resolution would otherwise succeed and the
  // request would dispatch on an account already known to need a fresh login.
  const row = getAccountCredentialWithStatus(provider, accountId);
  if (!row) throw new OAuthLoginRequiredError(provider);
  if (row.paused === true) throw new OAuthAccountPausedError();
  if (requireUsableAccount && row.needsReauth) throw new OAuthLoginRequiredError(provider);
  const cred = row.credential;
  const key = refreshFlightKey(provider, accountId);
  const current = accessSnapshot(provider, accountId, cred, oauthProvider);
  // The provider refused a result that is not stored yet. The store has only the credential before it, and the new
  // refresh token can be sent once it is stored.
  const late = tokenRefreshes.get(key)?.pendingSave;
  if (rejectedGeneration !== undefined && late?.generation === rejectedGeneration && late.awaitedBy(cred)) throw new CredentialLeaseBusyError();
  // An empty access token is a rotated refresh token saved mid-refresh: join or run a refresh instead.
  if (rejectedGeneration !== undefined && current.generation !== rejectedGeneration && cred.access) return current;
  if (rejectedGeneration === undefined && cred.expires > Date.now() + REFRESH_SKEW_MS) return current;

  let existing = tokenRefreshes.get(key);
  let replacedStaleFlight: OAuthRefreshFlightEvidence | undefined;
  if (existing && !existing.pendingSave && (existing.abort.signal.reason instanceof OAuthTokenRefreshStaleError
    || Date.now() - existing.startedAt > OAUTH_TOKEN_REFRESH_FLIGHT_STALE_MS)) {
    replacedStaleFlight = { flightId: existing.flightId, dispatched: existing.dispatched };
    existing.abort.abort(new OAuthTokenRefreshStaleError());
  }
  // Count every consumer, including same-flight joins, until its promise settles. Cancelling
  // a client cannot recycle this permit. Stale-flight abort above still runs under pressure;
  // no replacement starts until the old consumers have actually released enough capacity.
  const waiter = tokenRefreshWaiters.tryAcquire();
  if (!waiter) throw new OAuthTokenRefreshBusyError();
  let unrestrictedRetry = false;
  try {
    if (existing && replacedStaleFlight) {
      // A replacement would wait for this owner's lock anyway. Keep its registry slot
      // through definitive-result cleanup and durable retirement, even with spare capacity.
      // In particular, an ignored abort must not mark a late explicit rejection as uncertain.
      await existing.promise.catch(() => {});
      if (tokenRefreshes.get(key) === existing && !existing.pendingSave && !retireSettledOAuthRefreshFlight(tokenRefreshes, key, existing)) {
        throw new OAuthTokenRefreshStaleError();
      }
      // Other admitted replacements may have resumed first and installed the next flight.
      existing = tokenRefreshes.get(key);
    }
    if (existing) {
      logOAuthEvent("OAuth refresh joined existing operation", { provider, accountId });
      const joined = await existing.promise;
      // The owner may not have required usability; a mark that landed meanwhile still rejects us.
      const joinedRow = getAccountCredentialWithStatus(provider, accountId);
      if (requireUsableAccount && joinedRow?.needsReauth) throw new OAuthAccountUnusableError(provider);
      if (existing.pendingSave) {
        // This credential is not in the store yet, so a pause, a logout or a new login must be seen here.
        if (!joinedRow) throw new OAuthLoginRequiredError(provider);
        if (joinedRow.paused === true) throw new OAuthAccountPausedError();
        if (joinedRow.loginId !== existing.loginId) throw new OAuthTokenRefreshStaleError();
        // Saved meanwhile, or replaced without a new login, for example by the credential of a vendor CLI.
        if (!existing.pendingSave.awaitedBy(joinedRow.credential)) {
          if (tokenRefreshes.get(key) === existing) tokenRefreshes.delete(key);
          return await resolveAccessSnapshotForAccount(provider, accountId, rejectedGeneration, requireUsableAccount, oauthProvider, authorityCurrent, retryCancelledDiscovery);
        }
        // Only the save can bring a login that can be renewed again.
        if (existing.pendingSave.expires <= Date.now()) throw new CredentialLeaseBusyError();
      }
      return joined;
    }
    if (tokenRefreshes.size >= MAX_OAUTH_TOKEN_REFRESH_FLIGHTS) {
      for (const [staleKey, stale] of tokenRefreshes) {
        if (!stale.pendingSave && stale.abort.signal.reason instanceof OAuthTokenRefreshStaleError) retireSettledOAuthRefreshFlight(tokenRefreshes, staleKey, stale);
      }
      if (tokenRefreshes.size >= MAX_OAUTH_TOKEN_REFRESH_FLIGHTS) throw new OAuthTokenRefreshBusyError();
    }

    const abort = new AbortController();
    const flight: OAuthTokenRefreshFlight = {
      promise: undefined as unknown as Promise<OAuthAccessSnapshot>,
      startedAt: Date.now(),
      abort,
      flightId: randomUUID(),
      dispatched: false,
      requireUsable: requireUsableAccount,
      loginId: row.loginId,
    };
    const refresh = (async (): Promise<OAuthAccessSnapshot> => {
      const refreshed = await refreshStoredAccount(provider, accountId, def, cred, { signal: abort.signal, flight, authorityCurrent, requireUsableAccount });
      const persistedRow = getAccountCredentialWithStatus(provider, accountId);
      if (!persistedRow) throw new OAuthLoginRequiredError(provider);
      if (persistedRow.paused === true) throw new OAuthAccountPausedError();
      if (requireUsableAccount && persistedRow.needsReauth) throw new OAuthAccountUnusableError(provider);
      const persisted = persistedRow.credential;
      // The save outlasted its time limit and goes on in the background. The same login may use the
      // credential from memory; a login that replaced it meanwhile wins.
      const awaitedBy = (stored: OAuthCredentials): boolean => isSameCredential(provider, stored, refreshed.base)
        || (stored.access === "" && stored.refresh === refreshed.credential.refresh);
      if (!refreshed.stored && !isSameCredential(provider, persisted, refreshed.credential) && persistedRow.loginId === refreshed.loginId && awaitedBy(persisted)) {
        void refreshed.durable.finally(() => { if (tokenRefreshes.get(key) === flight) tokenRefreshes.delete(key); });
        flight.loginId = refreshed.loginId;
        const snapshot = accessSnapshot(provider, accountId, refreshed.credential, oauthProvider);
        flight.pendingSave = { expires: refreshed.credential.expires, generation: snapshot.generation, awaitedBy };
        return snapshot;
      }
      if (persisted.access === "" || (persisted.access !== refreshed.credential.access && persisted.expires <= Date.now())) throw new OAuthTokenRefreshStaleError();
      return accessSnapshot(provider, accountId, persisted, oauthProvider);
    })().catch(error => {
      if (abort.signal.reason instanceof OAuthTokenRefreshStaleError) throw abort.signal.reason;
      throw error;
    }).finally(() => {
      flight.settled = true;
      if (tokenRefreshes.get(key) !== flight || flight.pendingSave) return;
      if (abort.signal.reason instanceof OAuthTokenRefreshStaleError) {
        retireSettledOAuthRefreshFlight(tokenRefreshes, key, flight);
      } else tokenRefreshes.delete(key);
    });
    flight.promise = refresh;
    tokenRefreshes.set(key, flight);
    return await refresh;
  } catch (error) {
    // An unrestricted caller that joined a usable-only owner is not bound by that owner's rejection.
    if (!requireUsableAccount && error instanceof OAuthAccountUnusableError) unrestrictedRetry = true;
    else if (authorityCurrent || !retryCancelledDiscovery || !(error instanceof OAuthDiscoveryRefreshCancelledError)) throw error;
  } finally { waiter.release(); }
  if (unrestrictedRetry) return resolveAccessSnapshotForAccount(provider, accountId, rejectedGeneration, false, oauthProvider, authorityCurrent, retryCancelledDiscovery);
  return resolveAccessSnapshotForAccount(provider, accountId, rejectedGeneration, requireUsableAccount, oauthProvider, undefined, false);
}

/**
 * The general resolvers below feed model requests, discovery and sidecars, whose destination comes
 * from a config row. A login-only token has exactly one permitted destination, chosen by the feature
 * that owns it, so only `getLoginOnlyAccessSnapshot` hands it out.
 */
function assertServesModels(...providers: (string | undefined)[]): void {
  for (const provider of providers) {
    if (provider !== undefined && isLoginOnlyProviderId(provider)) throw new UnsupportedOAuthProviderError(provider);
  }
}

/**
 * Token of a login-only sign-in, for the feature that owns it: of the named account, else of the one
 * in use. An account already known to need a fresh login is refused. Pass the snapshot an upstream
 * 401 rejected to force one refresh.
 */
export async function getLoginOnlyAccessSnapshot(
  provider: string,
  account?: Pick<OAuthAccessSnapshot, "accountId"> & Partial<Pick<OAuthAccessSnapshot, "generation">>,
): Promise<OAuthAccessSnapshot> {
  if (!isLoginOnlyProviderId(provider)) throw new UnsupportedOAuthProviderError(provider);
  const accountId = account?.accountId ?? getAccountSet(provider)?.activeAccountId;
  if (accountId === undefined) throw new OAuthLoginRequiredError(provider);
  return resolveAccessSnapshotForAccount(provider, accountId, account?.generation, true);
}

export async function getValidAccessTokenSnapshot(
  provider: string,
  options: { oauthProvider?: string } = {},
): Promise<OAuthAccessSnapshot> {
  assertServesModels(provider, options.oauthProvider);
  const set = getAccountSet(provider);
  if (!set) throw new OAuthLoginRequiredError(provider);
  return resolveAccessSnapshotForAccount(provider, set.activeAccountId, undefined, false, options.oauthProvider);
}

/** Providers whose upstream-401 replay path may force a snapshot refresh. */
const FORCE_REFRESH_PROVIDERS = new Set([
  "workbuddy-ai",
  "xai",
  "grok-legacy-oauth",
  "github-copilot",
  "kiro",
  "google-antigravity",
  "cursor",
  "orcarouter-oauth",
  "devin",
  "dsh-account",
]);

export async function forceRefreshOAuthAccessSnapshot(
  rejected: OAuthAccessSnapshot,
): Promise<OAuthAccessSnapshot> {
  if (!FORCE_REFRESH_PROVIDERS.has(rejected.provider)) throw new UnsupportedOAuthProviderError(rejected.provider);
  const late = tokenRefreshes.get(refreshFlightKey(oauthCredentialSlot(rejected.provider), rejected.accountId))?.pendingSave;
  // An early save by another process can keep the rejected access token under a new generation. A result that is not
  // stored yet can have the access token of the stored credential, and then its own generation tells them apart.
  const stored = late?.generation === rejected.generation ? undefined
    : getAccountCredentialWithStatus(rejected.provider, rejected.accountId)?.credential;
  const generation = stored?.access === rejected.accessToken ? credentialGeneration(stored) : rejected.generation;
  return resolveAccessSnapshotForAccount(rejected.provider, rejected.accountId, generation);
}

/** Return a valid access token for the ACTIVE account, refreshing + persisting if expired. */
export async function getValidAccessToken(provider: string): Promise<string> {
  return (await getValidAccessTokenSnapshot(provider)).accessToken;
}

/**
 * Account-scoped token resolver (multiauth): refresh is single-flighted per
 * (provider, account), and the rotated credential is persisted for THAT account only —
 * a guardian refresh of a background account never switches the active account.
 */
export async function getValidAccessTokenForAccount(provider: string, accountId: string): Promise<string> {
  assertServesModels(provider);
  return (await resolveAccessSnapshotForAccount(provider, accountId)).accessToken;
}

/**
 * Account-scoped resolver returning the FULL snapshot, not just the bearer.
 *
 * A rotator that swaps only the token silently mixes credential generations: Antigravity pairs
 * an account-matched `projectId` with its token (see the pairing comment in
 * server/responses/core.ts), Kiro carries routing metadata, and Copilot's observed snapshot
 * carries an account-specific API origin. Reading those back from "whichever account is active"
 * after a rotation is exactly the mixing this returns in one piece to prevent (#2568).
 */
export async function getValidAccessSnapshotForAccount(
  provider: string,
  accountId: string,
  opts: { requireUsableAccount?: boolean; authorityCurrent?: () => boolean } = {},
): Promise<OAuthAccessSnapshot> {
  assertServesModels(provider);
  return resolveAccessSnapshotForAccount(provider, accountId, undefined, opts.requireUsableAccount === true, provider, opts.authorityCurrent);
}

/** Resolve discovery credentials only for the caller-owned configured OAuth row. */
export async function getModelsOAuthAccessSnapshot(name: string, prov: OcxProviderConfig | undefined): Promise<OAuthAccessSnapshot> {
  if (!mayResolveModelsOAuth(name, prov)) throw new OAuthLoginRequiredError(name);
  return getValidAccessTokenSnapshot(name);
}

/** Shared /models auth resolver; custom key rows keep their own key, including omitted authMode. */
export async function resolveModelsAuthToken(name: string, prov: OcxProviderConfig): Promise<string | undefined> {
  if (prov.authMode === "forward") return undefined;
  if (prov.authMode === "oauth") {
    try {
      return (await getModelsOAuthAccessSnapshot(name, prov)).accessToken;
    } catch {
      return undefined;
    }
  }
  return resolveProviderApiKey(prov.apiKey);
}

function modelDiscoveryTransportSeed(providerName: string, prov: OcxProviderConfig): OcxProviderConfig {
  const entry = getProviderRegistryEntry(providerName);
  if (
    prov.authMode !== "oauth"
    || entry?.authKind !== "oauth"
    || entry.allowBaseUrlOverride === true
    || /\{[^}]*\}/.test(entry.baseUrl)
    || !providerMatchesRegistryTransport(providerName, prov)
  ) {
    return prov;
  }
  // Normal routing pins fixed OAuth presets before adapter-specific transport resolution.
  // Discovery must do the same so a stale or modified config baseUrl never receives a token.
  return { ...prov, adapter: entry.adapter, baseUrl: entry.baseUrl };
}

/**
 * Provider-correct model-discovery request (URL + headers), so both model-listing paths fetch the
 * LIVE catalog correctly per adapter. Anthropic is the special case: its endpoint is `/v1/models`
 * (not `/models`), it needs `anthropic-version`, and it authenticates with `x-api-key` by default
 * (or `Authorization: Bearer` when `apiKeyTransport = "bearer"`), plus the OAuth beta for oauth
 * mode — not a bare Bearer. Google (ai-studio mode)
 * is the other special case: `x-goog-api-key` + `/v1beta/models`, returning `{ models: [...] }`.
 * The catalog authority gate intentionally degrades that non-OpenAI shape to stale/static data.
 * Antigravity uses its CCA `:fetchAvailableModels` RPC; everyone else uses the OpenAI-style
 * `/models` + Bearer with a `{ data: [{ id, owned_by? }] }` response.
 */
export interface ModelsRequestObservedAuth {
  readonly workbuddy?: import("./types").WorkBuddyOAuthMetadata;
  readonly oauthApiBaseUrl?: string;
}

export function buildModelsRequest(
  prov: OcxProviderConfig,
  apiKey: string | undefined,
  providerName = "",
  observedAuth?: ModelsRequestObservedAuth,
): { method?: "POST"; url: string; headers: Record<string, string> } {
  assertProviderAvailable(providerName, prov);
  if (providerName === "workbuddy-ai" || prov.adapter === "workbuddy-ai") {
    const allowed = mayResolveModelsOAuth(providerName, prov);
    return { url: WORKBUDDY_CONFIG_URL, headers: workBuddyHeaders(allowed && observedAuth?.workbuddy ? apiKey : undefined, observedAuth?.workbuddy) };
  }
  const authorizedTarget = captureModelsOAuthTarget(providerName, prov);
  if (prov.authMode === "oauth" && !mayResolveModelsOAuth(providerName, prov)) apiKey = undefined;
  const transportSeed = modelDiscoveryTransportSeed(providerName, prov);
  const copilotApiBaseUrl = observedAuth === undefined
    ? (providerName === "github-copilot" ? getOAuthCredentialApiBaseUrl(providerName) : undefined)
    : observedAuth.oauthApiBaseUrl;
  const effectiveProvider = resolveProviderTransport(
    providerName,
    transportSeed,
    undefined,
    copilotApiBaseUrl,
  );
  // Model discovery is an upstream request like any other, so it carries the same registry
  // static headers the inference path does. Without this a provider is identified correctly
  // when it answers a completion but anonymously when it lists its own models, which is the
  // kind of split fingerprint an upstream rate limiter reads as two different clients. A row
  // retargeted to another host keeps its own headers, not the preset's ones.
  const registryEntry = getProviderRegistryEntry(providerName);
  const headers: Record<string, string> = {
    ...(resolveProviderHeaders((providerMatchesRegistryTransport(providerName, effectiveProvider)
      ? mergeRegistryStaticHeaders(registryEntry?.staticHeaders, effectiveProvider.headers)
      : withoutRegistryStaticHeaderCopies(registryEntry, effectiveProvider)) ?? {})),
  };
  const discoveryUrl = (defaultUrl: string): string => resolveProviderModelDiscoveryUrl(
    providerName,
    prov,
    effectiveProvider.baseUrl,
    defaultUrl,
  );
  const guarded = <T extends { url: string; headers: Record<string, string> }>(request: T): T =>
    guardModelsOAuthRequest(providerName, prov, request, authorizedTarget);
  if (effectiveGoogleMode(providerName, effectiveProvider) === "cloud-code-assist") {
    headers.Accept = "application/json";
    headers["Content-Type"] = "application/json";
    // CLI UA: CCA lists Gemini 4 Argon's wire ids only to the CLI client family. Inference keeps
    // choosing per wire model (antigravityUserAgentForWireModel).
    headers["User-Agent"] = ANTIGRAVITY_DISCOVERY_UA;
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    return guarded({
      method: "POST" as const,
      url: discoveryUrl(`${effectiveProvider.baseUrl.replace(/\/+$/, "")}/v1internal:fetchAvailableModels`),
      headers,
    });
  }
  if (effectiveGoogleMode(providerName, effectiveProvider) === "ai-studio") {
    // Generative Language API: API key goes in x-goog-api-key (never Authorization: Bearer),
    // models live under /v1beta (v1 misses preview models), and pageSize maxes at 1000 —
    // enough to list everything without a pageToken loop. Vertex/antigravity keep the
    // generic branch (they fall back to their static model lists).
    if (apiKey) headers["x-goog-api-key"] = apiKey;
    return guarded({ url: discoveryUrl(`${effectiveProvider.baseUrl}/v1beta/models?pageSize=1000`), headers });
  }
  if (effectiveProvider.adapter === "anthropic") {
    const base = effectiveProvider.baseUrl.replace(/\/v1\/?$/, "");
    headers["anthropic-version"] = "2023-06-01";
    if (effectiveProvider.authMode === "oauth") {
      headers["anthropic-beta"] = ANTHROPIC_OAUTH_BETA;
      if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
    } else if (apiKey) {
      if (effectiveProvider.apiKeyTransport === "bearer") headers["Authorization"] = `Bearer ${apiKey}`;
      else headers["x-api-key"] = apiKey;
    }
    return guarded({ url: discoveryUrl(`${base}/v1/models?limit=1000`), headers });
  }
  if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
  return guarded({ url: discoveryUrl(providerModelsUrl(effectiveProvider.baseUrl)), headers });
}

/**
 * Refresh OAuth-managed provider presets (`models`, `noReasoningModels`, and a stale `defaultModel`)
 * from the registry so a proxy update that revises a provider's models — e.g. dropping deprecated
 * Claude snapshots or adding a new grok endpoint not in the live `/models` — reaches EXISTING
 * configs on the next `ocx start`, instead of only fresh installs. The live `/models` fetch stays
 * the primary source; this keeps the static fallback (and models-not-in-/models) current.
 *
 * Only touches providers that are registry-managed AND still `authMode: "oauth"`. Preset fields
 * are refreshed, while the registry's `liveModels` default is normally filled only when no value
 * is stored. Persists + returns true when anything changed.
 */
function cloneProviderField(value: unknown): unknown {
  if (Array.isArray(value)) return [...value];
  if (value && typeof value === "object") return JSON.parse(JSON.stringify(value));
  return value;
}

const OAUTH_RECONCILE_FIELDS: (keyof OcxProviderConfig)[] = [
  "models",
  "contextWindow",
  "modelContextWindows",
  "defaultMaxOutputTokens",
  "modelMaxOutputTokens",
  "modelInputModalities",
  "noReasoningModels",
  "noVisionModels",
  "reasoningEfforts",
  "modelReasoningEfforts",
  "reasoningEffortMap",
  "modelReasoningEffortMap",
  "noTemperatureModels",
  "noTopPModels",
  "noStopModels",
  "noPenaltyModels",
  "autoToolChoiceOnlyModels",
  "preserveReasoningContentModels",
];
// `requiresReasoningPlaceholderModels` is deliberately NOT reconciled here: no
// OAuth preset seeds it, so the delete-when-preset-undefined branch would wipe
// an explicit user opt-out (`[]`) on every startup. Registry seeds still reach
// existing rows through enrichProviderFromRegistry, which is fill-only and
// preserves explicit saved values.

/**
 * Saved limits and per-model declarations are operator input, including Copilot's
 * long-context evidence. Presets supply missing defaults, not replacements for
 * configured entries. Catalog rosters, capability lists and seeded reasoning
 * ladders still refresh below; unseeded tiers remain operator input.
 * Without provenance, a saved seed cannot be distinguished from an operator edit.
 */
const OAUTH_OPERATOR_MAP_FIELDS: ReadonlySet<keyof OcxProviderConfig> = new Set([
  "modelContextWindows", "modelMaxOutputTokens", "modelInputModalities",
  "modelReasoningEffortMap", "reasoningEffortMap",
]);
const OAUTH_OPERATOR_LIMIT_FIELDS: ReadonlySet<keyof OcxProviderConfig> = new Set([
  "contextWindow", "defaultMaxOutputTokens",
]);
const OAUTH_PRESERVE_WHEN_PRESET_UNSET: ReadonlySet<keyof OcxProviderConfig> = new Set([
  "reasoningEfforts",
]);

const GOOGLE_ANTIGRAVITY_PROVIDER = "google-antigravity";
const GOOGLE_ANTIGRAVITY_LIVE_DISCOVERY_VERSION = 2 as const;

/** Only migrate the three-model experimental seed; an operator's later `liveModels: false` wins. */
function isLegacyCommandCodeStaticCatalog(provider: OcxProviderConfig): boolean {
  return provider.liveModels === false
    && provider.defaultModel === "deepseek-v4-flash"
    && JSON.stringify(provider.models) === JSON.stringify(["deepseek-v4-flash", "kimi-k3", "glm-5.2"]);
}

function isLegacyAntigravityStaticCatalog(provider: OcxProviderConfig): boolean {
  // A fingerprint of the shape version 1 actually shipped, NOT of the current registry.
  // These literals must stay frozen as the model list moves on: matching them is how we
  // know the row is the untouched v1 seed rather than a user's own selection.
  return provider.liveModels === false
    && provider.adapter === "google"
    && provider.baseUrl === "https://daily-cloudcode-pa.googleapis.com"
    && provider.authMode === "oauth"
    && provider.googleMode === "cloud-code-assist"
    && provider.defaultModel === "gemini-3.6-flash"
    && JSON.stringify(provider.models) === JSON.stringify([
      "gemini-3.6-flash",
      "gemini-3.1-pro",
      "gemini-3.1-flash-image",
      "claude-sonnet-4-6",
      "claude-opus-4-6-thinking",
      "gpt-oss-120b-medium",
    ]);
}

/** Refresh registry-owned catalog fields while preserving valid operator selections. */
function applyOAuthPresetCatalog(
  provider: OcxProviderConfig,
  preset: OcxProviderConfig,
): void {
  for (const field of OAUTH_RECONCILE_FIELDS) {
    if (JSON.stringify(provider[field]) === JSON.stringify(preset[field])) continue;
    if (field === "modelReasoningEfforts") {
      // Known unmarked ladders are saved catalog seeds, not evidence of an
      // operator override. Preserve unseeded rows and explicit authoritative
      // overrides; refresh the preset-owned rows (e.g. xAI's effort ladder).
      const authoritative = provider.modelReasoningEffortsAuthoritative === true;
      provider.modelReasoningEfforts = mapFill(
        authoritative ? preset.modelReasoningEfforts : provider.modelReasoningEfforts,
        authoritative ? provider.modelReasoningEfforts : preset.modelReasoningEfforts,
      )[0];
    } else if (OAUTH_OPERATOR_MAP_FIELDS.has(field)) {
      provider[field] = mapFill<unknown>(
        preset[field] as Record<string, unknown> | undefined,
        provider[field] as Record<string, unknown> | undefined,
      )[0] as never;
    } else if (OAUTH_OPERATOR_LIMIT_FIELDS.has(field) && provider[field] !== undefined) {
      continue;
    } else if (preset[field] !== undefined) {
      provider[field] = cloneProviderField(preset[field]) as never;
    } else if (!OAUTH_PRESERVE_WHEN_PRESET_UNSET.has(field)) {
      delete provider[field];
    }
  }
  if (provider.liveModels === undefined && preset.liveModels !== undefined) {
    provider.liveModels = preset.liveModels;
  }
  // Heal only a selection that the refreshed static catalog no longer contains. Providers
  // with live discovery do not expose an enumerable account catalog here, so their saved
  // default remains operator-owned.
  if (
    provider.liveModels !== true &&
    provider.defaultModel
    && preset.defaultModel
    && preset.models
    && preset.models.length > 0
    && !(provider.models ?? []).includes(provider.defaultModel)
  ) {
    provider.defaultModel = preset.defaultModel;
  }
}

/** Promote only the versioned canonical static seed; unmarked `liveModels: false` remains user intent. */
function migrateLegacyAntigravityStaticCatalog(config: OcxConfig): boolean {
  if (unavailableProviders.has(GOOGLE_ANTIGRAVITY_PROVIDER) || config.googleAntigravityStaticCatalogVersion !== 1 || !oneTimeConfigMigrationsAllowed()) return false;
  const provider = config.providers[GOOGLE_ANTIGRAVITY_PROVIDER];
  if (provider && isLegacyAntigravityStaticCatalog(provider)) provider.liveModels = true;
  config.googleAntigravityStaticCatalogVersion = GOOGLE_ANTIGRAVITY_LIVE_DISCOVERY_VERSION;
  return true;
}

interface OAuthReconcileProjection {
  config: OcxConfig;
  changed: boolean;
  touchedProviders: string[];
  touchedAntigravityVersion: boolean;
}

/** Pure projection over a clone: apply every reconciliation rule and report what it touched. */
function projectOAuthProviderReconciliation(config: OcxConfig): OAuthReconcileProjection {
  const projected = structuredClone(config);
  const touchedProviders = new Set<string>();
  const beforeAntigravity = JSON.stringify(projected.providers[GOOGLE_ANTIGRAVITY_PROVIDER]);
  const beforeAntigravityVersion = projected.googleAntigravityStaticCatalogVersion;
  let changed = migrateLegacyAntigravityStaticCatalog(projected);
  if (JSON.stringify(projected.providers[GOOGLE_ANTIGRAVITY_PROVIDER]) !== beforeAntigravity) {
    touchedProviders.add(GOOGLE_ANTIGRAVITY_PROVIDER);
  }
  const touchedAntigravityVersion = projected.googleAntigravityStaticCatalogVersion !== beforeAntigravityVersion;

  for (const [name, prov] of Object.entries(projected.providers)) {
    if (unavailableProviders.has(name)) continue;
    if (name === "anthropic2" && !anthropicInstanceRowShapeMatches(name, prov)) continue;
    const beforeProvider = JSON.stringify(prov);
    const def = OAUTH_PROVIDERS[name];
    if (name === "command-code" && isLegacyCommandCodeStaticCatalog(prov)) {
      // The former experimental preset was the exact three-model seed above. It was not a user
      // choice to disable discovery, so promote only that shape to the account live catalog.
      prov.liveModels = true;
    }
    if (def?.providerConfig && prov.authMode === "oauth") {
      const preset = def.providerConfig;
      applyOAuthPresetCatalog(prov, preset);
    }
    if (JSON.stringify(prov) !== beforeProvider) {
      changed = true;
      touchedProviders.add(name);
    }
  }

  return {
    config: projected,
    changed,
    touchedProviders: [...touchedProviders],
    touchedAntigravityVersion,
  };
}

/**
 * Copy only the keys the projection actually touched back onto the caller's live object.
 *
 * Deliberately key-by-key rather than a wholesale clear-and-reassign: a live reference held
 * elsewhere to an untouched provider sub-object must survive startup reconciliation.
 */
function adoptOAuthReconciliation(config: OcxConfig, projection: OAuthReconcileProjection): void {
  for (const name of projection.touchedProviders) {
    const provider = projection.config.providers[name];
    if (provider) config.providers[name] = structuredClone(provider);
    else delete config.providers[name];
  }
  if (projection.touchedAntigravityVersion) {
    config.googleAntigravityStaticCatalogVersion = projection.config.googleAntigravityStaticCatalogVersion;
  }
}

/**
 * Union the keys the on-disk rebase touched with the keys the live projection touched.
 *
 * The rebase runs against the persisted snapshot, which may already carry a reconciliation
 * another process committed. Adopting only its touched set would leave the live object stale
 * for a key it decided was already correct on disk.
 */
function withOAuthReconciliationTouchedKeys(
  projection: OAuthReconcileProjection,
  required: OAuthReconcileProjection,
): OAuthReconcileProjection {
  return {
    ...projection,
    touchedProviders: [...new Set([...projection.touchedProviders, ...required.touchedProviders])],
    touchedAntigravityVersion: projection.touchedAntigravityVersion || required.touchedAntigravityVersion,
  };
}

/**
 * Refresh OAuth provider presets against the registry, rebasing the write on the persisted config.
 *
 * This runs on the boot path (`startServer`), so persistence failure must never be fatal: a
 * missing, malformed or contended config degrades to a warning plus an in-memory adopt, exactly
 * as every other `mutatePersistedConfig` consumer does (`src/storage/policy.ts`,
 * `src/codex/plan-from-token.ts`, `src/server/management/agent-settings-routes.ts`). Throwing
 * here would take the whole proxy down over a config file the operator can still repair.
 */
export function reconcileOAuthProviders(config: OcxConfig, persist = true): boolean {
  const projection = projectOAuthProviderReconciliation(config);
  if (!projection.changed) return false;
  if (!persist) {
    adoptOAuthReconciliation(config, projection);
    return true;
  }
  const outcome = mutatePersistedConfig(fresh => {
    const next = projectOAuthProviderReconciliation(fresh);
    if (next.changed) adoptOAuthReconciliation(fresh, next);
    return { changed: next.changed, value: next };
  });
  if (outcome.status === "unavailable") {
    console.warn(
      `[opencodex] OAuth provider reconciliation could not be persisted (${outcome.reason}); `
      + "applying it in memory for this run only.",
    );
    adoptOAuthReconciliation(config, projection);
    return true;
  }
  adoptOAuthReconciliation(config, withOAuthReconciliationTouchedKeys(outcome.value, projection));
  return true;
}

const OAUTH_LOGIN_OWNED_PROVIDER_FIELDS = [
  "adapter",
  "baseUrl",
  "authMode",
  "headers",
  "apiKeyTransport",
  "responsesPath",
  "googleMode",
  "keyOptional",
] as const satisfies readonly (keyof OcxProviderConfig)[];

/** Add/refresh only an OAuth provider's login-owned config fields (does not persist). */
export function upsertOAuthProvider(config: OcxConfig, provider: string, row = provider): void {
  assertAnthropicInstanceLoginConfig(config, provider);
  if (!oauthLoginWritesProviderRow(provider)) return;
  const def = OAUTH_PROVIDERS[provider];
  if (!def || def.loginOnly || (row !== provider && !isOAuthCredentialSiblingOf(row, provider))) { if (def) throw new UnsupportedOAuthProviderError(row); return; }
  if (provider === GOOGLE_ANTIGRAVITY_PROVIDER) migrateLegacyAntigravityStaticCatalog(config);
  const namespaceCollision = codexAccountNamespaceProviderCollisionError(config.codexAccountNamespaces, row);
  if (namespaceCollision) throw new OAuthProviderNamespaceCollisionError(namespaceCollision);
  const existing = config.providers[row];
  const providerConfig = row !== provider ? oauthConfig(row) : def.resolveProviderConfig?.(config) ?? def.providerConfig;
  // Clone operator state, including xAI wire choices and their migration version.
  const next: OcxProviderConfig = structuredClone(existing ?? providerConfig);
  for (const field of OAUTH_LOGIN_OWNED_PROVIDER_FIELDS) {
    const value = providerConfig[field];
    if (value === undefined) delete next[field];
    else next[field] = structuredClone(value) as never;
  }
  // A login may activate a different account. CCA dispatch must take that account's
  // project from its credential snapshot, never retain the previous account's project.
  if (next.googleMode === "cloud-code-assist") delete next.project;
  // Login used to rebuild the whole row from the preset, so catalog data refreshed
  // immediately. Keep that timing without overwriting unrelated operator-owned fields.
  applyOAuthPresetCatalog(next, providerConfig);
  // The per-model Copilot tier is operator intent, not account or preset metadata.
  if (existing?.modelContextTiers !== undefined) {
    next.modelContextTiers = structuredClone(existing.modelContextTiers);
  }
  // The original Command Code seed was an implementation-owned static catalog, not an
  // operator opt-out. Promote that exact legacy shape when OAuth login refreshes the row.
  if (provider === "command-code" && existing && isLegacyCommandCodeStaticCatalog(existing)) {
    next.liveModels = def.providerConfig.liveModels;
  }
  // OAuth-only providers must never retain credentials for a different auth mechanism.
  delete next.apiKey;
  delete next.apiKeyPool;
  delete (next as unknown as Record<string, unknown>).azureCredential;
  if (existing && getProviderRegistryEntry(row)?.allowKeyAuthOverride === true) {
    // Retain stored key billing intent without resolving env references in the login process.
    // An explicit OAuth choice stays OAuth even when usable key material is retained.
    // Shared sanitizeApiKeyValue trim / no-CRLF checks from api-key pool writes.
    let storedApiKey = sanitizeApiKeyValue(existing.apiKey);
    const storedApiKeyPool = preservableApiKeyPool(existing.apiKeyPool);
    // Retain all-paused pools without activating any paused credential during login.
    if (storedApiKeyPool?.some(entry => entry.key === storedApiKey && entry.disabled)) storedApiKey = undefined;
    if (storedApiKey === undefined) storedApiKey = storedApiKeyPool?.find(entry => !entry.disabled)?.key;
    if (storedApiKeyPool) next.apiKeyPool = storedApiKeyPool;
    if (storedApiKey !== undefined) {
      const pool = storedApiKeyPool ? [...storedApiKeyPool] : [];
      // Keep routing and listProviderApiKeys in sync: never leave a hidden active key that
      // is absent from the pool (listing would fall back to pool[0] as "active").
      if (!pool.some(entry => entry.key === storedApiKey)) {
        pool.push({ id: apiKeyPoolEntryId(storedApiKey), key: storedApiKey });
      }
      next.apiKey = storedApiKey;
      next.apiKeyPool = pool;
      const previousModeAllowsKey = existing.authMode === "key" || existing.authMode === undefined;
      if (previousModeAllowsKey) next.authMode = "key";
    }
  }
  initializeProviderModelSelection(row, next, existing, config);
  config.providers[row] = next;
}

interface RunLoginDeps {
  saveCredential?: typeof saveCredential;
  saveCredentialWithReceipt?: typeof saveCredentialWithReceipt;
  saveAccountCredential?: typeof saveAccountCredential;
  loadConfig?: typeof loadConfig;
  saveConfig?: typeof saveConfig;
  mutatePersistedConfig?: typeof mutatePersistedConfig;
  settleKiroLoginTransaction?: typeof settleKiroLoginTransaction;
  rollbackCredentialWrite?: typeof rollbackCredentialWriteIfMatch;
  assertCurrentOwner?: () => void;
  /** Told which account row the credential write landed in (an id, never the credential). */
  onAccountPersisted?: (accountId: string) => void;
}

/** Run the login flow, persist the credential + upsert the provider entry to disk, return cred. */
export async function runLogin(
  provider: string,
  ctrl: OAuthController,
  opts?: LoginOpts,
  deps: RunLoginDeps = {},
): Promise<OAuthCredentials> {
  assertProviderAvailable(provider);
  const def = OAUTH_PROVIDERS[provider];
  if (!def) throw new UnsupportedOAuthProviderError(provider);
  const persistToStore = opts?.persistToStore !== false;
  if (!persistToStore && provider !== "chatgpt") throw new UnsupportedOAuthProviderError(provider);
  const row = opts?.publishRow ?? provider;
  assertProviderAvailable(row);
  if (row !== provider && !isOAuthCredentialSiblingOf(row, provider)) throw new UnsupportedOAuthProviderError(row);
  const loadLatestConfig = deps.loadConfig ?? loadConfig;
  const saveLatestConfig = deps.saveConfig ?? saveConfig;
  const initialBConfigState = provider === "anthropic2" ? observeInitialConfigState() : undefined;
  const writesProviderRow = oauthLoginWritesProviderRow(provider);
  let preflightConfig = writesProviderRow ? loadLatestConfig() : undefined;
  if (provider === "anthropic2" && preflightConfig && initialBConfigState === "missing") {
    // Explicit first-login onboarding may create the ordinary defaults, without a B row.
    // The create-only owner never replaces a concurrent file. Reload its winner before login;
    // once the browser starts, later deletion remains a publication refusal, not recreation.
    if (initializePersistedConfigIfMissing(getDefaultConfig()) === "invalid") {
      throw new OAuthProviderPublicationError(provider, false);
    }
    preflightConfig = loadLatestConfig();
  }
  if (preflightConfig) {
    assertAnthropicInstanceLoginConfig(preflightConfig, provider);
    const namespaceCollision = codexAccountNamespaceProviderCollisionError(
      preflightConfig.codexAccountNamespaces,
      row,
    );
    if (namespaceCollision) throw new OAuthProviderNamespaceCollisionError(namespaceCollision);
  }
  if (provider === "anthropic2" && observeInitialConfigState() !== "exists") {
    throw new OAuthProviderPublicationError(provider, false);
  }
  // loginKiro keys its pending CLI-session transaction by object identity. Keep this exact object
  // for settlement even when source normalization below creates a derived credential object.
  const shouldRollbackKiroAccounts = provider === "kiro" && opts?.forceLogin === true;
  let kiroCredentialWrite: OAuthCredentialWriteReceipt | null = null;
  const loginProviderConfig = preflightConfig
    ? (def.resolveProviderConfig?.(preflightConfig) ?? preflightConfig.providers[provider] ?? def.providerConfig)
    : def.providerConfig;
  if (provider === "kiro" && opts?.reauthAccountId
    && getAccountSet("kiro")?.accounts.some(a => a.id === opts.reauthAccountId && a.loginOrigin === "kiro-device")) {
    throw new Error("Native Kiro device accounts cannot be reauthenticated with kiro-cli; remove and re-add the account.");
  }
  // Checked before the sign-in, after it, and once more when the credential store is about to write, because
  // the provider row the credential needs is saved only after that and the store can make a login wait.
  const assertRowSavable = () => { if (provider !== "chatgpt") assertPersistedConfigNotNewer(); };
  const assertStorable = () => { deps.assertCurrentOwner?.(); assertRowSavable(); };
  assertRowSavable();
  const rawCred = await def.login(ctrl, opts, loginProviderConfig);
  const googleGuard = googleLoginGuard(rawCred);
  const assertBeforePersist = () => {
    assertStorable();
    googleGuard?.assertClient();
  };
  const accountPersisted = (id: string): void => {
    googleGuard?.saved(id, rawCred);
    deps.onAccountPersisted?.(id);
  };
  const cred: OAuthCredentials = rawCred.source ? rawCred : { ...rawCred, source: "oauth" };
  if (isAnthropicOAuthInstance(provider)) assertAnthropicCredentialSource(provider, cred);
  const settleKiroTransaction = deps.settleKiroLoginTransaction ?? settleKiroLoginTransaction;
  try {
    assertStorable();
    // Validate the provider row before credential persistence. A namespace claimed during the
    // credential write is handled again below before the latest row is re-upserted.
    if (writesProviderRow) {
      const preCommitConfig = loadLatestConfig();
      upsertOAuthProvider(preCommitConfig, provider, row);
    }
    if (!persistToStore) {
      // The caller owns this credential; the provider's own login stays as it is.
    } else if (opts?.reauthAccountId) {
      const existing = precheckOAuthReauthIdentity(provider, opts.reauthAccountId, cred);
      const assertAccounts = isAnthropicOAuthInstance(provider) ? anthropicReauthSlotGuard(opts.reauthAccountId, cred,
        await observeAnthropicSlotOrganizations(getAccountSet(provider)?.accounts ?? [], cred, opts.reauthAccountId)) : undefined;
      const reauthCred = withMergedOAuthLabels(cred, existing);
      const written = await (deps.saveAccountCredential ?? saveAccountCredential)(provider, opts.reauthAccountId, reauthCred, {
        assertBeforePersist,
        assertAccounts,
        rotateLoginId: true,
        clearAutomaticPause: true,
      });
      // A reauth whose account was deleted meanwhile wrote nothing and owns no row to report.
      if (written) accountPersisted(opts.reauthAccountId);
    } else {
      const saveOptions = {
        explicitLogin: true,
        preserveIdentityless: opts?.forceLogin === true || (provider === "anthropic" && cred.source === "local-cli"),
        assertBeforePersist,
      };
      if (shouldRollbackKiroAccounts && !deps.saveCredential) {
        kiroCredentialWrite = await (deps.saveCredentialWithReceipt ?? saveCredentialWithReceipt)(
          provider,
          cred,
          saveOptions,
        );
        if (kiroCredentialWrite) accountPersisted(kiroCredentialWrite.accountId);
      } else {
        // The receipt names the row written; a stubbed save may return none.
        const receipt = await (deps.saveCredential ?? saveCredential)(provider, cred, saveOptions);
        if (receipt) accountPersisted(receipt.accountId);
      }
    }
    await settleAfterLogin(provider);
    // The credential is already committed. A maintenance hook must not prompt another login.
    try {
      await def.signedIn?.();
    } catch {
      console.warn("[oauth] Sign-in succeeded but post-login maintenance could not start.");
    }
    if (writesProviderRow) {
      // Re-run against post-credential state so same-provider API-key additions, removals,
      // and active-key switches survive. A late namespace claim wins over provider creation.
      if (provider === "anthropic2") {
        const publication = (deps.mutatePersistedConfig ?? mutatePersistedConfig)(latestConfig => {
          assertAnthropicInstanceLoginConfig(latestConfig, provider, true);
          if (codexAccountNamespaceProviderCollisionError(latestConfig.codexAccountNamespaces, provider)) {
            throw new OAuthProviderPublicationError(provider);
          }
          upsertOAuthProvider(latestConfig, provider);
          return { changed: true, value: undefined };
        });
        if (publication.status === "unavailable") throw new OAuthProviderPublicationError(provider);
      } else {
        const latestConfig = loadLatestConfig();
        const lateCollision = codexAccountNamespaceProviderCollisionError(
          latestConfig.codexAccountNamespaces,
          row,
        );
        if (lateCollision) {
          throw new OAuthProviderPublicationError();
        }
        upsertOAuthProvider(latestConfig, provider, row);
        saveLatestConfig(latestConfig);
      }
    }
  } catch (error) {
    const errors: unknown[] = [error];
    if (kiroCredentialWrite) {
      try {
        await (deps.rollbackCredentialWrite ?? rollbackCredentialWriteIfMatch)(kiroCredentialWrite);
      } catch (rollbackError) {
        errors.push(rollbackError);
      }
    }
    try {
      settleKiroTransaction(rawCred, false);
    } catch (restoreError) {
      errors.push(restoreError);
    }
    if (errors.length > 1) {
      throw new AggregateError(
        errors,
        "Kiro login persistence failed and the previous Kiro CLI session could not be restored.",
      );
    }
    throw error;
  }
  settleKiroTransaction(rawCred, true);
  if (writesProviderRow) {
    try {
      const { clearModelCache } = await import("../codex/model-cache");
      const { clearGatherRoutedModelsInflight } = await import("../codex/catalog/routed-gather");
      clearModelCache(provider);
      clearGatherRoutedModelsInflight();
      const { clearAccountQuotaCache, clearProviderQuotaCache } = await import("../providers/quota");
      clearProviderQuotaCache();
      clearAccountQuotaCache(provider);
    } catch {
      // Optional state modules may be unavailable in tightly scoped unit tests.
    }
  }
  return cred;
}

/**
 * GUI async login: start the flow, return the auth URL EARLY (the flow keeps running in the
 * background until the callback server captures the redirect), with a concurrency guard and an
 * error surfaced via getLoginStatus().
 *
 * Manual fallback: when the browser cannot reach the loopback callback (remote GUI, SSH, blocked
 * localhost), the GUI can POST the final redirect URL or authorization code via
 * submitManualLoginCode(), which feeds OAuthController.onManualCodeInput.
 */

export interface OAuthAccountSummary {
  id: string;
  alias?: string;
  email?: string;
  active: boolean;
  needsReauth?: boolean;
  needsReauthReason?: "verify_account"; needsReauthCause?: "tos_violation";
  expiresAt?: number;
  /**
   * Subscription tier, mirroring the field the OpenAI/Codex provider reports, so a consumer
   * weighting a multi-account pool by seat size needs no per-provider branching (#3777).
   *
   * Always present and explicitly `null` when the tier is unknown. The distinction matters:
   * an ABSENT key means the proxy is too old to report a tier at all, while `null` means this
   * version looked and upstream did not say. Omitting it would make those indistinguishable and
   * invite a consumer to assume a tier.
   *
   * Reports the validated upstream tier stored with the credential. Anthropic profile reads
   * supply the organization tier; Antigravity loadCodeAssist reads prefer paidTier to currentTier.
   * Missing or invalid labels remain null; quota percentages never establish a subscription.
   */
  plan: string | null;
  /** Anthropic display-only subscription name; absent when no tier was observed. */
  planLabel?: string;
  /** Anthropic display-only organization name of the grant; absent when none was observed. */
  organizationName?: string;
}

/**
 * Token-safe login state for one provider.
 *
 * `maskEmails` is an explicit boolean rather than a config read (#3859). This module must not
 * acquire a dependency on config I/O to answer a redaction question: the caller already holds
 * the config at its request boundary and resolves the policy there with `emailMaskingEnabled`.
 * The default masks, so every existing caller keeps today's behaviour.
 */
export function getLoginStatus(provider: string, maskEmails = true, flowId?: string): { loggedIn: boolean; email?: string; source?: OAuthCredentials["source"]; error?: string; errorCode?: LoginCodeError; done: boolean; status: "idle" | "pending" | "complete" | "error"; mode?: "callback" | "code"; flowId?: string; expiresAt?: number; hint?: OAuthLoginHint; activeAccountId?: string; accounts?: OAuthAccountSummary[] } {
  const cred = getCredential(provider);
  // `flowId` reads one of several concurrent flows; without it, the provider's newest flow.
  const flowKey = flowId ?? latestLoginFlowKey(provider);
  // An explicit flow id from another provider must not leak that flow's lifecycle or hint.
  const st = flowKey === undefined || loginFlowProvider(flowKey) !== provider ? undefined : loginState.get(flowKey);
  const set = getAccountSet(provider);
  const tier = provider === GOOGLE_COLAB_PROVIDER_ID && set?.accounts.length ? colabPlanLabels() : undefined;
  const accounts: OAuthAccountSummary[] | undefined = set?.accounts.map(a => ({
    id: a.id,
    ...(a.alias ? { alias: a.alias } : {}),
    email: projectEmail(a.credential.email, maskEmails) ?? undefined,
    active: a.id === set.activeAccountId,
    ...(accountNeedsReauthForStatus(provider, a) ? { needsReauth: true } : {}),
    ...(a.needsReauth && a.needsReauthReason === "verify_account" ? { needsReauthReason: a.needsReauthReason, ...(a.needsReauthCause === "tos_violation" ? { needsReauthCause: a.needsReauthCause } : {}) } : {}),
    expiresAt: a.credential.expires,
    // Explicitly null rather than omitted when upstream tier metadata is unknown.
    plan: tier?.(a) ?? normalizeOAuthPlan(a.credential.plan) ?? null,
    ...((provider === "anthropic" || provider === "anthropic2") && anthropicSubscriptionLabel(a.credential.plan)
      ? { planLabel: anthropicSubscriptionLabel(a.credential.plan) } : {}),
    ...((provider === "anthropic" || provider === "anthropic2") ? oauthOrganizationNameSummary(a.credential) : {}),
  }));

  // Expired access tokens can still count as logged in with a usable refresh token.
  // Refresh-attention and local-import expiry checks stay in accountNeedsReauthForStatus.
  const activeAccount = set?.accounts.find(a => a.id === set.activeAccountId);
  const activeNeedsReauth = activeAccount && accountNeedsReauthForStatus(provider, activeAccount);
  return {
    loggedIn: !!cred && !activeNeedsReauth,
    email: projectEmail(cred?.email, maskEmails) ?? undefined,
    source: cred?.source,
    error: st?.error,
    ...(st?.errorCode ? { errorCode: st.errorCode } : {}),
    done: st?.done ?? false,
    // The flow's own lifecycle, which `done` alone cannot express: a finished flow that failed
    // and one that succeeded both report done:true. Callers poll this.
    status: !st ? "idle" : !st.done ? "pending" : st.error ? "error" : "complete",
    ...(st?.mode ? { mode: st.mode } : {}),
    ...(st?.flowId ? { flowId: st.flowId } : {}),
    ...(st?.expiresAt !== undefined ? { expiresAt: st.expiresAt } : {}),
    ...(st?.hint && !st.done ? { hint: { url: st.hint.url, instructions: st.hint.instructions, deviceCode: st.hint.deviceCode } } : {}),
    ...(set ? { activeAccountId: set.activeAccountId, accounts } : {}),
  };
}

/** The account in use as messages name it. The email follows `maskEmails` like everywhere else. */
export function oauthAccountInUse(provider: string, maskEmails: boolean): string | undefined {
  const account = getLoginStatus(provider, maskEmails).accounts?.find(row => row.active);
  return account?.alias ?? account?.email ?? account?.id;
}

/**
 * Token-safe per-provider login state for the CLI `ocx status` logins section. Never tokens; the
 * email follows the operator's `privacy.maskEmails` policy, masked by default (#3859).
 */
export function oauthLoginSummary(maskEmails = true): Array<{ provider: string; loggedIn: boolean; email?: string }> {
  return listOAuthProviders().map(provider => {
    const status = getLoginStatus(provider, maskEmails);
    return { provider, loggedIn: status.loggedIn, ...(status.email ? { email: status.email } : {}) };
  });
}

export async function startLoginFlow(
  provider: string,
  opts?: LoginOpts,
  lifecycle?: LoginFlowLifecycle,
): Promise<{ url: string; instructions?: string; deviceCode?: string; expiresAt?: number }> {
  assertProviderAvailable(provider);
  const def = OAUTH_PROVIDERS[provider];
  if (!def) throw new UnsupportedOAuthProviderError(provider);
  // Never silently downgrade to the localhost redirect: the caller asked for code mode
  // precisely because it cannot reach a localhost page.
  if (opts?.codeMode && !supportsCodeLoginMode(provider)) throw new CodeLoginUnsupportedError(provider);
  admitLoginFlow(provider, opts?.codeMode === true);
  // The flow id is the key of every map below. Callers that own one (the management route, the
  // codex auth API) supply it so a later paste can be pinned to this exact attempt.
  const flowId = lifecycle?.flowId ?? randomUUID();
  const expiresAt = recordStartedLoginFlow(provider, flowId, opts?.codeMode === true, lifecycle?.retainOutcome);
  const abort = new AbortController();
  loginAbort.set(flowId, { controller: abort, provider });
  if (provider === "kiro") kiroLoginSettling.add(provider);
  return new Promise((resolve, reject) => {
    let urlResolved = false;
    const ctrl: OAuthController = {
      onAuth: ({ url, instructions, deviceCode }) => {
        if (abort.signal.aborted || loginAbort.get(flowId)?.controller !== abort) return;
        // Device approval can fall back to manual input. Replace, never merge: the
        // previous device code must disappear when the provider changes the next step.
        const hint = { url, instructions, deviceCode };
        // Merged, not replaced: the flow's own identity (mode/flowId/expiresAt) was recorded
        // before the provider produced a URL and must survive every hint update.
        loginState.set(flowId, { ...loginState.get(flowId), done: false, hint });
        if (!urlResolved) {
          urlResolved = true;
          resolve({ ...hint, ...(expiresAt !== undefined ? { expiresAt } : {}) });
        }
      },
      onProgress: () => {},
      // GUI fallback when the browser cannot hit the loopback callback server.
      onManualCodeInput: (expectedState?: string) => waitForManualLoginCode(flowId, abort.signal, expectedState),
      signal: abort.signal,
    };
    const abandonIfNotOwner = (error?: unknown): boolean => {
      if (loginAbort.get(flowId)?.controller === abort) return false;
      if (!urlResolved) reject(error ?? new Error("OAuth login was superseded"));
      return true;
    };
    // The row this flow's own credential write landed in, from the store's receipt. A token match
    // after the fact would miss it once a concurrent login for the same account rotates the token.
    let persistedAccountId: string | undefined;
    const settle = async (error?: unknown, credential?: OAuthCredentials): Promise<void> => {
      // Cancellation deletes this controller and records its own terminal result. A late provider
      // rejection (or an older flow settling after a replacement starts) must not overwrite that
      // state or delete the replacement flow's controller/manual-code slot.
      if (abandonIfNotOwner(error)) return;
      let finalError = error;
      try {
        if (credential && (persistedAccountId || opts?.persistToStore === false)) lifecycle?.onCredentialPersisted?.(credential);
        await lifecycle?.onSettled?.();
      } catch (settleError) {
        // A successful credential/config commit is not fully live until its owner reconciles the
        // runtime config. For an already-failed login, keep the original recovery error.
        if (finalError === undefined) finalError = settleError;
      }
      if (abandonIfNotOwner(finalError)) return;
      if (finalError === undefined) {
        loginAbort.delete(flowId);
        clearManualCodeSlot(flowId);
        // Answer this flow's caller with the account it wrote, not whichever one is active now.
        settleLoginFlow(flowId, persistedAccountId ? { accountId: persistedAccountId } : {});
        // Local-token import (grok-cli / Claude Code keychain) completes WITHOUT firing onAuth —
        // resolve so the GUI call returns instead of hanging.
        if (!urlResolved) resolve({ url: "", instructions: "Logged in via an existing local CLI/keychain token — no browser needed." });
        return;
      }

      const e = finalError;
      loginAbort.delete(flowId);
      clearManualCodeSlot(flowId);
      const msg = publicOAuthAuthenticationErrorMessage(e);
      settleLoginFlow(flowId, { error: msg, errorCode: classifyLoginCodeError(e) });
      if (!urlResolved) reject(e);
    };
    // Background: runLogin persists the credential + provider entry to disk. The lifecycle hook
    // lets a long-lived server config adopt that settled state before clients observe done=true.
    const assertCurrentOwner = (): void => {
      if (loginAbort.get(flowId)?.controller !== abort) throw new OAuthLoginSupersededError();
    };
    const onAccountPersisted = (accountId: string): void => { persistedAccountId = accountId; };
    void runLogin(provider, ctrl, opts, { assertCurrentOwner, onAccountPersisted }).then(
      credential => settle(undefined, credential),
      (e: unknown) => settle(e),
    ).catch((e: unknown) => {
      // settle catches lifecycle failures, so this is only a defensive promise-boundary guard.
      if (abandonIfNotOwner(e)) return;
      loginAbort.delete(flowId);
      clearManualCodeSlot(flowId);
      const msg = publicOAuthAuthenticationErrorMessage(e);
      settleLoginFlow(flowId, { error: msg, errorCode: classifyLoginCodeError(e) });
      if (!urlResolved) reject(e);
    }).finally(() => {
      if (provider === "kiro") kiroLoginSettling.delete(provider);
    });
  });
}
