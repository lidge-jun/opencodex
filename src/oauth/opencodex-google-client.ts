// Only register a project-owned Desktop app. Leave it empty until the maintainers enable the service APIs.
// The distributed client is public, but diagnostics must never print its secret.
export interface GoogleOAuthClient {
  clientId: string;
  clientSecret: string;
}

/** Used by every Google service that has no client of its own below. */
export const OPENCODEX_GOOGLE_CLIENT: GoogleOAuthClient = { clientId: "", clientSecret: "" };

/**
 * Clients for single services, by provider id. A service that needs a broad scope gets its own, or
 * Google's unverified-app screen and user cap would reach every service on the common client.
 */
export const OPENCODEX_GOOGLE_SERVICE_CLIENTS: Record<string, GoogleOAuthClient> = {};
