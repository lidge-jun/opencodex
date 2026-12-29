/**
 * Devin / Cognition OAuth.
 *
 * Login is import-first: a signed-in Devin CLI has already completed PKCE, so
 * its credentials.toml session is adopted without opening a browser (the kiro
 * shape). Only when no CLI credential exists does login fall back to the Auth0
 * browser sign-in flow (windsurf.com/windsurf/signin with
 * redirect_uri=show-auth-token and no_redirect=true), which exchanges the
 * pasted Firebase ID token via Cognition's RegisterUser for a long-lived API
 * key. The browser path is kept because it is the only login route for a user
 * without the CLI.
 *
 * `devin-cli` used to be a second provider id owning the import half; it is
 * now a deprecated alias for `devin` (see DEPRECATED_OAUTH_PROVIDER_ALIASES in
 * ./index), and this module is the single login/refresh owner for both.
 */
import { randomUUID } from "node:crypto";
import type { OAuthController, OAuthCredentials } from "./types";
import { DEFAULT_REGION, type WindsurfRegion } from "./devin/types";
import { registerUser } from "./devin/register-user";
import { DEVIN_DEFAULT_API_SERVER, resolveDevinApiBaseUrl, validateDevinApiBaseUrl } from "./devin/api-base";
import { readDevinCliCredentialOutcome } from "./devin/cli-import";
import { CloudAuthError, mintUserJwt } from "../adapters/devin/cloud-direct/auth";
import { getCredential, listAccounts, type AuthStore } from "./store";
import { DEPRECATED_OAUTH_PROVIDER_ALIASES } from "./deprecated-provider-aliases";

export { DEVIN_DEFAULT_API_SERVER } from "./devin/api-base";

// Credential slots the deprecated-alias map ties to `providerId`, in both directions: a deprecated
// id also reads its destination's slot, and a merge destination also reads every deprecated source
// slot pointing at it.
function devinAliasCredentialSlots(providerId: string): string[] {
  const slots: string[] = [];
  const destination = DEPRECATED_OAUTH_PROVIDER_ALIASES[providerId];
  if (destination !== undefined) slots.push(destination);
  for (const [alias, target] of Object.entries(DEPRECATED_OAUTH_PROVIDER_ALIASES)) {
    if (target === providerId && alias !== providerId) slots.push(alias);
  }
  return slots;
}

/** The api-server host this account must talk to. */
export function resolveDevinApiServer(configuredBaseUrl?: string, providerId = "devin", apiKey?: string): string {
  const owner = apiKey ? findDevinCredentialOwner(providerId, apiKey) : undefined;
  if (owner !== undefined) {
    // The owning account decides. An owner whose recorded host is missing or
    // off-allowlist falls through to the configured base URL rather than
    // borrowing another slot's tenant: the same key stored twice is the rekey
    // window, and a second slot's host is not more trustworthy than this one.
    const host = validateDevinApiBaseUrl(owner.apiBaseUrl);
    if (host !== undefined) return host;
  }
  return validateDevinApiBaseUrl(configuredBaseUrl) ?? DEVIN_DEFAULT_API_SERVER;
}

/** The stored credential whose access token is exactly `apiKey`. */
function findDevinCredentialOwner(providerId: string, apiKey: string): OAuthCredentials | undefined {
  for (const slot of [providerId, ...devinAliasCredentialSlots(providerId)]) {
    const active = getCredential(slot);
    if (active?.access === apiKey) return active;
    for (const account of listAccounts(slot)) {
      if (account.credential.access === apiKey) return account.credential;
    }
  }
  return undefined;
}

function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  const parts = token.split(".");
  const payload = parts[1];
  if (parts.length < 2 || !payload) return undefined;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

