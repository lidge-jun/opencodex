import type { JsonValue } from "../schema";

/**
 * JSON text as a tree that still shows what JSON.parse drops. Two texts have equal views only when they are
 * equal byte for byte.
 * - Key order is listed per object, under the object's JSON Pointer.
 * - A number or string that is not spelled the way JSON.stringify writes it keeps its spelling, so 42.0
 *   becomes {"$number": "42.0"} and differs from 42.
 */
export interface JsonView {
  format: "json";
  value: JsonValue;
  /** The keys of every object with two or more keys, in the order they were written. */
  keyOrder: { [pointer: string]: string[] };
}

/** Sees each value that is not an object or array and may replace it. */
export type LeafHook = (pointer: string, value: string | number | boolean | null) => JsonValue;

const MAX_DEPTH = 100;
const RESERVED_KEYS: ReadonlySet<string> = new Set(["$number", "$string", "__proto__"]);
const NUMBER = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const STRING = /"[^"\\]*(?:\\.[^"\\]*)*"/y;

/** Raised for JSON that the tree cannot represent without a loss. The caller then compares the plain text. */
class NotRepresentable extends Error {}

export function escapePointerPart(part: string): string {
  return part.replaceAll("~", "~0").replaceAll("/", "~1");
}

/** The view of a text, or null when it is not compact JSON that the view can represent exactly. */
export function viewJson(text: string, leaf: LeafHook): JsonView | null {
  try {
    JSON.parse(text);
  } catch {
    return null;
  }
  const keyOrder: JsonView["keyOrder"] = {};
  let index = 0;

  const token = (pattern: RegExp): string => {
    pattern.lastIndex = index;
    const match = pattern.exec(text);
    // Whitespace between tokens ends up here too: the tree has no place for it.
    if (match === null) throw new NotRepresentable();
    index += match[0].length;
    return match[0];
  };
  const take = (char: string): boolean => {
    if (text[index] !== char) return false;
    index++;
    return true;
  };
  const key = (seen: Set<string>): string => {
    const literal = token(STRING);
    const decoded = JSON.parse(literal) as string;
    if (JSON.stringify(decoded) !== literal || seen.has(decoded) || RESERVED_KEYS.has(decoded)) throw new NotRepresentable();
    seen.add(decoded);
    return decoded;
  };

  const read = (pointer: string, depth: number): JsonValue => {
    if (depth > MAX_DEPTH) throw new NotRepresentable();
    if (take("{")) {
      const out: { [key: string]: JsonValue } = {};
      const keys = new Set<string>();
      if (take("}")) return out;
      do {
        const name = key(keys);
        if (!take(":")) throw new NotRepresentable();
        out[name] = read(pointer + "/" + escapePointerPart(name), depth + 1);
      } while (take(","));
      if (!take("}")) throw new NotRepresentable();
      if (keys.size > 1) keyOrder[pointer] = [...keys];
      return out;
    }
    if (take("[")) {
      const out: JsonValue[] = [];
      if (take("]")) return out;
      do out.push(read(pointer + "/" + out.length, depth + 1)); while (take(","));
      if (!take("]")) throw new NotRepresentable();
      return out;
    }
    if (text[index] === '"') {
      const literal = token(STRING);
      const decoded = JSON.parse(literal) as string;
      return JSON.stringify(decoded) === literal ? leaf(pointer, decoded) : { $string: literal };
    }
    for (const word of ["true", "false", "null"] as const) {
      if (text.startsWith(word, index)) {
        index += word.length;
        return leaf(pointer, word === "null" ? null : word === "true");
      }
    }
    const literal = token(NUMBER);
    const value = Number(literal);
    return String(value) === literal ? leaf(pointer, value) : { $number: literal };
  };

  try {
    const value = read("", 0);
    return index === text.length ? { format: "json", value, keyOrder } : null;
  } catch (error) {
    if (error instanceof NotRepresentable) return null;
    throw error;
  }
}
