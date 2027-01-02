import { Buffer } from "node:buffer";

const NEEDS_JSON_ESCAPE_OR_SURROGATE = /["\\\x00-\x1f\ud800-\udfff]/;
const HAS_WIDE_CHAR = /[^\x00-\xff]/;

type WalkFrame =
  | { kind: "array"; value: readonly unknown[]; index: number }
  | { kind: "object"; value: Record<string, unknown>; keys: readonly string[]; index: number; wrote: boolean };

function applyToJson(value: unknown, key: string): unknown {
  if ((typeof value === "object" && value !== null) || typeof value === "bigint") {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") return toJSON.call(value, key);
  }
  return value;
}

function measureJsonString(text: string, countWideExtra: boolean): { jsonBytes: number; extra: number } {
  if (!NEEDS_JSON_ESCAPE_OR_SURROGATE.test(text)) {
    const rawUtf8 = Buffer.byteLength(text, "utf8");
    const extra = countWideExtra && rawUtf8 > text.length && HAS_WIDE_CHAR.test(text)
      ? Math.max(0, text.length * 2 - rawUtf8)
      : 0;
    return { jsonBytes: rawUtf8 + 2, extra };
  }
  let jsonBytes = 2;
  let rawUtf8 = 0;
  let hasWide = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      rawUtf8 += 1;
      if (code === 0x22 || code === 0x5c || code === 8 || code === 9 || code === 10 || code === 12 || code === 13) {
        jsonBytes += 2;
      } else if (code < 0x20) {
        jsonBytes += 6;
      } else {
        jsonBytes += 1;
      }
    } else if (code < 0x800) {
      if (code > 0xff) hasWide = true;
      rawUtf8 += 2;
      jsonBytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      hasWide = true;
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        rawUtf8 += 4;
        jsonBytes += 4;
        i++;
      } else {
        rawUtf8 += 3;
        jsonBytes += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      hasWide = true;
      rawUtf8 += 3;
      jsonBytes += 6;
    } else {
      hasWide = true;
      rawUtf8 += 3;
      jsonBytes += 3;
    }
  }
  const extra = countWideExtra && hasWide ? Math.max(0, text.length * 2 - rawUtf8) : 0;
  return { jsonBytes, extra };
}

function isOmittedJsonValue(value: unknown): boolean {
  return value === undefined || typeof value === "function" || typeof value === "symbol";
}

function measureJsonValue(root: unknown, countWideExtra: boolean): { sizeBytes: number; serializedBytes: number } | null {
  try {
    const initial = applyToJson(root, "");
    if (isOmittedJsonValue(initial)) return null;
    let serializedBytes = 0;
    let extra = 0;
    const stack: WalkFrame[] = [];
    const ancestors = new Set<object>();

    const visit = (value: unknown): void => {
      if (value === null) { serializedBytes += 4; return; }
      const kind = typeof value;
      if (kind === "string") {
        const measured = measureJsonString(value as string, countWideExtra);
        serializedBytes += measured.jsonBytes;
        extra += measured.extra;
        return;
      }
      if (kind === "number") {
        serializedBytes += Number.isFinite(value) ? String(value).length : 4;
        return;
      }
      if (kind === "boolean") { serializedBytes += value ? 4 : 5; return; }
      if (kind === "bigint") throw new TypeError("Do not know how to serialize a BigInt");
      if (value instanceof Number) {
        const num = Number(value);
        serializedBytes += Number.isFinite(num) ? String(num).length : 4;
        return;
      }
      if (value instanceof String) {
        serializedBytes += measureJsonString(String(value), false).jsonBytes;
        return;
      }
      if (value instanceof Boolean) { serializedBytes += value.valueOf() ? 4 : 5; return; }
      const container = value as object;
      if (ancestors.has(container)) throw new TypeError("Converting circular structure to JSON");
      ancestors.add(container);
      serializedBytes += 2;
      if (Array.isArray(container)) {
        stack.push({ kind: "array", value: container, index: 0 });
      } else {
        const record = container as Record<string, unknown>;
        stack.push({ kind: "object", value: record, keys: Object.keys(record), index: 0, wrote: false });
      }
    };

    visit(initial);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      if (frame.kind === "array") {
        if (frame.index >= frame.value.length) {
          ancestors.delete(frame.value);
          stack.pop();
          continue;
        }
        const index = frame.index++;
        if (index > 0) serializedBytes += 1;
        const resolved = applyToJson(frame.value[index], String(index));
        if (isOmittedJsonValue(resolved)) serializedBytes += 4;
        else visit(resolved);
        continue;
      }
      let emitted = false;
      while (frame.index < frame.keys.length) {
        const key = frame.keys[frame.index++]!;
        const resolved = applyToJson(frame.value[key], key);
        if (isOmittedJsonValue(resolved)) continue;
        if (frame.wrote) serializedBytes += 1;
        frame.wrote = true;
        serializedBytes += measureJsonString(key, false).jsonBytes + 1;
        visit(resolved);
        emitted = true;
        break;
      }
      if (!emitted) {
        ancestors.delete(frame.value);
        stack.pop();
      }
    }
    return { sizeBytes: serializedBytes + extra, serializedBytes };
  } catch {
    return null;
  }
}

export function jsonSerializedBytes(value: unknown): number | null {
  return measureJsonValue(value, false)?.serializedBytes ?? null;
}

export function jsonResidentBytes(value: unknown): { sizeBytes: number; serializedBytes: number } | null {
  return measureJsonValue(value, true);
}
