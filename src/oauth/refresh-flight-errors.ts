/**
 * Errors for an OAuth refresh whose owner changed or was cancelled before
 * dispatch. Shared by the flight map and the locked refresh so neither
 * module has to import the other.
 */
export class OAuthTokenRefreshStaleError extends Error {
  readonly code = "OAUTH_TOKEN_REFRESH_STALE";
  readonly retryable = true;
  constructor() { super("OAuth token refresh owner became stale"); this.name = "OAuthTokenRefreshStaleError"; }
}
/** Known pre-dispatch cancellation; independent waiters may acquire a new owner. */
export class OAuthDiscoveryRefreshCancelledError extends OAuthTokenRefreshStaleError {}
