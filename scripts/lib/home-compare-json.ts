import { createHash } from "node:crypto";

export type OrderedJsonValue =
  | null
  | boolean
  | number
  | string
  | OrderedJsonArray
  | OrderedJsonObject;

export interface OrderedJsonArray {
  readonly kind: "array";
  readonly items: readonly OrderedJsonValue[];
}

export interface OrderedJsonObject {
  readonly kind: "object";
  readonly entries: readonly (readonly [string, OrderedJsonValue])[];
}

const SENSITIVE_KEY_RE =
  /(?:api[_-]?key|token|secret|password|authorization|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|cookie)/i;
const ENV_REF_RE = /^(?:\$\{[A-Za-z0-9_]+\}|\$[A-Za-z0-9_]+)$/;

export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key);
}

export function redactForReport(value: unknown, inheritedSensitive = false): unknown {
  if (typeof value === "string") {
    if (inheritedSensitive && !ENV_REF_RE.test(value)) {
      return `<redacted:sha256:${sha256Hex(value).slice(0, 12)}>`;
    }
    return value.length > 200 ? `${value.slice(0, 120)}...<len:${value.length}>` : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactForReport(item, inheritedSensitive));
  }
  if (value !== null && typeof value === "object") {
    if ("kind" in value && (value as { kind?: unknown }).kind === "array" && "items" in value) {
      return ((value as OrderedJsonArray).items).map((item) => redactForReport(item, inheritedSensitive));
    }
    if ("kind" in value && (value as { kind?: unknown }).kind === "object" && "entries" in value) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of (value as OrderedJsonObject).entries) {
        out[k] = redactForReport(v, inheritedSensitive || isSensitiveKey(k));
      }
      return out;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactForReport(v, inheritedSensitive || isSensitiveKey(k));
    }
    return out;
  }
  return value;
}

class OrderedJsonParser {
  private pos = 0;

  constructor(private readonly text: string) {}

  parseRoot(): OrderedJsonValue {
    this.skipWs();
    const value = this.parseValue("");
    this.skipWs();
    if (this.pos !== this.text.length) {
      throw new Error(`Unexpected trailing character at offset ${this.pos}`);
    }
    return value;
  }