export function identityFromApiKey(apiKey: string): { accountId?: string; email?: string } {
  const jwtPart = apiKey.includes("$") ? apiKey.slice(apiKey.indexOf("$") + 1) : apiKey;
  const payload = decodeJwtPayload(jwtPart);
  const email = typeof payload?.email === "string" && payload.email.length > 0 ? payload.email : undefined;
  const sub = typeof payload?.sub === "string" && payload.sub.length > 0 ? payload.sub : undefined;
  const authUid = typeof payload?.auth_uid === "string" && payload.auth_uid.length > 0 ? payload.auth_uid : undefined;
  return { ...(email ? { email } : {}), ...(sub || authUid ? { accountId: sub ?? authUid } : {}) };
}

function credentialsFromApiKey(
  apiKey: string,
  apiBaseUrl: string,
  source: OAuthCredentials["source"] = "oauth",
): OAuthCredentials {
  const identity = identityFromApiKey(apiKey);
  return {
    access: apiKey,
    // Cognition issues a durable key and exposes no refresh endpoint. Carrying
    // the key here rather than "" is the house pattern for durable-key
    // providers: an empty refresh makes detectOAuthWarning report
    // stale_credentials for every Devin account from the moment it logs in.
    refresh: apiKey,
    // No expiry to model. A synthetic one-year deadline only produces a
    // refresh attempt against an endpoint that does not exist.
    expires: Number.MAX_SAFE_INTEGER,
    source,
    apiBaseUrl,
    ...identity,
  };
}

export function buildSignInUrl(region: WindsurfRegion): string {
  const params = new URLSearchParams({
    response_type: "token",
    client_id: region.oauthClientId,
    redirect_uri: "show-auth-token",
    state: randomUUID(),
    prompt: "login",
    no_redirect: "true",
  });
  return region.website + "/windsurf/signin?" + params.toString();
}

const TOKEN_SHAPE = /^[A-Za-z0-9._$~+/=-]{20,4096}$/;

const TOKEN_PARAM_NAMES = ["firebase_id_token", "access_token", "id_token", "token"] as const;

/** Turn whatever the user pasted into the Firebase ID token RegisterUser expects. */
export function parseDevinAuthPaste(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("No auth token pasted; cannot complete Devin sign-in.");
  if (/^https?:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new Error("That paste is not a usable Devin auth token or sign-in URL.");
    }
    const hash = url.hash.startsWith("#") ? url.hash.slice(1) : url.hash;
    for (const params of [new URLSearchParams(hash), url.searchParams]) {
      for (const name of TOKEN_PARAM_NAMES) {
        const value = params.get(name)?.trim();
        if (value && TOKEN_SHAPE.test(value)) return value;
      }
    }
    throw new Error("That sign-in URL carries no auth token. Paste the token shown on the Windsurf page instead.");
  }
  if (TOKEN_SHAPE.test(trimmed)) return trimmed;
  throw new Error("That paste is not a Devin auth token. Copy the token shown on the Windsurf sign-in page.");
}

async function loginDevinBrowser(ctrl: OAuthController, region: WindsurfRegion): Promise<OAuthCredentials> {
  const url = buildSignInUrl(region);
  ctrl.onAuth?.({
    url,
    instructions: "Sign in with your Cognition/Devin account, then paste the on-screen auth token here.",
  });
  ctrl.onProgress?.("Waiting for the pasted auth token...");
  const pasted = (await ctrl.onManualCodeInput?.())?.trim();
  if (!pasted) throw new Error("No auth token pasted; cannot complete Devin sign-in.");
  const firebaseIdToken = parseDevinAuthPaste(pasted);
  const result = await registerUser(firebaseIdToken, region, ctrl.signal);
  const credentials = credentialsFromApiKey(result.apiKey, resolveDevinApiBaseUrl(result.apiServerUrl), "oauth");
  // The display name is not an identity. Use it only when the key carried no
  // email, otherwise reauth compares a label against an address and mismatches.
  if (!credentials.email && result.name) credentials.email = result.name;
  return credentials;
}

/**
 * Import-first login for the merged `devin` provider.
 *
 * A signed-in CLI already completed PKCE, so its session is adopted directly
 * and no browser opens. Only `missing` falls through to the browser flow:
 * `unreadable` and `incomplete` describe a file that exists but is broken,
 * and a browser sign-in would not repair it, so they throw rather than
 * silently routing around the real problem. `forceLogin` skips the import
 * outright — reauth and add-account must be able to reach a different account
 * than the CLI's, and the management routes already set it for both.
 */
