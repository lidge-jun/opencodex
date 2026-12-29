/**
 * Google Antigravity (Cloud Code Assist) OAuth + project discovery.
 *
 * Mirrors CLIProxyAPI `internal/auth/antigravity/*`. Flow: standard Google OAuth (PKCE) → discover
 * the Cloud Code Assist project via `loadCodeAssist`, onboarding via `onboardUser` when the account
 * has no project yet. The discovered `projectId` is stored on the credential and injected into the
 * CCA request envelope by the google adapter.
 *
 * The client id/secret below are the public OAuth client identifiers embedded in the Antigravity
 * desktop client (overridable via env), not user secrets. Tokens/refresh are never logged.
 */
import { oauthErrorCode, OAuthTokenEndpointError, reportRotatedToken, sendTokenRequest, type ReportRotatedToken } from "./credential-protocol/exchange";
import { OAuthCallbackFlow, type OAuthCallbackFlowOptions } from "./callback-server";
import { generatePKCE } from "./pkce";
import { normalizeOAuthPlan } from "./plan";
import type { OAuthController, OAuthCredentials } from "./types";
import { antigravityUserAgent, ANTIGRAVITY_IDE_VERSION } from "../adapters/client-fingerprint";
import { AntigravityProjectDiscoveryError } from "./antigravity-discovery-diagnostics";

const CLIENT_ID = process.env.GOOGLE_ANTIGRAVITY_CLIENT_ID
  || "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
const CLIENT_SECRET = process.env.GOOGLE_ANTIGRAVITY_CLIENT_SECRET
  || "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";
const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const USERINFO_ENDPOINT = "https://www.googleapis.com/oauth2/v2/userinfo";
const PROD_API = "https://cloudcode-pa.googleapis.com";
const DAILY_API = "https://daily-cloudcode-pa.googleapis.com";
const API_VERSION = "v1internal";
const SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
];
const CALLBACK_PORT = 51121;
const CALLBACK_PATH = "/callback";
// Keep provider-side margins small: the shared OAuth freshness gate applies an additional minute.
const REFRESH_SKEW_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30_000;
const ONBOARD_ATTEMPTS = 5;
const ONBOARD_POLL_MS = 2_000;

function requestSignal(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

interface GoogleTokenPayload {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  id_token?: unknown;
}

function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  const part = token.split(".")[1];
  if (!part) return undefined;
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function emailFromToken(accessToken: string, idToken: string | undefined): string | undefined {
  const payload = (idToken ? decodeJwtPayload(idToken) : undefined) ?? decodeJwtPayload(accessToken);
  const email = payload?.email;
  return typeof email === "string" && email.length > 0 ? email.toLowerCase() : undefined;
}

function subjectFromToken(accessToken: string, idToken: string | undefined): string | undefined {
  const payload = (idToken ? decodeJwtPayload(idToken) : undefined) ?? decodeJwtPayload(accessToken);
  const sub = payload?.sub;
  return typeof sub === "string" && sub.trim().length > 0 ? sub.trim() : undefined;
}

async function postToken(body: Record<string, string>, signal?: AbortSignal): Promise<GoogleTokenPayload> {
  const response = await sendTokenRequest(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
    signal: requestSignal(signal),
  });
  if (!response.ok) {
    // Status and OAuth code only — the body can carry grant/account details.
    throw new OAuthTokenEndpointError(response.status, await oauthErrorCode(response), `Antigravity token request failed: ${response.status}`);
  }
  return (await response.json()) as GoogleTokenPayload;
}

/** Pull a Cloud Code Assist project id out of a loadCodeAssist/onboardUser response shape. */
function extractProjectId(data: Record<string, unknown> | undefined): string | undefined {
  if (!data) return undefined;
  for (const key of ["cloudaicompanionProject", "projectId", "project"]) {
    const value = data[key];
    if (typeof value === "string" && value.length > 0) return value;
    if (value && typeof value === "object" && typeof (value as { id?: unknown }).id === "string") {
      return (value as { id: string }).id;
    }
  }
  return undefined;
}

async function loadCodeAssistProject(accessToken: string, signal?: AbortSignal, diagnostics?: AntigravityProjectDiscoveryError): Promise<{ projectId?: string; plan: string | null; defaultTierId?: string } | undefined> {
  const response = await fetch(`${PROD_API}/${API_VERSION}:loadCodeAssist`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "*/*", "Content-Type": "application/json", "User-Agent": antigravityUserAgent() },
    body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
    signal: requestSignal(signal),
  });
  if (!response.ok) {
    diagnostics?.observe("loadCodeAssist", response.status, undefined);
    return undefined;
  }
  const data: unknown = await response.json().catch(() => undefined);
  diagnostics?.observe("loadCodeAssist", response.status, data);
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const payload = data as Record<string, unknown>;
  const tier = (value: unknown) => value && typeof value === "object" && "id" in value
    ? normalizeOAuthPlan(value.id) : undefined;
  let defaultTierId: string | undefined;
  if (Array.isArray(payload.allowedTiers)) {
    for (const entry of payload.allowedTiers) {
      if (entry && typeof entry === "object" && (entry as { isDefault?: unknown }).isDefault === true) {
        const id = (entry as { id?: unknown }).id;
        if (typeof id === "string" && id.trim()) {
          defaultTierId = id.trim();
          break;
        }
      }
    }
  }
  return {
    projectId: extractProjectId(payload),
    plan: tier(payload.paidTier) ?? tier(payload.currentTier) ?? null,
    ...(defaultTierId ? { defaultTierId } : {}),
  };
}