  private skipWs(): void {
    while (this.pos < this.text.length) {
      const ch = this.text.charCodeAt(this.pos);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) this.pos += 1;
      else break;
    }
  }

  private parseValue(ptr: string): OrderedJsonValue {
    this.skipWs();
    if (this.pos >= this.text.length) throw new Error(`Unexpected end of JSON at ${ptr || "/"}`);
    const ch = this.text[this.pos]!;
    if (ch === "{") return this.parseObject(ptr);
    if (ch === "[") return this.parseArray(ptr);
    if (ch === '"') return this.parseString();
    if (ch === "t") return this.parseLiteral("true", true);
    if (ch === "f") return this.parseLiteral("false", false);
    if (ch === "n") return this.parseLiteral("null", null);
    if (ch === "-" || (ch >= "0" && ch <= "9")) return this.parseNumber();
    throw new Error(`Unexpected token "${ch}" at offset ${this.pos}`);
  }

  private parseLiteral<T extends boolean | null>(word: string, result: T): T {
    if (!this.text.startsWith(word, this.pos)) {
      throw new Error(`Expected ${word} at offset ${this.pos}`);
    }
    this.pos += word.length;
    return result;
  }

  private parseString(): string {
    const start = this.pos;
    if (this.text[this.pos] !== '"') throw new Error(`Expected '"' at offset ${this.pos}`);
    this.pos += 1;
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos]!;
      if (ch === '"') {
        this.pos += 1;
        return JSON.parse(this.text.slice(start, this.pos)) as string;
      }
      if (ch === "\\") {
        this.pos += 2;
        continue;
      }
      if (ch.charCodeAt(0) < 0x20) {
        throw new Error(`Unescaped control character in string at offset ${this.pos}`);
      }
      this.pos += 1;
    }
    throw new Error(`Unterminated string starting at offset ${start}`);
  }

  private parseNumber(): number {
    const rest = this.text.slice(this.pos);
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(rest);
    if (!match) throw new Error(`Invalid number at offset ${this.pos}`);
    this.pos += match[0].length;
    const value = Number(match[0]);
    if (!Number.isFinite(value)) throw new Error(`Non-finite number "${match[0]}"`);
    return value;
  }

  private parseArray(ptr: string): OrderedJsonArray {
    this.pos += 1;
    this.skipWs();
    const items: OrderedJsonValue[] = [];
    if (this.text[this.pos] === "]") {
      this.pos += 1;
      return { kind: "array", items };
    }
    while (true) {
      items.push(this.parseValue(`${ptr}/${items.length}`));
      this.skipWs();
      const ch = this.text[this.pos];
      if (ch === ",") {
        this.pos += 1;
        continue;
      }
      if (ch === "]") {
        this.pos += 1;
        return { kind: "array", items };
      }
      throw new Error(`Expected ',' or ']' at offset ${this.pos}`);
    }
  }

  private parseObject(ptr: string): OrderedJsonObject {
    this.pos += 1;
    this.skipWs();
    const entries: [string, OrderedJsonValue][] = [];
    const seen = new Set<string>();
    if (this.text[this.pos] === "}") {
      this.pos += 1;
      return { kind: "object", entries };
    }
    while (true) {
      this.skipWs();
      const key = this.parseString();
      if (seen.has(key)) {
        throw new Error(`Duplicate key "${key}" at ${ptr || "/"}`);
      }
      seen.add(key);
      this.skipWs();
      if (this.text[this.pos] !== ":") throw new Error(`Expected ':' at offset ${this.pos}`);
      this.pos += 1;
      const escaped = key.replaceAll("~", "~0").replaceAll("/", "~1");
      const val = this.parseValue(`${ptr}/${escaped}`);
      entries.push([key, val]);
      this.skipWs();
      const ch = this.text[this.pos];
      if (ch === ",") {
        this.pos += 1;
        continue;
      }
      if (ch === "}") {
        this.pos += 1;
        return { kind: "object", entries };
      }
      throw new Error(`Expected ',' or '}' at offset ${this.pos}`);
    }
  }
}

/** Parses JSON preserving exact raw key order (including numeric keys) and rejecting duplicates. */
export function parseOrderedJson(raw: string): OrderedJsonValue {
  const clean = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  return new OrderedJsonParser(clean).parseRoot();
}

export type HomeDiffSection = "config" | "generation" | "usage" | "state";

export type HomeDiffKind =
  | "missing_file"
  | "extra_file"
  | "file_type_mismatch"
  | "parse_error"
  | "key_order_mismatch"
  | "missing_key"
  | "extra_key"
  | "value_mismatch"
  | "type_mismatch"
  | "array_length_mismatch"
  | "generation_mismatch"
  | "usage_row_count_mismatch"
  | "usage_schema_error"
  | "redacted_state_mismatch";

export interface HomeDiffEntry {
  readonly section: HomeDiffSection;
  readonly file: string;
  readonly path: string;
  readonly kind: HomeDiffKind;
  readonly message: string;
  readonly left?: unknown;
  readonly right?: unknown;
}

const LOOPBACK_URL_PORT_RE = /^(https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])):(\d+)(\/.*)?$/i;

export const joinPtr = (base: string, seg: string): string =>
  `${base}/${seg.replaceAll("~", "~0").replaceAll("/", "~1")}`;

export function pushDiff(
  diffs: HomeDiffEntry[],
  section: HomeDiffSection,
  file: string,
  path: string,
  kind: HomeDiffKind,
  message: string,
  left?: unknown,
  right?: unknown,
): void {
  diffs.push({
    section,
    file,
    path,
    kind,
    message,
    ...(left !== undefined ? { left } : {}),
    ...(right !== undefined ? { right } : {}),
  });
}

function normalizeConfigValue(value: OrderedJsonValue, keyPath: string, normalizePorts: boolean): OrderedJsonValue {
  if (!normalizePorts) return value;
  if (keyPath === "/port" && typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 65535) {
    return "<volatile:port>";
  }
  if (typeof value === "string" && keyPath.endsWith("/baseUrl") && LOOPBACK_URL_PORT_RE.test(value)) {
    return value.replace(LOOPBACK_URL_PORT_RE, "$1:<volatile:port>$3");
  }
  return value;
}

