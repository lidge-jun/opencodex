export interface OAuthLoginResult {
  /** The opaque API key used as `Metadata.api_key` in every Cascade RPC. */
  apiKey: string;
  /** Human-readable account name (`Satvik Kapoor`). */
  name: string;
  /**
   * Cloud API server (`https://server.codeium.com`, `https://eu.windsurf.com/_route/api_server`,
   * `https://windsurf.fedstart.com/_route/api_server`). Driven by the user's
   * tenant — language_server needs this as `--api_server_url`.
   */
  apiServerUrl: string;
  /** Optional cleanup redirect URL returned by RegisterUser. Informational. */
  redirectUrl?: string;
}

export interface PersistedCredentials extends OAuthLoginResult {
  /** ISO timestamp the credentials were minted at — purely informational. */
  issuedAt: string;
  /** Optional tag tracking the OAuth client id used (so a future client rotation can invalidate). */
  oauthClientId: string;
  syncedViaOpencodeAuth?: boolean;
}

export interface WindsurfRegion {
  /** Where to send users for browser sign-in. */
  website: string;
  /** Where to POST RegisterUser. */
  registerApiServerUrl: string;
  /** Auth0 client id passed in the OAuth URL. */
  oauthClientId: string;
}

export const DEFAULT_REGION: WindsurfRegion = {
  website: 'https://windsurf.com',
  registerApiServerUrl: 'https://register.windsurf.com',
  // From /Applications/Windsurf.app/.../extension.js — the public Windsurf
  // Auth0 client. If Windsurf rotates this, sign-in will start failing until
  // we re-extract it.
  oauthClientId: '3GUryQ7ldAeKEuD2obYnppsnmj58eP5u',
};
