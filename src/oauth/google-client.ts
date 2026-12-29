/**
 * The Google sign-in that OpenCodex's own Google features share.
 *
 * A feature describes itself as a `GoogleService` and gets a login and a token renewal; nothing here
 * knows what the feature does. It is standard Google OAuth: PKCE, a loopback callback on a free port
 * and addresses fixed here. Tokens and the client secret are never logged, and errors carry fixed
 * text only. Google Antigravity is no caller: its terms tie that sign-in to Google's own app.
 */
import { reportRotatedToken, sendTokenRequest, type ReportRotatedToken } from "./credential-protocol/exchange";
import { readBoundedResponseBody } from "../lib/bounded-body";
import { OAuthCallbackFlow } from "./callback-server";
import { OPENCODEX_GOOGLE_CLIENT, OPENCODEX_GOOGLE_SERVICE_CLIENTS, type GoogleOAuthClient } from "./opencodex-google-client";
import { generatePKCE } from "./pkce";
import type { OAuthController, OAuthCredentials } from "./types";

export type { GoogleOAuthClient };

export interface GoogleService {
  /** Provider id. It names the login command, the service's own client and that client's variables. */
  readonly id: string;
  /** Name in messages, for example "Google Colab". */
  readonly name: string;
  /** Asked for besides `openid email`. A grant that lacks one of them is refused. */
  readonly scopes: readonly string[];
  readonly texts: {
    /** Shown with the sign-in link. */
    readonly instructions: string;
    /** What to do when there is neither an imported nor a built-in client. */
    readonly clientMissing: string;
    /** What to do when the stored client cannot be read. */
    readonly clientUnreadable: string;
  };
  /** The user's own client, if one is stored. Throws `client-unreadable` when that is unknown. */
  importedClient(): GoogleOAuthClient | null;
  /** Run under the config lock before persistence, then observe only a committed login. */
  prepareGrant?(client: GoogleOAuthClient): (id: string, issued: OAuthCredentials) => void;
}

const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const IDENTITY_SCOPES = ["openid", "email"];
/** Google accepts any loopback port for a Desktop client; a taken one falls back to a free one. */
const PREFERRED_CALLBACK_PORT = 51132;
/** Choosing an account, a second factor, the warning page and the permissions take longer than the usual five minutes. */
const SIGN_IN_TIMEOUT_MS = 15 * 60_000;
// Keep provider-side margins small: the shared OAuth freshness gate applies an additional minute.
const REFRESH_SKEW_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30_000;
/** A bearer goes into a header, so anything but visible ASCII is not a token. */
const TOKEN = /^[\x21-\x7e]{1,8192}$/;
const CLIENT_ID = /^(\d{1,32})(?:-[a-z0-9]{1,128})?\.apps\.googleusercontent\.com$/;
const CLIENT_SECRET = /^[A-Za-z0-9_-]{1,256}$/;

// --- Client choice -----------------------------------------------------------------------------

export function isGoogleClientId(value: unknown): value is string {
  return typeof value === "string" && CLIENT_ID.test(value);
}

export function isGoogleClientSecret(value: unknown): value is string {
  return typeof value === "string" && CLIENT_SECRET.test(value);
}

/** The Google Cloud project number, which is the first part of a client id and not a secret. */
export function googleProjectNumber(client: GoogleOAuthClient): string | null {
  return CLIENT_ID.exec(client.clientId)?.[1] ?? null;
}

export function sameGoogleClient(a: GoogleOAuthClient | null, b: GoogleOAuthClient | null): boolean {
  return a?.clientId === b?.clientId && a?.clientSecret === b?.clientSecret;
}

function environmentClient(prefix: string): GoogleOAuthClient {
  return {
    clientId: process.env[`${prefix}_CLIENT_ID`]?.trim() ?? "",
    clientSecret: process.env[`${prefix}_CLIENT_SECRET`]?.trim() ?? "",
  };
}

/**
 * The client OpenCodex owns: the service's own, else the common one. Each can be overridden from the
 * environment (`OPENCODEX_GOOGLE_COLAB_CLIENT_ID` and `_SECRET`, `OPENCODEX_GOOGLE_CLIENT_ID` and
 * `_SECRET`). An id works only with its own secret, so half a pair counts as absent.
 */
