/**
 * What a failed token request says about the refresh token it carried.
 *
 * Only two answers allow another send: proof that nothing was sent, or an explicit refusal. Everything
 * else may follow a rotation. Verdicts come from structured fields, never from message text, because a
 * proxy page can contain any word.
 */
import { outboundProxyConfigured, startupOutboundProxyConfigured } from "../../lib/proxy-env";
import type { CredentialProviderPolicy } from "./provider-class";

/** No byte of the request left this machine. */
export class CredentialNotSentError extends Error {
  readonly requestNotSent = true;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CredentialNotSentError";
  }
}

/** The new token could not be written anywhere yet, so the refresh must not continue. */
export class CredentialNotDurableError extends Error {
  readonly code = "CREDENTIAL_NOT_DURABLE";
  readonly retryable = true;
  constructor() {
    super("a renewed login could not be saved yet, try again");
    this.name = "CredentialNotDurableError";
  }
}

/** Kept apart from the errors, because an error can reach a log or a response. */
const foreignTokens = new WeakMap<CredentialForeignResultError, string>();

/** The answer belongs to another account, so it must not be stored, and the sent token is used. */
export class CredentialForeignResultError extends Error {
  /** answered: the refresh token of the answer. The record keeps it, and no account gets it. */
  constructor(answered?: string, options?: ErrorOptions) {
    super("the provider answered for another account; an explicit login is required", options);
    this.name = "CredentialForeignResultError";
    if (answered) foreignTokens.set(this, answered);
  }
}

export const foreignRefreshToken = (error: CredentialForeignResultError): string | undefined => foreignTokens.get(error);

/**
 * The exchange is complete, but its access token cannot be used for this login. The accounts keep the refresh token of
 * the answer, new or not, and ask for a login.
 */
export class CredentialUnusableAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialUnusableAccessError";
  }
}

/** A token endpoint answered with an error. Carries its status and OAuth code, never its body. */
export class OAuthTokenEndpointError extends Error {
  constructor(readonly status: number, readonly oauthError: string | undefined, message: string) {
    super(message);
    this.name = "OAuthTokenEndpointError";
  }
}

/** The protocol refused or postponed an exchange for a local reason. The login is fine, so the caller may try again. */
export function isRetryableCredentialRefusal(error: unknown): error is Error {
  const { code, retryable } = (error ?? {}) as { code?: unknown; retryable?: unknown };
  return error instanceof Error && retryable === true && typeof code === "string" && code.startsWith("CREDENTIAL_");
}

/** What the answer says besides the token. */
export interface RotatedTokenFacts {
  /** The answer ends the session, so the account has to ask for a login. */
  needsLogin?: boolean;
}

/** Called with the new refresh token as soon as the answer is parsed. Resolves when it is on disk. */
export type ReportRotatedToken = (refreshToken: string, facts?: RotatedTokenFacts) => Promise<void>;

/** Report what a successful answer says about the refresh token. An absent one means that the sent token stays valid. */
export async function reportRotatedToken(
  answered: unknown, sent: string, report: ReportRotatedToken | undefined, facts?: RotatedTokenFacts,
): Promise<void> {
  await report?.(typeof answered === "string" && answered.length > 0 ? answered : sent, facts);
}

/** The OAuth error code of a refused request, or undefined. Never throws and never returns other body text. */
export async function oauthErrorCode(response: Response): Promise<string | undefined> {
  const body = await response.json().catch(() => undefined) as { error?: unknown } | null | undefined;
  return typeof body?.error === "string" && /^[a-z_]{1,64}$/.test(body.error) ? body.error : undefined;
}

/**
 * The connection that would have carried the request never opened. Only exact transport shapes count:
 * Bun reports a refused connect with the URL of the request, node:net with the connect call, and a DNS
 * failure with the host name. With an outbound proxy a DNS failure may be the proxy's own.
 */
export function provenNotSent(error: unknown, url: string): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, path, syscall, hostname } = error as Record<string, unknown>;
  if (code === "ECONNREFUSED") return path === undefined ? syscall === "connect" : path === url;
  return (code === "ENOTFOUND" || code === "EAI_AGAIN") && syscall === "getaddrinfo" && hostname === new URL(url).hostname
    && !startupOutboundProxyConfigured && !outboundProxyConfigured();
}

/** Send one request that carries a refresh token: a fresh connection, and no redirect that could repeat it. */
export async function sendTokenRequest(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { redirect: "manual", keepalive: false, ...init });
  } catch (cause) {
    if (provenNotSent(cause, url)) throw new CredentialNotSentError("the login service could not be reached", { cause });
    throw cause;
  }
}

export interface ExchangeFailure {
  kind: "not-sent" | "refused" | "uncertain";
  /** The provider declared this refresh token dead. */
  terminal: boolean;
  status?: number;
}

/** The token is dead. */
const TERMINAL_CODES: ReadonlySet<string> = new Set([
  "invalid_grant", "refresh_token_reused", "refresh_token_invalidated", "refresh_token_expired", "refresh_token_revoked",
  "revoked", "revoked_token", "expired_token", "access_denied",
]);
/** The request was refused for another reason (RFC 6749, 5.2). */
const REQUEST_CODES: ReadonlySet<string> = new Set([
  "invalid_request", "invalid_client", "unauthorized_client", "unsupported_grant_type", "invalid_scope",
]);

function field(error: object, name: string): unknown {
  return (error as Record<string, unknown>)[name];
}

export function classifyExchangeFailure(error: unknown, policy: CredentialProviderPolicy): ExchangeFailure {
  if (typeof error !== "object" || error === null) return { kind: "uncertain", terminal: false };
  if (field(error, "requestNotSent") === true) return { kind: "not-sent", terminal: false };
  const status = [field(error, "status"), field(error, "httpStatus")].find((value): value is number => typeof value === "number");
  const known = status === undefined ? {} : { status };
  if (status !== undefined && (status < 400 || status >= 500)) return { kind: "uncertain", terminal: false, ...known };
  if (status === 429) return { kind: policy.rateLimited, terminal: false, ...known };
  const code = field(error, "oauthError");
  // A provider class may already have read its own vocabulary of dead tokens.
  if ((typeof code === "string" && (TERMINAL_CODES.has(code) || policy.terminalCodes?.includes(code)))
    || (code !== undefined && field(error, "terminal") === true)) {
    return { kind: "refused", terminal: true, ...known };
  }
  if (status !== undefined && ((typeof code === "string" && REQUEST_CODES.has(code)) || policy.refusedStatuses?.includes(status))) {
    return { kind: "refused", terminal: false, ...known };
  }
  return { kind: "uncertain", terminal: false, ...known };
}
