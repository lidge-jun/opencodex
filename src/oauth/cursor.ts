/**
 * Cursor OAuth — PKCE poll flow. Standalone: talks directly to cursor.com / api2.cursor.sh,
 * with no dependency on a local Cursor IDE/CLI install or on jawcode. Ported from jawcode
 * packages/ai/src/utils/oauth/cursor.ts and adapted to opencodex's OAuthController (see kimi.ts).
 *
 * Security: the login URL carries only the PKCE challenge (SHA-256 of the verifier); the verifier
 * is sent only to /auth/poll. Tokens and the verifier are never logged — thrown errors and progress
 * messages are status/string only.
 */
import { CredentialNotSentError, OAuthTokenEndpointError, reportRotatedToken, sendTokenRequest, type ReportRotatedToken } from "./credential-protocol/exchange";
import { generatePKCE } from "./pkce";
import type { OAuthController, OAuthCredentials } from "./types";

const CURSOR_LOGIN_URL = "https://cursor.com/loginDeepControl";
const CURSOR_POLL_URL = "https://api2.cursor.sh/auth/poll";
const CURSOR_REFRESH_URL = "https://api2.cursor.sh/auth/exchange_user_api_key";

const POLL_MAX_ATTEMPTS = 150;
const POLL_BASE_DELAY_MS = 1000;
const POLL_MAX_DELAY_MS = 10_000;
const POLL_BACKOFF = 1.2;
const EXPIRY_SKEW_MS = 5 * 60 * 1000;
const FALLBACK_TTL_MS = 60 * 60 * 1000;

const REFRESH_TIMEOUT_MS = 30_000;
const REFRESH_ATTEMPTS = 3;
const REFRESH_RETRY_BASE_MS = 300;

export interface CursorAuthParams {
  verifier: string;
  challenge: string;
  uuid: string;
  loginUrl: string;
}

interface CursorJwtPayload {
  sub?: unknown;
  email?: unknown;
  exp?: unknown;
}

export function decodeCursorJwtPayload(token: string): CursorJwtPayload | undefined {
  const parts = token.split(".");
  const payload = parts[1];
  if (parts.length !== 3 || !payload) return undefined;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf-8")) as CursorJwtPayload;
  } catch {
    return undefined;
  }
}

/** Build OAuthCredentials from Cursor tokens, extracting stable identity from JWT `sub` for multiauth. */
export function credentialsFromCursorTokens(accessToken: string, refreshToken: string): OAuthCredentials {
  const payload = decodeCursorJwtPayload(accessToken) ?? decodeCursorJwtPayload(refreshToken);
  const accountId = cursorJwtIdentity(payload?.sub);
  const email = cursorJwtEmail(payload?.email);
  return {
    access: accessToken,
    refresh: refreshToken,
    expires: getTokenExpiry(accessToken),
    ...(accountId ? { accountId } : {}),
    ...(email ? { email } : {}),
  };
}

/** Coerce JWT `sub` (string or safe integer) into a stable multiauth account id. */
function cursorJwtIdentity(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  return undefined;
}

function cursorJwtEmail(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  return value.toLowerCase();
}

/** Generate PKCE params + the cursor.com deep-link login URL (challenge only — never the verifier). */
export async function generateCursorAuthParams(_opts?: { forceLogin?: boolean }): Promise<CursorAuthParams> {
  const { verifier, challenge } = await generatePKCE();
  const uuid = crypto.randomUUID();
  // Cursor's deep-control page has no documented account-picker query; only the stable
  // PKCE params are sent. forceLogin is honored only in loginCursor instructions.
  const params = new URLSearchParams({ challenge, uuid, mode: "login", redirectTarget: "cli" });
  return { verifier, challenge, uuid, loginUrl: `${CURSOR_LOGIN_URL}?${params.toString()}` };
}

