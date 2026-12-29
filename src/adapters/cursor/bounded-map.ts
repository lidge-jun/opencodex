/** Shared identity-scope normalization and bounded TTL/LRU map helpers. */

export function normalizeCursorIdentityScope(scope?: string | null): string {
  return scope?.trim() || "local";
}

export function touchLruMapEntry<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
}

export function pruneTtlMap<K, V>(
  map: Map<K, V>,
  now: number,
  ttlMs: number,
  updatedAt: (value: V) => number,
  onDelete?: (key: K, value: V) => void,
): void {
  for (const [key, entry] of map) {
    if (now - updatedAt(entry) > ttlMs) {
      if (onDelete) onDelete(key, entry);
      else map.delete(key);
    }
  }
}

export function evictOldestMapEntries<K, V>(
  map: Map<K, V>,
  maxEntries: number,
  onDelete?: (key: K, value: V) => void,
): void {
  while (map.size > maxEntries) {
    const oldest = map.entries().next().value;
    if (!oldest) break;
    if (onDelete) onDelete(oldest[0], oldest[1]);
    else map.delete(oldest[0]);
  }
}
