/**
 * `xAI Grok (Legacy OAuth)` (`grok-legacy-oauth`) — standalone legacy subscriber provider module.
 *
 * Completely separated from:
 * - `grok-acp` (Grok Build ACP, multi-profile local CLI)
 * - `cursor`   (Grok Build Cursor OAuth, existing Connect/protobuf transport)
 * - `xai`      (xAI Grok API Key, existing public API-key transport)
 *
 * Implements:
 * 1. `https://auth.x.ai` OpenID discovery + RFC 8628 Device Authorization Grant acquisition & refresh
 *    with strict host pinning, `redirect: "error"` refusal (never leaking `device_code` or target URLs),
 *    bounded poll interval/TTL clamping, `slow_down` + `Retry-After` throttling, and clean error kinds.
 * 2. 0-turn `https://cli-chat-proxy.grok.com/v1/billing?format=credits` quota probe with Legacy Privacy
 *    Mode 403 (`[WKE=privacy-mode:legacy]`) terminal detection and clean `needs_login` / `not_eligible`
 *    classification.
 */
import { CredentialNotSentError, provenNotSent, reportRotatedToken, type ReportRotatedToken } from "../oauth/credential-protocol/exchange";
import { abortError, sleepWithAbort } from "../lib/upstream-retry";
import { XAI_OAUTH_CLIENT_ID, XAI_OAUTH_SCOPE } from "../oauth/xai";
import type { OAuthController, OAuthCredentials } from "../oauth/types";
import type { ProviderQuota, QuotaFailureCode } from "./quota-types";
import { readXaiLegacyPrivacyError, XAI_LEGACY_PRIVACY_MESSAGE } from "./xai-privacy-mode";
import { XAI_GROK_CLIENT_VERSION, XAI_GROK_COMPATIBILITY } from "./xai-transport";

export const GROK_LEGACY_OAUTH_PROVIDER_ID = "grok-legacy-oauth" as const;
export const GROK_LEGACY_OAUTH_DISPLAY_NAME = "xAI Grok (Legacy OAuth)" as const;
export const GROK_LEGACY_OAUTH_ACCOUNT_TYPE = "xai-legacy-oauth" as const;

export const GROK_LEGACY_OAUTH_ISSUER = "https://auth.x.ai";
export const GROK_LEGACY_OAUTH_DISCOVERY_URL = `${GROK_LEGACY_OAUTH_ISSUER}/.well-known/openid-configuration`;
export const GROK_LEGACY_OAUTH_CLIENT_ID = XAI_OAUTH_CLIENT_ID;
export const GROK_LEGACY_OAUTH_SCOPE = XAI_OAUTH_SCOPE;

export const GROK_LEGACY_BILLING_URL = "https://cli-chat-proxy.grok.com/v1/billing";
export const GROK_LEGACY_BILLING_CREDITS_URL = `${GROK_LEGACY_BILLING_URL}?format=credits`;

const TRUSTED_AUTH_HOSTS = new Set(["auth.x.ai", "accounts.x.ai"]);
const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
const REFRESH_SKEW_MS = 2 * 60 * 1000;
const TOKEN_REQUEST_TIMEOUT_MS = 30_000;
const QUOTA_REQUEST_TIMEOUT_MS = 8_000;
const MAX_OAUTH_BODY_BYTES = 256 * 1024;
const MAX_QUOTA_BODY_BYTES = 512 * 1024;
const RETRY_AFTER_MAX_DELAY_MS = 60_000;
const JITTER_DELAY_CAP_MS = 2_000;
const DEVICE_DEFAULT_TTL_S = 900;
const DEVICE_DEFAULT_INTERVAL_S = 5;
const DEVICE_MIN_INTERVAL_MS = 1_000;
const DEVICE_MAX_TTL_S = 30 * 60;

const SAFE_OAUTH_ERROR_CODES = new Set([
  "authorization_pending",
  "slow_down",
  "access_denied",
  "expired_token",
  "invalid_grant",
  "refresh_token_reused",
  "revoked_token",
  "invalid_client",
  "invalid_request",
  "invalid_scope",
  "server_error",
  "temporarily_unavailable",
]);

const TERMINAL_REFRESH_OAUTH_ERRORS = new Set([
  "invalid_grant",
  "refresh_token_reused",
  "revoked_token",
]);

export type GrokLegacyOAuthErrorReason =
  | "redirect_refused"
  | "needs_login"
  | "access_denied"
  | "expired_token"
  | "provider_unreachable"
  | "invalid_response";

