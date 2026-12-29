/**
 * Repeat a write of the pool account store until the config lock is free.
 *
 * The lock answers "busy" at once by design, so giving up on the first answer would lose what upstream said about an
 * account. A new token does not depend on this: the credential protocol keeps it on disk before the store is written.
 *
 * Nothing here takes an abort signal. Callers bound their own wait, and the write goes on until it settles.
 */

import { didRunOptionalShutdownHooks, registerAsyncOptionalShutdownHook } from "../lib/optional-shutdown-hooks";
import { CREDENTIAL_SAVE_WAIT_MS } from "../oauth/credential-protocol/timing";

const RETRY_MIN_MS = 25;
const RETRY_MAX_MS = 250;
const OVERDUE_RETRY_MS = 5_000;

export interface CredentialCommitTiming {
  now(): number;
  /** `background` timers must not keep a finished process alive. */
  sleep(ms: number, background: boolean): Promise<void>;
  random(): number;
}

const systemTiming: CredentialCommitTiming = {
  now: () => performance.now(),
  sleep: (ms, background) => new Promise<void>(resolve => {
    const timer = setTimeout(resolve, ms);
    if (background) timer.unref?.();
  }),
  random: Math.random,
};
let timing = systemTiming;

export function setCredentialCommitTimingForTests(override: Partial<CredentialCommitTiming> | null): void {
  timing = override ? { ...systemTiming, ...override } : systemTiming;
}

/** Ends the current retry pause of every waiting commit. */
const pausedCommits = new Set<() => void>();

function pauseUntilRetry(ms: number, background: boolean): Promise<void> {
  return new Promise(resolve => {
    const resume = (): void => { pausedCommits.delete(resume); resolve(); };
    pausedCommits.add(resume);
    timing.sleep(ms, background).then(resume, resume);
  });
}

/**
 * Run a synchronous store commit, retrying for as long as the lock is busy.
 *
 * `attempt` must reload the store and recheck its generation under the lock every time. That is
 * what lets a retry follow another account's refresh, or a new login, without overwriting either.
 *
 * `onOverdue` runs once when the wait budget is spent; the retries continue at a slower pace.
 */
export async function commitWhenUnlocked<T>(
  attempt: () => T,
  isContention: (error: unknown) => boolean,
  onOverdue: () => void,
): Promise<T> {
  const deadline = timing.now() + CREDENTIAL_SAVE_WAIT_MS;
  let ceiling = RETRY_MIN_MS;
  let overdue = false;
  for (;;) {
    try {
      return attempt();
    } catch (error) {
      if (!isContention(error)) throw error;
    }
    if (!overdue && timing.now() >= deadline) {
      overdue = true;
      onOverdue();
      console.warn("[codex-auth] the config lock is still busy; a Codex credential update is waiting to be saved");
    }
    // Shutdown leaves about two seconds, so an overdue commit returns to the short interval for them.
    const slow = overdue && !didRunOptionalShutdownHooks();
    const interval = slow ? OVERDUE_RETRY_MS : ceiling;
    // Jitter keeps proxies that lost the same race from retrying in step.
    const delay = interval / 2 + timing.random() * (interval / 2);
    await pauseUntilRetry(overdue ? delay : Math.min(delay, Math.max(0, deadline - timing.now())), overdue);
    ceiling = Math.min(ceiling * 2, RETRY_MAX_MS);
  }
}

const unsettledRefreshes = new Set<Promise<unknown>>();

async function settleRefreshes(): Promise<void> {
  for (const resume of [...pausedCommits]) resume();
  while (unsettledRefreshes.size > 0) await Promise.allSettled([...unsettledRefreshes]);
}

/**
 * Let shutdown wait for a refresh, within the deadline the hook registry already enforces.
 *
 * Tracked from the start of the refresh: its response can arrive after shutdown has taken its
 * snapshot of the registered hooks, which is too late to register one.
 */
export function settleBeforeShutdown(refresh: Promise<unknown>): void {
  registerAsyncOptionalShutdownHook("codex-credential-refreshes", settleRefreshes);
  unsettledRefreshes.add(refresh);
  const forget = (): void => { unsettledRefreshes.delete(refresh); };
  refresh.then(forget, forget);
}