/** Abort-aware delay (mirrors kimi.ts) — rejects if the controller signal aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Cursor login cancelled"));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("Cursor login cancelled"));
      },
      { once: true },
    );
  });
}

/** Terminal poll statuses (T07, senpi PR #905): the login is denied/expired — retrying cannot succeed. */
const POLL_TERMINAL_STATUSES = new Set([400, 401, 403, 410]);

export class CursorAuthTerminalError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Cursor login rejected by the auth server (HTTP ${status}); start a new login`);
    this.name = "CursorAuthTerminalError";
    this.status = status;
  }
}

/**
 * Poll cursor.com for login completion. 404 = still pending (back off), 200 = tokens.
 * `baseDelayMs` is injectable so tests can avoid the real 1s cadence; production uses the default.
 */
export async function pollCursorAuth(
  uuid: string,
  verifier: string,
  signal?: AbortSignal,
  baseDelayMs: number = POLL_BASE_DELAY_MS,
): Promise<{ accessToken: string; refreshToken: string }> {
  let delay = baseDelayMs;
  let consecutiveErrors = 0;

  for (let attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt++) {
    await sleep(delay, signal);

    try {
      const url = `${CURSOR_POLL_URL}?uuid=${encodeURIComponent(uuid)}&verifier=${encodeURIComponent(verifier)}`;
      const response = await fetch(url, { signal });

      if (response.status === 404) {
        consecutiveErrors = 0;
        delay = Math.min(delay * POLL_BACKOFF, POLL_MAX_DELAY_MS);
        continue;
      }

      if (response.ok) {
        const data = (await response.json()) as { accessToken?: string; refreshToken?: string };
        if (!data.accessToken || !data.refreshToken) {
          throw new Error("Cursor auth response missing tokens");
        }
        return { accessToken: data.accessToken, refreshToken: data.refreshToken };
      }

      // T07: a terminal auth status means the login attempt itself is dead (denied,
      // expired, revoked). Fail on the FIRST such response instead of burning the
      // 3-strike retry budget and masking the reason behind a generic error.
      if (POLL_TERMINAL_STATUSES.has(response.status)) {
        throw new CursorAuthTerminalError(response.status);
      }

      throw new Error(`Cursor auth poll failed: ${response.status}`);
    } catch (err) {
      if (signal?.aborted) throw err instanceof Error ? err : new Error("Cursor login cancelled");
      if (err instanceof CursorAuthTerminalError) throw err;
      consecutiveErrors++;
      if (consecutiveErrors >= 3) {
        throw new Error("Too many consecutive errors during Cursor auth polling");
      }
      delay = Math.min(delay * POLL_BACKOFF, POLL_MAX_DELAY_MS);
    }
  }

  throw new Error("Cursor authentication polling timeout");
}

/** Run the standalone Cursor login: surface the URL via `onAuth`, then poll until approved. */
export async function loginCursor(
  ctrl: OAuthController,
  pollBaseDelayMs: number = POLL_BASE_DELAY_MS,
  opts?: { forceLogin?: boolean },
): Promise<OAuthCredentials> {
  const { verifier, uuid, loginUrl } = await generateCursorAuthParams({ forceLogin: opts?.forceLogin === true });
  ctrl.onAuth?.({
    url: loginUrl,
    instructions: opts?.forceLogin
      ? "Log out of Cursor in the browser (or use a private window), sign in as the account you want to add, then approve and return here."
      : "Approve the Cursor login in your browser, then return here.",
  });
  ctrl.onProgress?.("Waiting for Cursor login approval…");
  const { accessToken, refreshToken } = await pollCursorAuth(uuid, verifier, ctrl.signal, pollBaseDelayMs);
  return credentialsFromCursorTokens(accessToken, refreshToken);
}

/**
 * The refresh ended without a usable answer: a lost connection, a timeout, an unreadable response or
 * an HTTP 5xx. Cursor may already have rotated the refresh token, so the same refresh never sends it
 * again. The failure is retryable by a later refresh and says nothing about the login.
 */
export class CursorRefreshAmbiguousError extends Error {
  readonly retryable = true;
  readonly status?: number;
  readonly code?: string;

  constructor(detail: string, evidence: { status?: number; cause?: unknown } = {}) {
    super(`Cursor token refresh failed: ${detail}`);
    // Diagnostics classify by name and code. The transport's own message is not kept.
    const { name, code } = (evidence.cause ?? {}) as { name?: unknown; code?: unknown };
    this.name = name === "TimeoutError" || name === "AbortError" ? name : "CursorRefreshAmbiguousError";
    if (typeof code === "string") this.code = code;
    if (evidence.status !== undefined) this.status = evidence.status;
  }
}

function refreshRetryDelayMs(attempt: number): number {
  const exp = REFRESH_RETRY_BASE_MS * 2 ** attempt;
  return Math.floor(exp * (0.8 + Math.random() * 0.4));
}

function refreshTimeoutSignal(parent: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(REFRESH_TIMEOUT_MS);
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
}

/**
 * Exchange a refresh token for fresh credentials. Keeps the old refresh if the server omits one.
 *
 * Each attempt has its own timeout. Only HTTP 429 is retried: it refuses the request before any
 * rotation. Any other failure ends the refresh, because the server may have rotated the token (see
 * {@link CursorRefreshAmbiguousError}). 400/401/403 name a dead grant so the caller can ask for a
 * new login. Errors never include the token value.
 */
export async function refreshCursorToken(
  refresh: string, signal?: AbortSignal, _credential?: OAuthCredentials, _accountId?: string, onRotated?: ReportRotatedToken,
): Promise<OAuthCredentials> {
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw signal.reason ?? new Error("Cursor token refresh aborted");
    let response: Response;
    try {
      response = await sendTokenRequest(CURSOR_REFRESH_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${refresh}`, "Content-Type": "application/json" },
        body: "{}",
        signal: refreshTimeoutSignal(signal),
      });
    } catch (err) {
      if (signal?.aborted || err instanceof CredentialNotSentError) throw err;
      throw new CursorRefreshAmbiguousError("no response", { cause: err });
    }
    if (response.ok) {
      let data: { accessToken?: string; refreshToken?: string; shouldLogout?: boolean };
      try {
        data = (await response.json()) as typeof data;
      } catch (err) {
        if (signal?.aborted) throw err;
        throw new CursorRefreshAmbiguousError("unreadable response", { cause: err });
      }
      if (data.shouldLogout === true) {
        // The account asks for a new login below, but the only valid token must not be lost before that.
        if (typeof data.refreshToken === "string" && data.refreshToken !== "" && data.refreshToken !== refresh) await onRotated?.(data.refreshToken, { needsLogin: true });
        throw new OAuthTokenEndpointError(401, "invalid_grant", "Cursor token refresh failed: session logged out (invalid_grant)");
      }
      await reportRotatedToken(data.refreshToken, refresh, onRotated);
      if (!data.accessToken) throw new Error("Cursor refresh response missing access token");
      return credentialsFromCursorTokens(data.accessToken, data.refreshToken || refresh);
    }
    await response.body?.cancel().catch(() => {});
    if (response.status === 429 && attempt < REFRESH_ATTEMPTS - 1) {
      await new Promise(resolve => setTimeout(resolve, refreshRetryDelayMs(attempt)));
      continue;
    }
    if (response.status >= 500) throw new CursorRefreshAmbiguousError(String(response.status), { status: response.status });
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      throw new OAuthTokenEndpointError(response.status, "invalid_grant", `Cursor token refresh failed: ${response.status} (invalid_grant)`);
    }
    throw new OAuthTokenEndpointError(response.status, undefined, `Cursor token refresh failed: ${response.status}`);
  }
}

/** Resolve a token's expiry (epoch ms) from its JWT `exp`, minus a 5-minute skew; ~1h fallback. */
export function getTokenExpiry(token: string): number {
  const decoded = decodeCursorJwtPayload(token);
  if (typeof decoded?.exp === "number") return decoded.exp * 1000 - EXPIRY_SKEW_MS;
  return Date.now() + FALLBACK_TTL_MS;
}