export class GrokLegacyOAuthError extends Error {
  constructor(
    public readonly reason: GrokLegacyOAuthErrorReason,
    message: string,
    public readonly status?: number,
    public readonly oauthError?: string,
    public readonly retryAfterMs?: number,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "GrokLegacyOAuthError";
  }
}

/**
 * Deterministic, non-retriable redirect refusal. Carries a fixed message and no `cause` so
 * runtime `TypeError` text embedding target URLs or bearer-equivalent `device_code` never leaks.
 */
export class GrokLegacyOAuthRedirectError extends GrokLegacyOAuthError {
  constructor() {
    super("redirect_refused", "xAI Grok (Legacy OAuth) refused an unexpected HTTP redirect");
    this.name = "GrokLegacyOAuthRedirectError";
  }
}

function isRedirectRefusal(error: unknown): boolean {
  if (!(error instanceof TypeError)) return false;
  if ((error as { code?: unknown }).code === "UnexpectedRedirect") return true;
  const cause = (error as { cause?: unknown }).cause;
  return cause instanceof Error && cause.message === "unexpected redirect";
}

function requestSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

/** Enforce HTTPS + exact `auth.x.ai` / `accounts.x.ai` with no userinfo or custom port. */
export function validateGrokLegacyAuthUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new GrokLegacyOAuthError("invalid_response", "xAI OAuth discovery returned an unparseable endpoint URL");
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== "https:"
    || parsed.username !== ""
    || parsed.password !== ""
    || parsed.port !== ""
    || !TRUSTED_AUTH_HOSTS.has(host)
  ) {
    throw new GrokLegacyOAuthError(
      "invalid_response",
      `xAI OAuth discovery returned an untrusted endpoint host (${host || "none"})`,
    );
  }
  return parsed.toString();
}

export interface GrokLegacyOAuthEndpoints {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  deviceAuthorizationEndpoint: string;
}

export interface GrokLegacyFetchDeps {
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
  clientId?: string;
  scope?: string;
}

export async function discoverGrokLegacyOAuthEndpoints(
  deps: Pick<GrokLegacyFetchDeps, "fetch" | "signal"> = {},
): Promise<GrokLegacyOAuthEndpoints> {
  const fetchFn = deps.fetch ?? globalThis.fetch;
  let response: Response;
  try {
    response = await fetchFn(GROK_LEGACY_OAUTH_DISCOVERY_URL, {
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: requestSignal(deps.signal, TOKEN_REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (deps.signal?.aborted) throw error;
    if (isRedirectRefusal(error)) throw new GrokLegacyOAuthRedirectError();
    throw new GrokLegacyOAuthError(
      "provider_unreachable",
      "xAI OAuth discovery failed: network error",
      undefined,
      undefined,
      undefined,
      { cause: error },
    );
  }
  if (!response.ok) {
    const reason: GrokLegacyOAuthErrorReason = response.status === 429 || response.status >= 500
      ? "provider_unreachable"
      : "invalid_response";
    throw new GrokLegacyOAuthError(reason, `xAI OAuth discovery failed with HTTP ${response.status}`, response.status);
  }
  const rawPayload = await readBoundedOAuthJson(response, deps.signal);
  const payload = asRecord(rawPayload) as {
    authorization_endpoint?: unknown;
    token_endpoint?: unknown;
    device_authorization_endpoint?: unknown;
  } | undefined;
  if (
    !payload
    || typeof payload.authorization_endpoint !== "string"
    || typeof payload.token_endpoint !== "string"
    || typeof payload.device_authorization_endpoint !== "string"
  ) {
    throw new GrokLegacyOAuthError(
      "invalid_response",
      "xAI OAuth discovery response is missing required RFC 8628 endpoints",
    );
  }
  return {
    issuer: GROK_LEGACY_OAUTH_ISSUER,
    authorizationEndpoint: validateGrokLegacyAuthUrl(payload.authorization_endpoint),
    tokenEndpoint: validateGrokLegacyAuthUrl(payload.token_endpoint),
    deviceAuthorizationEndpoint: validateGrokLegacyAuthUrl(payload.device_authorization_endpoint),
  };
}

function parseRetryAfterMs(retryAfter: string | null, nowMs: number): number | undefined {
  const text = retryAfter?.trim();
  if (!text) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const ms = Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(Number(text) * 1000));
    return ms > 0 ? ms : undefined;
  }
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed)) return undefined;
  const delay = parsed - nowMs;
  return delay > 0 ? delay : undefined;
}

function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

