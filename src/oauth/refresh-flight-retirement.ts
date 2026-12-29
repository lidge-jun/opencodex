import { createAdmissionGate } from "../lib/admission";

/** Independent of client lifetime; a cancelled caller can still be awaiting a shared refresh. */
export const MAX_OAUTH_TOKEN_REFRESH_WAITERS = 256;
export const tokenRefreshWaiters = createAdmissionGate("oauth_token_refresh_waiters", MAX_OAUTH_TOKEN_REFRESH_WAITERS);

export interface OAuthRefreshFlightEvidence {
  flightId: string;
  dispatched: boolean;
}

export interface RetirableOAuthRefreshFlight extends OAuthRefreshFlightEvidence {
  settled?: boolean;
}

/** Free the registry slot of a finished refresh. The credential protocol keeps what it learned about the token. */
export function retireSettledOAuthRefreshFlight<F extends RetirableOAuthRefreshFlight>(
  tokenRefreshes: Map<string, F>, key: string, flight: F,
): boolean {
  if (!flight.settled) return false;
  if (tokenRefreshes.get(key) === flight) tokenRefreshes.delete(key);
  return true;
}
