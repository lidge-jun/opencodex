/**
 * The Google OAuth client that OpenCodex owns. This file is the one place to fill it in.
 *
 * It is empty until the maintainers have registered a client of type "Desktop app" in a Google Cloud
 * project that belongs to OpenCodex, with the API of each service enabled. From the release that
 * carries it, Google sign-ins need no setup by the user. Never enter a client that belongs to Google,
 * to another product or to a contributor.
 *
 * Every install carries a Desktop client, so Google does not treat its secret as confidential.
 * OpenCodex still never shows it.
 */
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