export function extractGrokLegacyUserId(accessToken: string, idToken?: string): { accountId?: string; email?: string } {
  const payload = (idToken ? decodeJwtPayload(idToken) : undefined) ?? decodeJwtPayload(accessToken);
  const sub = typeof payload?.sub === "string" && payload.sub.trim().length > 0 ? payload.sub.trim() : undefined;
  const email = typeof payload?.email === "string" && payload.email.trim().length > 0
    ? payload.email.trim().toLowerCase()
    : undefined;
  return { accountId: sub, email };
}

interface TokenPayload {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  id_token?: unknown;
}

function credentialsFromPayload(payload: TokenPayload, nowMs: number, refreshFallback = ""): OAuthCredentials {
  if (typeof payload.access_token !== "string" || payload.access_token.length === 0) {
    throw new GrokLegacyOAuthError("invalid_response", "xAI token response did not include an access token");
  }
  const refresh = typeof payload.refresh_token === "string" && payload.refresh_token.length > 0
    ? payload.refresh_token
    : refreshFallback;
  if (!refresh) {
    throw new GrokLegacyOAuthError("invalid_response", "xAI token response did not include a refresh token");
  }
  const expiresIn = typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in) && payload.expires_in > 0
    ? payload.expires_in
    : 3600;
  const idToken = typeof payload.id_token === "string" ? payload.id_token : undefined;
  const { accountId, email } = extractGrokLegacyUserId(payload.access_token, idToken);
  return {
    refresh,
    access: payload.access_token,
    expires: nowMs + expiresIn * 1000 - REFRESH_SKEW_MS,
    accountId,
    email,
  };
}

async function readBoundedOAuthJson(response: Response, signal?: AbortSignal): Promise<unknown> {
  let parsed: unknown;
  try {
    parsed = await readBoundedJson(response, MAX_OAUTH_BODY_BYTES);
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new GrokLegacyOAuthError("provider_unreachable", "xAI OAuth response body could not be read");
  }
  if (parsed === undefined) {
    // Fixed message with no cause so malformed upstream payloads (which may contain token fragments) never leak.
    throw new GrokLegacyOAuthError("invalid_response", "xAI OAuth endpoint returned an invalid or oversized JSON response");
  }
  return parsed;
}

async function readOAuthError(response: Response, nowMs: number): Promise<GrokLegacyOAuthError> {
  let oauthError: string | undefined;
  try {
    const body = asRecord(await readBoundedJson(response, MAX_OAUTH_BODY_BYTES));
    if (typeof body?.error === "string" && SAFE_OAUTH_ERROR_CODES.has(body.error)) {
      oauthError = body.error;
    }
  } catch {
    /* non-JSON or unreadable error body */
  }
  const retryAfterMs = response.status === 429 || response.status >= 500 || (response.status === 400 && oauthError === "slow_down")
    ? parseRetryAfterMs(response.headers.get("retry-after"), nowMs)
    : undefined;
  let reason: GrokLegacyOAuthErrorReason = "invalid_response";
  if (response.status === 429 || response.status >= 500) {
    reason = "provider_unreachable";
  } else if (oauthError === "access_denied") {
    reason = "access_denied";
  } else if (oauthError === "expired_token") {
    reason = "expired_token";
  } else if (response.status === 401 || (oauthError && TERMINAL_REFRESH_OAUTH_ERRORS.has(oauthError))) {
    reason = "needs_login";
  }
  // Never copy upstream `error_description` into user-facing error messages: it may echo secrets.
  const suffix = oauthError ? `: ${oauthError}` : "";
  return new GrokLegacyOAuthError(
    reason,
    `xAI token request failed (${response.status})${suffix}`,
    response.status,
    oauthError,
    retryAfterMs !== undefined && Number.isFinite(retryAfterMs) ? retryAfterMs : undefined,
  );
}

function secondsToPositive(value: unknown): number | undefined {
  const num = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(num) && num > 0 ? num : undefined;
}

function clampDeviceGrantTtlMs(raw: unknown): number {
  const seconds = Math.min(secondsToPositive(raw) ?? DEVICE_DEFAULT_TTL_S, DEVICE_MAX_TTL_S);
  return Math.round(seconds * 1000);
}

function clampDeviceIntervalMs(raw: unknown, ttlMs: number): number {
  const seconds = secondsToPositive(raw) ?? DEVICE_DEFAULT_INTERVAL_S;
  return Math.min(ttlMs, Math.max(DEVICE_MIN_INTERVAL_MS, Math.round(seconds * 1000)));
}

export interface GrokLegacyDeviceGrant {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  ttlMs: number;
  intervalMs: number;
  tokenEndpoint: string;
  issuedAtMs: number;
}

