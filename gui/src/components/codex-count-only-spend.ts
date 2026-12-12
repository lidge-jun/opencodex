// An unkeyed spend can outlive the account page. A replacement picker must read its
// inventory after that spend settles, even if the user visited another hub in between.
const pending = new Map<string, Promise<void>>();

export function pendingCountOnlySpend(scope: string, accountId: string) {
  return pending.get(JSON.stringify([scope, accountId]));
}

export async function runCountOnlySpend<T>(scope: string, accountId: string, spend: () => Promise<T>) {
  const key = JSON.stringify([scope, accountId]);
  if (pending.has(key)) return;
  let release!: () => void;
  pending.set(key, new Promise<void>(resolve => { release = resolve; }));
  try {
    return await spend();
  } finally {
    pending.delete(key);
    release();
  }
}