function builtInClient(serviceId: string): GoogleOAuthClient | undefined {
  return [
    environmentClient(`OPENCODEX_${serviceId.toUpperCase().replaceAll("-", "_")}`),
    OPENCODEX_GOOGLE_SERVICE_CLIENTS[serviceId],
    environmentClient("OPENCODEX_GOOGLE"),
    OPENCODEX_GOOGLE_CLIENT,
  ].find(client => isGoogleClientId(client?.clientId) && isGoogleClientSecret(client?.clientSecret));
}

export type ResolvedGoogleClient =
  | { source: "imported" | "built_in"; client: GoogleOAuthClient }
  | { source: "none"; client: null };

/** The client a service signs in with. The user's own one always wins. */
export function resolveGoogleClient(serviceId: string, imported: GoogleOAuthClient | null): ResolvedGoogleClient {
  if (imported) return { source: "imported", client: imported };
  const client = builtInClient(serviceId);
  return client ? { source: "built_in", client } : { source: "none", client: null };
}

function requireClient(service: GoogleService): GoogleOAuthClient {
  const { client } = resolveGoogleClient(service.id, service.importedClient());
  if (!client) throw new GoogleAuthError(service, "client-missing");
  return client;
}

// --- Errors ------------------------------------------------------------------------------------

const messages = {
  "client-missing": service => service.texts.clientMissing,
  "client-unreadable": service => service.texts.clientUnreadable,
  "client-changed": () => "The Google client changed during the sign-in, so it was not saved. Sign in again.",
  "scope-missing": ({ name }) => `Google did not grant access to ${name}, so the sign-in was not saved. Sign in again and leave every permission ticked.`,
  "timed-out": ({ id, name }) => `The time for the ${name} sign-in ran out, so nothing was saved. Start again with: ocx login ${id}`,
  "consent-denied": () => "The Google sign-in was declined, so nothing was saved.",
  "token-rejected": ({ name }) => `Google refused the ${name} sign-in.`,
  "token-invalid": () => "Google's sign-in answer was incomplete, so it was not used. Sign in again.",
} satisfies Record<string, (service: GoogleService) => string>;

export type GoogleAuthErrorKind = keyof typeof messages;

/** Google's token-endpoint codes that may be shown. Anything else is reported by status alone. */
const PUBLIC_TOKEN_ERROR_CODES: ReadonlySet<string> = new Set([
  "invalid_request", "invalid_client", "invalid_grant", "unauthorized_client", "unsupported_grant_type",
  "invalid_scope", "access_denied", "server_error", "temporarily_unavailable",
  "deleted_client", "disabled_client", "admin_policy_enforced", "org_internal", "redirect_uri_mismatch",
]);

const NEW_CLIENT = "If you imported it, sign out and import a new client file. Otherwise update OpenCodex.";

/** What the user can do about a refusal, for the codes with one clear remedy. */
const TOKEN_ERROR_HINTS: Readonly<Record<string, (service: GoogleService) => string>> = {
  invalid_grant: ({ id }) => `The sign-in expired or was withdrawn. Sign in again with: ocx login ${id}`,
  unauthorized_client: ({ id }) => `The sign-in was made with another Google client. Sign in again with: ocx login ${id}`,
  invalid_client: () => `The Google client is not valid any more. ${NEW_CLIENT}`,
  deleted_client: () => `The Google client was deleted. ${NEW_CLIENT}`,
  disabled_client: () => "The Google client is disabled in its Google Cloud project.",
  admin_policy_enforced: () => "The Google Workspace administrator does not allow this client.",
  org_internal: () => "The Google client only accepts accounts from its own organization.",
};

function publicTokenErrorCode(value: unknown): string | undefined {
  return typeof value === "string" && PUBLIC_TOKEN_ERROR_CODES.has(value) ? value : undefined;
}

