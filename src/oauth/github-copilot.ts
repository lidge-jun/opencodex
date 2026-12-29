/**
 * GitHub Copilot OAuth (device authorization grant + copilot_internal token exchange).
 *
 * Uses the public VS Code GitHub OAuth app client id (community-proven for Copilot Pro).
 * This is an unofficial bridge — GitHub may tighten or revoke access. See registry note.
 */
import { OAuthTokenEndpointError, reportRotatedToken, sendTokenRequest, type ReportRotatedToken } from "./credential-protocol/exchange";
import type { OAuthController, OAuthCredentials } from "./types";
import {
  GITHUB_COPILOT_DEFAULT_HOST,
  githubCopilotEndpoints,
  githubCopilotHostFromApiBase,
  normalizeGithubCopilotHost,
  resolveCopilotApiBaseUrl,
} from "./github-copilot-host";

export {
  GITHUB_COPILOT_DEFAULT_API_BASE,
  GITHUB_COPILOT_DEFAULT_HOST,
  githubCopilotCredentialHost,
  githubCopilotEndpoints,
  githubCopilotHostConfigError,
  githubCopilotHostFromApiBase,
  normalizeGithubCopilotHost,
  resolveCopilotApiBaseUrl,
  resolveCopilotCredentialApiBaseUrl,
  validateCopilotApiBaseUrl,
} from "./github-copilot-host";

/** VS Code's public GitHub OAuth app — required for copilot_internal/v2/token to succeed. */
export const GITHUB_COPILOT_OAUTH_CLIENT_ID = "Iv1.b507a08c87ecfe98";
export const GITHUB_DEVICE_VERIFY_ORIGIN = "https://github.com";
export const GITHUB_DEVICE_VERIFY_PATH = "/login/device";

const OAUTH_SCOPE = "read:user";
const DEFAULT_POLL_INTERVAL_MS = 5000;
const DEFAULT_DEVICE_FLOW_TTL_MS = 15 * 60 * 1000;
const OAUTH_EXPIRY_SKEW_MS = 2 * 60 * 1000;
const MIN_POLL_MS = 1000;
/** OAuth error codes that make a refresh terminally dead (safe to surface verbatim). */
const TERMINAL_OAUTH_ERROR_CODES = new Set(["invalid_grant", "access_denied", "expired_token"]);
const IDENTITY_RETRY_DELAY_MS = 500;
/** For the GitHub grant, and again for all requests after it. A refresh holds a lock meanwhile. */
const REFRESH_TIMEOUT_MS = 30_000;

/** Honest OpenCodex client fingerprint; VS Code-shaped values only if API requires them later. */
export const GITHUB_COPILOT_EDITOR_HEADERS: Readonly<Record<string, string>> = {
  "Editor-Version": "opencodex/0.1.0",
  "Editor-Plugin-Version": "opencodex/0.1.0",
  "Copilot-Integration-Id": "vscode-chat",
  "User-Agent": "opencodex",
  Accept: "application/json",
};

interface DeviceAuthorizationResponse {
  user_code?: string;
  device_code?: string;
  verification_uri?: string;
  verification_uri_complete?: string;
  expires_in?: number;
  interval?: number;
  error?: string;
  error_description?: string;
}

interface GithubTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  refresh_token_expires_in?: number;
  error?: string;
  error_description?: string;
  interval?: number;
}

interface CopilotTokenResponse {
  token?: string;
  expires_at?: number;
  refresh_in?: number;
  endpoints?: { api?: string };
}

interface GithubUserResponse {
  login?: string;
  id?: number;
  email?: string;
}

function isTimeout(signal: AbortSignal | undefined): boolean {
  return (signal?.reason as { name?: unknown } | undefined)?.name === "TimeoutError";
}

/** A refresh deadline keeps its own error. Any other abort is a login that the user cancelled. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(isTimeout(signal) ? signal!.reason : new Error("Login cancelled"));
    if (signal?.aborted) return abort();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      abort();
    }, { once: true });
  });
}

/** An unreadable body reads as empty, unless the request was aborted while it arrived. */
async function readJsonOrEmpty<T extends object>(response: Response, signal: AbortSignal | undefined): Promise<Partial<T>> {
  try {
    return (await response.json()) as T;
  } catch {
    if (signal?.aborted) throw signal.reason;
    return {};
  }
}

/** Status-only errors — never echo response bodies (may contain tokens). */
export function githubCopilotHttpError(action: string, status: number): Error {
  return new Error(`GitHub Copilot ${action} failed (${status})`);
}

export function buildGithubDeviceVerifyUrl(
  userCode: string,
  host: string = GITHUB_COPILOT_DEFAULT_HOST,
): string {
  const code = userCode.trim();
  if (!code || !/^[A-Z0-9-]+$/i.test(code)) {
    throw new Error("GitHub Copilot device flow returned an invalid user code");
  }
  return `${githubCopilotEndpoints(host).signInOrigin}${GITHUB_DEVICE_VERIFY_PATH}?user_code=${encodeURIComponent(code)}`;
}

