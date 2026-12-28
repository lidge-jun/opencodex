#!/usr/bin/env bun
/**
 * Real-Bun JavaScript semantics corpus generator.
 *
 * This file is intentionally self-contained. It may read package.json for the pinned Bun policy, but it
 * must never import src/ or a native engine crate. `--write` records answers from this Bun process and
 * `--check` reruns every operation and compares the canonical corpus bytes.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export type Encoded =
  | { type: "undefined" }
  | { type: "null" }
  | { type: "boolean"; value: boolean }
  | { type: "number"; value: string }
  | { type: "string"; value: string }
  | { type: "string-code-units"; value: number[] }
  | { type: "bytes"; value: number[] }
  | { type: "array"; value: Encoded[] }
  | { type: "object"; value: Record<string, Encoded> }
  | { type: "json-text"; value: string };

export interface Disposition {
  status: "supported" | "unsupported";
  owner?: string;
  phase?: string;
  reason?: string;
}

export interface CorpusCase {
  id: string;
  semantics: string;
  operation: string;
  input: Record<string, unknown>;
  expect: Encoded;
  expectSha256: string;
  rust: Disposition;
}

export interface Corpus {
  version: 1;
  generatedBy: string;
  policy: { bunPin: string; timezone: "UTC"; locale: "en-US-u-ca-gregory-nu-latn" };
  cases: CorpusCase[];
}

const ROOT = resolve(import.meta.dir, "..", "..", "..", "..");
const CORPUS_PATH = join(import.meta.dir, "corpus.json");
const packageJson = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
  testRunnerBun?: string;
};
const BUN_PIN = packageJson.testRunnerBun ?? "";
const LOCALE = "en-US-u-ca-gregory-nu-latn";

function assertPinnedBun(): void {
  if (Bun.version !== BUN_PIN) throw new Error(`JavaScript semantics corpus requires Bun ${BUN_PIN}, got ${Bun.version}`);
}

function numberTag(value: number): Encoded {
  if (Number.isNaN(value)) return { type: "number", value: "NaN" };
  if (value === Infinity) return { type: "number", value: "Infinity" };
  if (value === -Infinity) return { type: "number", value: "-Infinity" };
  if (Object.is(value, -0)) return { type: "number", value: "-0" };
  return { type: "number", value: String(value) };
}

function codeUnits(value: string): number[] {
  return Array.from({ length: value.length }, (_, index) => value.charCodeAt(index));
}

function isEncoded(value: unknown): value is Encoded {
  return value !== null && typeof value === "object" && "type" in value
    && ["undefined", "null", "boolean", "number", "string", "string-code-units", "bytes", "array", "object", "json-text"].includes((value as { type?: unknown }).type as string);
}

function encode(value: unknown): Encoded {
  if (isEncoded(value)) return value;
  if (value === undefined) return { type: "undefined" };
  if (value === null) return { type: "null" };
  if (typeof value === "boolean") return { type: "boolean", value };
  if (typeof value === "number") return numberTag(value);
  if (typeof value === "string") {
    return value.isWellFormed() ? { type: "string", value } : { type: "string-code-units", value: codeUnits(value) };
  }
  if (value instanceof Uint8Array) return { type: "bytes", value: [...value] };
  if (Array.isArray(value)) return { type: "array", value: value.map(encode) };
  if (typeof value === "object") {
    const object: Record<string, Encoded> = {};
    for (const [key, field] of Object.entries(value)) object[key] = encode(field);
    return { type: "object", value: object };
  }
  throw new Error(`cannot encode ${typeof value}`);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([key, field]) => [key, canonicalize(field)]));
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function digest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function roundTripJson(value: unknown): string {
  return JSON.stringify(value);
}

function logicalInput(kind: string): unknown {
  if (kind === "undefined") return undefined;
  if (kind === "null") return null;
  if (kind === "empty") return "";
  if (kind === "zero") return 0;
  if (kind === "false") return false;
  if (kind === "nan") return NaN;
  throw new Error(`unknown logical value ${kind}`);
}

function formatParts(instant: string, timeZone: string): Record<string, string> {
  const parts = new Intl.DateTimeFormat(LOCALE, {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    second: "2-digit", hourCycle: "h23", timeZoneName: "longOffset",
  }).formatToParts(new Date(instant));
  return Object.fromEntries(parts.filter(part => part.type !== "literal").map(part => [part.type, part.value]));
}

function streamDecode(bytes: number[], split: number): { streaming: string; lossyPerChunk: string } {
  const source = new Uint8Array(bytes);
  const chunks = [source.slice(0, split), source.slice(split)];
  const decoder = new TextDecoder("utf-8");
  const streaming = decoder.decode(chunks[0], { stream: true }) + decoder.decode(chunks[1]);
  const lossyPerChunk = chunks.map(chunk => new TextDecoder("utf-8").decode(chunk)).join("");
  return { streaming, lossyPerChunk };
}

function regexResult(): unknown {
  const fullWidth = "１２３";
  const lines = "a\nb";
  return {
    asciiDigits: /\d+/.exec(fullWidth)?.[0] ?? null,
    fullWidthDigits: /[０-９]+/.exec(fullWidth)?.[0] ?? null,
    dot: lines.match(/./g),
    any: lines.match(/[\s\S]/g),
    lookahead: /foo(?=bar)/.exec("foobar")?.[0] ?? null,
    lookbehind: /(?<=foo)bar/.exec("foobar")?.[0] ?? null,
    backreference: /^(\w+) \1$/.test("go go"),
    largeInput: new RegExp("a".repeat(256)).test("a".repeat(256)),
  };
}

export function runCase(operation: string, input: Record<string, unknown>): Encoded {
  switch (operation) {
    case "numbers": {
      const values = (input.values as Array<{ name: string; literal: string }>).map(({ name, literal }) => {
        const value = Number(literal);
        return { name, value: numberTag(value), json: roundTripJson({ value }) };
      });
      return encode(values);
    }
    case "token-boundaries":
      return encode((input.tokens as Array<{ name: string; literal: string }>).map(({ name, literal }) => {
        const value = Number(literal);
        return { name, value: numberTag(value), json: roundTripJson({ id: value }) };
      }));
    case "rounding":
      return encode((input.values as Array<number | string>).map(raw => { const value = typeof raw === "string" ? Number(raw) : raw; return { input: numberTag(value), output: numberTag(Math.round(value)) }; }));
    case "logical": {
      const results = (input.kinds as string[]).map(kind => ({
        kind, or: encode(logicalInput(kind) || "fallback"), nullish: encode(logicalInput(kind) ?? "fallback"),
      }));
      return encode(results);
    }
    case "presence": {
      const value = input.present ? { value: input.value } : input.explicitNull ? { value: null } : {};
      return encode({ hasValue: Object.hasOwn(value, "value"), value: value.value });
    }
    case "json-properties": {
      const value = JSON.stringify({ a: undefined, b: null, c: NaN, d: Infinity });
      return encode({ text: value, array: JSON.stringify([undefined, null, NaN, Infinity]) });
    }
    case "json-order":
      return encode({ insertion: JSON.stringify({ z: 1, a: 1, m: 1 }), indices: JSON.stringify({ b: 1, 2: 1, 10: 1, 0: 1 }) });
    case "json-duplicate": {
      const parsed = JSON.parse(input.raw as string) as { x: number };
      return encode({ value: parsed.x, text: JSON.stringify(parsed) });
    }
    case "json-parse-surrogate":
      return encode(JSON.parse(input.raw as string));
    case "json-parse-duplicate": {
      const parsed = JSON.parse(input.raw as string) as Record<string, unknown>;
      return encode({ last: parsed.x, keys: Object.keys(parsed) });
    }
    case "utf16": {
      const value = input.value as string;
      return encode({ codeUnits: value.length, utf8Bytes: new TextEncoder().encode(value).length, scalars: [...value].length, slices: (input.slices as number[][]).map(([start, end]) => value.slice(start, end)), order: ["😀", "\uE000", "한", "e\u0301"].sort() });
    }
    case "whitespace-case": {
      const value = input.value as string;
      const dotted = input.dotted as string;
      return encode({ trimmed: value.trim(), lower: dotted.toLowerCase(), ascii: /\s/.test("\u00a0") });
    }
    case "regex":
      return encode(regexResult());
    case "ordering": {
      const map = new Map([["z", 1], ["a", 2], ["z", 3]]);
      const set = new Set(["z", "a", "z"]);
      const sorted = [10, 2, 1].sort();
      const repeats = Array.from({ length: 100 }, () => [10, 2, 1].sort().join(","));
      return encode({ map: [...map], set: [...set], sorted, stable: new Set(repeats).size === 1 });
    }
    case "date-timezone":
      return encode({ zone: input.zone, parts: formatParts(input.instant as string, input.zone as string), midnight: formatParts(input.midnight as string, input.zone as string), invalid: Number.isNaN(new Date(input.invalid as string).getTime()) });
    case "textdecoder": {
      const bytes = input.bytes as number[];
      return encode({ bomStripped: new TextDecoder("utf-8").decode(new Uint8Array([0xef, 0xbb, 0xbf, ...bytes])), splits: (input.splits as number[]).map(split => ({ split, ...streamDecode(bytes, split) })) });
    }
    default:
      throw new Error(`unknown semantics operation ${operation}`);
  }
}

const unsupported = (owner: string, phase: string, reason: string): Disposition => ({ status: "unsupported", owner, phase, reason });
const supported: Disposition = { status: "supported" };

interface Definition { id: string; semantics: string; operation: string; input: Record<string, unknown>; rust: Disposition }

const definitions: Definition[] = [
  { id: "S01.number_boundaries", semantics: "S01", operation: "numbers", input: { values: ["1.0", "-0", "1e21", "9007199254740991", "9007199254740992", "9007199254740993", "1e400"].map(literal => ({ name: literal, literal })) }, rust: supported },
  { id: "S01.token_id_boundaries", semantics: "S01", operation: "token-boundaries", input: { tokens: [{ name: "integer", literal: "42" }, { name: "float", literal: "42.5" }, { name: "unsafe-integer", literal: "9007199254740993" }] }, rust: unsupported("native/ocx-core-wasm", "future-parity-port", "Rust core has no token and identifier numeric-tag boundary") },
  { id: "S02.math_round_ties", semantics: "S02", operation: "rounding", input: { values: [-2.5, -1.5, -0.5, 0.5, 2.5, "NaN", "Infinity"] }, rust: supported },
  { id: "S03.logical_nullish", semantics: "S03", operation: "logical", input: { kinds: ["undefined", "null", "empty", "zero", "false", "nan"] }, rust: supported },
  { id: "S04.field_presence", semantics: "S04", operation: "presence", input: { present: false, explicitNull: false }, rust: supported },
  { id: "S04.field_null", semantics: "S04", operation: "presence", input: { present: false, explicitNull: true }, rust: supported },
  { id: "S04.field_value", semantics: "S04", operation: "presence", input: { present: true, value: 7 }, rust: supported },
  { id: "S05.json_undefined_nan", semantics: "S05", operation: "json-properties", input: {}, rust: unsupported("ocx-wire", "PH-14", "JSON property omission and non-finite serialization are owned by the planned wire layer") },
  { id: "S05.json_key_order", semantics: "S05", operation: "json-order", input: {}, rust: unsupported("ocx-wire", "PH-14", "serialized object key order is not preserved by serde_json") },
  { id: "S05.json_duplicate_last_wins", semantics: "S05", operation: "json-duplicate", input: { raw: '{"x":1,"x":2}' }, rust: unsupported("ocx-wire", "PH-14", "duplicate-key raw-byte policy is owned by the planned wire layer") },
  { id: "S06.parse_lone_surrogate", semantics: "S06", operation: "json-parse-surrogate", input: { raw: '"\\ud800"' }, rust: unsupported("ocx-wire", "PH-14", "lone-surrogate preservation is owned by the planned wire layer") },
  { id: "S06.parse_duplicate_keys", semantics: "S06", operation: "json-parse-duplicate", input: { raw: '{"x":1,"x":2}' }, rust: unsupported("ocx-wire", "PH-14", "duplicate-key parsing policy is owned by the planned wire layer") },
  { id: "S07.utf16_boundaries", semantics: "S07", operation: "utf16", input: { value: "😀한e\u0301", slices: [[0, 1], [0, 2], [2, 3], [3, 5]] }, rust: unsupported("native/ocx-core-wasm", "future-parity-port", "Rust core has no JavaScript UTF-16 string boundary") },
  { id: "S08.whitespace_casefold", semantics: "S08", operation: "whitespace-case", input: { value: "\ufeff \u00a0\t\nx", dotted: "İstanbul" }, rust: unsupported("native/ocx-core-wasm", "future-parity-port", "Rust core has no JavaScript whitespace and Unicode case-folding boundary") },
  { id: "S09.regex_boundaries", semantics: "S09", operation: "regex", input: {}, rust: unsupported("native/ocx-core-wasm", "future-parity-port", "Rust core has no JavaScript RegExp boundary") },
  { id: "S10.collection_order", semantics: "S10", operation: "ordering", input: {}, rust: unsupported("native/ocx-core-wasm", "future-parity-port", "Rust core has no JavaScript Map, Set, or default sort boundary") },
  { id: "S11.utc_time", semantics: "S11", operation: "date-timezone", input: { zone: "UTC", instant: "2026-12-27T00:00:00Z", midnight: "2026-12-28T00:00:00Z", invalid: "invalid" }, rust: unsupported("native/ocx-core-wasm", "future-parity-port", "Rust core has no JavaScript Intl time-zone boundary") },
  { id: "S11.seoul_midnight", semantics: "S11", operation: "date-timezone", input: { zone: "Asia/Seoul", instant: "2026-12-26T15:00:00Z", midnight: "2026-12-27T15:00:00Z", invalid: "2026-02-30T00:00:00Z" }, rust: unsupported("native/ocx-core-wasm", "future-parity-port", "Rust core has no JavaScript Intl time-zone boundary") },
  { id: "S11.new_york_dst_before", semantics: "S11", operation: "date-timezone", input: { zone: "America/New_York", instant: "2026-03-08T06:59:59Z", midnight: "2026-03-08T05:00:00Z", invalid: "not-a-date" }, rust: unsupported("native/ocx-core-wasm", "future-parity-port", "Rust core has no JavaScript DST boundary") },
  { id: "S11.new_york_dst_after", semantics: "S11", operation: "date-timezone", input: { zone: "America/New_York", instant: "2026-11-01T06:00:00Z", midnight: "2026-11-01T04:00:00Z", invalid: "invalid" }, rust: unsupported("native/ocx-core-wasm", "future-parity-port", "Rust core has no JavaScript DST boundary") },
  ...(["A", "é", "한", "😀"] as const).map((value, index) => {
    const bytes = [...new TextEncoder().encode(value)];
    return { id: `S19.textdecoder_split_${index + 1}byte`, semantics: "S19", operation: "textdecoder", input: { bytes, splits: Array.from({ length: bytes.length + 1 }, (_, split) => split) }, rust: unsupported("native/ocx-protocol", "future-parity-port", "Utf8StreamDecoder is crate-private and ocx-core-wasm has no adapter") };
  }),
];

function makeCorpus(): Corpus {
  const cases = definitions.map(definition => {
    const expect = runCase(definition.operation, definition.input);
    return { ...definition, expect, expectSha256: digest(expect) };
  });
  return { version: 1, generatedBy: "native/ocx-e2e/vectors/js-semantics/generate.ts", policy: { bunPin: `package.json:testRunnerBun=${BUN_PIN}`, timezone: "UTC", locale: LOCALE }, cases };
}

function withPinnedEnvironment<T>(work: () => T): T {
  const previous = process.env.TZ;
  process.env.TZ = "UTC";
  try { return work(); }
  finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

export function generateCorpus(): Corpus {
  assertPinnedBun();
  return withPinnedEnvironment(makeCorpus);
}

export function mutateExpectedLeaves(value: unknown): unknown[] {
  if (Array.isArray(value) && value.length) return value.flatMap((item, index) => mutateExpectedLeaves(item).map(changed => value.with(index, changed)));
  if (value !== null && typeof value === "object" && Object.keys(value).length) {
    return Object.entries(value).flatMap(([key, field]) => mutateExpectedLeaves(field).map(changed => ({ ...value, [key]: changed })));
  }
  if (typeof value === "number") return [value + 1];
  if (typeof value === "string") return [value + "x"];
  if (typeof value === "boolean") return [!value];
  return ["changed"];
}

export function loadCorpus(): Corpus {
  return JSON.parse(readFileSync(CORPUS_PATH, "utf8")) as Corpus;
}

function main(): void {
  const mode = process.argv[2] ?? "--check";
  const generated = generateCorpus();
  const text = JSON.stringify(generated, null, 2) + "\n";
  if (mode === "--write") writeFileSync(CORPUS_PATH, text);
  else if (mode === "--check") {
    const actual = readFileSync(CORPUS_PATH, "utf8");
    if (actual !== text) throw new Error(`${CORPUS_PATH} is stale. Run bun ${import.meta.filename} --write`);
  } else throw new Error("usage: generate.ts --write|--check");
}

if (import.meta.main) main();
