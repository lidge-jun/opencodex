import { CREDENTIAL_SEND_TIMEOUT_MS } from "../oauth/credential-protocol/timing";

/** The time limit of one token request. */
export const CODEX_REFRESH_FLIGHT_CEILING_MS = CREDENTIAL_SEND_TIMEOUT_MS;

export const CODEX_REFRESH_LOCK_STALE_MS = 60_000;

/** Deadline for one `backend-api/wham/usage` request. */
export const WHAM_REQUEST_TIMEOUT_MS = 8_000;

/**
 * How long a recovery claim stays valid without settlement.
 *
 * The sequence a claim covers is: WHAM request → refresh → WHAM replay. Both quota legs sit
 * inside the lease, which is why the request timeout is counted twice.
 */
export const QUOTA_RECOVERY_LEASE_MS =
  CODEX_REFRESH_FLIGHT_CEILING_MS + WHAM_REQUEST_TIMEOUT_MS * 2;