/**
 * Allowlist for browser-open URLs. Prefer {@link buildGithubDeviceVerifyUrl}; this rejects
 * phishing redirects if a caller still passes a server-supplied verification URI.
 */
export function isAllowedGithubDeviceVerifyUrl(
  url: string,
  host: string = GITHUB_COPILOT_DEFAULT_HOST,
): boolean {
  try {
    const normalizedHost = normalizeGithubCopilotHost(host);
    if (!normalizedHost) return false;
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.hostname.toLowerCase() !== normalizedHost) return false;
    if (parsed.port && parsed.port !== "443") return false;
    const path = parsed.pathname.replace(/\/+$/, "") || "/";
    return path === GITHUB_DEVICE_VERIFY_PATH;
  } catch {
    return false;
  }
}

async function requestDeviceAuthorization(host: string, signal?: AbortSignal): Promise<{
  userCode: string;
  deviceCode: string;
  verifyUrl: string;
  expiresInMs: number;
  intervalMs: number;
}> {
  const endpoints = githubCopilotEndpoints(host);
  const response = await fetch(endpoints.deviceCodeUrl, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "opencodex",
    },
    body: new URLSearchParams({
      client_id: GITHUB_COPILOT_OAUTH_CLIENT_ID,
      scope: OAUTH_SCOPE,
    }),
    signal,
  });
  if (!response.ok) throw githubCopilotHttpError("device authorization", response.status);
  const payload = (await response.json()) as DeviceAuthorizationResponse;
  if (!payload.user_code || !payload.device_code) {
    throw new Error("GitHub Copilot device authorization response missing required fields");
  }
  // Construct verify URL ourselves — never trust verification_uri_complete for openUrl.
  const verifyUrl = buildGithubDeviceVerifyUrl(payload.user_code, host);
  return {
    userCode: payload.user_code,
    deviceCode: payload.device_code,
    verifyUrl,
    expiresInMs: typeof payload.expires_in === "number" ? payload.expires_in * 1000 : DEFAULT_DEVICE_FLOW_TTL_MS,
    intervalMs: typeof payload.interval === "number" && payload.interval > 0
      ? payload.interval * 1000
      : DEFAULT_POLL_INTERVAL_MS,
  };
}

async function pollGithubDeviceToken(
  host: string,
  deviceCode: string,
  intervalMs: number,
  expiresInMs: number,
  signal?: AbortSignal,
): Promise<{ access: string; refresh?: string }> {
  const endpoints = githubCopilotEndpoints(host);
  const deadline = Date.now() + expiresInMs;
  let waitMs = Math.max(MIN_POLL_MS, intervalMs);
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("Login cancelled");
    // RFC 8628: wait the interval BEFORE every poll — an immediate first request is a
    // cadence violation GitHub may answer with slow_down.
    await sleep(waitMs, signal);
    if (Date.now() >= deadline) break;
    const response = await fetch(endpoints.accessTokenUrl, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "opencodex",
      },
      body: new URLSearchParams({
        client_id: GITHUB_COPILOT_OAUTH_CLIENT_ID,
        device_code: deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }),
      // Bound each poll by the remaining lifetime so a hung fetch cannot outlive the flow.
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(Math.max(MIN_POLL_MS, deadline - Date.now()))])
        : AbortSignal.timeout(Math.max(MIN_POLL_MS, deadline - Date.now())),
    });
    const payload = (await response.json().catch(() => ({}))) as GithubTokenResponse;
    if (response.ok && payload.access_token) {
      // Classic OAuth apps issue a non-expiring `gho_` access token with NO refresh token;
      // expiring-token apps add `ghr_`. Both are valid device-flow successes.
      return {
        access: payload.access_token,
        ...(payload.refresh_token ? { refresh: payload.refresh_token } : {}),
      };
    }
    const error = payload.error;
    if (error === "authorization_pending") {
      continue;
    }
    if (error === "slow_down") {
      // RFC 8628 §3.5: slow_down means increase the interval by 5 seconds; the
      // server-provided `interval` wins when it demands even more.
      const retryAfter = typeof payload.interval === "number" && payload.interval > 0
        ? payload.interval * 1000
        : 0;
      waitMs = Math.max(waitMs + 5000, retryAfter);
      continue;
    }
    if (error === "expired_token") throw new Error("GitHub Copilot device authorization expired");
    if (error === "access_denied") throw new Error("GitHub Copilot device authorization denied");
    if (error === "unsupported_grant_type" || error === "incorrect_device_code") {
      throw new Error(`GitHub Copilot device flow failed (${error})`);
    }
    if (!response.ok) throw githubCopilotHttpError("device token poll", response.status);
    throw new Error(`GitHub Copilot device flow failed (${error ?? "unknown"})`);
  }
  throw new Error("GitHub Copilot device flow timed out");
}