async function onboardProject(accessToken: string, signal?: AbortSignal, tierId = "free-tier", diagnostics?: AntigravityProjectDiscoveryError): Promise<string | undefined> {
  for (let attempt = 0; attempt < ONBOARD_ATTEMPTS; attempt++) {
    if (signal?.aborted) throw signal.reason ?? new Error("Antigravity onboarding aborted");
    const response = await fetch(`${DAILY_API}/${API_VERSION}:onboardUser`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "*/*", "Content-Type": "application/json", "User-Agent": antigravityUserAgent() },
      // `ide_version` is a version, not a User-Agent. `antigravityUserAgent()` returns the whole
      // header — `antigravity/ide/2.5.5 (aidev_client; os_type=...; arch=...)` — so onboarding was
      // sending a parenthesized UA string in a field the real client fills with `2.5.5`. It is a
      // fingerprint mismatch rather than a crash, which is why nothing failed: the request still
      // succeeds, it just does not look like Antigravity.
      body: JSON.stringify({ tier_id: tierId, metadata: { ide_type: "ANTIGRAVITY", ide_name: "antigravity", ide_version: ANTIGRAVITY_IDE_VERSION } }),
      signal: requestSignal(signal),
    });
    if (!response.ok) {
      diagnostics?.observe("onboardUser", response.status, undefined);
      // Transient (429/5xx): keep polling within the attempt budget. Hard 4xx: give up now.
      if (response.status === 429 || response.status >= 500) {
        await new Promise(resolve => setTimeout(resolve, ONBOARD_POLL_MS));
        continue;
      }
      return undefined;
    }
    let unparseable = false;
    const data = (await response.json().catch(() => { unparseable = true; return {}; })) as Record<string, unknown>;
    // Keep only the last poll, and only sanitized text. Parsing/admission below is unchanged.
    diagnostics?.observe("onboardUser", response.status, unparseable ? undefined : data);
    // A JSON `null` used to end polling with a TypeError on `data.done`; end it explicitly instead,
    // keeping the one-poll budget, so the caller still raises the recorded discovery error.
    if (data === null) return undefined;
    if (data.done === true) {
      return extractProjectId(data.response as Record<string, unknown> | undefined);
    }
    await new Promise(resolve => setTimeout(resolve, ONBOARD_POLL_MS));
  }
  return undefined;
}

/** Discover the CCA project for an access token (loadCodeAssist → onboardUser fallback). */
export async function discoverAntigravityProject(accessToken: string, signal?: AbortSignal): Promise<string | undefined> {
  return (await discoverAntigravityAccount(accessToken, signal)).projectId;
}

async function discoverAntigravityAccount(accessToken: string, signal?: AbortSignal, diagnostics?: AntigravityProjectDiscoveryError): Promise<{ projectId?: string; plan?: string | null }> {
  const account = await loadCodeAssistProject(accessToken, signal, diagnostics);
  // Once loadCodeAssist answered, an onboarding failure must not discard its tier observation;
  // a missing project still fails login, and cancellation still propagates.
  const projectId = account?.projectId ?? await (account
    ? onboardProject(accessToken, signal, account.defaultTierId, diagnostics).catch(error => { if (signal?.aborted) throw error; return undefined; })
    : onboardProject(accessToken, signal, undefined, diagnostics));
  // An unanswered loadCodeAssist observed nothing; only a parsed body may clear a stored label.
  return { projectId, ...(account ? { plan: account.plan } : {}) };
}

function credentialsFromPayload(payload: GoogleTokenPayload, refreshFallback = ""): OAuthCredentials {
  if (typeof payload.access_token !== "string" || payload.access_token.length === 0) {
    throw new Error("Antigravity token response did not include an access token");
  }
  const refresh = typeof payload.refresh_token === "string" && payload.refresh_token.length > 0
    ? payload.refresh_token
    : refreshFallback;
  if (!refresh) throw new Error("Antigravity token response did not include a refresh token");
  const expiresIn = typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in) ? payload.expires_in : 3600;
  const idToken = typeof payload.id_token === "string" ? payload.id_token : undefined;
  const accountId = subjectFromToken(payload.access_token, idToken);
  return {
    refresh,
    access: payload.access_token,
    expires: Date.now() + expiresIn * 1000 - REFRESH_SKEW_MS,
    ...(accountId ? { accountId } : {}),
    email: emailFromToken(payload.access_token, idToken),
  };
}

