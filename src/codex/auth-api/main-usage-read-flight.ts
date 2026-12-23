/**
 * One main usage read at a time per main identity and credential, whichever path asked for it: the
 * refusal read, the passed-reset recheck and the recovery sweep.
 *
 * Callers join an existing same-key read first, before any pacing or lease check of their own, so
 * a refusal or a reroute never decides on an old reading while a fresh one is in flight. A caller
 * that finds nothing to join claims the key synchronously, before any await, then runs its own
 * guards and either reads or releases the claim without reading. A different key (replaced identity
 * or credential) never joins an older read; late results of that read stay fenced by their writers.
 */

export interface MainUsageReadFlightKey {
  identity: number;
  credential: number;
}

interface Flight {
  key: MainUsageReadFlightKey;
  done: Promise<boolean>;
  finish: (published: boolean) => void;
}

let current: Flight | undefined;

function sameKey(a: MainUsageReadFlightKey, b: MainUsageReadFlightKey): boolean {
  return a.identity === b.identity && a.credential === b.credential;
}

/** The read in flight for this key, if any. Joiners re-evaluate the lock once it settles. */
export function joinMainUsageReadFlight(key: MainUsageReadFlightKey): Promise<boolean> | undefined {
  return current && sameKey(current.key, key) ? current.done : undefined;
}

/**
 * Claim the key synchronously. Undefined when a same-key read is already in flight (join it
 * instead). A claim under a new key supersedes an older key's flight for joiners of the new key.
 */
export function claimMainUsageReadFlight(
  key: MainUsageReadFlightKey,
): { finish(published: boolean): void; updateCredential(expectedIdentity: number, credential: number): void } | undefined {
  if (current && sameKey(current.key, key)) return undefined;
  let resolve!: (published: boolean) => void;
  const done = new Promise<boolean>(settle => { resolve = settle; });
  const flight: Flight = { key: { ...key }, done, finish: (published) => {
    if (current === flight) current = undefined;
    resolve(published);
  } };
  current = flight;
  return {
    finish: flight.finish,
    updateCredential: (expectedIdentity: number, credential: number) => {
      if (current === flight && flight.key.identity === expectedIdentity && credential >= flight.key.credential) {
        flight.key.credential = credential;
      }
    },
  };
}

/** Test-only: forget any in-flight claim. */
export function resetMainUsageReadFlightForTests(): void {
  const flight = current;
  current = undefined;
  flight?.finish(false);
}

/** True only for a measured policy window, not a credits or reset-only update. */
export function hasMainUsageObservation(quota: { shortPercent?: number; weeklyPercent?: number; monthlyPercent?: number } | null): boolean {
  return quota !== null && [quota.shortPercent, quota.weeklyPercent, quota.monthlyPercent]
    .some(value => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100);
}