function orderedType(v: OrderedJsonValue): string {
  if (v === null) return "null";
  if (typeof v === "object") return v.kind;
  return typeof v;
}

export function diffOrderedValues(
  section: HomeDiffSection,
  file: string,
  pointer: string,
  left: OrderedJsonValue,
  right: OrderedJsonValue,
  diffs: HomeDiffEntry[],
  opts: { checkKeyOrder: boolean; normalizeConfigPorts: boolean; sensitive: boolean },
): void {
  const a = section === "config" ? normalizeConfigValue(left, pointer, opts.normalizeConfigPorts) : left;
  const b = section === "config" ? normalizeConfigValue(right, pointer, opts.normalizeConfigPorts) : right;
  if (a === b || (typeof a === "number" && typeof b === "number" && Object.is(a, b))) return;
  const path = pointer || "/";

  if (typeof a === "object" && a !== null && a.kind === "array" && typeof b === "object" && b !== null && b.kind === "array") {
    if (a.items.length !== b.items.length) {
      pushDiff(diffs, section, file, path, "array_length_mismatch", `Array length mismatch at ${path}: ${a.items.length} vs ${b.items.length}`, a.items.length, b.items.length);
    }
    const len = Math.min(a.items.length, b.items.length);
    for (let i = 0; i < len; i += 1) {
      diffOrderedValues(section, file, joinPtr(pointer, String(i)), a.items[i]!, b.items[i]!, diffs, opts);
    }
    return;
  }

  if (typeof a === "object" && a !== null && a.kind === "object" && typeof b === "object" && b !== null && b.kind === "object") {
    const leftMap = new Map(a.entries);
    const rightMap = new Map(b.entries);
    const leftKeys = a.entries.map(([k]) => k);
    const rightKeys = b.entries.map(([k]) => k);
    for (const key of leftKeys) {
      if (!rightMap.has(key)) {
        pushDiff(diffs, section, file, joinPtr(pointer, key), "missing_key", `Key "${key}" missing in right ${file}`, redactForReport(leftMap.get(key), opts.sensitive || isSensitiveKey(key)));
      }
    }
    for (const key of rightKeys) {
      if (!leftMap.has(key)) {
        pushDiff(diffs, section, file, joinPtr(pointer, key), "extra_key", `Key "${key}" missing in left ${file}`, undefined, redactForReport(rightMap.get(key), opts.sensitive || isSensitiveKey(key)));
      }
    }
    const sharedLeft = leftKeys.filter((k) => rightMap.has(k));
    const sharedRight = rightKeys.filter((k) => leftMap.has(k));
    if (opts.checkKeyOrder && sharedLeft.some((k, idx) => k !== sharedRight[idx])) {
      pushDiff(diffs, section, file, path, "key_order_mismatch", `Key order mismatch at ${path} in ${file}`, sharedLeft, sharedRight);
    }
    for (const key of sharedLeft) {
      diffOrderedValues(section, file, joinPtr(pointer, key), leftMap.get(key)!, rightMap.get(key)!, diffs, {
        ...opts,
        sensitive: opts.sensitive || isSensitiveKey(key),
      });
    }
    return;
  }

  const [lt, rt] = [orderedType(a), orderedType(b)];
  if (lt !== rt) {
    pushDiff(diffs, section, file, path, "type_mismatch", `Type mismatch at ${path} in ${file}: ${lt} vs ${rt}`, redactForReport(a, opts.sensitive), redactForReport(b, opts.sensitive));
    return;
  }
  pushDiff(diffs, section, file, path, "value_mismatch", `Value mismatch at ${path} in ${file}`, redactForReport(a, opts.sensitive), redactForReport(b, opts.sensitive));
}

export function fromPlainJson(value: unknown): OrderedJsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return { kind: "array", items: value.map(fromPlainJson) };
  }
  if (typeof value === "object") {
    return {
      kind: "object",
      entries: Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, fromPlainJson(v)] as const),
    };
  }
  return null;
}