async function refreshGithubAccessToken(
  host: string,
  refreshToken: string,
  signal?: AbortSignal,
  onRotated?: ReportRotatedToken,
): Promise<{ access: string; refresh: string }> {
  const endpoints = githubCopilotEndpoints(host);
  const response = await sendTokenRequest(endpoints.accessTokenUrl, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "opencodex",
    },
    body: new URLSearchParams({
      client_id: GITHUB_COPILOT_OAUTH_CLIENT_ID,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }),
    signal,
  });
  const payload = await readJsonOrEmpty<GithubTokenResponse>(response, signal);
  if (!response.ok) {
    // Extract ONLY the allowlisted OAuth error code — never the body or error_description,
    // which can echo credential material. The code lets the shared terminal-refresh
    // detector mark the account needsReauth instead of retrying a revoked grant forever.
    const code = payload.error && TERMINAL_OAUTH_ERROR_CODES.has(payload.error) ? payload.error : undefined;
    throw new OAuthTokenEndpointError(response.status, code,
      code
        ? `GitHub Copilot token refresh failed: ${code} (HTTP ${response.status})`
        : `GitHub Copilot token refresh failed (${response.status})`,
    );
  }
  // GitHub has already retired the old token. Save the new one before anything below can fail.
  await reportRotatedToken(payload.refresh_token, refreshToken, onRotated);
  if (!payload.access_token) throw new Error("GitHub Copilot token refresh missing access token");
  return {
    access: payload.access_token,
    refresh: payload.refresh_token || refreshToken,
  };
}

async function exchangeCopilotToken(host: string, githubAccessToken: string, signal?: AbortSignal): Promise<{
  access: string;
  expires: number;
  apiBaseUrl: string;
}> {
  const endpoints = githubCopilotEndpoints(host);
  const response = await fetch(endpoints.copilotTokenUrl, {
    method: "GET",
    headers: {
      ...GITHUB_COPILOT_EDITOR_HEADERS,
      Authorization: `token ${githubAccessToken}`,
    },
    signal,
  });
  if (!response.ok) throw githubCopilotHttpError("token exchange", response.status);
  const payload = await readJsonOrEmpty<CopilotTokenResponse>(response, signal);
  if (!payload.token || typeof payload.token !== "string") {
    throw new Error("GitHub Copilot token exchange missing token");
  }
  let expires: number;
  if (typeof payload.expires_at === "number" && Number.isFinite(payload.expires_at)) {
    // expires_at is unix seconds from GitHub.
    expires = payload.expires_at * 1000 - OAUTH_EXPIRY_SKEW_MS;
  } else if (typeof payload.refresh_in === "number" && payload.refresh_in > 0) {
    expires = Date.now() + payload.refresh_in * 1000 - OAUTH_EXPIRY_SKEW_MS;
  } else {
    expires = Date.now() + 25 * 60 * 1000 - OAUTH_EXPIRY_SKEW_MS;
  }
  return {
    access: payload.token,
    expires,
    apiBaseUrl: resolveCopilotApiBaseUrl(payload.endpoints?.api, host),
  };
}

