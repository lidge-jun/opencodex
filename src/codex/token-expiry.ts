/**
 * When a ChatGPT access token should be refreshed, and how long the current one may still be used.
 *
 * A leaf on purpose: the login token parser, the pool credential store and the token guardian all
 * need it. The `exp` claim is decoded locally without a signature check, so it is only a hint about
 * expiry. It never proves that a token is authentic or that upstream still accepts it.
 */

const MIN_EXP_SECONDS = 1_700_000_000;
const MAX_EXP_SECONDS = 4_102_444_800;
const DEFAULT_LIFETIME_MS = 3_600_000;

/** No expiry hint may keep a token in use for longer than this. */
export const CODEX_TOKEN_MAX_LIFETIME_MS = 14 * 24 * 60 * 60_000;
/** A request refreshes a pool token this long before it expires. */
export const CODEX_DATA_PLANE_REFRESH_LEAD_MS = 5 * 60_000;
/** The token guardian refreshes a pool token this long before it expires. */
export const CODEX_GUARDIAN_REFRESH_LEAD_MS = 30 * 60_000;
/** A token is not sent in its last minute: it could expire on the way. */
const LIVE_BEARER_MARGIN_MS = 60_000;
/** Longest use of a live token after its refresh failed. */
const LIVE_BEARER_GRACE_MS = 24 * 60 * 60_000;

/** Expiry in milliseconds from a plain JSON object payload with an integer `exp` in range, else undefined. */
export function strictJwtExpiryMs(token: string, nowMs: number = Date.now()): number | undefined {
  const parts = token.split(".");
  if (parts.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(parts[1]!)) return undefined;
  let payload: unknown;
  try { payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")); } catch { return undefined; }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const exp = Object.hasOwn(payload, "exp") ? (payload as { exp?: unknown }).exp : undefined;
  if (typeof exp !== "number" || !Number.isSafeInteger(exp) || exp < MIN_EXP_SECONDS || exp > MAX_EXP_SECONDS) return undefined;
  return Math.min(exp * 1000, nowMs + CODEX_TOKEN_MAX_LIFETIME_MS);
}

/**
 * Expiry to store for a token that was just issued.
 *
 * The earlier of the response's `expires_in` and the token's own `exp` wins. ChatGPT refresh
 * responses can omit `expires_in`; `exp` then replaces the one-hour guess. An `exp` that already
 * passed says the local clock is wrong, because the token is new, so it is ignored.
 */
export function issuedTokenExpiresAt(accessToken: string, expiresIn: unknown, nowMs: number = Date.now()): number {
  const declared = typeof expiresIn === "number" && Number.isFinite(expiresIn * 1000) && expiresIn >= 0
    ? nowMs + Math.min(expiresIn * 1000, CODEX_TOKEN_MAX_LIFETIME_MS)
    : undefined;
  const claimed = strictJwtExpiryMs(accessToken, nowMs);
  if (claimed === undefined || claimed <= nowMs) return declared ?? nowMs + DEFAULT_LIFETIME_MS;
  return declared === undefined ? claimed : Math.min(declared, claimed);
}

/**
 * How long a stored token may still be sent after its refresh failed at `failedAtMs`. The caller
 * decides whether any grace applies; a rejected token or a deactivated account gets none.
 */
export function liveBearerGraceUntil(credential: { accessToken: string; expiresAt: number }, failedAtMs: number): number {
  if (!credential.accessToken) return 0;
  // The response's own lifetime can be shorter than `exp`; the earlier one holds here as well.
  const expiresAt = Math.min(credential.expiresAt, strictJwtExpiryMs(credential.accessToken) ?? Infinity);
  return Math.min(expiresAt - LIVE_BEARER_MARGIN_MS, failedAtMs + LIVE_BEARER_GRACE_MS);
}