export async function loginDevin(
  ctrl: OAuthController,
  opts?: { forceLogin?: boolean },
): Promise<OAuthCredentials> {
  if (opts?.forceLogin !== true) {
    const outcome = readDevinCliCredentialOutcome();
    if (outcome.kind === "unreadable") {
      // The file is there and we could not read it, so `devin auth login` is
      // the wrong instruction: it would succeed and change nothing.
      throw new Error(
        "Found a Devin CLI credential file but could not read it. Check its permissions and size, then try again.",
      );
    }
    if (outcome.kind === "incomplete") {
      throw new Error(
        "The Devin CLI credential file is missing its session key or API server URL. Run `devin auth login` again to rewrite it.",
      );
    }
    if (outcome.kind === "ok") {
      // The host comes off disk and then receives the key, so it passes the
      // same allowlist as the RegisterUser host. An unallowlisted value falls
      // back to the default rather than becoming an exfiltration target.
      const apiBaseUrl = resolveDevinApiBaseUrl(outcome.file.apiServerUrl);
      ctrl.onProgress?.("Imported the signed-in Devin CLI session.");
      return credentialsFromApiKey(outcome.file.apiKey, apiBaseUrl, "local-cli");
    }
    // "missing": no CLI session to adopt. The browser flow below is the only
    // login path left for a user without the CLI installed.
  }
  return loginDevinBrowser(ctrl, DEFAULT_REGION);
}

// A CLI-imported account follows the CLI: after `devin auth login` rewrites the credential file, the
// copy stored at import time is stale while the file holds a live key.
/** An identity probe must not hold the per-account refresh lock for the mint's full 30s. */
const DEVIN_IDENTITY_MINT_TIMEOUT_MS = 5_000;

/** Neither a live key nor a dead one: the refresh must fail without flagging the account. */
class DevinIdentityProbeUnavailableError extends Error {
  constructor() {
    super("Could not confirm the Devin CLI session identity right now; retry shortly.");
    this.name = "DevinIdentityProbeUnavailableError";
  }
}

const normalizedEmail = (value: string | undefined): string | undefined =>
  value?.trim().toLowerCase() || undefined;

const devinMintedIdentities = new WeakMap<OAuthCredentials, ReadonlySet<string>>();

/** Recheck the minted identity and key against the locked, freshly read store. */
export function assertDevinCliAdoptionOwnership(
  store: AuthStore,
  provider: string,
  accountId: string,
  credential: OAuthCredentials,
): void {
  const mintedIds = devinMintedIdentities.get(credential);
  if (!mintedIds) return;
  const email = normalizedEmail(credential.email);
  for (const slot of [provider, ...devinAliasCredentialSlots(provider)]) {
    for (const row of store[slot]?.accounts ?? []) {
      // A legacy alias can still hold the same account id during rekey.
      if (row.id === accountId) continue;
      if (row.credential.access === credential.access
        || (row.credential.accountId !== undefined && mintedIds.has(row.credential.accountId))
        || (email !== undefined && normalizedEmail(row.credential.email) === email)) {
        throw new DevinIdentityProbeUnavailableError();
      }
    }
  }
}