class AntigravityOAuthFlow extends OAuthCallbackFlow {
  #verifier = "";
  #forceAccountSelect: boolean;

  constructor(ctrl: OAuthController, opts?: { forceAccountSelect?: boolean }) {
    super(ctrl, {
      preferredPort: CALLBACK_PORT,
      callbackPath: CALLBACK_PATH,
      callbackHostname: "127.0.0.1",
      callbackBindHostname: "127.0.0.1",
      redirectUri: `http://127.0.0.1:${CALLBACK_PORT}${CALLBACK_PATH}`,
    } satisfies OAuthCallbackFlowOptions);
    this.#forceAccountSelect = opts?.forceAccountSelect === true;
  }

  async generateAuthUrl(state: string, redirectUri: string): Promise<{ url: string; instructions?: string }> {
    const pkce = await generatePKCE();
    this.#verifier = pkce.verifier;
    const params = new URLSearchParams({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: redirectUri,
      scope: SCOPES.join(" "),
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
      access_type: "offline",
      // select_account lets the user pick a DIFFERENT Google account when adding a second one.
      prompt: this.#forceAccountSelect ? "consent select_account" : "consent",
      state,
    });
    return {
      url: `${AUTH_ENDPOINT}?${params.toString()}`,
      instructions: "Complete Google (Antigravity) login in your browser, then paste the redirect URL or code if prompted.",
    };
  }

  async exchangeToken(code: string, _state: string, redirectUri: string): Promise<OAuthCredentials> {
    if (!this.#verifier) throw new Error("Antigravity OAuth PKCE verifier was not initialized");
    const payload = await postToken({
      grant_type: "authorization_code",
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      code,
      redirect_uri: redirectUri,
      code_verifier: this.#verifier,
    }, this.ctrl.signal);
    const creds = credentialsFromPayload(payload);
    this.ctrl.onProgress?.("Discovering Cloud Code Assist project");
    const diagnostics = new AntigravityProjectDiscoveryError();
    const { projectId, plan } = await discoverAntigravityAccount(creds.access, this.ctrl.signal, diagnostics);
    if (!projectId) {
      // Fail the login rather than persisting a credential that every request would reject for a
      // missing CCA project — otherwise status shows "logged in" while all calls fail closed.
      throw diagnostics;
    }
    return { ...creds, projectId, plan };
  }
}

export async function loginAntigravity(ctrl: OAuthController, opts?: { forceAccountSelect?: boolean }): Promise<OAuthCredentials> {
  return new AntigravityOAuthFlow(ctrl, opts).login();
}

export async function refreshAntigravityToken(
  refreshToken: string, signal?: AbortSignal, _credential?: OAuthCredentials, _accountId?: string, onRotated?: ReportRotatedToken,
): Promise<OAuthCredentials> {
  if (!refreshToken) throw new Error("Antigravity credentials are expired and do not include a refresh token");
  const payload = await postToken({
    grant_type: "refresh_token",
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    refresh_token: refreshToken,
  }, signal);
  await reportRotatedToken(payload?.refresh_token, refreshToken, onRotated);
  const creds = credentialsFromPayload(payload, refreshToken);
  // Re-discover the project on refresh so a newly-onboarded account fills in projectId.
  const account = await discoverAntigravityAccount(creds.access, signal).catch(() => undefined);
  return account ? { ...creds, ...account } : creds;
}

/**
 * Refresh and derive import identity from Google's pinned userinfo endpoint. Imports may not
 * borrow the email written in a local file: that would let one valid token overwrite another
 * account's slot when a refresh response has no id_token.
 */
export async function validateAntigravityImportCredential(
  refreshToken: string,
  signal?: AbortSignal,
): Promise<OAuthCredentials> {
  const { exchangeDetachedLogin } = await import("./detached-exchange");
  const credential = await exchangeDetachedLogin("google-antigravity", refreshToken, "import",
    (refresh, attempt) => refreshAntigravityToken(refresh, attempt.signal, undefined, undefined, attempt.rotated), signal);
  const response = await fetch(USERINFO_ENDPOINT, {
    method: "GET",
    headers: { Accept: "application/json", Authorization: `Bearer ${credential.access}` },
    signal: requestSignal(signal),
  });
  if (!response.ok) throw new Error(`Antigravity identity request failed: ${response.status}`);
  const body = (await response.json().catch(() => undefined)) as { email?: unknown; id?: unknown } | undefined;
  if (typeof body?.email !== "string" || body.email.length === 0) {
    throw new Error("Antigravity identity response did not include an email");
  }
  if (typeof body.id !== "string" || body.id.length === 0) {
    throw new Error("Antigravity identity response did not include an account id");
  }
  return { ...credential, accountId: body.id, email: body.email.toLowerCase() };
}
