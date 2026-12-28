export type FieldPath = readonly (string | number)[];

export interface FieldIssue {
  path: FieldPath;
  message: string;
}

/** steps[2].body.value, with quotes around keys that are not plain names. */
export function formatFieldPath(path: FieldPath): string {
  let out = "";
  for (const part of path) {
    if (typeof part === "number") out += "[" + part + "]";
    else if (/^[A-Za-z_$][\w$]*$/.test(part)) out += (out === "" ? "" : ".") + part;
    else out += "[" + JSON.stringify(part) + "]";
  }
  return out === "" ? "(root)" : out;
}

interface Frame {
  /** Keys seen so far in an object. null for an array. */
  keys: Set<string> | null;
  segment: string | number;
}

function endOfString(text: string, start: number): number {
  let index = start + 1;
  while (text[index] !== '"') index += text[index] === "\\" ? 2 : 1;
  return index;
}

/**
 * Whether TypeScript and serde_json read this JSON number as the same value.
 * - 1.0, 1e3 and -0 are floats in Rust and integers here, so a number must be spelled as JSON.stringify writes it.
 * - serde_json reads an integer that fits i64 or u64 exactly, and here it becomes a double. The spelling does not
 *   show the difference: 1000000000000000100 keeps it, but the double is 1000000000000000128.
 * - serde_json reads any other number as a double too. Its float_roundtrip feature is needed for that, because
 *   some fractions come out one bit off without it.
 */
function isPortableNumber(literal: string): boolean {
  const value = Number(literal);
  if (String(value) !== literal) return false;
  if (!/^-?\d+$/.test(literal)) return true;
  const exact = BigInt(literal);
  const isExactInRust = exact >= -(2n ** 63n) && exact < 2n ** 64n;
  return !isExactInRust || exact === BigInt(value);
}

/** serde_json stops at 128 levels. */
const MAX_DEPTH = 100;

/**
 * Valid JSON that would lose something on the way in, or that serde_json reads differently.
 * - JSON.parse keeps only the last of two equal keys, which could hide a field from the schema.
 * - Zod drops a "__proto__" key from a map.
 * - Numbers, see isPortableNumber.
 * - Rust strings cannot hold half of a surrogate pair, and serde_json refuses deep nesting.
 */
function findUnportableJson(text: string): FieldIssue[] {
  const issues: FieldIssue[] = [];
  const frames: Frame[] = [];
  const numberPattern = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  let keyNext = false;
  const path = () => frames.map((frame) => frame.segment);
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    const top = frames.at(-1);
    if ((char === "{" || char === "[") && frames.length === MAX_DEPTH) {
      issues.push({ path: path().slice(0, 6), message: "is nested deeper than " + MAX_DEPTH + " levels" });
      return issues;
    }
    if (char === "{") {
      frames.push({ keys: new Set(), segment: "" });
      keyNext = true;
    } else if (char === "[") {
      frames.push({ keys: null, segment: 0 });
      keyNext = false;
    } else if (char === "}" || char === "]") {
      frames.pop();
      keyNext = false;
    } else if (char === "," && top) {
      keyNext = top.keys !== null;
      if (typeof top.segment === "number" && top.keys === null) top.segment++;
    } else if (char === '"') {
      const end = endOfString(text, index);
      const literal = text.slice(index, end + 1);
      const content = keyNext || literal.includes("\\") ? (JSON.parse(literal) as string) : literal;
      if (keyNext && top?.keys) {
        top.segment = content;
        if (top.keys.has(content)) issues.push({ path: path(), message: "duplicate key" });
        if (content === "__proto__") issues.push({ path: path(), message: "this key is not allowed" });
        top.keys.add(content);
        keyNext = false;
      }
      if (!content.isWellFormed()) issues.push({ path: path(), message: "contains half of a surrogate pair" });
      index = end;
    } else if (char === "-" || (char >= "0" && char <= "9")) {
      numberPattern.lastIndex = index;
      const match = numberPattern.exec(text)!;
      if (!isPortableNumber(match[0])) {
        issues.push({ path: path(), message: "number " + match[0].slice(0, 40) + " is not read the same way in TypeScript and Rust, write it as JSON.stringify does or as a string" });
      }
      index += match[0].length - 1;
    }
  }
  return issues;
}

export interface StrictJson {
  value: unknown;
  issues: FieldIssue[];
}

function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

const NOT_UTF8: StrictJson = { value: undefined, issues: [{ path: [], message: "is not valid UTF-8" }] };

function parseText(text: string): StrictJson {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { value: undefined, issues: [{ path: [], message: "is not valid JSON: " + (error as Error).message }] };
  }
  return { value, issues: findUnportableJson(text) };
}

/** Parse UTF-8 JSON and refuse what TypeScript and Rust would not read alike. */
export function parseStrictJson(bytes: Uint8Array): StrictJson {
  const text = decodeUtf8(bytes);
  return text === null ? NOT_UTF8 : parseText(text);
}

/** The same for JSON Lines. The value is the list of lines. A last line without a newline was cut off. */
export function parseStrictJsonLines(bytes: Uint8Array): StrictJson {
  const text = decodeUtf8(bytes);
  if (text === null) return NOT_UTF8;
  const lines = text.split("\n");
  if (lines.pop() !== "") return { value: undefined, issues: [{ path: [lines.length], message: "the last line has no newline, so it may be cut off" }] };
  const parsed = lines.map(parseText);
  return {
    value: parsed.map((line) => line.value),
    issues: parsed.flatMap((line, index) => line.issues.map((issue) => ({ ...issue, path: [index, ...issue.path] }))),
  };
}