/** Step 1 of RFC 8628 Device Flow: request device + user codes from `https://auth.x.ai`. */
export async function startGrokLegacyDeviceAuth(
  deps: Pick<GrokLegacyFetchDeps, "fetch" | "signal" | "now" | "clientId" | "scope"> = {},
): Promise<GrokLegacyDeviceGrant> {
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const now = deps.now ?? Date.now;
  const endpoints = await discoverGrokLegacyOAuthEndpoints({ fetch: fetchFn, signal: deps.signal });

  let response: Response;
  try {
    response = await fetchFn(endpoints.deviceAuthorizationEndpoint, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        client_id: deps.clientId ?? GROK_LEGACY_OAUTH_CLIENT_ID,
        scope: deps.scope ?? GROK_LEGACY_OAUTH_SCOPE,
      }).toString(),
      redirect: "error",
      signal: requestSignal(deps.signal, TOKEN_REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (deps.signal?.aborted) throw error;
    if (isRedirectRefusal(error)) throw new GrokLegacyOAuthRedirectError();
    throw new GrokLegacyOAuthError(
      "provider_unreachable",
      "xAI device authorization failed: network error",
      undefined,
      undefined,
      undefined,
      { cause: error },
    );
  }

  if (!response.ok) throw await readOAuthError(response, now());

  const device = asRecord(await readBoundedOAuthJson(response, deps.signal)) as {
    device_code?: unknown;
    user_code?: unknown;
    verification_uri?: unknown;
    verification_uri_complete?: unknown;
    expires_in?: unknown;
    interval?: unknown;
  } | undefined;
  if (!device) {
    throw new GrokLegacyOAuthError("invalid_response", "xAI device authorization response is incomplete");
  }
  const verificationRaw = typeof device.verification_uri_complete === "string"
    ? device.verification_uri_complete
    : device.verification_uri;
  if (
    typeof device.device_code !== "string" || !device.device_code
    || typeof device.user_code !== "string" || !device.user_code
    || typeof verificationRaw !== "string"
  ) {
    throw new GrokLegacyOAuthError("invalid_response", "xAI device authorization response is incomplete");
  }

  const verificationUri = validateGrokLegacyAuthUrl(verificationRaw);
  const ttlMs = clampDeviceGrantTtlMs(device.expires_in);
  const intervalMs = clampDeviceIntervalMs(device.interval, ttlMs);
  return {
    deviceCode: device.device_code,
    userCode: device.user_code,
    verificationUri,
    ttlMs,
    intervalMs,
    tokenEndpoint: endpoints.tokenEndpoint,
    issuedAtMs: now(),
  };
}