function messageOf(service: GoogleService, kind: GoogleAuthErrorKind, status?: number, oauthError?: string): string {
  const message = messages[kind](service);
  if (kind !== "token-rejected") return message;
  const facts = [...(status === undefined ? [] : [`HTTP ${status}`]), ...(oauthError ? [oauthError] : [])];
  const hint = oauthError && Object.hasOwn(TOKEN_ERROR_HINTS, oauthError) ? ` ${TOKEN_ERROR_HINTS[oauthError]!(service)}` : "";
  return `${message}${facts.length > 0 ? ` (${facts.join(", ")})` : ""}${hint}`;
}

/**
 * A failed sign-in or renewal. Google's own wording never enters it: a token endpoint body can quote
 * request parameters back, and those include the client secret.
 */
export class GoogleAuthError extends Error {
  readonly oauthError?: string;
  readonly #publicMessage: string;

  constructor(service: GoogleService, readonly kind: GoogleAuthErrorKind, readonly status?: number, oauthError?: unknown) {
    const code = publicTokenErrorCode(oauthError);
    const message = messageOf(service, kind, status, code);
    super(message);
    this.name = "GoogleAuthError";
    this.oauthError = code;
    this.#publicMessage = message;
  }

  /** These two failures precede construction of the token request. */
  get requestNotSent(): boolean {
    return this.kind === "client-missing" || this.kind === "client-unreadable";
  }

  /** The fixed text, whatever a caller did to `message` since. */
  get publicMessage(): string {
    return this.#publicMessage;
  }
}

// --- Token requests ----------------------------------------------------------------------------

function parseRecord(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

async function postToken(service: GoogleService, body: Record<string, string>, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const send = body.grant_type === "refresh_token" ? sendTokenRequest : fetch;
  const response = await send(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
    // The body carries the client secret and the grant: it goes to this address or nowhere.
    redirect: "manual",
    signal: requestSignal,
  });
  const read = await readBoundedResponseBody(response, { signal: requestSignal });
  const payload = read.displaySafe && !read.truncated ? parseRecord(read.text) : undefined;
  // Status and Google's error code only: the description can carry grant or account details.
  if (!response.ok) throw new GoogleAuthError(service, "token-rejected", response.status, payload?.error);
  if (!payload) throw new GoogleAuthError(service, "token-invalid");
  return payload;
}

function identityFromIdToken(idToken: unknown): Pick<OAuthCredentials, "accountId" | "email"> {
  const part = typeof idToken === "string" ? idToken.split(".")[1] : undefined;
  const claims = part ? parseRecord(Buffer.from(part, "base64url").toString("utf8")) : undefined;
  const { sub, email } = claims ?? {};
  return {
    ...(typeof sub === "string" && sub.trim() ? { accountId: sub.trim() } : {}),
    ...(typeof email === "string" && email ? { email: email.toLowerCase() } : {}),
  };
}

function credentialsFromPayload(service: GoogleService, payload: Record<string, unknown>, storedRefreshToken?: string): OAuthCredentials {
  const access = payload.access_token;
  const refresh = payload.refresh_token ?? storedRefreshToken;
  if (typeof access !== "string" || !TOKEN.test(access) || typeof refresh !== "string" || !TOKEN.test(refresh)) {
    throw new GoogleAuthError(service, "token-invalid");
  }
  const expiresIn = typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in) ? payload.expires_in : 3600;
  return {
    access,
    refresh,
    expires: Date.now() + expiresIn * 1000 - REFRESH_SKEW_MS,
    ...identityFromIdToken(payload.id_token),
  };
}

/** Google lets the user untick single permissions. An absent field means "as requested" (RFC 6749). */
function assertScopesGranted(service: GoogleService, scope: unknown): void {
  if (scope === undefined) return;
  const granted = typeof scope === "string" ? scope.split(/\s+/) : [];
  if (!service.scopes.every(needed => granted.includes(needed))) throw new GoogleAuthError(service, "scope-missing");
}

class GoogleOAuthFlow extends OAuthCallbackFlow {
  readonly #service: GoogleService;
  readonly #client: GoogleOAuthClient;
  #verifier = "";

  constructor(ctrl: OAuthController, service: GoogleService, client: GoogleOAuthClient) {
    super(ctrl, {
      preferredPort: PREFERRED_CALLBACK_PORT,
      callbackHostname: "127.0.0.1",
      callbackBindHostname: "127.0.0.1",
      timeoutMs: SIGN_IN_TIMEOUT_MS,
    });
    this.#service = service;
    this.#client = client;
  }

