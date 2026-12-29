export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

interface CollapseStore {
  read(storage?: StorageLike): Set<string> | null;
  write(collapsed: ReadonlySet<string>, storage?: StorageLike): void;
}

function resolveStorage(storage?: StorageLike): StorageLike | undefined {
  if (storage) return storage;
  // SSR/test environments without a DOM: no storage is a valid state, not an error. Reading the
  // global can itself throw (a SecurityError when site storage is blocked), so callers resolve
  // it inside their try.
  return typeof localStorage === "undefined" ? undefined : localStorage;
}

export function makeCollapseStore(key: string): CollapseStore {
  return {
    read(storage) {
      try {
        const store = resolveStorage(storage);
        if (!store) return null;
        const saved = store.getItem(key);
        if (saved === null) return null;
        const parsed = JSON.parse(saved) as unknown;
        // Corrupt JSON and non-arrays are indistinguishable from "never set" as far as
        // the user is concerned, so both fall back to the caller's default rather than
        // silently collapsing (or expanding) everything.
        return Array.isArray(parsed)
          ? new Set(parsed.filter((value): value is string => typeof value === "string"))
          : null;
      } catch {
        return null;
      }
    },
    write(collapsed, storage) {
      try {
        const store = resolveStorage(storage);
        if (!store) return;
        store.setItem(key, JSON.stringify([...collapsed]));
      } catch {
        /* blocked storage, quota, private mode — collapse is a preference, never a hard failure */
      }
    },
  };
}

export function toggleInSet(current: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(current);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}
