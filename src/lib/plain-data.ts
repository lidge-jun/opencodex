/** A copy, or a refusal. A union rather than a nullable value, because null is copyable data. */
export type PlainDataCopy<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };

const REFUSED = Symbol("refused");

export function copyPlainData<T>(value: T): PlainDataCopy<T> {
  const copied = copyValue(value, new Set());
  return copied === REFUSED ? { ok: false } : { ok: true, value: copied as T };
}

/**
 * A stable string for comparing two plain-data values.
 *
 * Tagged containers and key-sorted entry pairs, because property order is observable through
 * serialization and two values that differ only in it are the same value.
 */
export function canonicalPlainData(value: unknown): string {
  return JSON.stringify(sorted(value));
}

/** Own enumerable string keys, with null in the position of any key that is an accessor. */
export function ownDataKeys(value: Record<string, unknown>): Array<string | null> {
  return Object.keys(value).map(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor !== undefined && descriptor.get === undefined && descriptor.set === undefined ? key : null;
  });
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Copy one JSON-shaped value through property descriptors, or return `REFUSED` for anything else. */
function copyValue(value: unknown, seen: Set<object>): unknown {
  if (value === null) return null;
  const type = typeof value;
  if (type === "string" || type === "boolean") return value;
  if (type === "number") return Number.isFinite(value as number) ? value : REFUSED;
  if (type !== "object") return REFUSED;
  const object = value as object;
  if (seen.has(object)) return REFUSED;
  seen.add(object);
  try {
    if (Array.isArray(object)) return copyArray(object, seen);
    if (!isPlainObject(object)) return REFUSED;
    const copied: Record<string, unknown> = {};
    for (const key of ownDataKeys(object)) {
      if (key === null) return REFUSED;
      const entry = (object as Record<string, unknown>)[key];
      if (entry === undefined) continue;
      const item = copyValue(entry, seen);
      if (item === REFUSED) return REFUSED;
      Object.defineProperty(copied, key, { value: item, enumerable: true, writable: true, configurable: true });
    }
    return copied;
  } finally {
    seen.delete(object);
  }
}

function copyArray(source: unknown[], seen: Set<object>): unknown {
  const copied: unknown[] = [];
  for (let index = 0; index < source.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(source, index);
    // A hole is written as null, which is what a reader of the serialized value would find there.
    if (descriptor === undefined) { copied.push(null); continue; }
    if (descriptor.get !== undefined || descriptor.set !== undefined) return REFUSED;
    if (descriptor.value === undefined) { copied.push(null); continue; }
    const item = copyValue(descriptor.value, seen);
    if (item === REFUSED) return REFUSED;
    copied.push(item);
  }
  return copied;
}

/** Rebuild a value with tagged arrays and objects and key-sorted object entries for comparison. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return ["array", value.map(sorted)];
  if (value !== null && typeof value === "object") {
    return ["object", Object.keys(value as Record<string, unknown>)
      .sort()
      .map(key => [key, sorted((value as Record<string, unknown>)[key])])];
  }
  return value;
}
