import { isValidDateTimestampMs } from "./quota-types";

/** The two fields of a main hard-lock refusal that decide its retry time. */
export interface MainHardLockRetryEvidence {
  resetAt?: number;
  poolRecoveryAt?: number;
}

/**
 * The soonest a main hard-lock refusal is worth retrying: a sibling pool account's known
 * recovery when it comes first, otherwise main's own reset (#7046). A pool hint is held to at
 * least {@link MAIN_HARD_LOCK_MIN_POOL_RETRY_MS} so a hold about to lapse cannot turn the refusal
 * into a tight retry loop. Null when neither time is known and still in the future.
 */
export const MAIN_HARD_LOCK_MIN_POOL_RETRY_MS = 60_000;
export function mainHardLockRetryAt(err: MainHardLockRetryEvidence, now: number): number | null {
  const future = (value: number | undefined): number | null =>
    isValidDateTimestampMs(value) && value > now ? value : null;
  const main = future(err.resetAt);
  const pool = future(err.poolRecoveryAt);
  const poolRetryAt = pool === null ? null : Math.max(pool, now + MAIN_HARD_LOCK_MIN_POOL_RETRY_MS);
  if (poolRetryAt !== null && (main === null || poolRetryAt < main)) return poolRetryAt;
  return main;
}