async function sleepAbortable(
  ms: number,
  sleep: (ms: number) => Promise<void>,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (!signal) return sleep(ms);
  if (signal.aborted) throw abortError(signal);
  let onAbort!: () => void;
  try {
    await Promise.race([
      sleep(ms),
      new Promise<never>((_, reject) => {
        onAbort = () => reject(abortError(signal));
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** Step 2 of RFC 8628 Device Flow: poll token endpoint until approved, denied, or expired. */
export async function pollGrokLegacyDeviceToken(
  grant: GrokLegacyDeviceGrant,
  deps: Pick<GrokLegacyFetchDeps, "fetch" | "signal" | "sleep" | "now" | "clientId"> = {},
): Promise<OAuthCredentials> {
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const now = deps.now ?? Date.now;
  const signal = deps.signal;
  const sleep = deps.sleep ?? ((ms: number) => sleepWithAbort(ms, signal));
  const tokenEndpoint = validateGrokLegacyAuthUrl(grant.tokenEndpoint);

  const deadline = grant.issuedAtMs + grant.ttlMs;
  let waitMs = Math.min(grant.ttlMs, Math.max(DEVICE_MIN_INTERVAL_MS, grant.intervalMs));
  let nextWaitMs = waitMs;
  let lastFailure: unknown;

  for (let remaining = deadline - now(); remaining > 0; remaining = deadline - now()) {
    await sleepAbortable(Math.min(nextWaitMs, remaining), sleep, signal);
    nextWaitMs = waitMs;
    const left = deadline - now();
    if (left <= 0) break;

    const pollSignal = requestSignal(signal, Math.min(TOKEN_REQUEST_TIMEOUT_MS, left));
    let response: Response;
    try {
      response = await fetchFn(tokenEndpoint, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          grant_type: DEVICE_GRANT_TYPE,
          client_id: deps.clientId ?? GROK_LEGACY_OAUTH_CLIENT_ID,
          device_code: grant.deviceCode,
        }).toString(),
        redirect: "error",
        signal: pollSignal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      if (isRedirectRefusal(error)) throw new GrokLegacyOAuthRedirectError();
      const name = (error as { name?: string } | undefined)?.name;
      if (name === "TimeoutError" || name === "AbortError") {
        lastFailure = new GrokLegacyOAuthError("provider_unreachable", "xAI device token poll timed out");
        // RFC 8628 §3.5: back off after connection timeouts instead of spinning at the base interval.
        waitMs = Math.min(grant.ttlMs, waitMs + 5_000);
        nextWaitMs = waitMs;
        continue;
      }
      lastFailure = new GrokLegacyOAuthError(
        "provider_unreachable",
        "xAI device token poll failed: network error",
        undefined,
        undefined,
        undefined,
        { cause: error },
      );
      waitMs = Math.min(grant.ttlMs, waitMs + 5_000);
      nextWaitMs = waitMs;
      continue;
    }

    if (response.ok) {
      const payload = asRecord(await readBoundedOAuthJson(response, signal)) as TokenPayload | undefined;
      if (!payload) {
        throw new GrokLegacyOAuthError("invalid_response", "xAI OAuth endpoint returned an invalid token payload");
      }
      return credentialsFromPayload(payload, now());
    }

    const err = await readOAuthError(response, now());
    if (err.oauthError === "slow_down") {
      // HTTP 400 slow_down expiry stays `expired_token`; 429/5xx preserves `provider_unreachable`.
      lastFailure = err.status === 400 ? undefined : err;
      waitMs = Math.min(grant.ttlMs, waitMs + 5_000);
      nextWaitMs = Math.min(grant.ttlMs, Math.max(waitMs, err.retryAfterMs ?? 0));
      continue;
    }
    if (err.oauthError === "authorization_pending" || err.status === 429 || (err.status !== undefined && err.status >= 500)) {
      lastFailure = err.oauthError === "authorization_pending" && err.status === 400 ? undefined : err;
      if (err.retryAfterMs !== undefined) {
        nextWaitMs = Math.min(grant.ttlMs, Math.max(waitMs, err.retryAfterMs));
      }
      continue;
    }
    throw err;
  }

  if (lastFailure) throw lastFailure;
  throw new GrokLegacyOAuthError("expired_token", "xAI device authorization expired", undefined, "expired_token");
}

/** Full RFC 8628 Device Flow login wired to OpenCodex's `OAuthController` callbacks. */
export async function acquireGrokLegacyOAuthToken(
  ctrl: OAuthController,
  deps: Pick<GrokLegacyFetchDeps, "fetch" | "sleep" | "now" | "clientId" | "scope"> = {},
): Promise<OAuthCredentials> {
  const grant = await startGrokLegacyDeviceAuth({
    fetch: deps.fetch,
    signal: ctrl.signal,
    now: deps.now,
    clientId: deps.clientId,
    scope: deps.scope,
  });
  ctrl.onAuth?.({
    url: grant.verificationUri,
    instructions: `Open this URL in any browser and confirm code ${grant.userCode} for xAI Grok (Legacy OAuth).`,
    deviceCode: grant.userCode,
  });
  return pollGrokLegacyDeviceToken(grant, {
    fetch: deps.fetch,
    signal: ctrl.signal,
    sleep: deps.sleep,
    now: deps.now,
    clientId: deps.clientId,
  });
}

function jitterDelay(attempt: number, random: () => number): number {
  const base = attempt === 1 ? 100 : 250;
  return Math.min(JITTER_DELAY_CAP_MS, Math.round(base * (0.75 + random() * 0.5)));
}

/**
 * Refresh a legacy xAI OAuth token against `https://auth.x.ai` with strict `redirect: "error"`,
 * terminal `needs_login` classification, and fallback refresh-token retention when the issuer omits
 * a rotated refresh token.
 *
 * Only HTTP 429 is retried, a bounded number of times: it refuses the request before any rotation.
 * After a lost connection, an unreadable response or a 5xx, xAI may already have rotated the token,
 * and sending the old one again can revoke the grant. The refresh ends and a later one may try again.
 */
export async function refreshGrokLegacyOAuthToken(
  refreshToken: string,
  deps: GrokLegacyFetchDeps & { maxAttempts?: number; onRotated?: ReportRotatedToken } = {},
): Promise<OAuthCredentials> {
  if (!refreshToken.trim()) {
    throw new GrokLegacyOAuthError("needs_login", "xAI Grok (Legacy OAuth) credentials have no refresh token");
  }
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const sleep = deps.sleep ?? ((ms: number) => sleepWithAbort(ms, deps.signal));
  const maxAttempts = deps.maxAttempts ?? 3;

  const endpoints = await discoverGrokLegacyOAuthEndpoints({ fetch: fetchFn, signal: deps.signal }).catch((cause: unknown) => {
    // Nothing carried the refresh token yet.
    throw cause instanceof Error ? Object.assign(cause, { requestNotSent: true }) : cause;
  });

  for (let attempt = 1; ; attempt++) {
    let response: Response;
    try {
      response = await fetchFn(endpoints.tokenEndpoint, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: deps.clientId ?? GROK_LEGACY_OAUTH_CLIENT_ID,
          refresh_token: refreshToken,
        }).toString(),
        redirect: "error",
        signal: requestSignal(deps.signal, TOKEN_REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      if (deps.signal?.aborted) throw error;
      if (isRedirectRefusal(error)) throw new GrokLegacyOAuthRedirectError();
      const name = (error as { name?: string } | undefined)?.name;
      if (name === "AbortError" || name === "TimeoutError") throw error;
      if (provenNotSent(error, endpoints.tokenEndpoint)) throw new CredentialNotSentError("xAI token endpoint could not be reached", { cause: error });
      throw new GrokLegacyOAuthError(
        "provider_unreachable",
        "xAI token refresh failed: network error",
        undefined,
        undefined,
        undefined,
        { cause: error },
      );
    }

    if (response.ok) {
      const payload = asRecord(await readBoundedOAuthJson(response, deps.signal)) as TokenPayload | undefined;
      if (!payload) {
        throw new GrokLegacyOAuthError("invalid_response", "xAI OAuth endpoint returned an invalid token payload");
      }
      await reportRotatedToken(payload.refresh_token, refreshToken, deps.onRotated);
      return credentialsFromPayload(payload, now(), refreshToken);
    }

    const err = await readOAuthError(response, now());
    if (response.status !== 429 || attempt >= maxAttempts || deps.signal?.aborted) throw err;
    const waitMs = err.retryAfterMs !== undefined
      ? (err.retryAfterMs <= RETRY_AFTER_MAX_DELAY_MS ? err.retryAfterMs : undefined)
      : jitterDelay(attempt, random);
    if (waitMs === undefined) throw err;
    // The time limit of the refresh can end this wait. Nothing was sent after the refusal, so the refusal is the outcome.
    try { await sleepAbortable(waitMs, sleep, deps.signal); } catch { throw err; }
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function normalizePercent(value: unknown): number | undefined {
  const num = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isFinite(num)) return undefined;
  return Math.max(0, Math.min(100, num));
}

function normalizeResetAt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value.trim());
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

function parseCentsValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const num = Number(value);
    if (Number.isFinite(num) && num >= 0) return num;
  }
  const obj = asRecord(value);
  if (obj && obj.val !== undefined) return parseCentsValue(obj.val);
  return undefined;
}

async function readBoundedJson(response: Response, maxBytes = MAX_QUOTA_BODY_BYTES): Promise<unknown | undefined> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Parse `cli-chat-proxy.grok.com/v1/billing?format=credits` weekly credits envelope.
 * Omitted `creditUsagePercent` is treated as `0` (proto3 default).
 */
export function parseGrokLegacyCreditsBody(value: unknown): { percent: number; resetAt?: number } | null {
  const body = asRecord(value);
  const config = asRecord(body?.config);
  if (!config) return null;
  const period = asRecord(config.currentPeriod);
  if (!period || period.type !== "USAGE_PERIOD_TYPE_WEEKLY") return null;
  const percent = config.creditUsagePercent === undefined
    ? 0
    : normalizePercent(config.creditUsagePercent);
  if (percent === undefined) return null;
  const resetAt = normalizeResetAt(period.end);
  return {
    percent,
    ...(resetAt !== undefined ? { resetAt } : {}),
  };
}

export type GrokLegacyQuotaStatus = "ok" | "needs_login" | "not_eligible" | "error";

export interface GrokLegacyQuotaProbeResult {
  provider: typeof GROK_LEGACY_OAUTH_PROVIDER_ID;
  status: GrokLegacyQuotaStatus;
  source?: "billing_credits" | "billing_monthly";
  quota?: ProviderQuota;
  failureCode?: QuotaFailureCode;
  /** True when the account has an authoritative terminal refusal (e.g., Legacy Privacy Mode 403). */
  terminal?: boolean;
  detail?: string;
  checkedAtMs: number;
}

export interface GrokLegacyQuotaProbeInput {
  accessToken: string;
  upstreamAccountId?: string;
  /** Allow fallback to monthly `/v1/billing` when weekly credits are absent (default: true). */
  allowMonthlyFallback?: boolean;
}

/**
 * 0-turn billing/credits quota probe for `xAI Grok (Legacy OAuth)` against
 * `https://cli-chat-proxy.grok.com/v1/billing?format=credits`.
 *
 * Never consumes a model turn, uses `redirect: "error"`, enforces a 512 KiB body cap and 8s
 * timeout, treats HTTP 403 `[WKE=privacy-mode:legacy]` as terminal `not_eligible` (stopping
 * before any monthly fallback), and classifies 401 as `needs_login`.
 */
export async function probeGrokLegacyCreditsQuota(
  input: GrokLegacyQuotaProbeInput,
  deps: Pick<GrokLegacyFetchDeps, "fetch" | "signal" | "now"> = {},
): Promise<GrokLegacyQuotaProbeResult> {
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const now = deps.now ?? Date.now;
  const checkedAtMs = now();

  const accessToken = input.accessToken.trim();
  if (!accessToken) {
    return {
      provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
      status: "needs_login",
      failureCode: "account_unavailable",
      detail: "xAI Grok (Legacy OAuth) requires sign-in.",
      checkedAtMs,
    };
  }

  const userId = input.upstreamAccountId?.trim() || extractGrokLegacyUserId(accessToken).accountId;

  if (userId) {
    let response: Response;
    try {
      response = await fetchFn(GROK_LEGACY_BILLING_CREDITS_URL, {
        method: "GET",
        redirect: "error",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${accessToken}`,
          [XAI_GROK_COMPATIBILITY.headers.tokenAuth]: "xai-grok-cli",
          [XAI_GROK_COMPATIBILITY.headers.authenticateResponse]: "authenticate-response",
          "x-userid": userId,
          [XAI_GROK_COMPATIBILITY.headers.clientVersion]: XAI_GROK_CLIENT_VERSION,
        },
        signal: requestSignal(deps.signal, QUOTA_REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      if (isRedirectRefusal(error)) {
        return {
          provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
          status: "error",
          failureCode: "redirect_blocked",
          detail: "Billing credits probe refused an unexpected HTTP redirect.",
          checkedAtMs: now(),
        };
      }
      const name = (error as { name?: string } | undefined)?.name;
      return {
        provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
        status: "error",
        failureCode: name === "TimeoutError" || name === "AbortError" ? "timeout" : "transport_error",
        detail: "Billing credits probe could not reach cli-chat-proxy.grok.com.",
        checkedAtMs: now(),
      };
    }

    if (!response.ok) {
      let isLegacyPrivacy = false;
      try {
        isLegacyPrivacy = await readXaiLegacyPrivacyError(response);
      } catch (error) {
        const name = (error as { name?: string } | undefined)?.name;
        return {
          provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
          status: "error",
          failureCode: name === "TimeoutError" || name === "AbortError" ? "timeout" : "transport_error",
          detail: "Billing credits error body could not be read.",
          checkedAtMs: now(),
        };
      }
      if (isLegacyPrivacy) {
        return {
          provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
          status: "not_eligible",
          failureCode: "access_denied",
          terminal: true,
          detail: XAI_LEGACY_PRIVACY_MESSAGE,
          checkedAtMs: now(),
        };
      }
      if (response.status === 401) {
        return {
          provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
          status: "needs_login",
          failureCode: "account_unavailable",
          detail: "xAI Grok (Legacy OAuth) session expired; sign in again.",
          checkedAtMs: now(),
        };
      }
      if (response.status === 403) {
        return {
          provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
          status: "not_eligible",
          failureCode: "access_denied",
          terminal: true,
          detail: "This xAI Grok (Legacy OAuth) account is not eligible for Grok billing credits.",
          checkedAtMs: now(),
        };
      }
      if (response.status === 429) {
        return {
          provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
          status: "error",
          failureCode: "rate_limited",
          detail: "Billing credits probe was rate limited.",
          checkedAtMs: now(),
        };
      }
      if (input.allowMonthlyFallback === false) {
        return {
          provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
          status: "error",
          failureCode: "upstream_error",
          detail: `Billing credits probe failed with HTTP ${response.status}.`,
          checkedAtMs: now(),
        };
      }
    } else {
      let body: unknown;
      try {
        body = await readBoundedJson(response);
      } catch (error) {
        const name = (error as { name?: string } | undefined)?.name;
        return {
          provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
          status: "error",
          failureCode: name === "TimeoutError" || name === "AbortError" ? "timeout" : "transport_error",
          detail: "Billing credits response timed out while reading.",
          checkedAtMs: now(),
        };
      }
      const parsed = parseGrokLegacyCreditsBody(body);
      if (parsed) {
        return {
          provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
          status: "ok",
          source: "billing_credits",
          quota: {
            weeklyPercent: parsed.percent,
            ...(parsed.resetAt !== undefined ? { weeklyResetAt: parsed.resetAt } : {}),
            updatedAt: now(),
          },
          checkedAtMs: now(),
        };
      }
    }
  }

  if (input.allowMonthlyFallback === false) {
    return {
      provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
      status: "error",
      failureCode: "response_unusable",
      detail: userId
        ? "Billing credits response did not contain a weekly credits window."
        : "Missing xAI user ID for weekly billing credits probe.",
      checkedAtMs: now(),
    };
  }

  // Monthly dollar-pool fallback for legacy subscriptions when weekly credits are absent.
  let monthlyRes: Response;
  try {
    monthlyRes = await fetchFn(GROK_LEGACY_BILLING_URL, {
      method: "GET",
      redirect: "error",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      signal: requestSignal(deps.signal, QUOTA_REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (isRedirectRefusal(error)) {
      return {
        provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
        status: "error",
        failureCode: "redirect_blocked",
        detail: "Monthly billing probe refused an unexpected HTTP redirect.",
        checkedAtMs: now(),
      };
    }
    const name = (error as { name?: string } | undefined)?.name;
    return {
      provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
      status: "error",
      failureCode: name === "TimeoutError" || name === "AbortError" ? "timeout" : "transport_error",
      detail: "Monthly billing probe could not reach cli-chat-proxy.grok.com.",
      checkedAtMs: now(),
    };
  }

  if (!monthlyRes.ok) {
    let isLegacyPrivacy = false;
    try {
      isLegacyPrivacy = await readXaiLegacyPrivacyError(monthlyRes);
    } catch (error) {
      const name = (error as { name?: string } | undefined)?.name;
      return {
        provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
        status: "error",
        failureCode: name === "TimeoutError" || name === "AbortError" ? "timeout" : "transport_error",
        detail: "Monthly billing error body could not be read.",
        checkedAtMs: now(),
      };
    }
    if (isLegacyPrivacy) {
      return {
        provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
        status: "not_eligible",
        failureCode: "access_denied",
        terminal: true,
        detail: XAI_LEGACY_PRIVACY_MESSAGE,
        checkedAtMs: now(),
      };
    }
    if (monthlyRes.status === 401) {
      return {
        provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
        status: "needs_login",
        failureCode: "account_unavailable",
        detail: "xAI Grok (Legacy OAuth) session expired; sign in again.",
        checkedAtMs: now(),
      };
    }
    if (monthlyRes.status === 403) {
      return {
        provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
        status: "not_eligible",
        failureCode: "access_denied",
        terminal: true,
        detail: "This xAI Grok (Legacy OAuth) account is not eligible for billing access.",
        checkedAtMs: now(),
      };
    }
    return {
      provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
      status: "error",
      failureCode: monthlyRes.status === 429 ? "rate_limited" : "upstream_error",
      detail: `Monthly billing probe failed with HTTP ${monthlyRes.status}.`,
      checkedAtMs: now(),
    };
  }

  let monthlyBodyRaw: unknown;
  try {
    monthlyBodyRaw = await readBoundedJson(monthlyRes);
  } catch (error) {
    const name = (error as { name?: string } | undefined)?.name;
    return {
      provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
      status: "error",
      failureCode: name === "TimeoutError" || name === "AbortError" ? "timeout" : "transport_error",
      detail: "Monthly billing response timed out while reading.",
      checkedAtMs: now(),
    };
  }
  const body = asRecord(monthlyBodyRaw);
  const config = asRecord(body?.config);
  const limitCents = parseCentsValue(config?.monthlyLimit);
  const usedCents = parseCentsValue(config?.used);
  if (limitCents === undefined || usedCents === undefined || limitCents <= 0) {
    return {
      provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
      status: "error",
      failureCode: "response_unusable",
      detail: "Billing response did not contain a readable usage window.",
      checkedAtMs: now(),
    };
  }
  const percent = normalizePercent((usedCents / limitCents) * 100);
  if (percent === undefined) {
    return {
      provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
      status: "error",
      failureCode: "response_unusable",
      detail: "Billing usage percentage was out of range.",
      checkedAtMs: now(),
    };
  }
  const resetAt = normalizeResetAt(config?.billingPeriodEnd);
  return {
    provider: GROK_LEGACY_OAUTH_PROVIDER_ID,
    status: "ok",
    source: "billing_monthly",
    quota: {
      monthlyPercent: percent,
      ...(resetAt !== undefined ? { monthlyResetAt: resetAt } : {}),
      updatedAt: now(),
    },
    checkedAtMs: now(),
  };
}
