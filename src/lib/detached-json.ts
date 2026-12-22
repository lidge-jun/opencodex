import { jsonStringPartsUtf8Bytes } from "./json-byte-size";

type Container = unknown[] | Record<string, unknown>;
type Frame = { source: Container; copy: Container; keys: readonly string[] | undefined; index: number };

/**
 * Copy plain JSON data into new containers, as a JSON.stringify/JSON.parse round trip would, while
 * sharing the immutable string values instead of duplicating them. Neither side can observe a later
 * mutation of the other.
 *
 * `admit` receives the serialized size of what each container adds (punctuation, keys and
 * non-string values) before that container is copied, so a budget can refuse the copy first.
 * The walk is iterative because caller-controlled data can nest deeper than the call stack.
 */
export function detachJson<T>(value: T, admit: (bytes: number) => void): T {
  const stack: Frame[] = [];
  const copyOf = (item: unknown): unknown => {
    if (item === null || typeof item === "string" || typeof item === "boolean") return item;
    // JSON has no NaN, Infinity or negative zero.
    if (typeof item === "number") return Number.isFinite(item) ? item + 0 : null;
    if (typeof item !== "object") throw new TypeError("Expected plain JSON data to detach");
    const source = item as Container;
    const keys = Array.isArray(source) ? undefined : Object.keys(source).filter(key => source[key] !== undefined);
    admit(containerBytes(source, keys));
    const copy: Container = keys ? {} : new Array((source as unknown[]).length);
    stack.push({ source, copy, keys, index: 0 });
    return copy;
  };
  const detached = copyOf(value);
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    const { source, copy, keys } = frame;
    if (frame.index >= (keys ?? (source as unknown[])).length) { stack.pop(); continue; }
    const index = frame.index++;
    if (!keys) { (copy as unknown[])[index] = copyOf((source as unknown[])[index] ?? null); continue; }
    const key = keys[index]!;
    const child = copyOf((source as Record<string, unknown>)[key]);
    // JSON.parse makes `__proto__` an own property; plain assignment would set the prototype.
    if (key === "__proto__") Object.defineProperty(copy, key, { value: child, writable: true, enumerable: true, configurable: true });
    else (copy as Record<string, unknown>)[key] = child;
  }
  return detached as T;
}

function containerBytes(source: Container, keys: readonly string[] | undefined): number {
  const length = keys ? keys.length : (source as unknown[]).length;
  let bytes = 2 + Math.max(0, length - 1);
  for (let index = 0; index < length; index++) {
    const item = keys ? (source as Record<string, unknown>)[keys[index]!] : (source as unknown[])[index];
    if (keys) bytes += jsonStringPartsUtf8Bytes([keys[index]!]) + 1;
    if (typeof item === "string") bytes += 2;
    else if (typeof item === "number") bytes += Number.isFinite(item) ? String(item).length : 4;
    else if (typeof item === "boolean") bytes += item ? 4 : 5;
    else if (item === null || item === undefined) bytes += 4;
  }
  return bytes;
}