  async generateAuthUrl(state: string, redirectUri: string): Promise<{ url: string; instructions?: string }> {
    const pkce = await generatePKCE();
    this.#verifier = pkce.verifier;
    const params = new URLSearchParams({
      response_type: "code",
      client_id: this.#client.clientId,
      redirect_uri: redirectUri,
      scope: [...IDENTITY_SCOPES, ...this.#service.scopes].join(" "),
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
      access_type: "offline",
      prompt: "consent select_account",
      state,
    });
    return { url: `${AUTH_ENDPOINT}?${params.toString()}`, instructions: this.#service.texts.instructions };
  }

  async exchangeToken(code: string, _state: string, redirectUri: string): Promise<OAuthCredentials> {
    const payload = await postToken(this.#service, {
      grant_type: "authorization_code",
      client_id: this.#client.clientId,
      client_secret: this.#client.clientSecret,
      code,
      redirect_uri: redirectUri,
      code_verifier: this.#verifier,
    }, this.ctrl.signal);
    assertScopesGranted(this.#service, payload.scope);
    const credentials = credentialsFromPayload(this.#service, payload);
    // Several accounts can be saved, and only Google's ID tells which one this sign-in is for.
    if (!credentials.accountId) throw new GoogleAuthError(this.#service, "token-invalid");
    return credentials;
  }
}

// Keep the check out of the serializable credential and bind it to this exact browser exchange.
interface GoogleLoginGuard {
  assertClient(): void;
  saved(id: string, issued: OAuthCredentials): void;
}

const loginGuards = new WeakMap<OAuthCredentials, GoogleLoginGuard>();

export function googleLoginGuard(credentials: OAuthCredentials): GoogleLoginGuard | undefined {
  return loginGuards.get(credentials);
}

export async function loginWithGoogle(service: GoogleService, ctrl: OAuthController): Promise<OAuthCredentials> {
  const client = { ...requireClient(service) };
  let credentials: OAuthCredentials;
  try {
    credentials = await new GoogleOAuthFlow(ctrl, service, client).login();
  } catch (error) {
    // The callback server reports a declined consent as text that starts with Google's error code.
    if (error instanceof Error && error.message.startsWith("Authorization failed: access_denied")) {
      throw new GoogleAuthError(service, "consent-denied");
    }
    // It ends in the same way when the time is over and when the caller cancels, which needs no advice.
    if (error instanceof Error && error.message.startsWith("OAuth callback cancelled") && !ctrl.signal?.aborted) {
      throw new GoogleAuthError(service, "timed-out");
    }
    throw error;
  }
  // Only the client that issued a token can renew it, and the browser step can take minutes.
  const assertClient = () => {
    if (!sameGoogleClient(requireClient(service), client)) throw new GoogleAuthError(service, "client-changed");
  };
  assertClient();
  let committed: ((id: string, issued: OAuthCredentials) => void) | undefined;
  loginGuards.set(credentials, {
    assertClient() {
      assertClient();
      committed = service.prepareGrant?.(client);
    },
    saved: (id, issued) => committed?.(id, issued),
  });
  return credentials;
}

export async function refreshGoogleToken(
  service: GoogleService, refreshToken: string, signal?: AbortSignal, onRotated?: ReportRotatedToken,
): Promise<OAuthCredentials> {
  const client = requireClient(service);
  const payload = await postToken(service, {
    grant_type: "refresh_token",
    client_id: client.clientId,
    client_secret: client.clientSecret,
    refresh_token: refreshToken,
  }, signal);
  // Keep the replacement even when the access part of the answer is unusable.
  // A malformed replacement cannot attest that the submitted token is reusable.
  if (payload.refresh_token != null && (typeof payload.refresh_token !== "string" || !TOKEN.test(payload.refresh_token))) {
    throw new GoogleAuthError(service, "token-invalid");
  }
  await reportRotatedToken(payload.refresh_token, refreshToken, onRotated);
  return credentialsFromPayload(service, payload, refreshToken);
}