async function fetchGithubIdentityOnce(host: string, githubAccessToken: string, signal?: AbortSignal): Promise<{
  email?: string;
  accountId?: string;
}> {
  const endpoints = githubCopilotEndpoints(host);
  const response = await fetch(endpoints.userUrl, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${githubAccessToken}`,
      "User-Agent": "opencodex",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    signal,
  });
  if (!response.ok) throw githubCopilotHttpError("identity lookup", response.status);
  const user = (await response.json()) as GithubUserResponse;
  // Prefer numeric id for multiauth stability. Only persist email when GitHub returns one —
  // do not fabricate noreply addresses (privacy-scan + PII hygiene).
  const rawAccountId = typeof user.id === "number"
    ? String(user.id)
    : (typeof user.login === "string" && user.login ? user.login : undefined);
  // Scope enterprise accounts by their tenant so the same numeric id on github.com or
  // another tenant cannot merge into one stored account slot.
  const accountId = rawAccountId && host !== GITHUB_COPILOT_DEFAULT_HOST
    ? `${host}:${rawAccountId}`
    : rawAccountId;
  const email = typeof user.email === "string" && user.email.includes("@") ? user.email : undefined;
  return {
    ...(email ? { email } : {}),
    ...(accountId ? { accountId } : {}),
  };
}

/**
 * Identity is REQUIRED for multi-account safety: an identity-less credential would
 * replace the active slot in the auth store and clobber another GitHub account. One
 * retry covers transient /user failures; a persistent failure fails the login rather
 * than persisting an anonymous credential.
 */
async function fetchGithubIdentity(host: string, githubAccessToken: string, signal?: AbortSignal): Promise<{
  email?: string;
  accountId?: string;
}> {
  try {
    const identity = await fetchGithubIdentityOnce(host, githubAccessToken, signal);
    if (identity.accountId) return identity;
  } catch {
    // A refresh deadline covers both attempts.
    if (isTimeout(signal)) throw signal!.reason;
  }
  await sleep(IDENTITY_RETRY_DELAY_MS, signal);
  const identity = await fetchGithubIdentityOnce(host, githubAccessToken, signal);
  if (!identity.accountId) {
    throw new Error("Could not verify GitHub account identity — retry the login");
  }
  return identity;
}

/**
 * The credential `refresh` field carries the DURABLE GitHub grant:
 * - `ghr_…` refresh token (expiring-token apps) → renewed via the refresh grant;
 * - `gho_…` access token (classic apps, no refresh token) → re-exchanged directly.
 * The `access` field always holds the short-lived Copilot API token.
 */
async function credentialsFromGithubAccess(
  host: string,
  githubAccess: string,
  durableGrant: string,
  signal?: AbortSignal,
): Promise<OAuthCredentials> {
  const [copilot, identity] = await Promise.all([
    exchangeCopilotToken(host, githubAccess, signal),
    fetchGithubIdentity(host, githubAccess, signal),
  ]);
  return {
    access: copilot.access,
    refresh: durableGrant,
    expires: copilot.expires,
    apiBaseUrl: copilot.apiBaseUrl,
    githubCopilotHost: host,
    source: "oauth",
    ...(identity.email ? { email: identity.email } : {}),
    ...(identity.accountId ? { accountId: identity.accountId } : {}),
  };
}

export async function loginGithubCopilot(
  ctrl: OAuthController,
  providerConfig?: { githubCopilotHost?: string },
): Promise<OAuthCredentials> {
  const rawHost = providerConfig?.githubCopilotHost;
  const host = rawHost === undefined ? GITHUB_COPILOT_DEFAULT_HOST : normalizeGithubCopilotHost(rawHost);
  if (!host) throw new Error("GitHub Copilot host configuration is invalid");
  const device = await requestDeviceAuthorization(host, ctrl.signal);
  if (!isAllowedGithubDeviceVerifyUrl(device.verifyUrl, host)) {
    throw new Error("GitHub Copilot refused to open a non-allowlisted verification URL");
  }
  ctrl.onAuth?.({
    url: device.verifyUrl,
    instructions: `Enter code: ${device.userCode}`,
    deviceCode: device.userCode,
  });
  ctrl.onProgress?.("Waiting for GitHub device authorization…");
  const github = await pollGithubDeviceToken(
    host,
    device.deviceCode,
    device.intervalMs,
    device.expiresInMs,
    ctrl.signal,
  );
  ctrl.onProgress?.("Exchanging GitHub token for Copilot access…");
  // Access-only responses (classic gho_ tokens) store the access token itself as the
  // durable grant; expiring-token apps store the ghr_ refresh token.
  return credentialsFromGithubAccess(host, github.access, github.refresh ?? github.access, ctrl.signal);
}

function refreshDeadline(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(REFRESH_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/**
 * Refresh = renew the durable GitHub grant, then Copilot re-exchange.
 * `refreshToken` is credentials.refresh: a `ghr_` token runs the GitHub refresh grant;
 * anything else (a durable `gho_` access token) re-exchanges directly — both shapes
 * recover expiry AND upstream 401s.
 */
export async function refreshGithubCopilotToken(
  refreshToken: string,
  signal?: AbortSignal,
  credential?: { githubCopilotHost?: string; apiBaseUrl?: string },
  _accountId?: string,
  onRotatedRefresh?: ReportRotatedToken,
): Promise<OAuthCredentials> {
  let host: string | undefined;
  if (credential?.githubCopilotHost !== undefined) {
    host = normalizeGithubCopilotHost(credential.githubCopilotHost);
    if (!host) throw new Error("GitHub Copilot stored host is invalid");
  } else {
    host = githubCopilotHostFromApiBase(credential?.apiBaseUrl);
  }
  const resolvedHost = host ?? GITHUB_COPILOT_DEFAULT_HOST;
  if (refreshToken.startsWith("ghr_")) {
    const github = await refreshGithubAccessToken(resolvedHost, refreshToken, refreshDeadline(signal), onRotatedRefresh);
    return credentialsFromGithubAccess(resolvedHost, github.access, github.refresh, refreshDeadline(signal));
  }
  return credentialsFromGithubAccess(resolvedHost, refreshToken, refreshToken, refreshDeadline(signal));
}
