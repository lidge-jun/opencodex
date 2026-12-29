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
