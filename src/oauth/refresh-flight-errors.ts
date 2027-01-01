export class OAuthTokenRefreshStaleError extends Error {
  readonly code = "OAUTH_TOKEN_REFRESH_STALE";
  readonly retryable = true;
  constructor() { super("OAuth token refresh owner became stale"); this.name = "OAuthTokenRefreshStaleError"; }
}
/** Known pre-dispatch cancellation; independent waiters may acquire a new owner. */
export class OAuthDiscoveryRefreshCancelledError extends OAuthTokenRefreshStaleError {}