async function rereadDevinCliCredential(
  stored: OAuthCredentials,
  signal: AbortSignal | undefined,
  currentAccountId: string | undefined,
): Promise<OAuthCredentials | undefined> {
  const outcome = readDevinCliCredentialOutcome();
  // A file that exists but cannot be read or parsed may be mid-write by `devin auth login`
  // or briefly locked; like a failed identity mint, that says nothing about the key.
  if (outcome.kind === "unreadable" || outcome.kind === "incomplete") throw new DevinIdentityProbeUnavailableError();
  if (outcome.kind !== "ok" || outcome.file.apiKey === stored.access) return undefined;
  // Without a stored identity, the CLI file may now belong to another user.
  if (!stored.accountId && !normalizedEmail(stored.email)?.includes("@")) return undefined;
  const apiBaseUrl = validateDevinApiBaseUrl(outcome.file.apiServerUrl);
  if (apiBaseUrl === undefined) return undefined;
  // A detached alias rekey can already hold this account's new key. Only a
  // different account's key is a conflict; the locked write checks again.
  for (const slot of ["devin", ...devinAliasCredentialSlots("devin")]) {
    if (listAccounts(slot).some(({ id, credential }) =>
      id !== currentAccountId && credential.access === outcome.file.apiKey)) return undefined;
  }
  let minted: Record<string, unknown> | undefined;
  try {
    const timeout = AbortSignal.timeout(DEVIN_IDENTITY_MINT_TIMEOUT_MS);
    const probeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    minted = decodeJwtPayload((await mintUserJwt(outcome.file.apiKey, apiBaseUrl, probeSignal)).jwt);
  } catch (error) {
    // Only Cognition refusing the key is evidence the file holds no live session. A timeout,
    // DNS failure, 5xx or 429 says nothing about the key; flagging the account on one would
    // strand it, because a needsReauth slot is never refreshed again.
    if (error instanceof CloudAuthError && (error.status === 401 || error.status === 403)) return undefined;
    throw new DevinIdentityProbeUnavailableError();
  }
  const authUid = typeof minted?.auth_uid === "string" && minted.auth_uid ? minted.auth_uid : undefined;
  if (authUid === undefined) return undefined;
  // identityFromApiKey records `sub ?? auth_uid`, so a stored id may be either claim.
  const mintedIds = new Set([authUid, ...(typeof minted?.sub === "string" && minted.sub ? [minted.sub] : [])]);
  const rawEmail = typeof minted?.email === "string" ? minted.email.trim() : "";
  const email = rawEmail || undefined;
  if (stored.accountId && !mintedIds.has(stored.accountId)) return undefined;
  const storedEmail = normalizedEmail(stored.email);
  if (storedEmail?.includes("@") && storedEmail !== normalizedEmail(email)) return undefined;
  if (devinIdentityOwnedElsewhere(stored, currentAccountId, mintedIds, normalizedEmail(email))) return undefined;
  const adopted = { ...credentialsFromApiKey(outcome.file.apiKey, apiBaseUrl, "local-cli"), accountId: authUid, ...(email ? { email } : {}) };
  devinMintedIdentities.set(adopted, mintedIds);
  return adopted;
}

/**
 * Every stored Devin row except the one being refreshed, across the alias-linked slots
 * (the active row `getCredential` reads is one of these). Rows are skipped by id; only a
 * caller that cannot name the row falls back to matching its key.
 */
function devinIdentityOwnedElsewhere(
  stored: OAuthCredentials,
  currentAccountId: string | undefined,
  mintedIds: ReadonlySet<string>,
  email: string | undefined,
): boolean {
  for (const slot of ["devin", ...devinAliasCredentialSlots("devin")]) {
    for (const { id, credential } of listAccounts(slot)) {
      if (currentAccountId !== undefined ? id === currentAccountId : credential.access === stored.access) continue;
      if (credential.accountId !== undefined && mintedIds.has(credential.accountId)) return true;
      if (email && normalizedEmail(credential.email) === email) return true;
    }
  }
  return false;
}

export async function refreshDevinToken(
  _refreshToken: string,
  signal?: AbortSignal,
  credential?: OAuthCredentials,
  accountId?: string,
): Promise<OAuthCredentials> {
  const reread = credential?.source === "local-cli"
    ? await rereadDevinCliCredential(credential, signal, accountId) : undefined;
  if (reread) return reread;
  // Cognition has no refresh endpoint. Extending the stored expiry here is what
  // the carried implementation did, and it makes a revoked key look valid
  // forever. Throwing on the upstream-401 forced refresh is what marks the
  // account needsReauth.
  throw new Error("invalid_grant: Devin API keys do not refresh. Run ocx login devin again.");
}
