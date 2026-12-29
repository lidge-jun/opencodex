/** On-demand Muse Code quota, read from the subscription key endpoint. */
import { createHash } from "node:crypto";
import { mintMuseApiKey } from "../oauth/meta-muse-device";
import { museUsageWindowsToQuota } from "./muse-subscription-usage";
import type { ProviderQuota } from "./quota-types";

/** Matches the reference implementation's own bound for the same endpoint. */
const FAILURE_BACKOFF_MS = 5 * 60_000;

/** [audit fold] Minimum spacing between two SUCCESSFUL mints for one account. */
const SUCCESS_TTL_MS = 5 * 60_000;

export interface MuseKeyQuotaDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/** Keyed by account id: one account's rate limit must not silence another's. */
const backoffUntil = new Map<string, number>();
const lastSuccessAt = new Map<string, number>();
/**
 * One in-flight probe per account, tagged with the credential that started it. The TTL check alone is
 * not atomic: `?refresh=1` and the reset poller can both pass it before either writes
 * `lastSuccessAt`, which would spend two mints inside one window. Concurrent callers for the same
 * credential share the first request instead of racing it.
 */
const inFlight = new Map<string, { identity: string; promise: Promise<ProviderQuota | null> }>();

/** Test seam only. */
export function resetMuseKeyQuotaBackoff(): void {
  backoffUntil.clear();
  lastSuccessAt.clear();
  inFlight.clear();
}

export function museKeyQuotaBackoffRemainingMs(accountId: string, now = Date.now()): number {
  return Math.max(0, (backoffUntil.get(accountId) ?? 0) - now);
}

export async function fetchMuseKeyQuotaSnapshot(
  accountId: string,
  oauthAccessToken: string,
  deps: MuseKeyQuotaDeps = {},
  signal?: AbortSignal,
  identity?: string,
): Promise<ProviderQuota | null> {
  const now = deps.now ?? Date.now;
  const at = now();
  if (museKeyQuotaBackoffRemainingMs(accountId, at) > 0) return null;
  // Success spacing, enforced even for a forced refresh. See SUCCESS_TTL_MS.
  const last = lastSuccessAt.get(accountId);
  if (last !== undefined && at - last < SUCCESS_TTL_MS) return null;
  // The token is part of the tag, so a replacement is fenced even when the caller
  // supplies no explicit owner.
  const flightIdentity = createHash("sha256").update(JSON.stringify([identity, oauthAccessToken])).digest("hex");
  const running = inFlight.get(accountId);
  if (running) return running.identity === flightIdentity ? await running.promise : null;
  const attempt = probe(accountId, oauthAccessToken, deps, signal);
  const entry = { identity: flightIdentity, promise: attempt };
  inFlight.set(accountId, entry);
  try {
    return await attempt;
  } finally {
    if (inFlight.get(accountId) === entry) inFlight.delete(accountId);
  }
}

async function probe(
  accountId: string,
  oauthAccessToken: string,
  deps: MuseKeyQuotaDeps,
  signal?: AbortSignal,
): Promise<ProviderQuota | null> {
  const now = deps.now ?? Date.now;
  try {
    // No `onboard`: this is a read, not a login. Onboarding on a poll would be a
    // side effect on the user's account.
    const payload = await mintMuseApiKey(oauthAccessToken, {}, deps, signal);
    backoffUntil.delete(accountId);
    lastSuccessAt.set(accountId, now());
    if (payload.isSubsActive === false) return null;
    return museUsageWindowsToQuota(payload.subsUsage);
  } catch {
    // Every failure backs off, including 401/403. An expired account token cannot be
    // refreshed (001 A), so retrying it on the next poll is pure noise; the next real
    // request surfaces the auth problem through the existing reauth path.
    backoffUntil.set(accountId, now() + FAILURE_BACKOFF_MS);
    return null;
  }
}
